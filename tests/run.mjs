// npm test — every suite the product ships with, in one sweep.
// Each suite is its own process so its settings, data dir and fake model never
// leak into the next one. The HTTP end-to-end suite gets a real server.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const suites = [
  'native-test.mjs',
  'computer-test.mjs',
  'command-test.mjs',
  'specialist-tools-test.mjs',
  'deploy-test.mjs',
  'conductor-test.mjs',
  'hardening-test.mjs',
  'clarify-test.mjs',
];

const results = [];
for (const suite of suites) {
  console.log(`\n──────── ${suite} ────────`);
  const started = Date.now();
  const run = spawnSync(process.execPath, [path.join('tests', suite)], {
    cwd: root,
    stdio: 'inherit',
    env: process.env,
  });
  results.push({ suite, ok: run.status === 0, ms: Date.now() - started });
}

/* The HTTP path needs the real server, so it is started here and killed after. */
console.log('\n──────── e2e-api.mjs ────────');
const port = 4398;
const dataDir = path.resolve('data/e2e-state');
fs.rmSync(dataDir, { recursive: true, force: true });
const started = Date.now();
const server = spawn(process.execPath, ['server/index.js'], {
  cwd: root,
  env: { ...process.env, PORT: String(port), AGENCY_DATA_DIR: dataDir },
  stdio: 'ignore',
});

let e2eOk = false;
try {
  const base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let attempt = 0; attempt < 60 && !up; attempt += 1) {
    try {
      const response = await fetch(`${base}/api/health`);
      up = response.ok;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  if (!up) {
    console.log('FAIL  the server did not answer /api/health within 15s');
  } else {
    const run = spawnSync(process.execPath, [path.join('tests', 'e2e-api.mjs')], {
      cwd: root,
      stdio: 'inherit',
      env: { ...process.env, E2E_BASE: base },
    });
    e2eOk = run.status === 0;
  }
} finally {
  server.kill();
}
results.push({ suite: 'e2e-api.mjs', ok: e2eOk, ms: Date.now() - started });

const failed = results.filter((entry) => !entry.ok);
console.log('\n════════ SUMMARY ════════');
for (const entry of results) {
  console.log(`${entry.ok ? 'PASS' : 'FAIL'}  ${entry.suite}  (${(entry.ms / 1000).toFixed(1)}s)`);
}
console.log(failed.length === 0 ? '\nALL SUITES PASSED' : `\n${failed.length} SUITE(S) FAILED`);
process.exit(failed.length ? 1 : 0);
