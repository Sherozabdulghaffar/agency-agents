// Hardening checks for the Lead loop: the failure modes that made every real
// mission die at the action budget. Each case is a scripted model, so the whole
// loop runs without network access.
import path from 'node:path';
import fs from 'node:fs';

process.env.AGENCY_DATA_DIR = path.resolve('data/hardening-state');
fs.rmSync('data/hardening-state', { recursive: true, force: true });
fs.rmSync('data/hardening-workspace', { recursive: true, force: true });
fs.mkdirSync('data/hardening-workspace', { recursive: true });
process.env.SIM_DELAY_MS = '0';

const store = await import('../server/store.js');
const conductor = await import('../server/conductor.js');
const model = await import('../server/model.js');
const chat = await import('../server/chat.js');

let failures = 0;
function check(label, condition, detail = '') {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}${!condition && detail ? ` — ${detail}` : ''}`);
  if (!condition) failures += 1;
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitStatus(id, statuses, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const mission = store.getMission(id);
    if (mission && statuses.includes(mission.status)) return mission;
    await delay(30);
  }
  return store.getMission(id);
}

const project = store.createProject({
  name: 'Hardening Lab',
  path: path.resolve('data/hardening-workspace'),
});
fs.writeFileSync(path.join(project.path, 'seed.txt'), 'seed\n');
store.updateSettings({
  mode: 'auto',
  providers: { openai: { apiKey: 'test-key' } },
  execution: {
    maxAttempts: 1,
    maxAgentQuestions: 0,
    concurrency: 2,
    conductor: { maxActions: 30, maxTokens: 120000, wallClockMs: 600000 },
  },
  planner: { includeGate: false },
});
const conversation = store.createChat({ projectId: project.id, title: 'Hardening' });

const action = (name, args = {}) => ({ text: `\`\`\`action\n${JSON.stringify({ action: name, args })}\n\`\`\`` });
const tool = (name, args = {}) => ({ text: '', toolCalls: [{ id: `call-${name}`, name, args }] });

function startLead(title, brief = 'Write two small files and verify them.', runner) {
  model.setModelRunner(runner);
  return conductor.startMission({
    chatId: conversation.id,
    goal: brief,
    brief,
    projectId: project.id,
    title,
  });
}

/* 1. Repeated no-op reads are blocked and the Lead is pushed forward ------ */
{
  const calls = [];
  const mission = startLead('Repeat guard', 'Write two files and verify them.', async ({ system }) => {
    if (/one specialist/.test(system)) return { text: '# x\n\nshort.' };
    calls.push(1);
    if (calls.length === 1) return action('list_files');
    if (calls.length === 2) return action('list_files');
    if (calls.length === 3) return action('list_files');
    if (calls.length === 4) {
      return tool('write_files', {
        files: [
          { path: 'src/one.js', content: 'export const one = 1;\n' },
          { path: 'src/two.js', content: 'export const two = 2;\n' },
        ],
      });
    }
    if (calls.length === 5) return action('read_file', { path: 'src/one.js' });
    return tool('finish', { summary: 'Two modules written and read back.' });
  });
  const done = await waitStatus(mission.id, ['completed', 'failed', 'needs_input']);
  check('repeat guard: mission completes', done?.status === 'completed', `${done?.status} ${done?.error || ''}`);
  check(
    'repeat guard: a repeated list_files was blocked',
    (done?.journal || []).some((entry) => /Blocked a repeated list_files/.test(entry.observation || ''))
  );
  check('repeat guard: did not burn the budget', (done?.actions || 99) <= 9, String(done?.actions));
  check(
    'write_files: both files exist on disk',
    fs.existsSync(path.join(project.path, 'src/one.js')) && fs.existsSync(path.join(project.path, 'src/two.js'))
  );
  check('native tool calls were executed', (done?.directContributions || 0) >= 2, String(done?.directContributions));
}

/* 2. A truncated reply is a repair, not a mission failure ----------------- */
{
  let call = 0;
  const mission = startLead('Truncation', 'Write one file and verify it.', async ({ system }) => {
    if (/one specialist/.test(system)) return { text: '# x\n\nshort.' };
    call += 1;
    if (call === 1) return action('read_file', { path: 'seed.txt' });
    if (call === 2) {
      return {
        text: '{"action":"write_file","args":{"path":"src/cut.js","content":"export const cut =',
        finishReason: 'length',
      };
    }
    if (call === 3) return tool('write_file', { path: 'src/cut.js', content: 'export const cut = true;\n' });
    if (call === 4) return action('read_file', { path: 'src/cut.js' });
    return tool('finish', { summary: 'Recovered from a truncated reply.' });
  });
  const done = await waitStatus(mission.id, ['completed', 'failed', 'needs_input']);
  check('truncation: mission completes', done?.status === 'completed', `${done?.status} ${done?.error || ''}`);
  check(
    'truncation: the cut-off reply was logged as a repair',
    (done?.journal || []).some((entry) => /cut off/.test(entry.observation || ''))
  );
  check(
    'truncation: no operator question was raised',
    (done?.questions || []).length === 0,
    JSON.stringify(done?.questions)
  );
}

/* 3. Reviewing a failed specialist returns the defect, not an error ------ */
{
  const mission = startLead(
    'Failed review',
    'Delegate a review and handle a failed task.',
    async ({ system, user }) => {
      if (/one specialist/.test(system)) return { text: 'too short to pass.' };
      const board = (user.split('# TEAM BOARD')[1] || '').split('\n# ')[0];
      if (!user.includes('list_files')) return action('list_files');
      if (!/Wrote docs\/agency/.test(user)) {
        return action('write_file', {
          path: 'docs/agency/lead-brief.md',
          content: '# Lead brief\n\nReview the exported answer.\n',
        });
      }
      if (!/T1 ·/.test(board)) {
        return action('delegate', {
          agentSlug: 'backend-architect',
          title: 'Review the module',
          brief: 'Review the exported answer.',
        });
      }
      if (/→ Reviewed T1/.test(user)) {
        if (!/docs\/agency\/lead-brief\.md \(/.test(user)) {
          return action('read_file', { path: 'docs/agency/lead-brief.md' });
        }
        if (!/Cannot finish yet/.test(user)) return action('finish', { summary: 'waiving' });
        return action('finish', { summary: 'Closed with the failed task waived.', waive: ['T1'] });
      }
      if (/T1 ·[^\n]*· failed/.test(board)) return action('review_artifact', { taskId: 'T1' });
      return action('check_tasks');
    }
  );
  const done = await waitStatus(mission.id, ['completed', 'failed', 'needs_input']);
  check('failed review: mission completes', done?.status === 'completed', `${done?.status} ${done?.error || ''}`);
  check(
    'failed review: the artifact was readable and reviewed',
    (done?.reviewedTasks || []).includes('T1'),
    JSON.stringify(done?.reviewedTasks)
  );
  check(
    'failed review: the Lead was shown the failing checks, not an exception',
    (done?.journal || []).some(
      (entry) => /Reviewed T1/.test(entry.observation || '') && /Failing checks|Verification/.test(entry.observation || '')
    )
  );
  check('failed review: the task was waived to close', (done?.waivedTasks || []).includes('T1'));
}

/* 4. Exhausting the budget wraps up honestly, never strands the operator -- */
store.updateSettings({ execution: { conductor: { maxActions: 6 } } });
{
  let call = 0;
  const mission = startLead('Budget wrap-up', 'Explore forever.', async ({ system }) => {
    if (/one specialist/.test(system)) return { text: '# x\n\nshort.' };
    call += 1;
    return action('read_file', { path: `missing-${call}.txt` });
  });
  const done = await waitStatus(mission.id, ['completed', 'failed', 'needs_input']);
  check('wrap-up: mission ends completed', done?.status === 'completed', `${done?.status}`);
  check('wrap-up: marked partial', done?.partial === true, String(done?.partial));
  check('wrap-up: names the budget it stopped at', Boolean(done?.budgetStop), String(done?.budgetStop));
  check('wrap-up: lists what is still open', (done?.unmet || []).length > 0, JSON.stringify(done?.unmet));
  check('wrap-up: never asks a question', (done?.questions || []).length === 0);
  const summary = (done?.summary || '').toLowerCase();
  check('wrap-up: the summary is honest about the outcome', /stopped|still open/.test(summary), summary.slice(0, 120));
}
store.updateSettings({ execution: { conductor: { maxActions: 30 } } });

/* 5. Dispatch switch: the classic Deploy-team pipeline ------------------- */
{
  model.setModelRunner(async ({ system }) => {
    if (/one specialist/.test(system)) return { text: '# Team\n\nDelivered.' };
    return action('list_files');
  });
  const before = store.getChat(conversation.id).messages.length;
  const after = await chat.sendChatMessage(conversation.id, {
    content: 'Deploy the classic team on this small module please.',
    mode: 'build',
    promptEngineer: false,
    dispatch: 'team',
  });
  const fresh = after.messages.slice(before);
  const runMessage = fresh.find((message) => message.runId);
  check('team dispatch: a run was created', Boolean(runMessage?.runId), JSON.stringify(fresh.map((m) => m.runId)));
  check('team dispatch: no Lead mission was started', !fresh.some((message) => message.missionId));
  check('team dispatch: the chat remembers the engine', after.dispatch === 'team', after.dispatch);
  check('team dispatch: message is tagged', runMessage?.dispatch === 'team');

  const back = await chat.sendChatMessage(conversation.id, {
    content: 'Now let the Lead handle it end to end.',
    mode: 'build',
    promptEngineer: false,
    dispatch: 'lead',
  });
  check('team dispatch: switching back to the Lead works', back.dispatch === 'lead', back.dispatch);
  const leadMessage = [...back.messages].reverse().find((message) => message.missionId);
  check('team dispatch: the Lead path still produces a mission', Boolean(leadMessage?.missionId));
}

console.log(`\n${failures === 0 ? 'ALL HARDENING CHECKS PASSED' : `${failures} HARDENING CHECK(S) FAILED`}`);
process.exit(failures ? 1 : 0);
