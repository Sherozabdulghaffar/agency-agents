import path from 'node:path';
import fs from 'node:fs';

process.env.AGENCY_DATA_DIR = path.resolve('data/conductor-state');
fs.rmSync('data/conductor-state', { recursive: true, force: true });
fs.rmSync('data/conductor-workspace', { recursive: true, force: true });
fs.mkdirSync('data/conductor-workspace', { recursive: true });
process.env.SIM_DELAY_MS = '0';

const store = await import('../server/store.js');
const conductor = await import('../server/conductor.js');
const toolrun = await import('../server/toolrun.js');
const model = await import('../server/model.js');
const chat = await import('../server/chat.js');

let failures = 0;
function check(label, condition, detail = '') {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}${!condition && detail ? ` — ${detail}` : ''}`);
  if (!condition) failures += 1;
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (predicate()) return true;
    await delay(50);
  }
  return false;
}
async function waitStatus(id, statuses, ms = 25000) {
  await waitFor(() => statuses.includes(store.getMission(id)?.status), ms);
  return store.getMission(id);
}

/* 1. Tools & safety ----------------------------------------------------- */
const project = store.createProject({
  name: 'Conductor Lab',
  path: path.resolve('data/conductor-workspace'),
});
const root = project.path;
fs.writeFileSync(path.join(root, 'seed.txt'), 'before-bytes\n');
const scratch = {
  projectPath: root,
  checkpoints: [],
  snapshotPaths: [],
  changedFiles: [],
};

toolrun.writeMissionFile(scratch, 'seed.txt', 'after-bytes\n');
check('writeMissionFile writes real bytes', fs.readFileSync(path.join(root, 'seed.txt'), 'utf8') === 'after-bytes\n');
toolrun.rollbackMission(scratch, { path: 'seed.txt' });
check(
  'rollback restores the exact previous bytes',
  fs.readFileSync(path.join(root, 'seed.txt'), 'utf8') === 'before-bytes\n'
);

let escape = '';
try {
  toolrun.writeMissionFile(scratch, '../escape.txt', 'nope');
} catch (error) {
  escape = error.message;
}
check('path traversal is refused', /not allowed|escapes/i.test(escape), escape);

fs.writeFileSync(path.join(root, 'ambiguous.txt'), 'same same\n');
let ambiguous = '';
try {
  toolrun.editMissionFile(scratch, 'ambiguous.txt', 'same', 'changed');
} catch (error) {
  ambiguous = error.message;
}
check('edit_file refuses an ambiguous match', /appears 2 times/.test(ambiguous), ambiguous);
check(
  'ambiguous edit left the file untouched',
  fs.readFileSync(path.join(root, 'ambiguous.txt'), 'utf8') === 'same same\n'
);

let blocked = '';
try {
  await toolrun.runProjectCommand(root, 'rm -rf .', { fullComputer: false });
} catch (error) {
  blocked = error.message;
}
check('blocked command is refused', /not on the command allowlist/.test(blocked), blocked);

const allowed = await toolrun.runProjectCommand(root, 'node -e "console.log(41 + 1)"', {
  fullComputer: false,
});
check('allowed command runs without a shell', allowed.code === 0 && /42/.test(allowed.stdout), allowed.stderr);

/* 2. Lead loop: work, delegate, review, enforced finish ----------------- */
store.updateSettings({
  mode: 'auto',
  providers: { openai: { apiKey: 'test-key' } },
  execution: { maxAttempts: 2, maxAgentQuestions: 0, concurrency: 2, conductor: { maxActions: 30 } },
  planner: { includeGate: false },
});

const WORKER_HEAD = [
  '# API review',
  '',
  '## Decision',
  '',
  'The export is correct and the next increment should add a focused test. '.repeat(45),
  '',
  '## Handoff',
  '',
  'No blocking issues were found in this increment.',
  '',
].join('\n');
const WORKER_TEXT = `${WORKER_HEAD}~~~file:src/app.test.js\nconst ok = true;\n~~~\n`;
// file block fence must be backticks, not tildes
const WORKER_OUTPUT = WORKER_TEXT.replaceAll('~~~', '```');

const workerPrompts = [];
let workerCalls = 0;
let workerHang = 0;
let leadPrompts = [];

function leadAction(user) {
  const has = (pattern) => pattern.test(user);
  const board = (user.split('# TEAM BOARD')[1] || '').split('\n# ')[0];
  if (!has(/list_files/)) return { action: 'list_files', args: {} };
  if (!has(/Wrote src\/app\.js/)) {
    return {
      action: 'write_file',
      args: { path: 'src/app.js', content: 'export const answer = 41;\n' },
    };
  }
  if (!has(/T1 ·/)) {
    return {
      action: 'delegate',
      args: {
        agentSlug: 'backend-architect',
        title: 'API review',
        brief: 'Review the exported answer and name the next increment.',
      },
    };
  }
  if (!has(/→ Guidance queued for T1/) && /T1 ·[^\n]*· running/.test(board)) {
    return {
      action: 'steer_task',
      args: { taskId: 'T1', message: 'prefer the existing helper instead of a new one' },
    };
  }
  if (!has(/→ Reviewed T1/)) {
    if (/T1 ·[^\n]*· completed/.test(board)) {
      if (!has(/Cannot finish yet/)) {
        return { action: 'finish', args: { summary: 'too early' } };
      }
      return { action: 'review_artifact', args: { taskId: 'T1' } };
    }
    return { action: 'check_tasks', args: {} };
  }
  if (!has(/→ src\/app\.js \(/)) {
    return { action: 'read_file', args: { path: 'src/app.js' } };
  }
  return { action: 'finish', args: { summary: 'Shipped the module and reviewed the specialist.' } };
}

model.setModelRunner(async ({ tier, system, user }) => {
  const isWorker = /one specialist/.test(system || '');
  if (!isWorker) {
    leadPrompts.push(user);
    const action = leadAction(user);
    return {
      text: `\`\`\`action\n${JSON.stringify(action)}\n\`\`\``,
      usage: { input: 12, output: 6 },
    };
  }
  workerPrompts.push(user);
  workerCalls += 1;
  if (workerHang) await delay(workerHang);
  const text = workerCalls === 1 ? '# Draft\n\nToo short to pass.' : WORKER_OUTPUT;
  return { text, usage: { input: 12, output: 30 } };
});

const conversation = store.createChat({ projectId: project.id, title: 'Lead lab' });
const mission = conductor.startMission({
  chatId: conversation.id,
  goal: 'Build a small app module and have the API contract reviewed.',
  brief:
    'Build a small app module that exports the answer, then have a backend architect review the API contract and name the next increment.',
  projectId: project.id,
  title: 'Lead works beside the team',
});
check('mission starts with a Lead', mission.status !== 'failed' && mission.status !== 'completed');
check('mission is live (not simulated)', mission.simulation === false);

const done = await waitStatus(mission.id, ['completed', 'failed', 'needs_input'], 40000);
check('mission completes', done?.status === 'completed', `${done?.status} ${done?.error || ''}`);
if (done?.status !== 'completed') {
  console.log(
    'DEBUG',
    JSON.stringify(
      {
        error: done?.error,
        questions: done?.questions,
        task: done?.tasks?.[0]
          ? {
              status: done.tasks[0].status,
              error: done.tasks[0].error,
              checks: (done.tasks[0].verification?.checks || []).filter((entry) => entry.status !== 'pass'),
            }
          : null,
        journal: (done?.journal || []).slice(-8).map((entry) => entry.observation.slice(0, 240)),
      },
      null,
      2
    )
  );
}
check('Lead wrote a file itself', (done?.changedFiles || []).some((file) => file.path === 'src/app.js'));
check('Lead delegated a specialist', done?.tasks?.some((task) => task.agentSlug === 'backend-architect'));
check('specialist task completed', done?.tasks?.[0]?.status === 'completed', done?.tasks?.[0]?.status);
check('specialist artifact is on the blackboard', (done?.artifacts || []).length > 0);
check('Lead reviewed the specialist', (done?.reviewedTasks || []).includes('T1'));
check(
  'finish was rejected before review',
  (done?.journal || []).some((entry) => /Cannot finish yet/.test(entry.observation))
);
check('task writes were applied through the tool layer', done?.tasks?.[0]?.files?.includes('src/app.test.js'));
check('elapsed time is reported', (done?.elapsedMs || 0) > 0);
check('changed files include both lead and specialist work', (done?.changedFiles || []).length >= 2);

/* 3. Steering reaches the worker ---------------------------------------- */
workerCalls = 0;
workerPrompts.length = 0;
workerHang = 250;
const steered = conductor.startMission({
  chatId: conversation.id,
  goal: 'Build a small app module and steer the reviewer.',
  brief:
    'Build a small app module that exports the answer, then have a backend architect review the API contract and name the next increment.',
  projectId: project.id,
  title: 'Steering mission',
});
const steeredDone = await waitStatus(steered.id, ['completed', 'failed', 'needs_input'], 40000);
check('steered mission completes', steeredDone?.status === 'completed', steeredDone?.status);
if (steeredDone?.status !== 'completed') {
  console.log(
    'STEER DEBUG',
    JSON.stringify(
      {
        questions: steeredDone?.questions,
        actions: steeredDone?.actions,
        task: steeredDone?.tasks?.[0]
          ? {
              status: steeredDone.tasks[0].status,
              error: steeredDone.tasks[0].error,
              tries: steeredDone.tasks[0].attempts,
              checks: (steeredDone.tasks[0].verification?.checks || []).filter((entry) => entry.status !== 'pass'),
            }
          : null,
        journal: (steeredDone?.journal || []).slice(-10).map((entry) => entry.observation.slice(0, 200)),
      },
      null,
      2
    )
  );
}
check(
  'steer_task queued guidance on the task',
  (steeredDone?.tasks?.[0]?.guidanceApplied || []).some((entry) => /existing helper/.test(entry)),
  JSON.stringify(steeredDone?.tasks?.[0]?.guidanceApplied || [])
);
check(
  'worker prompt contained the steering message',
  workerPrompts.some((prompt) => /existing helper/.test(prompt)),
  `${workerPrompts.length} worker prompt(s)`
);
workerHang = 0;

/* 4. Pause / resume keeps the clock, retry restarts --------------------- */
workerCalls = 0;
fs.rmSync(path.join(root, 'src/app.js'), { force: true });
const timed = conductor.startMission({
  chatId: conversation.id,
  goal: 'Build a small app module a second time.',
  brief:
    'Build a small app module that exports the answer, then have a backend architect review the API contract and name the next increment.',
  projectId: project.id,
  title: 'Paused mission',
});
await delay(40);
let pausedMission = null;
try {
  conductor.pauseMission(timed.id);
  pausedMission = await waitStatus(timed.id, ['paused'], 15000);
} catch (error) {
  pausedMission = store.getMission(timed.id);
}
check('mission pauses', pausedMission?.status === 'paused', pausedMission?.status);
const pausedElapsed = pausedMission?.elapsedMs || 0;
check('paused mission reports elapsed work', pausedElapsed > 0, String(pausedElapsed));
await delay(400);
const resumed = conductor.resumeMission(timed.id);
check('resume requeues the mission', ['queued', 'running'].includes(resumed.status), resumed.status);
const timedDone = await waitStatus(timed.id, ['completed', 'failed', 'needs_input'], 40000);
check('mission completes after resume', timedDone?.status === 'completed', timedDone?.status);
check(
  'elapsed time is not reset by resume',
  (timedDone?.elapsedMs || 0) >= pausedElapsed,
  `${timedDone?.elapsedMs}ms vs ${pausedElapsed}ms`
);

/* 5. Rollback restores bytes and resets the task ------------------------ */
const beforeRollback = fs.existsSync(path.join(root, 'src/app.js'))
  ? fs.readFileSync(path.join(root, 'src/app.js'), 'utf8')
  : '';
const rolled = conductor.rollbackMissionFiles(timedDone.id, { path: 'src/app.js' });
check('rollback returns the mission paused', rolled.mission.status === 'paused', rolled.mission.status);
check('rollback removed the lead-created file', !fs.existsSync(path.join(root, 'src/app.js')));
check('rollback deleted the mission change record', !(rolled.mission.changedFiles || []).some((file) => file.path === 'src/app.js'));
const retried = conductor.retryMission(timedDone.id);
check('retry requeues the mission', ['queued', 'running'].includes(retried.status), retried.status);
const retriedDone = await waitStatus(timedDone.id, ['completed', 'failed', 'needs_input'], 40000);
check('mission completes after retry', retriedDone?.status === 'completed', retriedDone?.status);
console.log('rollback saw:', beforeRollback.trim().slice(0, 40) || '(file absent before the rollback target)');

/* 6. Chat routes build messages into missions --------------------------- */
workerCalls = 0;
workerHang = 0;
const chatWithEngineerOff = await chat.sendChatMessage(conversation.id, {
  content: 'Build a small app module for the conductor chat test.',
  mode: 'build',
  promptEngineer: false,
});
const missionMessage = [...chatWithEngineerOff.messages].reverse().find((message) => message.missionId);
check('chat creates a mission instead of a run', Boolean(missionMessage?.missionId) && !missionMessage?.runId);
const chatMission = await waitStatus(missionMessage.missionId, ['completed', 'failed', 'needs_input'], 40000);
check('chat mission completes', chatMission?.status === 'completed', chatMission?.status);

console.log(`\n${failures === 0 ? 'ALL CONDUCTOR CHECKS PASSED' : `${failures} CONDUCTOR CHECK(S) FAILED`}`);
process.exit(failures ? 1 : 0);
