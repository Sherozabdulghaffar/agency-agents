import path from 'node:path';
import fs from 'node:fs';

process.env.AGENCY_DATA_DIR = path.resolve('data/clarify-state');
fs.rmSync('data/clarify-state', { recursive: true, force: true });
fs.rmSync('data/clarify-workspace', { recursive: true, force: true });
fs.mkdirSync('data/clarify-workspace', { recursive: true });
process.env.SIM_DELAY_MS = '0';

const store = await import('../server/store.js');
const engine = await import('../server/engine.js');
const chat = await import('../server/chat.js');
const { parseAgentQuestion } = await import('../server/clarify.js');
const { analyseMission } = await import('../server/mission.js');

let failures = 0;
function check(label, condition, detail = '') {
  if (condition) {
    console.log(`PASS  ${label}`);
  } else {
    failures += 1;
    console.log(`FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

const wait = async (id, ms = 120000) => {
  let current = store.getRun(id);
  const end = Date.now() + ms;
  while (
    current &&
    !['completed', 'failed', 'cancelled', 'needs_attention'].includes(current.status) &&
    Date.now() < end
  ) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    current = store.getRun(id);
  }
  return current;
};

/* 1. Parser ------------------------------------------------------------- */
check(
  'parses a specialist question',
  parseAgentQuestion('Draft...\nASK_USER: Which legal entity name should the footer use?') ===
    'Which legal entity name should the footer use?'
);
check('rejects a stub question', parseAgentQuestion('ASK_USER: ok') === null);
check('ignores ordinary output', parseAgentQuestion('## Decision\nShip the page.') === null);

/* 2. Preflight gate ----------------------------------------------------- */
store.updateSettings({
  mode: 'simulation',
  planner: { requirePromptApproval: false },
  execution: { clarify: true, maxQuestions: 3, maxAgentQuestions: 1, concurrency: 4 },
});

const project = store.createProject({ name: 'Beanline', path: path.resolve('data/clarify-workspace') });
const vague = await engine.startRun({
  mission: 'Build a landing page for a coffee subscription called Beanline.',
  projectId: project.id,
  title: 'Beanline clarify',
});
console.log(
  'questions asked:',
  vague.questions.map((question) => `${question.id}: ${question.question}`).join(' | ')
);
check('vague brief pauses before dispatch', vague.status === 'needs_input', vague.status);
check('asks between 1 and 3 questions', vague.questions.length >= 1 && vague.questions.length <= 3, String(vague.questions.length));
check('no step ran while paused', vague.steps.every((step) => step.status === 'pending'));

const ANSWER_TEXT = {
  audience: 'home brewers who already own a grinder, UK and EU',
  success: '300 newsletter signups in 30 days',
  deadline: 'one week',
  budget: 'none — earned channels only',
  stack: 'no constraint, pick the simplest static page',
};
const submitted = vague.questions.map((question) => ({
  questionId: question.id,
  answer: ANSWER_TEXT[question.id] || 'not applicable',
}));
const modelBeforeAnswer = structuredClone(vague.missionModel);
const answered = await engine.answerRun(vague.id, submitted);

/* Requirement IDs must survive the pause --------------------------------- */
const idBeforeAnswer = new Map(
  (modelBeforeAnswer.requirements || []).map((req) => [req.text.toLowerCase(), req.id])
);
const keptAfterAnswer = (answered.missionModel.requirements || []).filter((req) =>
  idBeforeAnswer.has(req.text.toLowerCase())
);
check(
  'requirement IDs survive an operator answer',
  keptAfterAnswer.length > 0 &&
    keptAfterAnswer.every((req) => idBeforeAnswer.get(req.text.toLowerCase()) === req.id),
  `${keptAfterAnswer.length} requirement(s) kept`
);
const answeredIds = (answered.missionModel.requirements || []).map((req) => req.id);
check(
  'requirement IDs stay unique after re-derivation',
  new Set(answeredIds).size === answeredIds.length,
  answeredIds.join(', ')
);

// A fact inserted at the front of the scope must not renumber the rest.
const scopeBase = analyseMission(
  'Build a landing page for Beanline coffee. Core scope: signup form, pricing page, and a blog.'
);
const scopePlus = analyseMission(
  'Build a landing page for Beanline coffee. Core scope: a referral dashboard, signup form, pricing page, and a blog.',
  { previousRequirements: scopeBase.requirements }
);
const baseIdsByText = new Map(scopeBase.requirements.map((req) => [req.text.toLowerCase(), req.id]));
const sharedRequirements = scopePlus.requirements.filter((req) =>
  baseIdsByText.has(req.text.toLowerCase())
);
check(
  'a new requirement does not renumber existing IDs',
  sharedRequirements.length >= 2 &&
    sharedRequirements.every((req) => baseIdsByText.get(req.text.toLowerCase()) === req.id),
  sharedRequirements.map((req) => `${req.id}:${req.text}`).join(' | ')
);
check(
  'a new requirement gets a fresh ID instead of reusing one',
  new Set(scopePlus.requirements.map((req) => req.id)).size === scopePlus.requirements.length
);
check(
  'every asked question was stored',
  answered.answers.length === submitted.length && answered.answers.length > 0,
  `${answered.answers.length}/${submitted.length}`
);
const finished = await wait(vague.id);
check('run completes after answers', finished.status === 'completed', finished.status);
check('mission now carries confirmed facts', /Confirmed facts from the operator/.test(finished.mission));
check(
  'answered facts reach the mission model',
  /home brewers/i.test(finished.missionModel.audience) && finished.missionModel.metrics.length > 0,
  `audience=${finished.missionModel.audience} metrics=${finished.missionModel.metrics.length}`
);
check(
  'answers reached the deliverables',
  finished.artifacts.some((artifact) => /home brewers/i.test(artifact.content)),
  'no artifact mentions the answered audience'
);
check('answered facts became requirements', finished.missionModel.requirements.length >= 3, String(finished.missionModel.requirements.length));
check('gate certifies the answered brief', finished.steps.filter((s) => s.gate).pop()?.verdict === 'GO');
const finalRequirementIds = new Set(finished.missionModel.requirements.map((req) => req.id));
check(
  'no step claims a requirement that no longer exists',
  finished.steps.every((step) => (step.claimed || []).every((id) => finalRequirementIds.has(id))),
  finished.steps.map((step) => `${step.agentSlug}:${(step.claimed || []).join('/')}`).join(' ')
);

/* 3. Mid-run escalation resumes a paused specialist --------------------- */
const paused = await engine.startRun({
  mission: 'Build a pricing page for a coffee subscription called Beanline.',
  projectId: project.id,
  title: 'Beanline agent question',
});
check('second run also pauses for facts', paused.status === 'needs_input', paused.status);
const targetStep = paused.steps.find((step) => !step.gate);
paused.stage = 'agent';
paused.pendingQuestion = { stepId: targetStep.id, agentName: targetStep.agentName, question: 'Which brand name should the page use?' };
paused.questions = [
  { id: 'agent-1', field: 'agent', question: 'Which brand name should the page use?', why: 'test', placeholder: '' },
];
targetStep.status = 'awaiting_input';
targetStep.output = 'partial guess that must be replaced';
store.upsertRun(paused);

const resumed = await engine.answerRun(paused.id, [{ questionId: 'agent-1', answer: 'Beanline Coffee Roasters' }]);
check('agent question clears after answering', resumed.questions.length === 0 && resumed.pendingQuestion === null);
const resumedDone = await wait(paused.id);
const resumedStep = resumedDone.steps.find((step) => step.id === targetStep.id);
check('paused specialist re-ran', resumedStep?.status === 'completed', resumedStep?.status);
check('run completes after an agent question', resumedDone.status === 'completed', resumedDone.status);

/* 4. Chat: Prompt Engineer on / off ------------------------------------ */
store.updateSettings({ planner: { requirePromptApproval: true }, execution: { clarify: true } });
const conversation = store.createChat({ projectId: project.id });

const withEngineer = await chat.sendChatMessage(conversation.id, {
  content: 'Build a landing page for Beanline coffee subscription.',
  mode: 'build',
});
check(
  'prompt engineer on produces a pending brief',
  withEngineer.messages.some((message) => message.proposal?.status === 'pending')
);
check('nothing dispatched while the brief waits', !withEngineer.messages.some((message) => message.runId));

const proposalsBefore = withEngineer.messages.filter((message) => message.proposal).length;
const withoutEngineer = await chat.sendChatMessage(conversation.id, {
  content: 'Build a pricing page for a coffee subscription called Beanline.',
  mode: 'build',
  promptEngineer: false,
});
check(
  'prompt engineer off adds no brief',
  withoutEngineer.messages.filter((message) => message.proposal).length === proposalsBefore,
  `${withoutEngineer.messages.filter((message) => message.proposal).length} proposals`
);
check(
  'prompt engineer off dispatches immediately',
  withoutEngineer.messages.some((message) => message.missionId && message.promptSkipped)
);

const askedMissionId = withoutEngineer.messages.find((message) => message.missionId)?.missionId;
const askedMission = store.getMission(askedMissionId);
check(
  'dispatched mission is handed to the Lead',
  Boolean(askedMission) && Array.isArray(askedMission.journal),
  askedMission?.status
);

/* 5. Manual pause / resume keeps elapsed time -------------------------- */
store.updateSettings({
  mode: 'simulation',
  planner: { requirePromptApproval: false },
  execution: { clarify: false, maxAgentQuestions: 0, concurrency: 1 },
});
process.env.SIM_DELAY_MS = '40';

const waitForStatus = async (id, wanted, ms = 120000) => {
  const end = Date.now() + ms;
  let current = store.getRun(id);
  while (current && !wanted.includes(current.status) && Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    current = store.getRun(id);
  }
  return current;
};

const timed = await engine.startRun({
  mission:
    'Audit the Beanline checkout flow and write a remediation plan with owners, metrics, rollback steps and a four week timeline.',
  projectId: project.id,
  title: 'Beanline pause clock',
  includeGate: true,
});
check('clock run dispatches immediately', ['queued', 'running'].includes(timed.status), timed.status);
const runStarted = await waitForStatus(timed.id, ['running']);
check('clock run is running before the pause', runStarted?.status === 'running', runStarted?.status);
await new Promise((resolve) => setTimeout(resolve, 400));

let pausedRun = null;
try {
  engine.pauseRun(timed.id);
  pausedRun = await waitForStatus(timed.id, ['paused']);
} catch (error) {
  pausedRun = store.getRun(timed.id);
  console.log('pause attempt:', error.message);
}
check('manual pause stops the run', pausedRun?.status === 'paused', pausedRun?.status);
const pausedElapsed = pausedRun?.stats?.durationMs || 0;
check('paused run reports elapsed work', pausedElapsed > 0, String(pausedElapsed));

await new Promise((resolve) => setTimeout(resolve, 700));
const resumedRun = engine.resumeRun(timed.id);
check('resume requeues the run', ['queued', 'running'].includes(resumedRun.status), resumedRun.status);
const timedDone = await wait(timed.id);
check('run completes after resume', timedDone.status === 'completed', timedDone.status);
check(
  'elapsed time is not reset by resume',
  timedDone.stats.durationMs >= pausedElapsed + 600,
  `${timedDone.stats.durationMs}ms after resume vs ${pausedElapsed}ms at pause`
);
check(
  'elapsed time covers the whole run',
  timedDone.stats.durationMs > 0 && timedDone.stats.durationMs >= timedDone.steps.length * 10
);
process.env.SIM_DELAY_MS = '0';

/* 6. Rollback re-runs from a checkpoint --------------------------------- */
const rollbackTarget = timedDone.steps.find((step) => !step.gate && step.index > 0) ||
  timedDone.steps.find((step) => !step.gate);
const artifactsBeforeRollback = timedDone.artifacts.length;
const rolled = engine.rollbackRun(timedDone.id, rollbackTarget.id);
check('rollback requeues the run', ['queued', 'running'].includes(rolled.status), rolled.status);
check(
  'rollback removes downstream artifacts',
  rolled.artifacts.length < artifactsBeforeRollback,
  `${rolled.artifacts.length}/${artifactsBeforeRollback}`
);
check('rollback is recorded', (rolled.rollbacks || []).length === 1);
check(
  'rollback resets the chosen step',
  rolled.steps.find((step) => step.id === rollbackTarget.id)?.status !== 'completed'
);
const rolledDone = await wait(timedDone.id);
check('run completes after rollback', rolledDone.status === 'completed', rolledDone.status);
check(
  'rolled-back step ran again',
  rolledDone.steps.find((step) => step.id === rollbackTarget.id)?.status === 'completed'
);
check(
  'rollback kept the earlier steps intact',
  rolledDone.steps.filter((step) => step.index < rollbackTarget.index).every((step) => step.status === 'completed')
);

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
process.exitCode = failures ? 1 : 0;
