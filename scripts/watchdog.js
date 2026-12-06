#!/usr/bin/env node
/**
 * Agent Watchdog v4 — Safe agent persistence with strong protections
 *
 * SAFETY RULES (hard guarantees):
 *   - NEVER close/kill an agent that posted an update in the last 5 minutes
 *   - NEVER set status to 'completed' (reserved for project agents)
 *   - NEVER create launch requests that open visible terminal windows
 *   - NEVER act on the same agent more than once per 5 minutes
 *   - NEVER create duplicate resume requests
 *   - ALL recovery actions are logged with reason
 *
 * What it does:
 *   1. Detects truly dead agents (PID gone + no update for 10+ min)
 *   2. Creates resume launch requests for dead agents (max 3 attempts)
 *   3. Sends Enter keys to stuck agents on the hourly sweep only
 *   4. Restarts dead MQTT sidecars (directly, no terminal windows)
 *
 * Run: node scripts/watchdog.js
 */

const { exec, spawn, spawnSync } = require('child_process');
const { promisify } = require('util');
const fs = require('fs');
const path = require('path');

const IS_LINUX = process.platform === 'linux' || process.env.LAUNCHER_MODE === 'linux';

const execAsync = promisify(exec);

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const CHECK_INTERVAL = 60 * 1000;              // 60s between checks (not 30s)
const SAFE_THRESHOLD = 5 * 60 * 1000;          // 5 min — never touch agent within this
const DEAD_THRESHOLD = 10 * 60 * 1000;         // 10 min without update + dead PID = dead
const ACTION_COOLDOWN = 5 * 60 * 1000;         // 5 min cooldown between actions per agent
const MAX_RECOVERY_ATTEMPTS = 3;               // max 3 auto-recoveries (not 5)
const POST_RESTART_GRACE = 3 * 60 * 1000;      // 3 min grace after restart

// Deaf-agent detection. An agent can be alive, heartbeating and reporting "idle" while its
// message watcher is not waking it — five agents hit this in three days and every one needed a
// human to notice. Two distinct faults, told apart by where the message is stuck:
//   status='pending'   for a long time -> NOTHING is polling (no watcher at all)
//   status='delivered' + never acked   -> something polls but does not wake the agent
const DEAF_THRESHOLD = 12 * 60 * 1000;         // 12 min stuck before we call it deaf
// A single delivered-but-unacked message at ~12 minutes is usually just a long turn: the agent
// has the message and acks when the turn ends. On 2026-09-23 the AIGroupPortal PM tripped that
// five times while busy, and every real deaf case (Sonnet B: 3 stuck at 13m, 5 at 43m) had
// several messages piling up. So a lone delivered message needs to wait longer before it counts.
const DEAF_LONE_MESSAGE_THRESHOLD = 25 * 60 * 1000;
const DEAF_ALERT_COOLDOWN = 30 * 60 * 1000;    // per-agent, so we alert once not every minute

// Wedged-agent detection. On 2026-09-21 the account hit its usage limit and Claude Code put a
// blocking menu in every session. Nobody answered it for ~41 hours: no session could poll, so no
// heartbeats, and the 30-minute archive sweep archived agents one by one. The deaf check above
// saw nothing, because it keys off stuck messages and with the whole fleet down nobody was
// sending any. Two signals that need no message traffic:
//   - the usage-limit menu on screen: unambiguous, so answer it (option 2, "continue
//     automatically", which is the least committal choice and resolves itself once the limit lifts)
//   - a live claude process whose heartbeat has gone stale: the watcher poll IS the heartbeat,
//     so this means nothing is polling. Alert well before the archive sweep's 30 minutes.
const STALE_HEARTBEAT = 15 * 60 * 1000;
const WEDGE_ALERT_COOLDOWN = 30 * 60 * 1000;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

// Per-agent cooldown tracking: agentId -> { lastAction: Date, type: string }
const actionCooldowns = new Map();

// Track recently restarted agents: agentId -> { restartedAt }
const recentRestarts = new Map();

// Per-agent deaf-alert cooldown: agentId -> timestamp of last alert
const deafAlerts = new Map();
// Auto-nudge (approved by Alex 2026-10-02): an idle agent with a healthy Monitor whose event did
// not wake it (KB 455 fault 5, a Claude Code turn-end race). Two agreeing checks >=55s apart,
// then one typed line, at most once per AUTO_NUDGE_COOLDOWN per agent.
const AUTO_NUDGE_COOLDOWN = 30 * 60 * 1000;
const AUTO_NUDGE_CONFIRM_GAP = 55 * 1000;
const AUTO_NUDGE_MIN_IDLE_MIN = 5;
const nudgeCandidates = new Map(); // agentId -> { since, ids }
const lastNudges = new Map();      // agentId -> timestamp

// Auto-compact (approved by Alex 2026-10-17). An agent cannot run the built-in /compact itself,
// and auto-compact only fires when a turn crosses the threshold. Sonnet B sat at 5-7% "until
// auto-compact" for ~24h declining work as "context exhausted", so it never got there. For an idle
// agent close to the limit, run scripts/self-compact.sh, which types /compact into its pane and
// then tells it to re-ground. Two agreeing sightings, at most once per AUTO_COMPACT_COOLDOWN.
const AUTO_COMPACT_MAX_PCT = 8;
const AUTO_COMPACT_MIN_IDLE_MIN = 3;
const AUTO_COMPACT_CONFIRM_GAP = 55 * 1000;
const AUTO_COMPACT_COOLDOWN = 60 * 60 * 1000;
const SELF_COMPACT_SCRIPT = path.join(__dirname, 'self-compact.sh');
const CAM_AGENT_ID = 'd2a07dc6-2325-4276-a0db-ad4cd3f658fc'; // Cam manages its own watcher
const compactCandidates = new Map(); // agentId -> { since }
const lastCompacts = new Map();      // agentId -> timestamp

// Watcher recovery (approved by Alex 2026-10-28). An agent's Monitor watcher expires after 30
// min; an agent that ends a turn without re-arming, or whose watcher expires mid-way through a long
// turn, is deaf until someone notices, and its missing poll (its heartbeat) gets it archived after
// 30 min. Cam fixed this by hand ~15 times on 2026-10-28. Now: 0 pollers for 3+ min and idle ->
// type a re-arm prompt; busy -> heartbeat every check and queue the prompt; 2+ pollers -> alert Cam.
const WATCHER_MISSING_MIN_MS = 3 * 60 * 1000;      // 0 (or 2+) pollers this long before acting
const WATCHER_NUDGE_COOLDOWN = 30 * 60 * 1000;     // per agent, between typed re-arm prompts
const WATCHER_DUPE_ALERT_COOLDOWN = 60 * 60 * 1000;
const WATCHER_REARM_PROMPT = '[WATCHDOG] Your message watcher is not running (0 pollers for your id). '
  + 'Make sure exactly ONE Monitor watcher is running (deliver=true, timeout_ms 1800000): if one is still '
  + 'running keep it; otherwise start one. Ack any pending messages, then carry on. Run long jobs with '
  + 'run_in_background so the watcher keeps polling.';
const watcherZeroSince = new Map();  // agentId -> first time seen with 0 pollers
const watcherMultiSince = new Map(); // agentId -> first time seen with 2+ pollers
const lastWatcherNudges = new Map(); // agentId -> timestamp of last typed/queued re-arm prompt
const lastWatcherAlerts = new Map(); // agentId -> timestamp of last duplicate-poller alert

// Per-agent wedge-alert cooldown: agentId -> timestamp of last alert
const wedgeAlerts = new Map();

let shuttingDown = false;

// ---------------------------------------------------------------------------
// Server URL / API key discovery
// ---------------------------------------------------------------------------

function discoverServerUrl() {
  if (process.env.SERVER_URL) return process.env.SERVER_URL;
  const idx = process.argv.indexOf('--server');
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1];
  try {
    const home = process.env.HOME || process.env.USERPROFILE;
    return fs.readFileSync(path.join(home, '.claude', 'agent-server-url'), 'utf8').trim();
  } catch {
    return 'http://localhost:3001';
  }
}

function discoverApiKey() {
  try {
    const home = process.env.HOME || process.env.USERPROFILE;
    return fs.readFileSync(path.join(home, '.claude', 'agent-manager-key'), 'utf8').trim();
  } catch {
    return '';
  }
}

const SERVER_URL = discoverServerUrl();
const API_KEY = discoverApiKey();

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

function log(msg) {
  const ts = new Date().toISOString().replace('T', ' ').substring(0, 19);
  console.log(`[${ts}] [watchdog] ${msg}`);
}

function logAgent(agentId, msg) {
  log(`[${agentId.substring(0, 8)}] ${msg}`);
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

async function fetchJSON(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(API_KEY ? { Authorization: `Bearer ${API_KEY}` } : {}),
      ...(options.headers || {}),
    },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}: ${text.substring(0, 200)}`);
  }
  return res.json();
}

async function postJSON(url, body = {}) {
  return fetchJSON(url, { method: 'POST', body: JSON.stringify(body) });
}

// ---------------------------------------------------------------------------
// Process monitoring
// ---------------------------------------------------------------------------

function parsePid(pid) {
  if (!pid) return null;
  const n = parseInt(String(pid), 10);
  return isNaN(n) ? null : n;
}

async function isProcessAlive(pid) {
  if (IS_LINUX) {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
  try {
    // Windows: use tasklist (no PowerShell window flash) to check if PID exists
    const { stdout } = await execAsync(
      `tasklist /FI "PID eq ${pid}" /NH /FO CSV`,
      { timeout: 5000, windowsHide: true }
    );
    return stdout.includes(String(pid));
  } catch {
    return false;
  }
}

async function getClaudeProcesses() {
  if (IS_LINUX) {
    try {
      // pgrep -x matches the exact process name "claude"
      const { stdout } = await execAsync('pgrep -x claude 2>/dev/null || true', { timeout: 5000 });
      const pids = new Set();
      for (const line of stdout.trim().split('\n')) {
        const pid = parseInt(line, 10);
        if (!isNaN(pid)) pids.add(pid);
      }
      return pids;
    } catch {
      return new Set();
    }
  }
  try {
    // Windows: use tasklist (no PowerShell window flash) to find claude.exe PIDs
    const { stdout } = await execAsync(
      `tasklist /FI "IMAGENAME eq claude.exe" /NH /FO CSV`,
      { timeout: 10000, windowsHide: true }
    );
    const pids = new Set();
    for (const line of stdout.split('\n')) {
      // CSV format: "claude.exe","12345","Console","1","12,345 K"
      const match = line.match(/"claude\.exe","(\d+)"/i);
      if (match) pids.add(parseInt(match[1], 10));
    }
    return pids;
  } catch {
    return new Set();
  }
}

// Linux: resolve an agent's OWN claude pid by matching `--resume <agentId>` in argv.
//
// This is the authoritative liveness signal and must be preferred over the stored pid.
// The stored pid cannot be trusted: agents self-report it at session-connect, and a buggy
// derivation (`pgrep -n -x claude` = newest claude process) made every agent on the host
// report the SAME pid — catastrophic here, because this watchdog's death test is
// "PID gone AND no update for N min". While that one shared pid stayed alive, no silent
// agent was EVER detected or recovered (observed 2026-08-10 after a reboot: two agents sat
// deaf with undelivered messages and the watchdog never noticed). Matching on the agent's
// own id is immune to that: it answers "is THIS agent's process alive?", not "is SOME
// claude process alive?".
function findClaudePidByResumeId(agentId) {
  if (!IS_LINUX || !agentId) return null;
  try {
    const result = spawnSync('pgrep', ['-x', 'claude', '-a'], { encoding: 'utf8', timeout: 5000 });
    if (result.status !== 0) return null;
    for (const line of (result.stdout || '').split('\n')) {
      if (!line.includes(agentId)) continue;
      const pid = parseInt(line.trim().split(/\s+/)[0], 10);
      if (!isNaN(pid)) return pid;
    }
  } catch {
    return null;
  }
  return null;
}

// Linux: is there a live tmux window for this agent? The launcher names each agent's window
// by the first 8 chars of its UUID, so this is identity-based too (and is the launcher's own
// liveness ground truth). Used as a safety net before declaring an agent dead, so an agent
// launched without `--resume` in argv isn't misjudged. A window whose pane is dead does not
// count as alive.
function isTmuxWindowAliveForAgent(agentId) {
  if (!IS_LINUX || !agentId) return false;
  try {
    const shortId = String(agentId).substring(0, 8);
    const result = spawnSync('tmux',
      ['list-panes', '-a', '-F', '#{window_name} #{pane_dead}'],
      { encoding: 'utf8', timeout: 5000 });
    if (result.status !== 0) return false;
    return (result.stdout || '').split('\n').some((line) => {
      const [name, dead] = line.trim().split(/\s+/);
      return name === shortId && dead === '0';
    });
  } catch {
    return false;
  }
}

// Windows only: before declaring an agent dead because its stored PID is gone, check
// whether a claude.exe process for this EXACT agent exists under a different PID —
// e.g. it was resumed/restarted by something other than the watchdog's own recovery
// flow (manually, or a stale registration) and the DB's pid column was never updated.
// Matches on `--resume <agentId>` in CommandLine (visible via WMI, unlike env vars —
// see launcher.js's CLAUDE_AGENT_ID/PID-tracking comments for why). Uses spawnSync with
// an argument array rather than exec()'s shell string to avoid nested cmd.exe/PowerShell
// quote-escaping fragility.
function findClaudeExePidByResumeId(agentId) {
  if (IS_LINUX) return null;
  try {
    const pattern = String(agentId).replace(/'/g, "''").replace(/`/g, '``').replace(/\$/g, '`$').replace(/[\[\]]/g, '`$&');
    const psCmd = `(Get-CimInstance Win32_Process -Filter "Name='claude.exe'" | Where-Object { $_.CommandLine -like '*--resume ${pattern}*' } | Select-Object -First 1 -ExpandProperty ProcessId)`;
    const result = spawnSync('powershell.exe', ['-NoProfile', '-Command', psCmd], { encoding: 'utf8', timeout: 10000 });
    const out = (result.stdout || '').trim();
    if (result.status === 0 && /^\d+$/.test(out)) return parseInt(out, 10);
  } catch (err) {
    log(`findClaudeExePidByResumeId failed for ${agentId}: ${err.message}`);
  }
  return null;
}

// sendEnterToProcess removed — rate limits no longer show a dialog

// ---------------------------------------------------------------------------
// Safety checks
// ---------------------------------------------------------------------------

function parseTimestamp(ts) {
  if (!ts) return 0;
  const str = ts.endsWith('Z') ? ts : ts + 'Z';
  return new Date(str).getTime();
}

function isActiveStatus(status) {
  return ['active', 'idle', 'working', 'waiting-for-input'].includes(status);
}

/**
 * SAFETY: Check if we're allowed to take action on this agent.
 * Returns false if the agent is protected.
 */
function canActOnAgent(agentId, lastUpdateAt) {
  const now = Date.now();
  const timeSinceUpdate = now - parseTimestamp(lastUpdateAt);

  // HARD RULE: never touch an agent that updated in the last 5 minutes
  if (timeSinceUpdate < SAFE_THRESHOLD) return false;

  // HARD RULE: respect action cooldown
  const cooldown = actionCooldowns.get(agentId);
  if (cooldown && (now - cooldown.lastAction) < ACTION_COOLDOWN) return false;

  // HARD RULE: respect post-restart grace period
  const restart = recentRestarts.get(agentId);
  if (restart && (now - restart.restartedAt) < POST_RESTART_GRACE) return false;

  return true;
}

function recordAction(agentId, type) {
  actionCooldowns.set(agentId, { lastAction: Date.now(), type });
}

// The limit is meant to stop a crash loop, so only recent attempts count. Before 2026-12-06 the
// count never reset: months of routine one-off recoveries left every agent at 3/3, and after a
// power cut the watchdog archived the whole fleet at boot instead of resuming any of it.
const RECOVERY_WINDOW_MS = 6 * 60 * 60 * 1000;

function getRecoveryCount(agent) {
  try {
    const meta = JSON.parse(agent.metadata || '{}');
    const last = Date.parse(meta.last_recovery_at || '');
    if (!last || Date.now() - last > RECOVERY_WINDOW_MS) return 0;
    return meta.recovery_count || 0;
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------------------
// Core monitoring loop — runs every 60s
// ---------------------------------------------------------------------------

async function checkAgents() {
  if (shuttingDown) return;

  let agents;
  try {
    const data = await fetchJSON(`${SERVER_URL}/api/agents?limit=100`);
    agents = data.data || [];
  } catch (err) {
    if (!err.message.includes('ECONNREFUSED')) {
      log(`Failed to fetch agents: ${err.message}`);
    }
    return;
  }

  const claudePids = await getClaudeProcesses();
  let deadCount = 0;

  for (const agent of agents) {
    if (!isActiveStatus(agent.status)) continue;

    const pid = parsePid(agent.pid);
    const timeSinceUpdate = Date.now() - parseTimestamp(agent.last_update_at);

    // SAFETY: skip if agent updated recently
    if (!canActOnAgent(agent.id, agent.last_update_at)) continue;

    // Is the process alive?
    //
    // Prefer identity (does a claude process carry THIS agent's `--resume <id>`?) over the
    // stored pid, which agents self-report and which has historically been wrong/shared
    // across every agent on the host — see findClaudePidByResumeId. Identity answers the
    // question we actually care about; the stored pid only answers "is some pid alive".
    let processAlive = false;
    const ownPid = findClaudePidByResumeId(agent.id);
    if (ownPid !== null) {
      // Authoritative: this agent's own process exists. Correct a wrong stored pid so
      // terminate/liveness elsewhere stops targeting another agent's process.
      processAlive = true;
      if (ownPid !== pid) {
        logAgent(agent.id, `Correcting stored pid ${pid || 'none'} -> own pid ${ownPid} (matched --resume)`);
        try {
          await fetchJSON(`${SERVER_URL}/api/agents/${agent.id}`, {
            method: 'PATCH',
            body: JSON.stringify({ pid: ownPid }),
          });
        } catch (err) {
          logAgent(agent.id, `Failed to correct pid: ${err.message}`);
        }
      }
    } else if (IS_LINUX) {
      // No process carries this agent's id. Before declaring it dead, fall back to tmux
      // window liveness (the launcher's own ground truth) rather than the untrustworthy
      // stored pid — this covers an agent started without `--resume` in argv. Only when
      // it has neither its own process nor a live window is it genuinely dead.
      processAlive = isTmuxWindowAliveForAgent(agent.id);
    } else if (pid) {
      processAlive = claudePids.has(pid);
      if (!processAlive) {
        // Double-check with direct PID lookup
        processAlive = await isProcessAlive(pid);
      }
    }

    // Only act if process is DEAD and no update for DEAD_THRESHOLD
    if (!processAlive && timeSinceUpdate > DEAD_THRESHOLD) {
      // Windows: last-chance check before declaring dead — is a claude.exe process for
      // this exact agent alive under a PID we haven't recorded? Correct it and skip
      // rather than trigger an unnecessary resume-recovery on an agent that isn't dead.
      if (!IS_LINUX) {
        const correctedPid = findClaudeExePidByResumeId(agent.id);
        if (correctedPid && correctedPid !== pid) {
          logAgent(agent.id, `PID mismatch, not dead: stored ${pid || 'none'}, found live claude.exe ${correctedPid} via --resume match — correcting, not recovering`);
          try {
            await fetchJSON(`${SERVER_URL}/api/agents/${agent.id}`, {
              method: 'PATCH',
              body: JSON.stringify({ pid: correctedPid }),
            });
          } catch (err) {
            logAgent(agent.id, `Failed to correct pid: ${err.message}`);
          }
          continue;
        }
      }
      deadCount++;
      logAgent(agent.id, `DEAD: PID ${pid || 'none'} gone, no update for ${Math.round(timeSinceUpdate / 60000)}m`);
      await handleDeadAgent(agent);
    }
    // If process is alive but stuck, we only handle that in hourly sweeps
  }

  if (deadCount > 0) {
    log(`Check complete: ${deadCount} dead agent(s) found`);
  }
}

/**
 * Detect agents that are alive but not receiving their messages.
 *
 * SAFETY: never poll with `deliver=true` here. That flag atomically marks messages delivered,
 * so a watchdog using it would consume the very messages the agent is waiting for and make the
 * problem worse while hiding it.
 */
/** True for the automatic "[ACK from <agent>]: ..." reply an ack sends back to the sender. */
function isAutoAckRelay(content) {
  return typeof content === 'string'
    && /^\s*(\[↔ RELAY FROM AGENT[^\]]*\]\s*)?\[ACK from [^\]\n]+\]:/.test(content);
}

async function checkDeafAgents() {
  if (shuttingDown) return;

  let agents;
  try {
    const data = await fetchJSON(`${SERVER_URL}/api/agents?limit=100`);
    agents = data.data || [];
  } catch {
    return;
  }

  const camId = (agents.find((a) => a.role === 'cam-linux' || a.title === 'Cam') || {}).id || null;

  for (const agent of agents) {
    if (!isActiveStatus(agent.status)) continue;

    const lastAlert = deafAlerts.get(agent.id) || 0;
    const alertCoolingDown = Date.now() - lastAlert < DEAF_ALERT_COOLDOWN;
    // The auto-nudge needs every agent checked each minute (its two sightings are a minute apart),
    // so the alert cooldown is applied at the alert, not here.

    let messages;
    try {
      const d = await fetchJSON(`${SERVER_URL}/api/agents/${agent.id}/messages`);
      messages = Array.isArray(d) ? d : (d.data || []);
    } catch {
      continue;
    }

    // Ignore system-sourced messages: they are deliberately never delivered to the watcher.
    // And ignore anything already acknowledged — an agent can ack via the update-response path
    // without delivered_at ever being set, which is NOT a fault (it looked like one to me once).
    // Also ignore the watchdog's own re-arm reminders: checkWedgedAgents queues one precisely when an
    // agent is not polling and has already alerted on it, so counting it here reported every stale
    // agent twice (the "1 message(s) still 'pending'" alerts of 2026-09-30 were all reminders).
    // And ignore the automatic "[ACK from X]" replies one agent's ack sends another: there is
    // nothing to act on, so agents often leave them unacked, which read as deafness (false alarms
    // on Sonnets B and E, 2026-11-11). Approved by Alex 2026-11-13.
    const real = messages.filter((m) => m.source !== 'system' && !m.acknowledged_at
      && m.source_peer_name !== 'watchdog' && !isAutoAckRelay(m.content));

    const oldest = (list) => list.reduce((acc, m) => {
      const t = parseTimestamp(m.delivered_at || m.created_at);
      return t && (!acc || t < acc) ? t : acc;
    }, 0);

    const stuckPending = real.filter((m) => m.status === 'pending');
    const stuckDelivered = real.filter((m) => m.status === 'delivered' && m.delivered_at);

    let fault = null;
    const pendingAge = stuckPending.length ? Date.now() - oldest(stuckPending) : 0;
    const deliveredAge = stuckDelivered.length ? Date.now() - oldest(stuckDelivered) : 0;

    // Mid-turn with nothing polling is the 'outlived its Monitor' case. checkWedgedAgents already
    // alerts on it (stale heartbeat) and queues the agent a re-arm reminder, so alerting here
    // too only doubles the noise. Once the turn ends it is idle, and this fires if still needed.
    const paneTarget = findAgentTmuxTarget(agent.id);
    const midTurn = paneTurnInProgress(paneTarget);
    // Messages that arrived during a turn are handled just after it ends. Checking in that
    // window mistakes normal lag for deafness (Sonnet C, 2026-09-25: flagged the same minute
    // its turn ended, drained its queue unaided 80s later). Give it a few minutes first.
    const sinceTurn = paneMinutesSinceTurnEnded(paneTarget);
    const justFinished = sinceTurn !== null && sinceTurn < 5;
    // Waiting out a usage limit is not deafness: it drains its queue itself once the limit resets.
    if (paneWaitingOnUsageLimit(paneTarget)) { nudgeCandidates.delete(agent.id); continue; }

    if (paneTarget && await maybeAutoNudge(agent, camId, paneTarget, stuckDelivered, deliveredAge, midTurn, sinceTurn)) {
      deafAlerts.set(agent.id, Date.now()); // the nudge report replaces the deaf alert
      continue;
    }
    if (pendingAge > DEAF_THRESHOLD && !midTurn) {
      fault = `NO WATCHER POLLING — ${stuckPending.length} message(s) still 'pending', oldest ${Math.round(pendingAge / 60000)}m. Nothing is calling the deliver endpoint, so its Monitor has expired and was never re-armed.`;
    } else if (((stuckDelivered.length >= 2 && deliveredAge > DEAF_THRESHOLD)
            || deliveredAge > DEAF_LONE_MESSAGE_THRESHOLD)
            // An agent mid-turn has simply not reached its messages yet; a deaf agent is by
            // definition idle, because nothing woke it. Waiting until the turn ends removes every
            // long-turn false alarm and still catches real deafness, which shows up as idle with
            // messages waiting. (The 'pending' branch above is unaffected: a mid-turn agent with
            // nothing polling at all is real, and the stale-heartbeat check handles it.)
            && !midTurn && !justFinished) {
      fault = `WATCHER NOT WAKING IT — ${stuckDelivered.length} message(s) delivered but unacked, oldest ${Math.round(deliveredAge / 60000)}m. Something polls (so it looks healthy) but the agent is never re-invoked: typically a shell/nohup/run_in_background watcher instead of the Monitor tool.`;
    }

    if (!fault || alertCoolingDown) continue;

    deafAlerts.set(agent.id, Date.now());
    logAgent(agent.id, `DEAF: ${fault}`);

    // Tell Cam, who can reach a deaf agent over tmux — the only channel that still works.
    // Post directly to Cam's message queue rather than using /relay, which is agent-to-agent
    // and would have Cam relaying to itself.
    if (camId && camId !== agent.id) {
      try {
        await postJSON(`${SERVER_URL}/api/agents/${camId}/messages`, {
          content: `[WATCHDOG] ${agent.title || agent.id.slice(0, 8)} (${agent.id.slice(0, 8)}) appears DEAF.\n\n${fault}\n\nIt reports status='${agent.status}' and looks healthy from the API — that is the point, every remote signal reads fine. Check its pane watcher line (monitor vs shell) and recover over tmux.`,
          // priority is a 0-10 integer: the string 'high' was rejected with a 400 and swallowed by
          // the catch below, so no watchdog alert was delivered from 2026-09-18 to 09-23.
          // source must be set: it defaults to 'user', which would stamp the alert as a
          // GENUINE USER MESSAGE (authoritative). 'agent' + a peer name marks it as an
          // informational relay; 'system' would never be delivered at all.
          priority: 8,
          source: 'agent',
          source_peer_name: 'watchdog',
        });
      } catch (err) { log(`Alert to Cam FAILED (${err.message}) — alerting must never break the watchdog, but it must not fail silently either`); }
    }
  }
}

/**
 * Run the auto-nudge check for one agent and, when two sightings agree, type one line into its
 * pane naming the unacked message ids. Returns true if it nudged. Never answers a prompt or menu:
 * those block it (paneShowsUsageLimitMenu / panePermissionPrompt), as does any doubt.
 */
async function maybeAutoNudge(agent, camId, paneTarget, stuckDelivered, deliveredAge, midTurn, sinceTurn) {
  const ids = stuckDelivered.map((m) => m.id);
  const claudePid = findClaudePidByResumeId(agent.id);
  const decision = autoNudgeDecision({
    isCam: agent.id === camId,
    midTurn,
    sinceTurn,
    oldestDeliveredAgeMs: deliveredAge,
    healthyMonitor: agentHasHealthyMonitor(agent.id, claudePid),
    blocked: paneShowsUsageLimitMenu(paneTarget) || !!panePermissionPrompt(paneTarget),
    ids,
    lastNudgeAt: lastNudges.get(agent.id) || 0,
    candidate: nudgeCandidates.get(agent.id) || null,
    now: Date.now(),
  });
  if (decision.action !== 'nudge') {
    if (decision.candidate) nudgeCandidates.set(agent.id, decision.candidate);
    else nudgeCandidates.delete(agent.id);
    return false;
  }

  nudgeCandidates.delete(agent.id);
  lastNudges.set(agent.id, Date.now());
  // Leading separator: the input box may already hold text (the launcher's rate-limit line has
  // been seen there), and send-keys appends to it.
  const text = ` — watchdog: you have ${ids.length} delivered-but-unacked message(s) (ids ${ids.join(', ')}). Your Monitor fired but you were not woken. Fetch messages?status=delivered, ack and act. Your watcher is still running: do NOT start another one.`;
  spawnSync('tmux', ['send-keys', '-t', paneTarget, '-l', text], { timeout: 5000 });
  spawnSync('tmux', ['send-keys', '-t', paneTarget, 'Enter'], { timeout: 5000 });
  logAgent(agent.id, `AUTO-NUDGE: typed a read-your-messages line into ${paneTarget} for ids ${ids.join(', ')}`);

  if (camId && camId !== agent.id) {
    try {
      await postJSON(`${SERVER_URL}/api/agents/${camId}/messages`, {
        content: `[WATCHDOG] AUTO-NUDGED ${agent.title || agent.id.slice(0, 8)} (${agent.id.slice(0, 8)}): idle ${Math.round(sinceTurn)}m with a healthy Monitor but ${ids.length} unacked message(s) (ids ${ids.join(', ')}, oldest ${Math.round(deliveredAge / 60000)}m). Typed one read-your-messages line into ${paneTarget}. No action needed unless it is still unacked in 10 minutes.`,
        priority: 5,
        source: 'agent',
        source_peer_name: 'watchdog',
      });
    } catch (err) { log(`Auto-nudge report to Cam FAILED (${err.message})`); }
  }
  return true;
}

/**
 * True if the agent's visible pane shows a turn in progress: Claude Code's live status line,
 * e.g. "Perusing… (4s · …)" or "Tomfoolering… (20m 18s · …)". A finished turn shows
 * "Cogitated for 16s · done 11:50" instead, which does not match.
 */
function paneTurnInProgress(target) {
  if (!target) return false;
  try {
    const r = spawnSync('tmux', ['capture-pane', '-p', '-t', target], { encoding: 'utf8', timeout: 5000 });
    if (r.status !== 0) return false;
    const tail = (r.stdout || '').split('\n').filter((l) => l.trim()).slice(-12).join('\n');
    return /\u2026\s*\(\d+[ms]/.test(tail);
  } catch {
    return false;
  }
}

/**
 * Minutes since the agent's last turn ended, from Claude Code's "… · done HH:MM" line, or null if
 * there isn't one on screen. HH:MM is local time; a time later than now means it was yesterday.
 */
function paneMinutesSinceTurnEnded(target, now = new Date()) {
  if (!target) return null;
  try {
    const r = spawnSync('tmux', ['capture-pane', '-p', '-t', target], { encoding: 'utf8', timeout: 5000 });
    if (r.status !== 0) return null;
    const hits = [...(r.stdout || '').matchAll(/\bdone (\d{1,2}):(\d{2})\b/g)];
    if (!hits.length) return null;
    const [, hh, mm] = hits[hits.length - 1];
    const t = new Date(now);
    t.setHours(Number(hh), Number(mm), 0, 0);
    if (t > now) t.setDate(t.getDate() - 1);
    return (now - t) / 60000;
  } catch {
    return null;
  }
}

/**
 * Linux: the tmux target ("session:window") for an agent, searched across ALL sessions. An agent
 * is not guaranteed to live in the session its DB row records.
 */
function findAgentTmuxTarget(agentId) {
  if (!IS_LINUX || !agentId) return null;
  const shortId = String(agentId).substring(0, 8);
  try {
    const r = spawnSync('tmux', ['list-windows', '-a', '-F', '#{session_name}:#{window_name}'],
      { encoding: 'utf8', timeout: 5000 });
    if (r.status !== 0) return null;
    return (r.stdout || '').split('\n').find((l) => l.endsWith(':' + shortId)) || null;
  } catch {
    return null;
  }
}

/**
 * True if the visible pane is showing Claude Code's usage-limit menu. Only the visible screen is
 * checked (no scrollback) and the menu's own confirm line must be present, so an old copy
 * scrolled above a live prompt does not count.
 */
function paneShowsUsageLimitMenu(target) {
  try {
    const r = spawnSync('tmux', ['capture-pane', '-p', '-t', target], { encoding: 'utf8', timeout: 5000 });
    if (r.status !== 0) return false;
    const tail = (r.stdout || '').split('\n').filter((l) => l.trim()).slice(-12).join('\n');
    return tail.includes('Stop and wait for limit to reset')
      && /2\.\s*Wait here, then continue automatically/.test(tail)
      && tail.includes('Enter to confirm');
  } catch {
    return false;
  }
}

/**
 * Pure decision for the auto-nudge. Returns { action: 'none' | 'arm' | 'nudge', candidate }.
 * 'arm' records the first sighting; 'nudge' needs a second sighting at least confirmGap later
 * with at least one of the same messages still unacked. Every safeguard must hold each time.
 */
function autoNudgeDecision(f) {
  const ok = !f.isCam && !f.midTurn && f.sinceTurn !== null && f.sinceTurn >= AUTO_NUDGE_MIN_IDLE_MIN
    && f.oldestDeliveredAgeMs > DEAF_THRESHOLD && f.healthyMonitor && !f.blocked
    && f.ids.length > 0 && (f.now - (f.lastNudgeAt || 0)) >= AUTO_NUDGE_COOLDOWN;
  if (!ok) return { action: 'none', candidate: null };
  const c = f.candidate;
  const overlaps = c && f.ids.some((id) => c.ids.includes(id));
  if (overlaps && f.now - c.since >= AUTO_NUDGE_CONFIRM_GAP) return { action: 'nudge', candidate: null };
  if (overlaps) return { action: 'none', candidate: c }; // armed, waiting for the confirm gap
  // No sighting yet, or the one we had is stale (those messages were acked): start over.
  return { action: 'arm', candidate: { since: f.now, ids: f.ids } };
}

/**
 * Percent of context left before auto-compact, from Claude Code's footer ("7% until
 * auto-compact", older builds "Context left until auto-compact: 7%"), or null if not shown. Only
 * the bottom of the screen counts, so a copy in scrollback or in the transcript is ignored.
 */
function contextLeftPctFromText(text) {
  const tail = String(text || '').split('\n').filter((l) => l.trim()).slice(-10).join('\n');
  const m = tail.match(/(\d{1,3})%\s*until auto-compact/) || tail.match(/until auto-compact:\s*(\d{1,3})%/);
  return m ? Number(m[1]) : null;
}

/**
 * Pure decision for the auto-compact. Returns { action: 'none' | 'arm' | 'compact', candidate }.
 * Needs two sightings at least AUTO_COMPACT_CONFIRM_GAP apart, each with every safeguard holding.
 */
function autoCompactDecision(f) {
  const ok = f.pct !== null && f.pct <= AUTO_COMPACT_MAX_PCT && !f.midTurn && !f.blocked
    && f.sinceTurn !== null && f.sinceTurn >= AUTO_COMPACT_MIN_IDLE_MIN && !f.helperRunning
    && (f.now - (f.lastCompactAt || 0)) >= AUTO_COMPACT_COOLDOWN;
  if (!ok) return { action: 'none', candidate: null };
  if (f.candidate && f.now - f.candidate.since >= AUTO_COMPACT_CONFIRM_GAP) return { action: 'compact', candidate: null };
  if (f.candidate) return { action: 'none', candidate: f.candidate };
  return { action: 'arm', candidate: { since: f.now } };
}

/** True if a self-compact helper already holds this agent's lock (e.g. the agent asked itself). */
function selfCompactRunning(agentId) {
  const r = spawnSync('flock', ['-n', `/tmp/self-compact-${String(agentId).slice(0, 8)}.lock`, 'true'], { timeout: 5000 });
  return r.status === 1;
}

/**
 * Number of message pollers for an agent, from a process list of { pid, ppid, comm, cmdline }:
 * bash running the poll loop (while true ... deliver=true ... <agent id>). One-off commands that
 * merely mention deliver=true (an agent's own ps/kill checks) have no loop and don't count, and
 * neither do the loop's own $(...) subshells (a matching process whose parent also matches).
 */
function isPollerOf(p, agentId) {
  return p.comm === 'bash' && typeof p.cmdline === 'string'
    && p.cmdline.includes('deliver=true') && p.cmdline.includes(agentId) && /while\s+true/.test(p.cmdline);
}

function pollerCount(procs, agentId) {
  const matched = procs.filter((p) => isPollerOf(p, agentId));
  const pids = new Set(matched.map((p) => p.pid));
  return matched.filter((p) => !pids.has(p.ppid)).length;
}

/**
 * Duplicate pollers to stop for an agent: every poller loop that is a DIRECT child of the agent's
 * own claude process, except the newest (highest start time). Pollers with any other parent are
 * never returned (not provably this agent's live Monitor). Empty unless 2+ such pollers exist.
 */
function pollersToStop(procs, agentId, claudePid) {
  const own = procs.filter((p) => isPollerOf(p, agentId) && p.ppid === claudePid)
    .sort((a, b) => (a.start - b.start) || (a.pid - b.pid));
  return own.length >= 2 ? own.slice(0, -1).map((p) => p.pid) : [];
}

/**
 * Pure decision for watcher recovery. Returns 'none' | 'rearm-idle' | 'heartbeat-and-queue' |
 * 'heartbeat' | 'stop-dupes'. zeroSince / multiSince are when 0 / 2+ pollers were first seen
 * (null if not currently so); both must have lasted WATCHER_MISSING_MIN_MS, i.e. 2+ sightings.
 */
function watcherRecoveryDecision(f) {
  if (f.pollers >= 2) {
    const sustained = f.multiSince !== null && f.multiSince !== undefined && f.now - f.multiSince >= WATCHER_MISSING_MIN_MS;
    return sustained && f.now - (f.lastAlertAt || 0) >= WATCHER_DUPE_ALERT_COOLDOWN ? 'stop-dupes' : 'none';
  }
  if (f.pollers !== 0 || f.zeroSince === null || f.zeroSince === undefined) return 'none';
  if (f.now - f.zeroSince < WATCHER_MISSING_MIN_MS || f.blocked) return 'none';
  const cooled = f.now - (f.lastNudgeAt || 0) >= WATCHER_NUDGE_COOLDOWN;
  if (f.busy) return cooled ? 'heartbeat-and-queue' : 'heartbeat';
  return cooled ? 'rearm-idle' : 'none';
}

/**
 * Find idle agents about to hit the context limit and compact them from outside.
 */
async function checkContextExhaustedAgents() {
  if (shuttingDown || !IS_LINUX) return;
  let agents;
  try {
    const data = await fetchJSON(`${SERVER_URL}/api/agents?limit=100`);
    agents = data.data || [];
  } catch {
    return;
  }
  const camId = (agents.find((a) => a.role === 'cam-linux' || a.title === 'Cam') || {}).id || null;

  for (const agent of agents) {
    if (agent.status === 'archived') continue;
    if (!findClaudePidByResumeId(agent.id)) continue;
    const target = findAgentTmuxTarget(agent.id);
    if (!target) continue;
    const r = spawnSync('tmux', ['capture-pane', '-p', '-t', target], { encoding: 'utf8', timeout: 5000 });
    if (r.status !== 0) continue;
    const pct = contextLeftPctFromText(r.stdout);
    if (pct === null) { compactCandidates.delete(agent.id); continue; }

    const decision = autoCompactDecision({
      pct,
      midTurn: paneTurnInProgress(target),
      sinceTurn: paneMinutesSinceTurnEnded(target),
      blocked: paneShowsUsageLimitMenu(target) || !!panePermissionPrompt(target) || paneWaitingOnUsageLimit(target),
      helperRunning: selfCompactRunning(agent.id),
      lastCompactAt: lastCompacts.get(agent.id) || 0,
      candidate: compactCandidates.get(agent.id) || null,
      now: Date.now(),
    });
    if (decision.action !== 'compact') {
      if (decision.candidate) compactCandidates.set(agent.id, decision.candidate);
      else compactCandidates.delete(agent.id);
      continue;
    }

    compactCandidates.delete(agent.id);
    lastCompacts.set(agent.id, Date.now());
    try {
      spawn('bash', [SELF_COMPACT_SCRIPT, agent.id, '--reason', 'watchdog'], { detached: true, stdio: 'ignore' }).unref();
    } catch (err) {
      logAgent(agent.id, `AUTO-COMPACT failed to start helper: ${err.message}`);
      continue;
    }
    logAgent(agent.id, `AUTO-COMPACT: ${pct}% until auto-compact and idle; started self-compact.sh for ${target}`);

    if (camId && camId !== agent.id) {
      try {
        await postJSON(`${SERVER_URL}/api/agents/${camId}/messages`, {
          content: `[WATCHDOG] AUTO-COMPACTED ${agent.title || agent.id.slice(0, 8)} (${agent.id.slice(0, 8)}): idle at ${pct}% until auto-compact. Started scripts/self-compact.sh (types /compact, then a /session-connect compact prompt) in ${target}. Log: /tmp/self-compact-${agent.id.slice(0, 8)}.log. No action needed unless that log shows an error.`,
          priority: 5,
          source: 'agent',
          source_peer_name: 'watchdog',
        });
      } catch (err) { log(`Auto-compact report to Cam FAILED (${err.message})`); }
    }
  }
}

/**
 * All bash processes as { pid, ppid, comm, cmdline, start } from /proc (cmdline NULs turned into
 * spaces; start = starttime in clock ticks since boot, for ordering).
 */
function readProcessList() {
  const out = [];
  for (const pid of fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p))) {
    try {
      const comm = fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
      if (comm !== 'bash') continue;
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const ppid = parseInt(fields[1], 10);
      const start = parseInt(fields[19], 10);
      out.push({ pid: Number(pid), ppid, comm, cmdline, start });
    } catch { /* process exited */ }
  }
  return out;
}

/** True if the pane shows something the re-arm prompt must not be typed over. */
function paneBlocksWatcherNudge(target) {
  if (paneShowsUsageLimitMenu(target) || !!panePermissionPrompt(target) || paneWaitingOnUsageLimit(target)) return true;
  try {
    const r = spawnSync('tmux', ['capture-pane', '-p', '-t', target], { encoding: 'utf8', timeout: 5000 });
    if (r.status !== 0) return true;
    const tail = (r.stdout || '').split('\n').filter((l) => l.trim()).slice(-12).join('\n');
    return /Compacting conversation/.test(tail) || /\u276f\s*\/compact/.test(tail);
  } catch {
    return true;
  }
}

function typeIntoPane(target, text, clearFirst) {
  if (clearFirst) spawnSync('tmux', ['send-keys', '-t', target, 'C-u'], { timeout: 5000 });
  spawnSync('tmux', ['send-keys', '-t', target, '-l', text], { timeout: 5000 });
  spawnSync('sleep', ['1']);
  spawnSync('tmux', ['send-keys', '-t', target, 'Enter'], { timeout: 5000 });
}

/**
 * Find live agents with no message watcher (or with duplicates) and recover them: re-arm prompt if
 * idle, heartbeat + queued prompt if busy, alert Cam about duplicates. Never acts on Cam itself.
 */
async function checkWatcherlessAgents() {
  if (shuttingDown || !IS_LINUX) return;
  let agents;
  try {
    const data = await fetchJSON(`${SERVER_URL}/api/agents?limit=100`);
    agents = data.data || [];
  } catch {
    return;
  }
  const camId = (agents.find((a) => a.role === 'cam-linux' || a.title === 'Cam') || {}).id || null;
  let procs;
  try { procs = readProcessList(); } catch { return; }
  const seen = new Set();

  for (const agent of agents) {
    if (agent.status === 'archived' || agent.id === camId || agent.id === CAM_AGENT_ID) continue;
    if (!findClaudePidByResumeId(agent.id)) continue;
    const target = findAgentTmuxTarget(agent.id);
    if (!target) continue;
    seen.add(agent.id);
    const now = Date.now();
    const pollers = pollerCount(procs, agent.id);

    if (pollers === 0) { if (!watcherZeroSince.has(agent.id)) watcherZeroSince.set(agent.id, now); }
    else watcherZeroSince.delete(agent.id);
    if (pollers >= 2) { if (!watcherMultiSince.has(agent.id)) watcherMultiSince.set(agent.id, now); }
    else watcherMultiSince.delete(agent.id);
    if (pollers === 1) continue;

    const busy = paneTurnInProgress(target);
    const decision = watcherRecoveryDecision({
      pollers,
      zeroSince: watcherZeroSince.has(agent.id) ? watcherZeroSince.get(agent.id) : null,
      multiSince: watcherMultiSince.has(agent.id) ? watcherMultiSince.get(agent.id) : null,
      busy,
      blocked: pollers === 0 ? (paneBlocksWatcherNudge(target) || selfCompactRunning(agent.id)) : false,
      lastNudgeAt: lastWatcherNudges.get(agent.id) || 0,
      lastAlertAt: lastWatcherAlerts.get(agent.id) || 0,
      now,
    });
    if (decision === 'none') continue;
    const name = `${agent.title || agent.id.slice(0, 8)} (${agent.id.slice(0, 8)})`;
    const zeroMin = watcherZeroSince.has(agent.id) ? Math.round((now - watcherZeroSince.get(agent.id)) / 60000) : 0;

    if (decision === 'heartbeat' || decision === 'heartbeat-and-queue') {
      try { await postJSON(`${SERVER_URL}/api/agents/${agent.id}/heartbeat`); }
      catch (err) { logAgent(agent.id, `WATCHER: heartbeat FAILED (${err.message})`); }
      if (decision === 'heartbeat-and-queue') {
        typeIntoPane(target, WATCHER_REARM_PROMPT, false);
        lastWatcherNudges.set(agent.id, now);
        logAgent(agent.id, `WATCHER: 0 pollers for ${zeroMin}m mid-turn; posted heartbeat and queued re-arm prompt in ${target}`);
      }
    } else if (decision === 'rearm-idle') {
      // Re-check right before typing: the agent may have started a turn or a prompt since.
      if (paneTurnInProgress(target) || paneBlocksWatcherNudge(target)) continue;
      typeIntoPane(target, WATCHER_REARM_PROMPT, true);
      lastWatcherNudges.set(agent.id, now);
      logAgent(agent.id, `WATCHER: 0 pollers for ${zeroMin}m while idle; typed re-arm prompt in ${target}`);
    } else if (decision === 'stop-dupes') {
      // Approved by Alex 2026-11-13: stop the older duplicates, keep the newest. Only pollers that
      // are direct children of this agent's own claude process are touched; each is re-checked in
      // /proc right before the signal so a recycled pid can never be hit.
      lastWatcherAlerts.set(agent.id, now);
      const claudePid = findClaudePidByResumeId(agent.id);
      const stopped = [];
      for (const pid of claudePid ? pollersToStop(procs, agent.id, claudePid) : []) {
        try {
          const fresh = readProcessList().find((p) => p.pid === pid);
          if (!fresh || fresh.ppid !== claudePid || !isPollerOf(fresh, agent.id)) continue;
          process.kill(pid, 'SIGTERM');
          stopped.push(pid);
        } catch (err) { logAgent(agent.id, `WATCHER: stopping duplicate ${pid} FAILED (${err.message})`); }
      }
      const left = pollers - stopped.length;
      logAgent(agent.id, `WATCHER: ${pollers} pollers for 3+ min; stopped older duplicate(s) ${stopped.join(', ') || 'none'}, ${left} left`);
      if (stopped.length) {
        try {
          await postJSON(`${SERVER_URL}/api/agents/${agent.id}/messages`, {
            content: `[WATCHDOG] You had ${pollers} message watchers running; duplicates steal each other's messages. I stopped the older one(s) and kept your newest. When the stopped Monitor reports that it ended, do NOT start a replacement: your newest watcher is still running. Only re-arm on the expiry notice of your current watcher.`,
            priority: 5,
            source: 'agent',
            source_peer_name: 'watchdog',
          });
        } catch (err) { logAgent(agent.id, `WATCHER: duplicate notice to agent FAILED (${err.message})`); }
      }
      if (camId) {
        try {
          await postJSON(`${SERVER_URL}/api/agents/${camId}/messages`, {
            content: stopped.length && left === 1
              ? `[WATCHDOG] ${name} had ${pollers} message pollers (3+ min). Stopped the older one(s) (pid ${stopped.join(', ')}), kept the newest. No action needed.`
              : `[WATCHDOG] ${name} has ${pollers} message pollers (3+ min) and I could not reduce them to one (stopped: ${stopped.join(', ') || 'none'}; some are not direct children of its claude process). Check its pollers by hand.`,
            priority: 5,
            source: 'agent',
            source_peer_name: 'watchdog',
          });
        } catch (err) { log(`Watcher duplicate report to Cam FAILED (${err.message})`); }
      }
    }
  }
  for (const m of [watcherZeroSince, watcherMultiSince]) {
    for (const id of [...m.keys()]) if (!seen.has(id)) m.delete(id);
  }
}

/**
 * True if a deliver=true poller for this agent is a real Monitor: a direct child of the agent's
 * claude process whose stdout is a socket. A shell (run_in_background) writes to a file and a
 * nohup orphan is parented by systemd; neither counts. Used to tell fault 5 (healthy Monitor,
 * agent not woken) apart from a broken watcher, which a nudge-to-read would not fix.
 */
function agentHasHealthyMonitor(agentId, claudePid) {
  if (!IS_LINUX || !agentId || !claudePid) return false;
  try {
    for (const pid of fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p))) {
      let cmd;
      try { cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'); } catch { continue; }
      if (!cmd.includes('deliver=true') || !cmd.includes(agentId)) continue;
      let ppid, out;
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        ppid = parseInt(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1], 10);
        out = fs.readlinkSync(`/proc/${pid}/fd/1`);
      } catch { continue; }
      if (ppid === claudePid && out.startsWith('socket:')) return true;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * True if the agent is sitting out a usage limit: Claude Code's "Usage limit reached · continuing
 * shortly" footer, shown after option 2 is chosen. It resumes by itself when the limit resets, and
 * until then it cannot poll or answer anything. Alerting on it, or queueing it reminders, only
 * floods queues: the fleet-wide limit of 2026-09-29/30 left ~500 alerts for Cam and 27 reminders
 * for one agent, none of them actionable.
 */
function paneWaitingOnUsageLimit(target) {
  if (!target) return false;
  try {
    const r = spawnSync('tmux', ['capture-pane', '-p', '-t', target], { encoding: 'utf8', timeout: 5000 });
    if (r.status !== 0) return false;
    // The wording varies: a footer ("Usage limit reached · continuing shortly"), a transcript line
    // ("● Usage limit reached · continuing automatically at 2pm") and a tool-result line ("You've
    // hit your session limit · resets 2pm"). The footer-only match missed the 2026-09-30 10:31-14:00
    // limit and let ~90 alerts through. So: waiting if the latest limit line on screen is a
    // 'reached' one. Resuming prints "Usage limit reset · continuing automatically" after it.
    const lines = (r.stdout || '').split('\n').filter((l) => l.trim()).slice(-40);
    let reached = -1;
    let reset = -1;
    lines.forEach((l, i) => {
      if (/Usage limit reached|hit your (session|usage|weekly) limit/.test(l)) reached = i;
      if (/Usage limit reset/.test(l)) reset = i;
    });
    return reached >= 0 && reached > reset;
  } catch {
    return false;
  }
}

/**
 * The permission question an agent is blocked on, if one is on screen. Claude Code asks this
 * even under bypassPermissions for actions it classes as dangerous (e.g. rmdir of the agent's own
 * working directory). An unattended agent then sits there until its monitor expires and it goes
 * deaf. The watchdog NEVER answers these — they are decisions, often about deleting data — it only
 * reports them so a person can decide quickly.
 */
function panePermissionPrompt(target) {
  try {
    const r = spawnSync('tmux', ['capture-pane', '-p', '-t', target], { encoding: 'utf8', timeout: 5000 });
    if (r.status !== 0) return null;
    const lines = (r.stdout || '').split('\n').filter((l) => l.trim()).slice(-14);
    const tail = lines.join('\n');
    if (!tail.includes('Do you want to proceed?') || !/1\.\s*Yes/.test(tail) || !/2\.\s*No/.test(tail)) return null;
    // The line(s) just above the question describe what is being asked.
    const q = lines.findIndex((l) => l.includes('Do you want to proceed?'));
    const why = lines.slice(Math.max(0, q - 3), q).map((l) => l.replace(/^[\s│]+/, '').trim()).filter(Boolean).join(' ');
    return why || 'an unspecified action';
  } catch {
    return null;
  }
}

/**
 * Claude usage readings from Claude Code's footer, e.g. "You've used 86% of your weekly limit ·
 * resets Oct 28, 8am (Europe/London)" or the truncated "You've used 99% of your session li…".
 * Returns [{ limit: 'session'|'weekly', percent, resets }] (resets null when cut off). Only the
 * bottom of the screen counts, so a copy quoted in the transcript is ignored.
 */
function usageFromText(text) {
  const tail = String(text || '').split('\n').filter((l) => l.trim()).slice(-8);
  const out = [];
  for (const line of tail) {
    const m = line.match(/You['’]ve used (\d{1,3})% of your (session|weekly)\b/);
    if (!m) continue;
    const r = line.match(/resets ([^·…]+?)\s*(?:\(|·|…|$)/);
    out.push({ limit: m[2], percent: Number(m[1]), resets: r ? r[1].trim() : null });
  }
  return out;
}

const USAGE_ALERT_MIN_PCT = 95;                  // backend alerts at 95 and 99
const USAGE_REPOST_MS = 10 * 60 * 1000;          // re-send an unchanged reading at most every 10 min
const usageLastPost = new Map();                 // limit -> { percent, at }
const usageLastResets = new Map();               // limit -> last reset text seen

/**
 * Report the highest Claude usage seen across agent panes to the backend, which alerts the user
 * (genuine notification) once per threshold per limit window.
 */
async function checkUsageLimits() {
  if (shuttingDown || !IS_LINUX) return;
  let agents;
  try {
    const data = await fetchJSON(`${SERVER_URL}/api/agents?limit=100`);
    agents = data.data || [];
  } catch {
    return;
  }
  const max = new Map(); // limit -> percent
  for (const agent of agents) {
    if (agent.status === 'archived') continue;
    const target = findAgentTmuxTarget(agent.id);
    if (!target) continue;
    const r = spawnSync('tmux', ['capture-pane', '-p', '-t', target], { encoding: 'utf8', timeout: 5000 });
    if (r.status !== 0) continue;
    for (const u of usageFromText(r.stdout)) {
      if (u.resets) usageLastResets.set(u.limit, u.resets);
      if (u.percent > (max.get(u.limit) ?? -1)) max.set(u.limit, u.percent);
    }
  }
  const now = Date.now();
  for (const [limit, percent] of max) {
    if (percent < USAGE_ALERT_MIN_PCT) continue;
    const last = usageLastPost.get(limit);
    if (last && last.percent === percent && now - last.at < USAGE_REPOST_MS) continue;
    usageLastPost.set(limit, { percent, at: now });
    const body = { limit, percent: Math.min(100, percent) };
    if (usageLastResets.has(limit)) body.resets = usageLastResets.get(limit);
    try {
      const res = await postJSON(`${SERVER_URL}/api/system/alerts/usage`, body);
      if (res && res.alerted) log(`USAGE ALERT sent: ${limit} limit at ${percent}%`);
    } catch (err) {
      log(`Usage report FAILED (${err.message})`);
    }
  }
}

/**
 * True if the agent already has an unacked re-arm reminder from the watchdog. One is enough: it
 * reads it when its turn ends, and adding another every cooldown only stacks up duplicates.
 */
async function hasUnackedReminder(agentId) {
  try {
    const d = await fetchJSON(`${SERVER_URL}/api/agents/${agentId}/messages`);
    const msgs = Array.isArray(d) ? d : (d.data || []);
    return msgs.some((m) => !m.acknowledged_at && m.source_peer_name === 'watchdog'
      && String(m.content || '').includes('You have not heartbeated'));
  } catch {
    return false; // can't tell: better one duplicate than a missed reminder
  }
}

/**
 * Find agents that are alive but wedged: showing the usage-limit menu, or not heartbeating.
 */
async function checkWedgedAgents() {
  if (shuttingDown || !IS_LINUX) return;

  let agents;
  try {
    const data = await fetchJSON(`${SERVER_URL}/api/agents?limit=100`);
    agents = data.data || [];
  } catch {
    return;
  }
  const camId = (agents.find((a) => a.role === 'cam-linux' || a.title === 'Cam') || {}).id || null;

  for (const agent of agents) {
    if (agent.status === 'archived') continue;
    if (!findClaudePidByResumeId(agent.id)) continue; // dead agents are checkAgents' job

    const target = findAgentTmuxTarget(agent.id);
    let action = null;

    if (target && paneShowsUsageLimitMenu(target)) {
      spawnSync('tmux', ['send-keys', '-t', target, '2'], { timeout: 5000 });
      spawnSync('tmux', ['send-keys', '-t', target, 'Enter'], { timeout: 5000 });
      action = `was stuck on the usage-limit menu — chose "Wait here, then continue automatically" for it (${target}).`;
      logAgent(agent.id, `WEDGED: usage-limit menu answered with option 2 in ${target}`);
    }

    let prompt = null;
    if (!action && target) {
      prompt = panePermissionPrompt(target);
      if (prompt) {
        action = `is waiting at a permission prompt: "${prompt}" — Do you want to proceed? It has NOT been answered (the watchdog never answers these). Check what it is asking in ${target} and decide.`;
      }
    }

    // Sitting out a usage limit: it cannot poll, so heartbeat for it. Otherwise the backend's 30-minute
    // archive sweep archives it and the launcher closes its window mid-wait (PM + Sonnet A, 2026-10-18,
    // during a 2.5-day weekly limit). The endpoint only touches last_update_at and consumes nothing.
    if (!action && target && paneWaitingOnUsageLimit(target)) {
      try { await postJSON(`${SERVER_URL}/api/agents/${agent.id}/heartbeat`, {}); }
      catch (err) { log(`Limit-wait heartbeat for ${agent.id.slice(0, 8)} FAILED (${err.message})`); }
      continue;
    }

    const age = Date.now() - parseTimestamp(agent.last_update_at);
    const stale = age > STALE_HEARTBEAT;
    const lastAlert = wedgeAlerts.get(agent.id) || 0;
    const coolingDown = Date.now() - lastAlert < WEDGE_ALERT_COOLDOWN;

    // Always answer the menu (above); only the log line and the alert are rate-limited.
    if (!action && !stale) continue;
    // A stale heartbeat while it waits out a usage limit is expected, and it resumes unaided.
    if (!action && paneWaitingOnUsageLimit(target)) continue;
    if (coolingDown) continue;
    if (prompt) {
      logAgent(agent.id, `WEDGED: waiting at permission prompt: ${prompt}`);
    } else if (!action) {
      logAgent(agent.id, `WEDGED: process alive but no heartbeat for ${Math.round(age / 60000)}m`);
    }
    wedgeAlerts.set(agent.id, Date.now());

    // A live agent with a stale heartbeat has usually just outlived its Monitor: a turn longer than
    // the Monitor's 30-minute cap leaves it unwatched, and it can't re-arm until the turn ends. Queue
    // a message for the agent itself. It reads it when the turn finishes (pendingMessages in its next
    // update response), and while it sits pending it also stops the backend's 30-minute archive sweep
    // (which skips agents with pending messages) from archiving an agent that is actively working.
    // Not sent for prompt/menu cases — those need a person, not a reminder.
    if (!action && stale && agent.id !== camId && !(await hasUnackedReminder(agent.id))) {
      try {
        await postJSON(`${SERVER_URL}/api/agents/${agent.id}/messages`, {
          content: `[WATCHDOG] You have not heartbeated for ${Math.round(age / 60000)} minutes, so your message watcher is not polling — most likely your Monitor hit its 30-minute limit during a long turn. No need to stop what you are doing. When your current turn ends, re-arm it with the Monitor tool (timeout_ms 1800000, deliver=true URL from session-connect step 7) and check your pane footer says 'monitor'.`,
          priority: 8,
          source: 'agent',
          source_peer_name: 'watchdog',
        });
      } catch (err) { log(`Re-arm reminder to ${agent.id.slice(0, 8)} FAILED (${err.message})`); }
    }

    if (camId && camId !== agent.id) {
      const what = action
        || `has a live process but no heartbeat for ${Math.round(age / 60000)} minutes. Its watcher poll is its heartbeat, so nothing is polling for it; the archive sweep will take it at 30 minutes. Check its pane (${target || 'window not found'}) for a blocking prompt or a dead watcher.`;
      try {
        await postJSON(`${SERVER_URL}/api/agents/${camId}/messages`, {
          content: `[WATCHDOG] ${agent.title || agent.id.slice(0, 8)} (${agent.id.slice(0, 8)}) ${what}`,
          // priority is a 0-10 integer: the string 'high' was rejected with a 400 and swallowed by
          // the catch below, so no watchdog alert was delivered from 2026-09-18 to 09-23.
          // source must be set: it defaults to 'user', which would stamp the alert as a
          // GENUINE USER MESSAGE (authoritative). 'agent' + a peer name marks it as an
          // informational relay; 'system' would never be delivered at all.
          priority: 8,
          source: 'agent',
          source_peer_name: 'watchdog',
        });
      } catch (err) { log(`Alert to Cam FAILED (${err.message}) — alerting must never break the watchdog, but it must not fail silently either`); }
    }
  }
}

/**
 * Handle a confirmed dead agent — attempt recovery via resume.
 */
async function handleDeadAgent(agent) {
  const agentId = agent.id;
  const recoveryCount = getRecoveryCount(agent);

  // SAFETY: check limits
  if (recoveryCount >= MAX_RECOVERY_ATTEMPTS) {
    logAgent(agentId, `Recovery limit reached (${recoveryCount}/${MAX_RECOVERY_ATTEMPTS}) — archiving`);
    try {
      await fetchJSON(`${SERVER_URL}/api/agents/${agentId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          status: 'archived',
          metadata: JSON.stringify({
            ...JSON.parse(agent.metadata || '{}'),
            watchdog_failed: true,
            watchdog_failed_at: new Date().toISOString(),
          }),
        }),
      });
    } catch (err) {
      logAgent(agentId, `Failed to archive: ${err.message}`);
    }
    recordAction(agentId, 'archive');
    return;
  }

  // SAFETY: check for existing pending resume requests
  try {
    const pending = await fetchJSON(`${SERVER_URL}/api/launch-requests?status=pending`);
    if (Array.isArray(pending)) {
      const existing = pending.find(r => r.type === 'resume' && r.resume_agent_id === agentId);
      if (existing) {
        logAgent(agentId, `Resume request #${existing.id} already pending — skipping`);
        recordAction(agentId, 'skip-dup');
        return;
      }
    }
  } catch { /* proceed if check fails */ }

  // Increment recovery count in metadata
  logAgent(agentId, `Recovery attempt ${recoveryCount + 1}/${MAX_RECOVERY_ATTEMPTS}`);
  try {
    const meta = JSON.parse(agent.metadata || '{}');
    await fetchJSON(`${SERVER_URL}/api/agents/${agentId}`, {
      method: 'PATCH',
      body: JSON.stringify({
        metadata: JSON.stringify({
          ...meta,
          recovery_count: recoveryCount + 1,
          last_recovery_at: new Date().toISOString(),
        }),
      }),
    });

    // Close then resume
    await postJSON(`${SERVER_URL}/api/agents/${agentId}/close`, {});
    await new Promise(r => setTimeout(r, 1000));
    const result = await postJSON(`${SERVER_URL}/api/agents/${agentId}/resume`, {});
    logAgent(agentId, `Resume launched (request #${result.launch_request_id || '?'})`);

    recentRestarts.set(agentId, { restartedAt: Date.now() });
    recordAction(agentId, 'resume');
  } catch (err) {
    logAgent(agentId, `Recovery failed: ${err.message}`);
    recordAction(agentId, 'error');
  }
}

// ---------------------------------------------------------------------------
// Hourly sweep removed — rate limits no longer show a dialog to dismiss

// Sidecar monitoring removed — agents poll HTTP directly via background watcher

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

function cleanupTracking() {
  const now = Date.now();
  const maxAge = 30 * 60 * 1000;

  for (const [id, info] of actionCooldowns) {
    if (now - info.lastAction > maxAge) actionCooldowns.delete(id);
  }
  for (const [id, info] of recentRestarts) {
    if (now - info.restartedAt > maxAge) recentRestarts.delete(id);
  }
  for (const [id, t] of lastWatcherNudges) {
    if (now - t > WATCHER_NUDGE_COOLDOWN) lastWatcherNudges.delete(id);
  }
  for (const [id, t] of lastWatcherAlerts) {
    if (now - t > WATCHER_DUPE_ALERT_COOLDOWN) lastWatcherAlerts.delete(id);
  }
}

// ---------------------------------------------------------------------------
// Shutdown
// ---------------------------------------------------------------------------

const activeIntervals = [];
const activeTimeouts = [];

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${signal} — shutting down`);
  activeIntervals.forEach(clearInterval);
  activeTimeouts.forEach(clearTimeout);
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
if (process.platform === 'win32') {
  const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
  rl.on('SIGINT', () => shutdown('SIGINT'));
}

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

async function start() {
  log('=== Agent Watchdog v4 ===');
  log(`Server: ${SERVER_URL}`);
  log(`Check interval: ${CHECK_INTERVAL / 1000}s`);
  log(`Safe threshold: ${SAFE_THRESHOLD / 60000}m (never touch within)`);
  log(`Dead threshold: ${DEAD_THRESHOLD / 60000}m`);
  log(`Action cooldown: ${ACTION_COOLDOWN / 60000}m per agent`);
  log(`Max recovery: ${MAX_RECOVERY_ATTEMPTS} attempts`);

  try {
    const health = await fetchJSON(`${SERVER_URL}/api/health`);
    log(`Backend: ${health.status}`);
  } catch (err) {
    log(`WARNING: Backend unreachable: ${err.message}`);
  }

  // Start monitoring
  activeIntervals.push(setInterval(checkAgents, CHECK_INTERVAL));
  activeIntervals.push(setInterval(checkDeafAgents, CHECK_INTERVAL));
  activeIntervals.push(setInterval(checkWedgedAgents, CHECK_INTERVAL));
  activeIntervals.push(setInterval(checkContextExhaustedAgents, CHECK_INTERVAL));
  activeIntervals.push(setInterval(checkUsageLimits, CHECK_INTERVAL));
  activeIntervals.push(setInterval(checkWatcherlessAgents, CHECK_INTERVAL));
  activeIntervals.push(setInterval(cleanupTracking, 10 * 60 * 1000));

  // First check after 10s (let things settle)
  setTimeout(checkAgents, 10000);

  log('Monitoring active');
}

// Guarded so this file can be require()d by test harnesses (e.g. exercising
// findClaudeExePidByResumeId directly) without starting a second competing watchdog
// against the live PM2-managed instance.
if (require.main === module) {
  start().catch(err => {
    log(`Fatal: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { findClaudeExePidByResumeId, contextLeftPctFromText, autoCompactDecision, usageFromText,
  pollerCount, pollersToStop, watcherRecoveryDecision, isAutoAckRelay };
