import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.E2E_BASE || 'http://127.0.0.1:4398';
let failures = 0;

function check(label, condition, detail = '') {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}${!condition && detail ? ` — ${detail}` : ''}`);
  if (!condition) failures += 1;
}

async function call(apiPath, options = {}) {
  const response = await fetch(`${BASE}/api${apiPath}`, {
    headers: { 'content-type': 'application/json' },
    ...options,
  });
  const body = await response.json().catch(() => ({}));
  return { status: response.status, body };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitStatus(id, statuses, ms = 90000) {
  const end = Date.now() + ms;
  let mission = (await call(`/missions/${id}`)).body.mission;
  while (mission && !statuses.includes(mission.status) && Date.now() < end) {
    await wait(400);
    mission = (await call(`/missions/${id}`)).body.mission;
  }
  return mission;
}

const health = await call('/health');
check('server answers health', health.status === 200 && health.body.ok === true);
check('health exposes the conductor budget', 'conductor' in (health.body.execution || {}));

await call('/settings', {
  method: 'PUT',
  body: JSON.stringify({
    mode: 'simulation',
    planner: { requirePromptApproval: false, includeGate: false },
    execution: { clarify: false, conductor: { maxActions: 30, concurrency: 2 } },
  }),
});

const project = await call('/projects', {
  method: 'POST',
  body: JSON.stringify({ name: 'E2E Lead', path: 'data/e2e-workspace' }),
});
check('project created', [200, 201].includes(project.status), JSON.stringify(project.body));

const chat = await call('/chats', {
  method: 'POST',
  body: JSON.stringify({ projectId: project.body.project.id }),
});
const chatId = chat.body.chat.id;

/* 1. Chat builds a Lead mission ---------------------------------------- */
const sent = await call(`/chats/${chatId}/messages`, {
  method: 'POST',
  body: JSON.stringify({
    content: 'Build a landing page for a coffee subscription called Beanline.',
    mode: 'build',
    promptEngineer: false,
  }),
});
const message = sent.body.chat.messages.find((entry) => entry.missionId);
check('prompt engineer off dispatches a mission', Boolean(message?.missionId) && !message?.runId);
check('dispatch message is flagged', message?.promptSkipped === true);

const mission = await waitStatus(message.missionId, ['completed', 'failed', 'needs_input']);
check('mission completes over HTTP', mission?.status === 'completed', mission?.status);
check('Lead journal recorded real actions', (mission?.journal || []).some((entry) => entry.kind === 'action'));
check(
  'Lead wrote its own brief file',
  (mission?.changedFiles || []).some((file) => file.path === 'docs/agency/lead-brief.md'),
  JSON.stringify((mission?.changedFiles || []).map((file) => file.path))
);
check('Lead delegated specialists', (mission?.tasks || []).length > 0, String((mission?.tasks || []).length));
check(
  'delegated work completed and was reviewed',
  (mission?.tasks || []).every((task) => task.status === 'completed') &&
    (mission?.reviewedTasks || []).length === (mission?.tasks || []).length,
  `${(mission?.reviewedTasks || []).length}/${(mission?.tasks || []).length}`
);
check('mission reports elapsed time', (mission?.elapsedMs || 0) > 0);
check(
  'brief file exists on disk',
  fs.existsSync(path.resolve('data/e2e-workspace/docs/agency/lead-brief.md'))
);

const list = await call(`/missions?chatId=${chatId}`);
check('missions list by chat', list.status === 200 && (list.body.missions || []).length > 0);

/* 2. Pause / resume / retry / steer / rollback routes ------------------- */
fs.rmSync(path.resolve('data/e2e-workspace/docs/agency/lead-brief.md'), { force: true });
const paused = await call('/missions', {
  method: 'POST',
  body: JSON.stringify({
    chatId,
    goal: 'Build a pricing page for the Beanline coffee subscription.',
    brief: 'Build a pricing page for the Beanline coffee subscription with three tiers and a clear call to action.',
    title: 'Paused mission',
  }),
});
const pauseCall = await call(`/missions/${paused.body.mission.id}/pause`, { method: 'POST' });
check('pause accepted', pauseCall.status === 200, JSON.stringify(pauseCall.body));
const pausedMission = await waitStatus(paused.body.mission.id, ['paused', 'completed'], 20000);
check('mission is paused', pausedMission?.status === 'paused', pausedMission?.status);

const steerBad = await call(`/missions/${paused.body.mission.id}/steer`, {
  method: 'POST',
  body: JSON.stringify({ message: '' }),
});
check('empty steering message rejected', steerBad.status === 400);

const resumed = await call(`/missions/${paused.body.mission.id}/resume`, { method: 'POST' });
check('resume accepted', resumed.status === 200, JSON.stringify(resumed.body));
const resumedDone = await waitStatus(paused.body.mission.id, ['completed', 'failed', 'needs_input']);
check('mission completes after resume', resumedDone?.status === 'completed', resumedDone?.status);
check(
  'elapsed time survived the pause',
  (resumedDone?.elapsedMs || 0) >= (pausedMission?.elapsedMs || 0)
);

check('paused mission produced a checkpoint', (resumedDone?.checkpoints || []).length > 0, String((resumedDone?.checkpoints || []).length));
const rollback = await call(`/missions/${paused.body.mission.id}/rollback`, {
  method: 'POST',
  body: JSON.stringify({ path: 'docs/agency/lead-brief.md' }),
});
check('rollback accepted', rollback.status === 200, JSON.stringify(rollback.body).slice(0, 200));
check('rollback pauses the mission for review', rollback.body.mission?.status === 'paused', rollback.body.mission?.status);
check(
  'rollback removed the brief file',
  !fs.existsSync(path.resolve('data/e2e-workspace/docs/agency/lead-brief.md'))
);

const retried = await call(`/missions/${paused.body.mission.id}/retry`, { method: 'POST' });
check('retry accepted', retried.status === 200, JSON.stringify(retried.body));
const retriedDone = await waitStatus(paused.body.mission.id, ['completed', 'failed', 'needs_input']);
check('mission completes after retry', retriedDone?.status === 'completed', retriedDone?.status);

const steerFinished = await call(`/missions/${paused.body.mission.id}/steer`, {
  method: 'POST',
  body: JSON.stringify({ message: 'One more pass please' }),
});
check('steering a finished mission is allowed as a Lead note', steerFinished.status === 200);

const badAnswer = await call(`/missions/${paused.body.mission.id}/answer`, {
  method: 'POST',
  body: JSON.stringify({ answers: [{ questionId: 'lead-1', answer: 'x' }] }),
});
check('answers rejected when not waiting', badAnswer.status === 400);

/* 3. Prompt Engineer still gates a build ------------------------------- */
await call('/settings', {
  method: 'PUT',
  body: JSON.stringify({ planner: { requirePromptApproval: true } }),
});
const proposalChat = await call('/chats', {
  method: 'POST',
  body: JSON.stringify({ projectId: project.body.project.id }),
});
const withEngineer = await call(`/chats/${proposalChat.body.chat.id}/messages`, {
  method: 'POST',
  body: JSON.stringify({
    content: 'Build a portfolio site for a photographer.',
    mode: 'build',
    promptEngineer: true,
  }),
});
check(
  'prompt engineer on returns a pending brief',
  withEngineer.body.chat.messages.some((entry) => entry.proposal?.status === 'pending')
);

/* 4. The folder picker can open any folder on this computer ------------- */
const browse = await call('/fs/browse');
check(
  'folder browser lists real folders',
  browse.status === 200 && Array.isArray(browse.body.entries) && typeof browse.body.path === 'string',
  JSON.stringify(browse.body).slice(0, 160)
);
check('folder browser offers places', (browse.body.places || []).length > 0);
const missingFolder = await call(
  `/fs/browse?path=${encodeURIComponent(path.join(browse.body.path, 'agency-missing-folder-xyz'))}`
);
check('browsing a missing folder returns 404', missingFolder.status === 404, String(missingFolder.status));

const archived = await call(`/chats/${chatId}`, {
  method: 'PATCH',
  body: JSON.stringify({ archived: true }),
});
check('chat can be archived', archived.body.chat?.archived === true, JSON.stringify(archived.body).slice(0, 160));
const allChats = await call('/chats');
check(
  'archived chat stays saved under its folder',
  (allChats.body.chats || []).some((entry) => entry.id === chatId && entry.archived === true && entry.projectId === project.body.project.id)
);

console.log(`\n${failures === 0 ? 'E2E PASSED' : `${failures} E2E CHECK(S) FAILED`}`);
process.exitCode = failures ? 1 : 0;
