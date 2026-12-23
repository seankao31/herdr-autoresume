'use strict';
// Startup hook: runs once after herdr restores a session. Starts kept commands in their panes, then
// prompts agent sessions from the previous run: "continue" for those that were mid-task, a check-in
// for recently active idle ones that may have had background work. Also resumes agents again whose
// resume by herdr failed.

const fs = require('node:fs');
const path = require('node:path');
const {
  KEEP_PREFIX,
  agentRunning,
  agentsDir,
  bootId,
  formatTime,
  freshMarker,
  herdr,
  isProcessRunning,
  loadConfig,
  log,
  paneProgram,
  readJson,
  readRecords,
  seedConfig,
  serviceSession,
  sessionKey,
  sleep,
  writeJsonAtomic,
  writeKeptPanes,
} = require('./lib');

// A check-in reply within this long after our prompt is not new activity of the session's own.
const OWN_REPLY_MS = 10 * 60 * 1000;

// The commands herdr resumes agents with, to run again when one fails.
const RESUME_COMMANDS = {
  claude: (id) => `claude --resume ${id}`,
  codex: (id) => `codex resume ${id}`,
};
const MAX_RESUME_RETRIES = 2;
// A resumed agent still running after this long started properly. Codex waits 10 s for its background
// server on Windows and 30 s elsewhere before it fails.
const RESUME_SETTLED_MS = 60 * 1000;

// Codex's update screen across all panes: null, 'running', 'updated' or 'failed'. Codex is updated at
// most once per startup.
let codexUpdate = null;

const normDir = (p) => (p || '').replace(/[\\/]+$/, '').toLowerCase();

// The session's final status in the run before this one.
function finalStatusOfPreviousRun(rec, boot) {
  if (rec.boot !== boot) return { status: rec.status, ts: rec.ts };
  return rec.prev || null; // this run already wrote to the record, so the final status moved to prev
}

function planPrompts(config, boot, panes) {
  const now = Date.now();
  const retentionMs = config.recordRetentionDays * 24 * 3600 * 1000;
  // Sessions in the restored layout. Others will not be resumed, so there is no point waiting.
  const restored = new Set(panes.map((p) => p.agent_session && p.agent_session.value).filter(Boolean));

  const plan = [];
  for (const { file, rec } of readRecords()) {
    if (now - Date.parse(rec.ts) > retentionMs) {
      fs.rmSync(file, { force: true });
      continue;
    }
    if (!config.agents.includes(rec.agent)) continue;
    if (restored.size > 0 && !restored.has(rec.sessionId)) continue;
    const final = finalStatusOfPreviousRun(rec, boot);
    if (!final || rec.handledTs === final.ts) continue;

    if (config.interruptedStatuses.includes(final.status)) {
      plan.push({ file, rec, final, kind: 'continue' });
    } else if (config.idleSessions === 'check-in') {
      const age = now - Date.parse(final.ts);
      const recent = !config.idleCheckinWithinHours || age <= config.idleCheckinWithinHours * 3600 * 1000;
      const onlyOurReply = rec.promptedAt && Date.parse(final.ts) - Date.parse(rec.promptedAt) < OWN_REPLY_MS;
      if (recent && !onlyOurReply) plan.push({ file, rec, final, kind: 'check-in' });
    }
  }
  return { plan, restoredCount: restored.size };
}

function markPrompted(item) {
  const latest = readJson(item.file) || item.rec;
  writeJsonAtomic(item.file, { ...latest, handledTs: item.final.ts, promptedAt: new Date().toISOString() });
}

// The restored sessions whose resume is watched. Remember their panes now: herdr forgets a pane's
// session when its resume fails.
function watchedResumes(config, panes) {
  return panes
    .filter((p) => p.agent_session && config.agents.includes(p.agent_session.agent))
    .map((p) => ({ ...p.agent_session, sessionId: p.agent_session.value, paneId: p.pane_id, retries: 0, expected: 1 }))
    .filter((w) => RESUME_COMMANDS[w.agent] && /^[\w-]+$/.test(w.sessionId));
}

// Whether a pane shows Codex's update screen, which Codex shows before it opens the session. Only the
// end of the pane counts: the text of an answered screen can stay above later output.
function codexUpdateScreen(paneId) {
  const text = String(herdr(['pane', 'read', paneId, '--source', 'visible', '--lines', '60'], { allowError: true }).raw || '');
  const tail = text.split('\n').map((l) => l.trim()).filter(Boolean).slice(-10);
  return tail.some((l) => l.startsWith('Update available')) && tail.some((l) => l.includes('Skip until next version')) &&
    /esc skip$/.test(tail[tail.length - 1] || '');
}

// Update Codex in the first pane that shows the update screen. Other panes wait for that update, then
// skip the screen, as does every pane after a failed update or with codexUpdates set to "skip".
function answerUpdateScreen(w, config, name) {
  if (codexUpdate === 'running') return;
  if (config.codexUpdates === 'update' && !codexUpdate) {
    codexUpdate = 'running';
    w.updating = true;
    herdr(['pane', 'send-keys', w.paneId, '1'], { allowError: true });
    log(`${name}: Codex update available, updating`);
    return;
  }
  herdr(['pane', 'send-keys', w.paneId, 'esc'], { allowError: true });
  if (!w.skippedUpdate) log(`${name}: Codex update screen skipped`);
  w.skippedUpdate = true;
}

// Resume agents again whose resume by herdr failed, such as Codex when its background server starts
// too slowly after a reboot. herdr types the resume command into the pane's shell and does not check it.
// Also answers Codex's update screen, which would otherwise hold a resumed session.
function retryFailedResumes(watched, config) {
  const panes = herdr(['pane', 'list'], { allowError: true }).result?.panes;
  if (!panes) return; // the server did not answer
  for (const w of watched.filter((x) => !x.settled)) {
    const pane = panes.find((p) => p.pane_id === w.paneId);
    if (!pane) {
      w.settled = true; // closed
      if (w.updating) codexUpdate = 'failed';
      continue;
    }
    const name = `${w.agent} ${w.sessionId} (${w.paneId})`;
    // Without an agent, a running program is the agent starting, or something else the user runs now.
    if (pane.agent ? agentRunning(w.paneId) : paneProgram(w.paneId)) {
      if (w.updating) continue; // Codex is installing its update
      if (w.agent === 'codex' && pane.agent_status !== 'working' && codexUpdateScreen(w.paneId)) {
        w.runningSince = undefined;
        answerUpdateScreen(w, config, name);
        continue;
      }
      w.runningSince ??= Date.now();
      if (Date.now() - w.runningSince > RESUME_SETTLED_MS) w.settled = true;
      if (w.retyped && pane.agent === w.agent && !pane.agent_session) {
        // Without its session, herdr would not resume the agent after the next restart.
        herdr(['pane', 'report-agent-session', w.paneId, '--source', w.source, '--agent', w.agent,
          '--agent-session-id', w.sessionId, '--session-start-source', 'resume'], { allowError: true });
      }
      continue;
    }
    w.runningSince = undefined;
    if (pane.agent && !w.updating) continue; // not resumed yet

    // It failed if the session id is in the pane only in the resume commands, with output after the
    // last. Agents print the id themselves when they are quit or do not find the conversation.
    const text = String(herdr(['pane', 'read', w.paneId, '--source', 'recent-unwrapped', '--lines', '400'], { allowError: true }).raw || '');
    const parts = text.replace(/\s+/g, '').split(w.sessionId);
    const mentions = parts.length - 1;
    if (w.updating) {
      // Codex exits after installing its update; open the session in the new version.
      w.updating = false;
      codexUpdate = text.includes('Update ran successfully') ? 'updated' : 'failed';
      log(`${name}: Codex update ${codexUpdate === 'updated' ? 'installed' : 'failed'}, resuming the session`);
      w.expected = mentions + 1;
      w.retyped = true;
      herdr(['pane', 'run', w.paneId, RESUME_COMMANDS[w.agent](w.sessionId)], { allowError: true });
      continue;
    }
    if (mentions < w.expected || !parts[mentions]) continue; // the command has not run yet
    if (mentions > w.expected) {
      w.settled = true;
      log(`${name}: exited by itself, not resumed again`);
    } else if (w.retries >= MAX_RESUME_RETRIES) {
      w.settled = true;
      log(`${name}: resume failed ${w.retries + 1} times, gave up`);
    } else {
      w.retries++;
      w.expected++;
      w.retyped = true;
      herdr(['pane', 'run', w.paneId, RESUME_COMMANDS[w.agent](w.sessionId)], { allowError: true });
      log(`${name}: resume failed, trying again (${w.retries} of ${MAX_RESUME_RETRIES})`);
    }
  }
}

async function sendPrompts(plan, watched, config, boot, deadline) {
  // This hook outlives its server. After a quick restart, the new server's own hook takes over.
  const replaced = () => bootId() !== boot && (log('herdr stopped or restarted, startup hook ended'), true);
  let pending = [...plan];
  while ((pending.length > 0 || watched.some((w) => !w.settled)) && Date.now() < deadline) {
    if (replaced()) return;
    retryFailedResumes(watched, config);
    const agents = herdr(['agent', 'list'], { allowError: true }).result?.agents || [];
    for (const item of [...pending]) {
      const live = agents.find((a) => a.agent_session && a.agent_session.value === item.rec.sessionId);
      if (!live || !['idle', 'done'].includes(live.agent_status)) continue; // not resumed yet, starting, or blocked
      // herdr also lists an agent as idle before it resumes it and just after it exits.
      if (!agentRunning(live.pane_id)) continue;
      await sleep(config.settleSeconds * 1000);
      if (replaced()) return;
      retryFailedResumes(watched, config);
      if (!agentRunning(live.pane_id)) continue;
      if (watched.some((w) => w.sessionId === item.rec.sessionId && w.updating)) continue;
      // Typing into Codex's update screen would choose an answer; 1 or Enter installs the update.
      if (item.rec.agent === 'codex' && codexUpdateScreen(live.pane_id)) continue;
      pending = pending.filter((p) => p !== item);
      const template = item.kind === 'continue' ? config.resumePrompt : config.checkinPrompt;
      const text = template.replace(/\{time\}/g, formatTime(item.final.ts));
      const args = ['agent', 'prompt', live.pane_id, text, '--wait', '--until', 'working', '--timeout', '20000'];
      let res = herdr(args, { allowError: true });
      if (res.error && res.error.code === 'agent_prompt_stalled') {
        await sleep(5000); // the agent's input box may not have been ready yet
        res = herdr(args, { allowError: true });
      }
      if (res.error && ['agent_not_found', 'agent_not_running'].includes(res.error.code)) {
        pending.push(item); // it exited just now; it may be resumed again
        continue;
      }
      if (!res.error) markPrompted(item);
      const outcome = res.error ? `failed: ${res.error.code} ${res.error.message || ''}` : 'sent';
      log(`${item.rec.agent} ${item.rec.sessionId} (${live.pane_id}): ${item.kind} prompt ${outcome}`);
    }
    if (pending.length > 0 || watched.some((w) => !w.settled)) await sleep(2000);
  }
  for (const item of pending) {
    log(`${item.rec.agent} ${item.rec.sessionId}: not resumed within ${config.agentReadyTimeoutSec}s, ${item.kind} prompt not sent`);
  }
}

// The pane for a kept command: the pane labelled for it, else a tab with its label (hand-written
// config), else a new tab, in a workspace that has a pane under its folder or in a new workspace.
function servicePane(svc) {
  let panes = herdr(['pane', 'list']).result.panes || [];
  const labelled = panes.find((p) => p.label === KEEP_PREFIX + svc.label);
  if (labelled) return labelled.pane_id;

  const tab = (herdr(['tab', 'list']).result.tabs || []).find((t) => t.label === svc.label);
  let paneId;
  if (tab) {
    paneId = (panes.find((p) => p.tab_id === tab.tab_id) || {}).pane_id;
  } else {
    const dir = normDir(svc.cwd);
    const home = panes.find((p) => normDir(p.cwd).startsWith(dir));
    const created = home
      ? herdr(['tab', 'create', '--workspace', home.workspace_id, '--cwd', svc.cwd, '--label', svc.label, '--no-focus'])
      : herdr(['workspace', 'create', '--cwd', svc.cwd, '--label', path.basename(dir) || svc.label, '--no-focus']);
    if (!home) herdr(['tab', 'rename', created.result.tab.tab_id, svc.label]);
    paneId = created.result.root_pane && created.result.root_pane.pane_id;
    if (!paneId) {
      panes = herdr(['pane', 'list']).result.panes || [];
      paneId = (panes.find((p) => p.tab_id === created.result.tab.tab_id) || {}).pane_id;
    }
  }
  if (!paneId) throw new Error('no pane to run it in');
  herdr(['pane', 'rename', paneId, KEEP_PREFIX + svc.label], { allowError: true });
  return paneId;
}

function startServices(config) {
  for (const svc of config.services) {
    if (svc.enabled === false || serviceSession(svc) !== sessionKey()) continue;
    try {
      if (svc.skipIfRunning && isProcessRunning(svc.skipIfRunning)) {
        log(`kept command ${svc.label}: already running outside herdr, not started`);
        continue;
      }
      const paneId = servicePane(svc);
      herdr(['pane', 'run', paneId, svc.command]);
      log(`kept command ${svc.label}: started in ${paneId}`);
    } catch (err) {
      log(`kept command ${svc.label}: ${err.message}`);
    }
  }
  // Remember the pane of every kept command that has one, including disabled ones and those running
  // outside herdr, so closing that pane stops keeping it.
  const panes = herdr(['pane', 'list'], { allowError: true }).result?.panes || [];
  const kept = {};
  for (const svc of config.services) {
    const pane = serviceSession(svc) === sessionKey() && panes.find((p) => p.label === KEEP_PREFIX + svc.label);
    if (pane) kept[svc.label] = pane.pane_id;
  }
  writeKeptPanes(kept);
}

async function main() {
  if (seedConfig()) log('wrote missing settings to config.json with their defaults');
  const config = loadConfig();
  const boot = bootId();
  const deadline = Date.now() + config.agentReadyTimeoutSec * 1000;

  if (fs.existsSync(freshMarker())) {
    // Set by the "stop and start fresh" action, which also closed every workspace.
    fs.rmSync(freshMarker(), { force: true });
    fs.rmSync(agentsDir(), { recursive: true, force: true });
    log(`startup (session ${sessionKey()}): fresh start requested; nothing resumed, no kept commands started`);
    return;
  }

  const restoredPanes = herdr(['pane', 'list'], { allowError: true }).result?.panes || [];
  const watched = watchedResumes(config, restoredPanes);
  const { plan, restoredCount } = planPrompts(config, boot, restoredPanes);
  const describe = (kind) =>
    plan.filter((p) => p.kind === kind).map((p) => `${p.rec.agent} ${p.rec.sessionId} [${p.final.status}]`).join(', ') || 'none';
  log(
    `startup (session ${sessionKey()}, boot ${boot}): ${restoredCount} restored agent session(s); ` +
      `continue: ${describe('continue')}; check-in: ${describe('check-in')}`
  );
  startServices(config);
  await sendPrompts(plan, watched, config, boot, deadline);
  log('startup done');
}

main().catch((err) => {
  log(`startup error: ${err.stack || err.message}`);
  process.exitCode = 1;
});
