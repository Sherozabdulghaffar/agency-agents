// The agent runs on the real computer: a real shell, absolute folders,
// downloads/pipes and no project jail for commands. The bounded allowlist is
// still available as an option, so it is checked here too.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.AGENCY_DATA_DIR = path.resolve('data/computer-state');
fs.rmSync('data/computer-state', { recursive: true, force: true });
fs.rmSync('data/computer-workspace', { recursive: true, force: true });
fs.mkdirSync('data/computer-workspace', { recursive: true });

const store = await import('../server/store.js');
const toolrun = await import('../server/toolrun.js');

let failures = 0;
function check(label, condition, detail = '') {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}${!condition && detail ? ` — ${detail}` : ''}`);
  if (!condition) failures += 1;
}

const projectRoot = path.resolve('data/computer-workspace');
const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'agency-computer-'));
fs.writeFileSync(path.join(outside, 'proof.txt'), 'outside the project\n');
const normalise = (value) => String(value || '').replace(/\\/g, '/').toLowerCase();

check(
  'computer: full access is on by default',
  store.getSettings().execution.conductor.fullComputer === true,
  JSON.stringify(store.getSettings().execution.conductor)
);

/* Shell operators, which the sandbox refuses, are real commands now. */
const chained = await toolrun.runProjectCommand(
  projectRoot,
  'node -e "console.log(\'one\')" && node -e "console.log(\'two\')"'
);
check('computer: chained commands run through the shell', chained.code === 0, chained.stderr);
check(
  'computer: both commands in the chain produced output',
  /one/.test(chained.stdout) && /two/.test(chained.stdout),
  chained.stdout
);

const piped = await toolrun.runProjectCommand(
  projectRoot,
  'node -e "process.stdout.write(\'piped-ok\')" | node -e "let s=\'\';process.stdin.on(\'data\',d=>s+=d).on(\'end\',()=>console.log(\'got:\'+s))"'
);
check('computer: pipes work', piped.code === 0 && /got:piped-ok/.test(piped.stdout), `${piped.code} ${piped.stderr}`);

/* Any folder on the machine is a valid working directory. */
const cdRun = await toolrun.runProjectCommand(projectRoot, 'node -e "console.log(process.cwd())"', {
  cwd: outside,
});
check(
  'computer: an absolute cwd outside the project works',
  cdRun.code === 0 && normalise(cdRun.stdout).includes(normalise(outside)),
  cdRun.stdout || cdRun.stderr
);

const listing = toolrun.listFolder(outside);
check('computer: any folder can be listed', listing.includes('proof.txt'), listing);
check('computer: the folder path is reported', normalise(listing).includes(normalise(outside)), listing);

let openError = '';
try {
  await toolrun.openTarget(path.join(outside, 'does-not-exist.txt'), { base: projectRoot });
} catch (error) {
  openError = error.message;
}
check('computer: opening a missing target explains itself', /Nothing exists/.test(openError), openError);

/* The optional sandbox still refuses what it always refused. */
store.updateSettings({ execution: { conductor: { fullComputer: false } } });
let operatorError = '';
try {
  await toolrun.runProjectCommand(projectRoot, 'node -e "console.log(1)" && node -e "console.log(2)"');
} catch (error) {
  operatorError = error.message;
}
check('sandbox: shell operators are refused when full access is off', /Shell operators/.test(operatorError), operatorError);

let allowError = '';
try {
  await toolrun.runProjectCommand(projectRoot, 'rm -rf .');
} catch (error) {
  allowError = error.message;
}
check('sandbox: unknown binaries are refused', /allowlist/.test(allowError), allowError);

const sandboxed = await toolrun.runProjectCommand(projectRoot, 'node -e "console.log(process.cwd())"');
check(
  'sandbox: commands stay in the project folder',
  sandboxed.code === 0 && normalise(sandboxed.stdout).includes(normalise(projectRoot)),
  sandboxed.stdout || sandboxed.stderr
);

store.updateSettings({ execution: { conductor: { fullComputer: true } } });
check(
  'computer: the setting round-trips',
  store.getSettings().execution.conductor.fullComputer === true
);

fs.rmSync(outside, { recursive: true, force: true });

console.log(`\n${failures === 0 ? 'ALL COMPUTER CHECKS PASSED' : `${failures} COMPUTER CHECK(S) FAILED`}`);
process.exit(failures ? 1 : 0);
