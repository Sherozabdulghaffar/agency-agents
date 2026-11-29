// A specialist must be able to execute a command and see the result — and the
// Lead must see it too. This fails without the specialist run_command tool.
import path from 'node:path';
import fs from 'node:fs';

process.env.AGENCY_DATA_DIR = path.resolve('data/command-state');
fs.rmSync('data/command-state', { recursive: true, force: true });
fs.rmSync('data/command-workspace', { recursive: true, force: true });
fs.mkdirSync(path.join('data/command-workspace', 'src'), { recursive: true });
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

const TOKEN = 'specialist-command-42';
const project = store.createProject({ name: 'Command lab', path: path.resolve('data/command-workspace') });
fs.writeFileSync(path.join(project.path, 'src/app.js'), 'export const answer = 41;\n');
store.updateSettings({
  mode: 'auto',
  meter: { enabled: false },
  providers: { openai: { apiKey: 'command-test-key' } },
  execution: {
    maxAttempts: 1,
    maxAgentQuestions: 0,
    concurrency: 2,
    maxTokens: 4000,
    conductor: { maxActions: 30 },
  },
  planner: { includeGate: false },
});
const chat = store.createChat({ projectId: project.id, title: 'Command lab' });

const workerPrompts = [];
const leadPrompts = [];
let workerStep = 0;
let leadStep = 0;

const deliverable = [
  '# Test verification',
  '',
  '## Decision',
  '',
  `I ran the check and observed ${TOKEN} in the output before writing the note.`,
  '',
  '## Risks',
  '',
  'The check is a smoke test only, so it proves the runtime path and not the business logic.',
  '',
  '## Handoff',
  '',
  'The Lead can read notes/specialist-note.md to see what was verified.',
  '',
  'The verification was performed on the real tool layer. '.repeat(14),
].join('\n');

model.setModelRunner(async ({ system, user }) => {
  const isWorker = /one specialist/.test(system || '');
  if (isWorker) {
    workerPrompts.push(user);
    workerStep += 1;
    if (workerStep === 1) {
      return { text: '', toolCalls: [{ id: 'w1', name: 'read_file', args: { path: 'src/app.js' } }] };
    }
    if (workerStep === 2) {
      return {
        text: '',
        toolCalls: [
          { id: 'w2', name: 'run_command', args: { command: `node -e "console.log('${TOKEN}')"` } },
        ],
      };
    }
    if (workerStep === 3) {
      return {
        text: '',
        toolCalls: [
          {
            id: 'w3',
            name: 'write_file',
            args: {
              path: 'notes/specialist-note.md',
              content: `# Verified\n\nThe command printed ${TOKEN}, and the module exports answer.\n`,
            },
          },
        ],
      };
    }
    return { text: `${deliverable}\nFiles written: notes/specialist-note.md\n` };
  }

  leadPrompts.push(user);
  leadStep += 1;
  if (leadStep === 1) return { text: '', toolCalls: [{ id: 'l1', name: 'read_file', args: { path: 'src/app.js' } }] };
  if (leadStep === 2) {
    return {
      text: '',
      toolCalls: [
        {
          id: 'l2',
          name: 'delegate',
          args: {
            agentSlug: 'backend-architect',
            title: 'Verify the module',
            brief: 'Read src/app.js, run a command that prints a token, write notes/specialist-note.md, and report what you observed.',
          },
        },
      ],
    };
  }
  if (leadStep === 3) {
    // Real model calls take seconds; give the specialist time to finish so the
    // check reads a settled task.
    await delay(300);
    return { text: '', toolCalls: [{ id: 'l3', name: 'check_tasks', args: {} }] };
  }
  if (leadStep === 4) return { text: '', toolCalls: [{ id: 'l4', name: 'review_artifact', args: { taskId: 'T1' } }] };
  return { text: '', toolCalls: [{ id: 'l5', name: 'finish', args: { summary: 'The specialist verified the module by running it.' } }] };
});

const mission = conductor.startMission({
  chatId: chat.id,
  goal: 'Have a specialist verify the module by running it.',
  brief: 'Delegate verification: read src/app.js, run a command, write a note, report the observed output. Review it, verify, then finish.',
  projectId: project.id,
  title: 'Specialist runs a command',
});
const done = await waitStatus(mission.id, ['completed', 'failed', 'needs_input'], 40000);
const task = done?.tasks?.[0];

check('command: mission completes', done?.status === 'completed', `${done?.status} ${done?.error || ''}`);
check('command: the specialist ran at least one command', (task?.commands || []).length >= 1, JSON.stringify(task?.commands));
check('command: the command succeeded', task?.commands?.[0]?.code === 0, String(task?.commands?.[0]?.code));
check(
  'command: the real stdout is recorded',
  String(task?.commands?.[0]?.stdout || '').includes(TOKEN),
  String(task?.commands?.[0]?.stdout || '').slice(0, 120)
);
check(
  'command: the specialist saw its own output next turn',
  workerPrompts.some((prompt) => /# YOUR WORK SO FAR/.test(prompt) && prompt.includes(TOKEN)),
  `${workerPrompts.length} worker prompt(s)`
);
check(
  'command: the Lead sees it in check_tasks',
  leadPrompts.some((prompt) => /ran:/.test(prompt) && prompt.includes(TOKEN)),
  'check_tasks did not include the command output'
);
check('command: the specialist wrote its note', fs.existsSync(path.join(project.path, 'notes/specialist-note.md')));

/* Rollback must restore a file the specialist wrote. */
const before = fs.readFileSync(path.join(project.path, 'notes/specialist-note.md'), 'utf8');
check('rollback: the note exists before rollback', before.includes(TOKEN));
const rolled = conductor.rollbackMissionFiles(mission.id, { path: 'notes/specialist-note.md' });
check('rollback: reports the restored path', rolled.restored.some((entry) => entry.path === 'notes/specialist-note.md'), JSON.stringify(rolled.restored));
check(
  'rollback: a specialist-written file is gone',
  !fs.existsSync(path.join(project.path, 'notes/specialist-note.md')),
  'notes/specialist-note.md still exists'
);
check(
  'rollback: the mission change record is cleaned',
  !(store.getMission(mission.id)?.changedFiles || []).some((file) => file.path === 'notes/specialist-note.md')
);
check('rollback: the mission is paused for review', store.getMission(mission.id)?.status === 'paused');

/* A silent command must say why it was silent: the model cannot see that a
 * print inside a function nothing calls can never reach the terminal. */
const toolrun = await import('../server/toolrun.js');
fs.writeFileSync(
  path.join(project.path, 'src/uncalled.mjs'),
  'export function add(a, b) { console.log(a + b); }\n'
);
const silence = toolrun.explainSilence({ projectPath: project.path }, 'node src/uncalled.mjs 1 2');
check('silence: the uncalled function is named', /never calls it/.test(silence), silence);
fs.writeFileSync(path.join(project.path, 'src/quiet.mjs'), 'export function add(a, b) { return a + b; }\n');
const quiet = toolrun.explainSilence({ projectPath: project.path }, 'node src/quiet.mjs 1 2');
check('silence: a file with no print says so', /cannot print anything/.test(quiet), quiet);

console.log(`\n${failures === 0 ? 'ALL COMMAND CHECKS PASSED' : `${failures} COMMAND CHECK(S) FAILED`}`);
process.exit(failures ? 1 : 0);
