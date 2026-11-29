// A specialist must be able to act through the real tool layer on both paths —
// native tool calling and the text-protocol action fallback — see its own
// output, be refused dangerous commands, and be bounded by timeout and
// truncation. The Lead must answer a specialist's question instead of the
// mission stalling at needs_input.
import path from 'node:path';
import fs from 'node:fs';

process.env.AGENCY_DATA_DIR = path.resolve('data/specialist-tools-state');
fs.rmSync('data/specialist-tools-state', { recursive: true, force: true });
fs.rmSync('data/specialist-tools-workspace', { recursive: true, force: true });
fs.mkdirSync(path.join('data/specialist-tools-workspace', 'src'), { recursive: true });
process.env.SIM_DELAY_MS = '0';

const store = await import('../server/store.js');
const conductor = await import('../server/conductor.js');
const model = await import('../server/model.js');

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

const workspace = path.resolve('data/specialist-tools-workspace');
const project = store.createProject({ name: 'Specialist tools', path: workspace });
fs.writeFileSync(path.join(workspace, 'src/app.js'), 'export const answer = 41;\n');
const chat = store.createChat({ projectId: project.id, title: 'Specialist tools' });

function settings({ timeoutMs = 120000, maxAttempts = 1 } = {}) {
  store.updateSettings({
    mode: 'auto',
    meter: { enabled: false },
    providers: { openai: { apiKey: 'specialist-tools-key' } },
    execution: {
      maxAttempts,
      maxAgentQuestions: 2,
      concurrency: 2,
      maxTokens: 4000,
      // This suite proves the bounded runner, so the sandbox is explicit here.
      conductor: { maxActions: 30, commandTimeoutMs: timeoutMs, fullComputer: false },
    },
    planner: { includeGate: false },
  });
}

const deliverable = (line) =>
  [
    '# Verification report',
    '',
    '## Decision',
    '',
    line,
    '',
    '## Risks',
    '',
    'The checks prove the runtime path, not the business logic.',
    '',
    '## Handoff',
    '',
    'The Lead can read notes/specialist-note.md for the detail.',
    '',
    'This report was produced from the real tool layer. '.repeat(12),
  ].join('\n');

/** The same Lead script for every case: look, delegate, wait, review, finish. */
async function leadStep(step) {
  if (step === 1) return { text: '', toolCalls: [{ id: 'l1', name: 'read_file', args: { path: 'src/app.js' } }] };
  if (step === 2) {
    return {
      text: '',
      toolCalls: [
        {
          id: 'l2',
          name: 'delegate',
          args: {
            agentSlug: 'backend-architect',
            title: 'Verify the module',
            brief:
              'Read src/app.js, run the checks described in the mission, write notes/specialist-note.md, and report exactly what you observed.',
          },
        },
      ],
    };
  }
  if (step === 3) {
    await delay(400);
    return { text: '', toolCalls: [{ id: 'l3', name: 'check_tasks', args: {} }] };
  }
  if (step <= 6) return { text: '', toolCalls: [{ id: `l${step}`, name: 'review_artifact', args: { taskId: 'T1' } }] };
  return { text: '', toolCalls: [{ id: `l${step}`, name: 'finish', args: { summary: 'The specialist verified the module.' } }] };
}

async function runMission({ title, worker, answer = 'Use the plain greeting hello.', timeoutMs = 120000, maxAttempts = 1 }) {
  settings({ timeoutMs, maxAttempts });
  const workerPrompts = [];
  const leadPrompts = [];
  let workerStep = 0;
  let leadCount = 0;
  let resolverCalls = 0;

  model.setModelRunner(async ({ system, user }) => {
    const systemText = String(system || '');
    if (/stopped to ask you a question/.test(systemText)) {
      resolverCalls += 1;
      return { text: answer };
    }
    if (/one specialist/.test(systemText)) {
      workerStep += 1;
      workerPrompts.push(String(user || ''));
      return worker(workerStep);
    }
    leadCount += 1;
    leadPrompts.push(String(user || ''));
    return leadStep(leadCount);
  });

  const mission = conductor.startMission({
    chatId: chat.id,
    goal: title,
    brief: `${title}. Delegate it to a backend specialist, review the result, verify, then finish.`,
    projectId: project.id,
    title,
  });
  const done = await waitStatus(mission.id, ['completed', 'failed', 'needs_input'], 40000);
  return { done, task: done?.tasks?.[0], workerPrompts, leadPrompts, resolverCalls, workerStep };
}

/* 1. The text-protocol fallback: no tool_calls, just an action block. */
{
  const token = 'fallback-ok-77';
  const result = await runMission({
    title: 'Text fallback command',
    worker: (step) => {
      if (step === 1) {
        return {
          text: [
            '```action',
            JSON.stringify({ action: 'run_command', args: { command: `node -e "console.log('${token}')"` } }),
            '```',
          ].join('\n'),
        };
      }
      if (step === 2) {
        return {
          text: '',
          toolCalls: [
            {
              id: 'w2',
              name: 'write_file',
              args: { path: 'notes/specialist-note.md', content: `# Note\n\nThe fallback command printed ${token}.\n` },
            },
          ],
        };
      }
      return { text: deliverable(`The fallback path ran a command and observed ${token}.`) };
    },
  });

  check('fallback: mission completes', result.done?.status === 'completed', `${result.done?.status} ${result.done?.error || ''}`);
  check(
    'fallback: the command ran through the text protocol',
    (result.task?.commands || []).length >= 1 && result.task?.commands?.[0]?.code === 0,
    JSON.stringify(result.task?.commands)
  );
  check(
    'fallback: real stdout was recorded',
    String(result.task?.commands?.[0]?.stdout || '').includes(token),
    String(result.task?.commands?.[0]?.stdout || '').slice(0, 100)
  );
  check(
    'fallback: the specialist saw its own output next turn',
    result.workerPrompts.some((prompt) => prompt.includes(token)),
    `${result.workerPrompts.length} worker prompt(s)`
  );
  check(
    'fallback: the Lead sees the output in check_tasks',
    result.leadPrompts.some((prompt) => /ran:/.test(prompt) && prompt.includes(token)),
    'check_tasks did not include the fallback output'
  );
  check(
    'fallback: the specialist wrote its note',
    fs.existsSync(path.join(workspace, 'notes/specialist-note.md'))
  );
}

/* 2. Refusal, truncation and timeout bounds in one specialist task. */
{
  const result = await runMission({
    title: 'Bounded command runner',
    timeoutMs: 400,
    worker: (step) => {
      if (step === 1) {
        return { text: '', toolCalls: [{ id: 'b1', name: 'run_command', args: { command: 'rm -rf /' } }] };
      }
      if (step === 2) {
        return {
          text: '',
          toolCalls: [
            { id: 'b2', name: 'run_command', args: { command: 'node -e "console.log(Array(6001).join(\'x\'))"' } },
          ],
        };
      }
      if (step === 3) {
        return {
          text: '',
          toolCalls: [{ id: 'b3', name: 'run_command', args: { command: 'node -e "setTimeout(function(){},4000)"' } }],
        };
      }
      if (step === 4) {
        return {
          text: '',
          toolCalls: [
            {
              id: 'b4',
              name: 'write_file',
              args: { path: 'notes/specialist-note.md', content: '# Bounds\n\nThe runner refused, truncated and timed out.\n' },
            },
          ],
        };
      }
      return { text: deliverable('The specialist exercised the refusal, truncation and timeout bounds.') };
    },
  });

  const commands = result.task?.commands || [];
  check(
    'bounds: a dangerous command is refused for the specialist',
    commands.length === 0 || commands.every((entry) => !/rm -rf/.test(entry.command)),
    JSON.stringify(commands.map((entry) => entry.command))
  );
  check(
    'bounds: the refusal is explained in the specialist context',
    result.workerPrompts.some((prompt) => /allowlist/i.test(prompt)),
    `${result.workerPrompts.length} worker prompt(s)`
  );
  check(
    'bounds: oversized output is truncated',
    commands.some((entry) => /x{100}/.test(entry.stdout) && entry.stdout.length <= 1600),
    JSON.stringify(commands.map((entry) => (entry.stdout || '').length))
  );
  check(
    'bounds: a slow command times out',
    commands.some((entry) => entry.timedOut === true),
    JSON.stringify(commands.map((entry) => entry.timedOut))
  );
  check('bounds: the mission still completes', result.done?.status === 'completed', `${result.done?.status} ${result.done?.error || ''}`);
}

/* 3. A specialist question is answered by the Lead, not escalated to a stall. */
{
  const result = await runMission({
    title: 'Lead answers its specialist',
    maxAttempts: 2,
    worker: (step) => {
      if (step === 1) return { text: 'ASK_USER: Which greeting should the note use?' };
      if (step === 2) {
        return {
          text: '',
          toolCalls: [
            {
              id: 'q2',
              name: 'write_file',
              args: { path: 'notes/specialist-note.md', content: '# Note\n\nGreeting: hello.\n' },
            },
          ],
        };
      }
      return { text: deliverable('The question was answered by the Lead and carried out.') };
    },
  });

  check(
    'question: the mission does not stall at needs_input',
    result.done?.status === 'completed',
    `${result.done?.status} ${JSON.stringify(result.done?.questions || [])}`.slice(0, 160)
  );
  check('question: the Lead answered instead of the operator', result.resolverCalls === 1, String(result.resolverCalls));
  check(
    'question: the answer is recorded on the task',
    (result.task?.answersFromLead || []).length === 1,
    JSON.stringify(result.task?.answersFromLead)
  );
  check(
    'question: the answer reaches the specialist',
    result.workerPrompts.some((prompt) => /answered your question/i.test(prompt)),
    `${result.workerPrompts.length} worker prompt(s)`
  );
}

console.log(`\n${failures === 0 ? 'ALL SPECIALIST TOOL CHECKS PASSED' : `${failures} SPECIALIST TOOL CHECK(S) FAILED`}`);
process.exit(failures ? 1 : 0);
