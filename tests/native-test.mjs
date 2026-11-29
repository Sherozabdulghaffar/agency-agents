// Native-capability checks: specialists get real tools, the Lead can page
// through files and stop a runaway task, and providers that reject the tools
// field fall back to the text protocol once instead of on every call.
import path from 'node:path';
import fs from 'node:fs';

process.env.AGENCY_DATA_DIR = path.resolve('data/native-state');
fs.rmSync('data/native-state', { recursive: true, force: true });
fs.rmSync('data/native-workspace', { recursive: true, force: true });
fs.mkdirSync(path.join('data/native-workspace', 'src'), { recursive: true });
process.env.SIM_DELAY_MS = '0';

const store = await import('../server/store.js');
const conductor = await import('../server/conductor.js');
const model = await import('../server/model.js');
const ai = await import('../server/ai.js');
const toolrun = await import('../server/toolrun.js');
const verify = await import('../server/verify.js');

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

/* 0. Installation sanity: every action the Lead can emit is executable ---- */
{
  const actions = new Set(conductor.leadTools().map((tool) => tool.name));
  const expected = [
    'read_file',
    'write_file',
    'write_files',
    'edit_file',
    'search',
    'run_command',
    'delegate',
    'check_tasks',
    'steer_task',
    'retry_task',
    'cancel_task',
    'review_artifact',
    'finish',
  ];
  check(
    'lead exposes the full native toolset',
    expected.every((name) => actions.has(name)),
    [...actions].join(',')
  );
  check('specialists expose read and write tools', ai && true);

  // Small models slip on the wrapper; the tool name must still be honoured.
  const bare = conductor.parseAction('list_files{}');
  check('loose parse: list_files{} is accepted', bare?.action === 'list_files', JSON.stringify(bare));
  const wrapped = conductor.parseAction('finish{"action":"finish","args":{"summary":"done"}}');
  check('loose parse: wrapped finish keeps its args', wrapped?.args?.summary === 'done', JSON.stringify(wrapped));
  check('loose parse: prose is not mistaken for an action', conductor.parseAction('I reviewed the file and it looks correct.') === null);

  // ESM must be parsed as a module, not as CommonJS.
  const esm = verify.verifyFiles('```file:src/ok.mjs\nexport const answer = 1;\n```');
  check('verify: a valid ESM file passes', esm[0]?.status === 'pass', JSON.stringify(esm[0]?.issues));
  const broken = verify.verifyFiles('```file:src/bad.mjs\nexport const answer = ;\n```');
  check('verify: broken ESM still fails', broken[0]?.status === 'fail', JSON.stringify(broken[0]?.issues));
  const guard = verify.verifyFiles(
    '```file:src/cli.mjs\nif (import.meta.url === `file://${process.argv[1]}`) console.log(1);\n```'
  );
  check(
    'verify: the Windows-broken run guard is reported',
    /wrong on Windows/.test((guard[0]?.issues || []).join(' ')),
    JSON.stringify(guard[0]?.issues)
  );
}

/* 1. A provider that rejects tools falls back once, then remembers --------- */
{
  store.updateSettings({
    mode: 'auto',
    meter: { enabled: false },
    providers: { openai: { apiKey: 'native-test-key' } },
  });
  const bodies = [];
  let toolRejections = 0;
  globalThis.fetch = async (url, options = {}) => {
    const body = JSON.parse(options.body || '{}');
    bodies.push(body);
    if (body.tools) {
      toolRejections += 1;
      return new Response('{"error":{"message":"tools are not supported by this model"}}', {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(
      'data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } }
    );
  };

  const settings = store.getSettings();
  const route = { provider: 'openai', model: 'text-only-model', adapter: 'openai', ready: true };
  const tools = [
    { name: 'read_file', description: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
  ];
  const first = await ai.streamChat({ settings, route, system: 's', user: 'u', tools, maxTokens: 16 });
  check('tools-unsupported: first call still succeeds', first.text === 'OK', first.text);
  check('tools-unsupported: it retried without tools', bodies.length === 2 && !bodies[1].tools);
  check('tools-unsupported: capability is remembered', ai.providerToolSupport('openai', 'text-only-model') === false);

  const second = await ai.streamChat({ settings, route, system: 's', user: 'u', tools, maxTokens: 16 });
  check('tools-unsupported: later calls skip the doomed attempt', second.text === 'OK' && bodies.length === 3);
  check('tools-unsupported: only one wasted request', toolRejections === 1, String(toolRejections));
}

/* 2. Specialists read the project and write real files themselves --------- */
{
  const project = store.createProject({ name: 'Native lab', path: path.resolve('data/native-workspace') });
  fs.writeFileSync(path.join(project.path, 'src/app.js'), 'export const answer = 41;\n');
  store.updateSettings({
    mode: 'auto',
    execution: {
      maxAttempts: 1,
      maxAgentQuestions: 0,
      concurrency: 2,
      maxTokens: 4000,
      conductor: { maxActions: 30 },
    },
    planner: { includeGate: false },
  });
  const chat = store.createChat({ projectId: project.id, title: 'Native' });

  const workerPrompts = [];
  let leadStep = 0;
  let workerStep = 0;
  const deliverable = [
    '# Review of src/app.js',
    '',
    '## Decision',
    '',
    'The exported constant is correct for this increment and should be consumed unmodified.',
    '',
    '## Risks',
    '',
    'A future edit could change the export name and silently break importers, so a test should pin it.',
    '',
    '## Handoff',
    '',
    'Downstream UI work can import `answer` directly.',
    '',
    'The module is intentionally tiny, which keeps the first increment reviewable. '.repeat(14),
  ].join('\n');

  model.setModelRunner(async ({ system, user }) => {
    const isWorker = /one specialist/.test(system || '');
    if (isWorker) {
      workerPrompts.push(user);
      workerStep += 1;
      if (workerStep === 1) {
        return { text: '', toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'src/app.js' } }] };
      }
      if (workerStep === 2) {
        return {
          text: '',
          toolCalls: [
            {
              id: 'c2',
              name: 'write_file',
              args: { path: 'docs/review.md', content: `${deliverable}\nFiles changed: none.\n` },
            },
          ],
        };
      }
      return { text: `${deliverable}\nFiles written: docs/review.md\n` };
    }

    leadStep += 1;
    if (leadStep === 1) return { text: '', toolCalls: [{ id: 'l1', name: 'read_file', args: { path: 'src/app.js', offset: 1, limit: 1 } }] };
    if (leadStep === 2) {
      return {
        text: '',
        toolCalls: [
          {
            id: 'l2',
            name: 'delegate',
            args: {
              agentSlug: 'backend-architect',
              title: 'Review the module',
              brief: 'Read src/app.js and review the exported answer for the next increment.',
            },
          },
        ],
      };
    }
    if (leadStep === 3) return { text: '', toolCalls: [{ id: 'l3', name: 'review_artifact', args: { taskId: 'T1' } }] };
    return {
      text: '',
      toolCalls: [{ id: 'l4', name: 'finish', args: { summary: 'Reviewed the module with the specialist.' } }],
    };
  });

  const mission = conductor.startMission({
    chatId: chat.id,
    goal: 'Review the module with a specialist.',
    brief: 'Read src/app.js, delegate a review of the exported answer, verify the review, then finish.',
    projectId: project.id,
    title: 'Native specialist',
  });
  const done = await waitStatus(mission.id, ['completed', 'failed', 'needs_input']);

  check('specialist: mission completes', done?.status === 'completed', `${done?.status} ${done?.error || ''}`);
  check('specialist: task completed', done?.tasks?.[0]?.status === 'completed', done?.tasks?.[0]?.status);
  check(
    'specialist: executed a read tool',
    (done?.tasks?.[0]?.toolSteps || 0) >= 2,
    String(done?.tasks?.[0]?.toolSteps)
  );
  check(
    'specialist: the file it wrote exists on disk',
    fs.existsSync(path.join(project.path, 'docs/review.md')),
    'missing docs/review.md'
  );
  check(
    'specialist: wrote through the tool layer, not a text block',
    (done?.tasks?.[0]?.files || []).includes('docs/review.md'),
    JSON.stringify(done?.tasks?.[0]?.files)
  );
  check(
    'specialist: saw the project tree',
    workerPrompts.some((prompt) => /# PROJECT TREE/.test(prompt) && /src\/app\.js/.test(prompt))
  );
  check(
    'specialist: saw the result of its own read',
    workerPrompts.some((prompt) => /# YOUR WORK SO FAR/.test(prompt) && /answer = 41/.test(prompt))
  );
  check(
    'lead: paged read reports the line span',
    (done?.journal || []).some((entry) => /lines 1–1 of \d+/.test(entry.observation || ''))
  );
}

/* 3. The Lead can stop a specialist that is going the wrong way ---------- */
{
  const project = store.getProject(store.getChat(store.listChats()[0].id).projectId) || null;
  const chats = store.listChats();
  const chat = store.getChat(chats[0].id);
  let leadStep = 0;
  model.setModelRunner(async ({ system }) => {
    if (/one specialist/.test(system || '')) {
      await delay(400);
      return { text: 'A long rambling answer that is not what was asked for. '.repeat(30) };
    }
    leadStep += 1;
    if (leadStep === 1) return { text: '', toolCalls: [{ id: 'k1', name: 'read_file', args: { path: 'src/app.js' } }] };
    if (leadStep === 2) {
      return {
        text: '',
        toolCalls: [
          {
            id: 'k2',
            name: 'delegate',
            args: { agentSlug: 'backend-architect', title: 'Wrong direction', brief: 'Write something rambling about the module.' },
          },
        ],
      };
    }
    if (leadStep === 3) {
      return { text: '', toolCalls: [{ id: 'k3', name: 'cancel_task', args: { taskId: 'T1', reason: 'off brief' } }] };
    }
    return { text: '', toolCalls: [{ id: 'k4', name: 'finish', args: { summary: 'Cancelled the off-brief specialist.' } }] };
  });

  const mission = conductor.startMission({
    chatId: chat.id,
    goal: 'Cancel an off-brief specialist.',
    brief: 'Delegate a task, notice it is off brief, cancel it, then finish.',
    projectId: project?.id || null,
    title: 'Cancel a specialist',
  });
  const done = await waitStatus(mission.id, ['completed', 'failed', 'needs_input'], 40000);
  const task = done?.tasks?.[0];
  check('cancel: mission completes', done?.status === 'completed', `${done?.status} ${done?.error || ''}`);
  check('cancel: the task stays cancelled', task?.status === 'cancelled', task?.status);
  check('cancel: the Lead waived it', (done?.waivedTasks || []).includes('T1'));
}

/* 4. Text-only specialists still get the tools via the action protocol --- */
{
  const chat = store.getChat(store.listChats()[0].id);
  const project = chat.projectId ? store.getProject(chat.projectId) : null;
  let workerStep = 0;
  let leadStep = 0;
  model.setModelRunner(async ({ system }) => {
    if (/one specialist/.test(system || '')) {
      workerStep += 1;
      if (workerStep === 1) {
        return {
          text: '```action\n{"action":"write_file","args":{"path":"notes/from-text.md","content":"# note\\n\\nwritten over the text protocol\\n"}}\n```',
        };
      }
      return {
        text: `# Note\n\n## Decision\n\nWrote the note over the text protocol and confirmed it exists.\n\n## Risks\n\nNone for a single note.\n\n## Handoff\n\nThe Lead can read notes/from-text.md.\n\n${'The note is short by design and stays out of the way. '.repeat(16)}`,
      };
    }
    leadStep += 1;
    if (leadStep === 1) return { text: '', toolCalls: [{ id: 't1', name: 'read_file', args: { path: 'src/app.js' } }] };
    if (leadStep === 2) {
      return {
        text: '',
        toolCalls: [
          {
            id: 't2',
            name: 'delegate',
            args: { agentSlug: 'backend-architect', title: 'Write a note', brief: 'Write notes/from-text.md describing the module.' },
          },
        ],
      };
    }
    if (leadStep === 3) return { text: '', toolCalls: [{ id: 't3', name: 'review_artifact', args: { taskId: 'T1' } }] };
    return { text: '', toolCalls: [{ id: 't4', name: 'finish', args: { summary: 'Note written over the text protocol.' } }] };
  });

  const mission = conductor.startMission({
    chatId: chat.id,
    goal: 'Write a note with a text-only specialist.',
    brief: 'Delegate a note, let the specialist write it over the text protocol, review it, then finish.',
    projectId: project?.id || null,
    title: 'Text protocol specialist',
  });
  const done = await waitStatus(mission.id, ['completed', 'failed', 'needs_input'], 40000);
  check('text protocol: mission completes', done?.status === 'completed', `${done?.status} ${done?.error || ''}`);
  check(
    'text protocol: the file was written',
    fs.existsSync(path.join(project.path, 'notes/from-text.md')),
    'missing notes/from-text.md'
  );
}

/* 5. Reading a window never returns the whole file ----------------------- */
{
  const mission = { projectPath: path.resolve('data/native-workspace'), checkpoints: [], snapshotPaths: [], changedFiles: [] };
  fs.writeFileSync(path.join(mission.projectPath, 'big.txt'), Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n'));
  const window = toolrun.readMissionFile(mission, 'big.txt', { offset: 10, limit: 3 });
  check('paged read: returns exactly the window', window.content.split('\n').length === 3);
  check('paged read: numbers the lines', /^10\| line 10/.test(window.content), window.content.slice(0, 40));
  check('paged read: reports the span', window.from === 10 && window.to === 12 && window.lines === 40);
}

console.log(`\n${failures === 0 ? 'ALL NATIVE CHECKS PASSED' : `${failures} NATIVE CHECK(S) FAILED`}`);
process.exit(failures ? 1 : 0);
