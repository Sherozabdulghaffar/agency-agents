// "Deploy this" must not dead-end in "I need API endpoints". The Lead has to
// build the project, freeze a verified bundle, and write the upload commands —
// the part that is actually achievable on this machine.
import path from 'node:path';
import fs from 'node:fs';

process.env.AGENCY_DATA_DIR = path.resolve('data/deploy-state');
fs.rmSync('data/deploy-state', { recursive: true, force: true });
fs.rmSync('data/deploy-workspace', { recursive: true, force: true });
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
async function waitStatus(id, statuses, ms = 40000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const mission = store.getMission(id);
    if (mission && statuses.includes(mission.status)) return mission;
    await delay(30);
  }
  return store.getMission(id);
}

const workspace = path.resolve('data/deploy-workspace');
fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
fs.writeFileSync(
  path.join(workspace, 'package.json'),
  JSON.stringify({ name: 'deploy-fixture', type: 'module', scripts: { build: 'node build.mjs' } }, null, 2)
);
fs.writeFileSync(
  path.join(workspace, 'build.mjs'),
  [
    "import fs from 'node:fs';",
    "fs.mkdirSync('dist', { recursive: true });",
    "fs.writeFileSync('dist/index.html', '<h1>deployed</h1>');",
    "fs.writeFileSync('dist/app.js', 'console.log(1);');",
    '',
  ].join('\n')
);
fs.writeFileSync(path.join(workspace, 'src/app.js'), 'export const answer = 41;\n');

const project = store.createProject({ name: 'Deploy lab', path: workspace });
const chat = store.createChat({ projectId: project.id, title: 'Deploy lab' });
store.updateSettings({
  mode: 'auto',
  meter: { enabled: false },
  providers: { openai: { apiKey: 'deploy-test-key' } },
  execution: { maxAttempts: 1, maxAgentQuestions: 0, concurrency: 2, maxTokens: 4000, conductor: { maxActions: 30 } },
  planner: { includeGate: false },
});

let leadStep = 0;
model.setModelRunner(async ({ system }) => {
  if (/one specialist/.test(String(system || ''))) return { text: 'Nothing to do.' };
  leadStep += 1;
  if (leadStep === 1) {
    return { text: '', toolCalls: [{ id: 'd1', name: 'package_deploy', args: { target: 'static host' } }] };
  }
  if (leadStep === 2) {
    return { text: '', toolCalls: [{ id: 'd2', name: 'read_file', args: { path: 'deploy/manifest.json' } }] };
  }
  return { text: '', toolCalls: [{ id: 'd3', name: 'finish', args: { summary: 'Packaged a verified deploy bundle.' } }] };
});

const mission = conductor.startMission({
  chatId: chat.id,
  goal: 'Deploy the site to a live environment',
  brief: 'Deploy the site to a live environment. Package what can be shipped and say exactly what the operator still owns.',
  projectId: project.id,
  title: 'Deploy the site',
});
const done = await waitStatus(mission.id, ['completed', 'failed', 'needs_input']);
const journal = (done?.journal || []).map((entry) => String(entry.observation || '')).join('\n');

check('deploy: the mission completes without asking for a target', done?.status === 'completed', `${done?.status}`);
check('deploy: the tool reported a real package', /Packaged \d+ file\(s\)/.test(journal), journal.slice(0, 160));
check('deploy: the build ran', /npm run build → exit 0/.test(journal), journal.slice(0, 240));
check('deploy: the built site is in the bundle', fs.existsSync(path.join(workspace, 'deploy/index.html')));
check('deploy: the manifest lists real files', (() => {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(workspace, 'deploy/manifest.json'), 'utf8'));
    return manifest.files.some((file) => file.path === 'index.html' && file.bytes > 0 && /^[a-f0-9]{16}$/.test(file.sha256));
  } catch {
    return false;
  }
})());
check('deploy: the upload commands are written down', (() => {
  try {
    return /wrangler pages deploy deploy/.test(fs.readFileSync(path.join(workspace, 'deploy/README.md'), 'utf8'));
  } catch {
    return false;
  }
})());
check('deploy: the mission records what was packaged', done?.deploy?.files >= 2, JSON.stringify(done?.deploy));

console.log(`\n${failures === 0 ? 'ALL DEPLOY CHECKS PASSED' : `${failures} DEPLOY CHECK(S) FAILED`}`);
process.exit(failures ? 1 : 0);
