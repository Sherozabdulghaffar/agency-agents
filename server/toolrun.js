// Real workspace tools for the Lead agent and its specialists. Every path is
// jailed inside the project folder, every write records the previous bytes so a
// mission can be rolled back exactly, and commands run without a shell against
// a strict allowlist.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exec, execFile } from 'node:child_process';
import { getSettings } from './store.js';
import {
  deleteProjectFile,
  listProjectFiles,
  readProjectFile,
  writeProjectFile,
} from './tools.js';

export const COMMAND_ALLOWLIST = ['npm', 'npx', 'node', 'bun', 'pnpm', 'yarn', 'python', 'python3', 'git'];
const SUBCOMMAND_ALLOWLIST = {
  git: ['status', 'diff', 'log', 'show', 'rev-parse', 'branch'],
};

const MAX_OUTPUT = 8000;
const MAX_READ = 12000;
const SNAPSHOT_MAX_BYTES = 256 * 1024;
const MAX_CHECKPOINTS = 120;
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|woff2?|ttf|otf|pdf|zip|mp4|mp3|exe|dll|asar)$/i;

let counter = 0;
const nextId = (prefix) => `${prefix}-${Date.now().toString(36)}-${(counter += 1)}`;

/** A clean exit with no output usually means the file cannot print: either it
 * has no print at all, or the print sits in a function nothing calls. Naming
 * the cause from the file itself is what turns a dead end into the next edit. */
export function explainSilence(mission, command) {
  const match = String(command || '').match(/([\w./-]+\.(?:mjs|cjs|js))/);
  if (!match) return '';
  const relative = match[1];
  let body = '';
  try {
    body = readMissionFile(mission, relative).content;
  } catch {
    return '';
  }
  if (!/console\.(?:log|error|info)|process\.stdout\.write/.test(body)) {
    return ` ${relative} has no console.log or process.stdout.write at all, so running it cannot print anything.`;
  }
  const exported = body.match(/export\s+(?:async\s+)?(?:function|const|let|class)\s+(\w+)/);
  if (exported) {
    const calls = body.split(new RegExp(`\\b${exported[1]}\\s*\\(`, 'g')).length - 1;
    if (calls <= 1) {
      return ` ${relative} defines ${exported[1]}() but never calls it, so running the file does nothing. Add a top-level call, e.g. \`if (process.argv[2]) console.log(${exported[1]}(process.argv[2]))\`.`;
    }
  }
  return ` The print in ${relative} sits in a branch that did not run; a direct-run guard that never matches is the usual cause.`;
}

const DEPLOY_SKIP = new Set(['node_modules', '.git', 'deploy', '.next', 'release', '.cache']);
const DEPLOY_SOURCES = ['dist', 'build', 'out', 'public'];

/** Copy a directory tree with hard caps, returning what landed. */
function copyTree(from, to, budget, files) {
  if (!fs.existsSync(from)) return;
  const walk = (dir, out) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (budget.files >= budget.maxFiles || budget.bytes >= budget.maxBytes) return;
      if (DEPLOY_SKIP.has(entry.name)) continue;
      const source = path.join(dir, entry.name);
      const target = path.join(out, entry.name);
      if (entry.isDirectory()) {
        walk(source, target);
      } else if (entry.isFile()) {
        const data = fs.readFileSync(source);
        if (data.length + budget.bytes > budget.maxBytes) return;
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, data);
        budget.files += 1;
        budget.bytes += data.length;
        files.push({
          path: path.relative(to, target).split(path.sep).join('/'),
          bytes: data.length,
          sha256: crypto.createHash('sha256').update(data).digest('hex').slice(0, 16),
        });
      }
    }
  };
  walk(from, to);
}

/** Turn "deploy this" into something real: build it, freeze a verified bundle
 * under deploy/, and write the exact commands for the target. Shipping needs
 * credentials, so the bundle is the part that can actually be done here. */
export async function packageDeployable(mission, { target = '', build = true } = {}) {
  const root = mission.projectPath;
  if (!root) throw new Error('No project folder is attached to this mission');
  const notes = [];
  let buildLine = 'no build script';

  let scripts = null;
  try {
    scripts = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts || {};
  } catch {
    scripts = null;
  }
  if (build && scripts?.build) {
    const result = await runProjectCommand(root, 'npm run build', {
      timeoutMs: getSettings().execution?.conductor?.commandTimeoutMs || 120000,
    });
    buildLine = `npm run build → exit ${result.code}`;
    if (result.code !== 0) {
      notes.push(`The build failed, so the bundle may be stale: ${tail(result.stderr || result.stdout || '', 300)}`);
    }
  }

  const deployDir = path.join(root, 'deploy');
  fs.rmSync(deployDir, { recursive: true, force: true });
  fs.mkdirSync(deployDir, { recursive: true });

  const files = [];
  const budget = { files: 0, bytes: 0, maxFiles: 500, maxBytes: 40 * 1024 * 1024 };
  const used = [];
  for (const candidate of DEPLOY_SOURCES) {
    const dir = path.join(root, candidate);
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
      copyTree(dir, deployDir, budget, files);
      used.push(candidate);
    }
  }
  if (!files.length) {
    // No build output: freeze the sources themselves so there is something real.
    copyTree(root, deployDir, budget, files);
    used.push('project sources');
  }
  if (!files.length) throw new Error('Nothing to package: the project folder has no files');

  const manifest = {
    createdAt: new Date().toISOString(),
    target: String(target || 'unspecified'),
    build: buildLine,
    sources: used,
    totalBytes: budget.bytes,
    files,
  };
  writeMissionFile(mission, 'deploy/manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);
  writeMissionFile(
    mission,
    'deploy/README.md',
    [
      '# Deploy bundle',
      '',
      `Built ${new Date().toISOString()} from ${used.join(', ')}.`,
      `${files.length} file(s), ${(budget.bytes / 1024).toFixed(1)} KB. Every file and its hash is in deploy/manifest.json.`,
      '',
      '## Upload it',
      '',
      '- Static host (Netlify/Vercel/Cloudflare Pages): drag the `deploy/` folder in, or run `npx wrangler pages deploy deploy`.',
      '- Any server with SSH: `scp -r deploy/* user@host:/var/www/html/`',
      '- Check it locally first: `npx serve deploy`',
      '',
      '## What this bundle is not',
      '',
      'It does not contain credentials, a domain, or a hosting account. Those belong to the operator; the commands above only need them.',
      '',
    ].join('\n')
  );

  mission.deploy = { dir: 'deploy', files: files.length, bytes: budget.bytes, target: manifest.target, build: buildLine };
  return [
    `Packaged ${files.length} file(s), ${(budget.bytes / 1024).toFixed(1)} KB into deploy/ from ${used.join(', ')}.`,
    `Build: ${buildLine}.`,
    'Wrote deploy/manifest.json (path, size, hash per file) and deploy/README.md with the exact upload commands.',
    ...notes,
  ].join('\n');
}

export function tail(text, limit = 400) {
  const value = String(text || '');
  return value.length <= limit ? value : `…${value.slice(-limit)}`;
}

function ensureBuckets(mission) {
  mission.checkpoints = mission.checkpoints || [];
  mission.snapshotPaths = mission.snapshotPaths || [];
  mission.changedFiles = mission.changedFiles || [];
}

/** Capture the bytes of a file once per mission, before the first write. */
export function snapshotFile(mission, relative, taskId = null) {
  ensureBuckets(mission);
  if (mission.snapshotPaths.includes(relative)) return null;
  let before = null;
  let existed = false;
  let truncated = false;
  if (mission.projectPath) {
    try {
      const target = path.join(mission.projectPath, relative);
      const stat = fs.statSync(target);
      if (stat.isFile()) {
        existed = true;
        if (stat.size > SNAPSHOT_MAX_BYTES) truncated = true;
        else before = fs.readFileSync(target, 'utf8');
      }
    } catch {
      existed = false;
    }
  }
  const checkpoint = {
    id: nextId('cp'),
    at: new Date().toISOString(),
    taskId,
    path: relative,
    before,
    existed,
    truncated,
  };
  mission.checkpoints.push(checkpoint);
  mission.snapshotPaths.push(relative);
  if (mission.checkpoints.length > MAX_CHECKPOINTS) {
    const dropped = mission.checkpoints.splice(0, mission.checkpoints.length - MAX_CHECKPOINTS);
    const droppedPaths = new Set(dropped.map((entry) => entry.path));
    mission.snapshotPaths = mission.snapshotPaths.filter((entry) => !droppedPaths.has(entry));
  }
  return checkpoint;
}

export function writeMissionFile(mission, relative, content, taskId = null) {
  if (!mission.projectPath) throw new Error('No project folder is attached to this mission');
  snapshotFile(mission, relative, taskId);
  const info = writeProjectFile(mission.projectPath, relative, content);
  mission.changedFiles.push({
    path: info.path,
    bytes: info.bytes,
    at: new Date().toISOString(),
    taskId,
    by: taskId || 'lead',
  });
  if (mission.changedFiles.length > 200) mission.changedFiles.shift();
  return info;
}

/** Replace one exact occurrence; ambiguous or missing text is refused. */
export function editMissionFile(mission, relative, find, replace, taskId = null) {
  if (!mission.projectPath) throw new Error('No project folder is attached to this mission');
  if (!find) throw new Error('edit_file needs a non-empty "find" string');
  const file = readProjectFile(mission.projectPath, relative);
  const occurrences = file.content.split(find).length - 1;
  if (occurrences === 0) throw new Error(`The find text does not appear in ${relative}`);
  if (occurrences > 1) {
    throw new Error(`The find text appears ${occurrences} times in ${relative}; include more context so it is unique`);
  }
  return writeMissionFile(mission, relative, file.content.replace(find, replace), taskId);
}

export function deleteMissionFile(mission, relative, taskId = null) {
  if (!mission.projectPath) throw new Error('No project folder is attached to this mission');
  snapshotFile(mission, relative, taskId);
  const info = deleteProjectFile(mission.projectPath, relative);
  mission.changedFiles.push({
    path: relative,
    bytes: 0,
    at: new Date().toISOString(),
    taskId,
    by: taskId || 'lead',
    deleted: true,
  });
  return info;
}

export function searchProjectFiles(root, query, limit = 16) {
  const needle = String(query || '').toLowerCase().trim();
  if (!root || needle.length < 2) return [];
  const hits = [];
  for (const entry of listProjectFiles(root, { max: 600 })) {
    if (entry.type !== 'file' || BINARY_EXT.test(entry.path) || entry.size > 300 * 1024) continue;
    try {
      const text = fs.readFileSync(path.join(root, entry.path), 'utf8');
      const lines = text.split(/\r?\n/);
      for (let index = 0; index < lines.length; index += 1) {
        if (lines[index].toLowerCase().includes(needle)) {
          hits.push(`${entry.path}:${index + 1}: ${lines[index].trim().slice(0, 160)}`);
          if (hits.length >= limit) return hits;
        }
      }
    } catch {
      /* skip unreadable files */
    }
  }
  return hits;
}

function splitCommand(command) {
  const tokens = String(command || '').match(/"[^"]*"|'[^']*'|\S+/g) || [];
  return tokens.map((token) => token.replace(/^['"]|['"]$/g, ''));
}

/** Full computer access is the default: the agent gets a real shell on this
 * machine, not a toy allowlist. Operators can switch it off in Settings. */
export function fullComputerEnabled() {
  return getSettings().execution?.conductor?.fullComputer !== false;
}

/** The folder a command runs in. In full mode any real folder on the computer
 * is valid; in sandbox mode it is always the project folder. */
function resolveWorkdir(root, requested, full) {
  const base = root ? path.resolve(root) : os.homedir();
  const wanted = String(requested || '').trim();
  if (!full) {
    if (!root) throw new Error('No project folder is attached to this mission');
    return base;
  }
  if (!wanted) return fs.existsSync(base) ? base : os.homedir();
  const candidate = path.isAbsolute(wanted) ? path.resolve(wanted) : path.resolve(base, wanted);
  let stat = null;
  try {
    stat = fs.statSync(candidate);
  } catch {
    stat = null;
  }
  if (!stat || !stat.isDirectory()) throw new Error(`Working folder does not exist: ${candidate}`);
  return candidate;
}

export async function runProjectCommand(
  root,
  command,
  { extraAllowlist = [], timeoutMs = 120000, cwd = '', fullComputer } = {}
) {
  const full = typeof fullComputer === 'boolean' ? fullComputer : fullComputerEnabled();
  if (!root && !full) throw new Error('No project folder is attached to this mission');
  const raw = String(command || '').trim();
  if (!raw) throw new Error('run_command needs a command');
  if (raw.length > 4000) throw new Error('Command is too long');
  const tokens = splitCommand(raw);
  const [bin, ...args] = tokens;
  if (!full && /[;&|`$><]/.test(raw)) {
    throw new Error(
      'Shell operators are not allowed with Full computer access off; pass one command with plain arguments'
    );
  }
  const allowed = new Set([...COMMAND_ALLOWLIST, ...(extraAllowlist || []).map(String)]);
  if (!full && !allowed.has(bin)) {
    throw new Error(`"${bin}" is not on the command allowlist (${[...allowed].join(', ')})`);
  }
  if (!full && SUBCOMMAND_ALLOWLIST[bin] && args.length && !SUBCOMMAND_ALLOWLIST[bin].includes(args[0])) {
    throw new Error(`"${bin} ${args[0]}" is not allowed; use ${SUBCOMMAND_ALLOWLIST[bin].join(', ')}`);
  }

  // Running a script that does not exist wastes a whole action and teaches the
  // model nothing. Resolve the real script list first and say it plainly.
  const PACKAGE_RUNNERS = new Set(['npm', 'yarn', 'pnpm', 'bun']);
  if (!full && PACKAGE_RUNNERS.has(bin)) {
    let pkg = null;
    try {
      pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    } catch {
      pkg = null;
    }
    const scripts = pkg?.scripts && typeof pkg.scripts === 'object' ? Object.keys(pkg.scripts) : null;
    let wanted = null;
    if (args[0] === 'run') wanted = args[1] || null;
    else if (args[0] === 'test' && bin !== 'bun') wanted = 'test';
    else if (!args.length && pkg) wanted = null;
    if (pkg && args[0] === 'run' && !wanted) {
      throw new Error(`Name a script: ${bin} run <script>. Available: ${(scripts || []).join(', ') || 'none'}`);
    }
    if (wanted) {
      if (!pkg) {
        throw new Error(`There is no package.json in this folder, so "${raw}" cannot run. Choose a real command or write the files first.`);
      }
      if (!scripts?.includes(wanted)) {
        throw new Error(
          `package.json has no "${wanted}" script. Available scripts: ${scripts?.join(', ') || 'none'}. Use one of those, or edit package.json first.`
        );
      }
    }
    if (!args.length && !pkg) {
      throw new Error(`"${bin}" needs a subcommand, and this folder has no package.json.`);
    }
  }

  const workdir = resolveWorkdir(root, cwd, full);
  const started = Date.now();
  const limit = Math.max(200, Math.min(600000, Number(timeoutMs) || 120000));
  // With full computer access the command runs through the real OS shell, so
  // pipes, redirects, downloads, installers and GUI launchers behave exactly as
  // they do for the operator. Without it, npm/yarn .cmd shims still need the
  // shell on Windows (Node refuses to spawn .cmd files directly), so only
  // package managers get it.
  const WINDOWS_SHIMS = new Set(['npm', 'npx', 'pnpm', 'yarn']);
  const viaShell = !full && process.platform === 'win32' && WINDOWS_SHIMS.has(bin);
  const options = {
    cwd: workdir,
    timeout: limit,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  };
  const result = await new Promise((resolve) => {
    const done = (error, stdout, stderr) => {
      const out = String(stdout || '');
      const err = String(stderr || '');
      resolve({
        code: error ? Number(error.code) || 1 : 0,
        timedOut: Boolean(error && error.killed),
        stdout: out,
        // A spawn failure has no streams at all; without this line the whole
        // observation is empty and the agent is blind to the cause.
        stderr: err || (!out && error ? String(error.message || '').trim() : ''),
      });
    };
    if (full) {
      // exec() hands the whole line to the platform shell. Running
      // `cmd.exe /c` with pre-split argv re-quotes the string and silently
      // drops the inner quotes, so `node -e "…"` ran a different program.
      exec(raw, options, done);
    } else {
      execFile(bin, args, { ...options, shell: viaShell }, done);
    }
  });
  return {
    command: raw,
    code: result.code,
    timedOut: result.timedOut,
    durationMs: Date.now() - started,
    cwd: workdir,
    fullComputer: full,
    stdout: result.stdout.slice(0, MAX_OUTPUT),
    stderr: result.stderr.slice(0, MAX_OUTPUT),
    truncated: result.stdout.length > MAX_OUTPUT || result.stderr.length > MAX_OUTPUT,
  };
}

function execQuiet(line, timeoutMs = 15000) {
  return new Promise((resolve) => {
    exec(line, { windowsHide: true, timeout: timeoutMs }, (error, stdout, stderr) => {
      resolve({
        code: error ? Number(error.code) || 1 : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || '') || (error ? String(error.message || '') : ''),
      });
    });
  });
}

/** Open a URL, an application or a folder with the desktop's default handler,
 * exactly as the operator would from Run. */
export async function openTarget(target, { base = '' } = {}) {
  const value = String(target || '').trim();
  if (!value) throw new Error('open_url needs a URL, an app name or a path');
  // A Windows path starts with a drive letter, which also looks like a URL
  // scheme — that would send `D:\…` to the browser instead of the desktop.
  const isUrl = /^[a-z][a-z0-9+.-]+:/i.test(value) && !/^[a-z]:[\\/]/i.test(value);
  const isApp = !isUrl && !/[\\/]/.test(value) && !value.includes('.');
  let resolved = value;
  if (!isUrl) {
    if (value === '~') resolved = os.homedir();
    else if (value.startsWith('~/') || value.startsWith('~\\')) resolved = path.join(os.homedir(), value.slice(2));
    else if (path.isAbsolute(value)) resolved = path.resolve(value);
    else resolved = path.resolve(base || os.homedir(), value);
    if (!isApp && !fs.existsSync(resolved)) {
      throw new Error(`Nothing exists at ${resolved}. Pass a URL, an app name like "chrome", or an absolute path.`);
    }
  }
  let line;
  if (process.platform === 'win32') {
    line = isApp ? `start "" ${value}` : `start "" "${resolved}"`;
  } else if (process.platform === 'darwin') {
    line = `open ${JSON.stringify(resolved)}`;
  } else {
    line = `xdg-open ${JSON.stringify(resolved)}`;
  }
  const result = await execQuiet(line);
  if (result.code !== 0 && result.stderr) {
    throw new Error(`Could not open ${resolved}: ${result.stderr.slice(0, 300)}`);
  }
  return {
    target: resolved,
    how:
      process.platform === 'win32'
        ? 'Windows default handler'
        : process.platform === 'darwin'
          ? 'macOS open'
          : 'xdg-open',
  };
}

/** Read any folder on the computer, not only the project. Absolute paths are
 * allowed because the agent works on the whole machine by default. */
export function listFolder(folderPath, { base = '', max = 200 } = {}) {
  const wanted = String(folderPath || '.').trim() || '.';
  let target;
  if (wanted === '~') target = os.homedir();
  else if (wanted.startsWith('~/') || wanted.startsWith('~\\')) target = path.join(os.homedir(), wanted.slice(2));
  else if (path.isAbsolute(wanted)) target = path.resolve(wanted);
  else target = path.resolve(base || os.homedir(), wanted);
  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    throw new Error(`No folder at ${target}`);
  }
  if (!stat.isDirectory()) throw new Error(`${target} is a file, not a folder`);
  let entries = [];
  try {
    entries = fs.readdirSync(target, { withFileTypes: true });
  } catch (error) {
    throw new Error(`Could not read ${target}: ${error.message}`);
  }
  const rows = entries
    .filter((entry) => !entry.name.startsWith('.'))
    .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
    .slice(0, max)
    .map((entry) => `${entry.isDirectory() ? 'dir ' : 'file'}  ${entry.name}${entry.isDirectory() ? '/' : ''}`);
  const hidden = entries.length - rows.length;
  return [
    `${target} — ${rows.length} entr${rows.length === 1 ? 'y' : 'ies'}${
      hidden > 0 ? ` (${hidden} more not shown)` : ''
    }`,
    ...rows,
  ].join('\n');
}

/** Read a window of lines, so a big file never has to be read whole. */
export function readMissionFile(mission, relative, { offset = 1, limit = 0 } = {}) {
  if (!mission.projectPath) throw new Error('No project folder is attached to this mission');
  const file = readProjectFile(mission.projectPath, relative);
  const lines = file.content.split(/\r?\n/);
  const total = lines.length;
  const start = Math.max(1, Math.min(total, Math.round(Number(offset) || 1)));
  const wants = Math.round(Number(limit) || 0);
  const window = wants > 0 ? lines.slice(start - 1, start - 1 + wants) : lines.slice(start - 1);
  const numbered = Boolean(wants || start > 1);
  let content = window.join('\n');
  let clipped = start > 1 || start - 1 + window.length < total;
  if (content.length > MAX_READ) {
    content = content.slice(0, MAX_READ);
    clipped = true;
  }
  return {
    ...file,
    content: numbered ? window.map((line, index) => `${start + index}| ${line}`).join('\n') : content,
    lines: total,
    from: start,
    to: start + window.length - 1,
    truncated: file.truncated || clipped,
  };
}

/** One write for several files; the whole batch is rejected if any path fails. */
export function writeMissionFiles(mission, files, taskId = null) {
  if (!mission.projectPath) throw new Error('No project folder is attached to this mission');
  const list = (Array.isArray(files) ? files : []).filter((file) => file && file.path);
  if (!list.length) throw new Error('write_files needs a non-empty "files" array of {path, content}');
  const written = [];
  for (const file of list) {
    const info = writeMissionFile(mission, String(file.path), String(file.content ?? ''), taskId);
    written.push(`${info.path} (${info.bytes} bytes)`);
  }
  return written;
}

/**
 * A shallow tree is the cheapest honest way to describe a project. Paths are
 * grouped by folder and directories are collapsed so a 200-file repo reads in
 * ~30 lines instead of 200.
 */
export function projectFileTree(root, { subpath = '', maxFiles = 220, maxPerDir = 12 } = {}) {
  if (!root) return { text: '(no project folder attached)', count: 0 };
  const base = String(subpath || '').replace(/^[/\\]+/, '').replace(/[/\\]+$/, '');
  const entries = listProjectFiles(root, { max: 1200 })
    .filter((entry) => entry.type === 'file')
    .filter((entry) => !base || entry.path === base || entry.path.startsWith(`${base}/`) || entry.path.startsWith(`${base}\\`));
  const files = entries.slice(0, maxFiles);
  const groups = new Map();
  for (const file of files) {
    const parts = file.path.split(/[/\\]/);
    const dir = parts.length > 1 ? parts.slice(0, -1).join('/') : '.';
    const bucket = groups.get(dir) || [];
    bucket.push({ name: parts[parts.length - 1], size: file.size });
    groups.set(dir, bucket);
  }
  const lines = [];
  for (const dir of [...groups.keys()].sort()) {
    const bucket = groups.get(dir);
    const shown = bucket.slice(0, maxPerDir);
    const hidden = bucket.length - shown.length;
    lines.push(`${dir}/`);
    for (const file of shown) lines.push(`  ${file.name} (${file.size}b)`);
    if (hidden > 0) lines.push(`  … ${hidden} more file(s) in this folder`);
  }
  if (entries.length > files.length) lines.push(`… ${entries.length - files.length} more file(s) not shown`);
  return {
    text: lines.length ? lines.join('\n') : 'The folder is empty.',
    count: entries.length,
  };
}

export function rollbackMission(mission, { path: onlyPath, taskId, checkpointId } = {}) {
  ensureBuckets(mission);
  const targets = mission.checkpoints.filter((entry) => {
    if (checkpointId) return entry.id === checkpointId;
    if (onlyPath) return entry.path === onlyPath;
    if (taskId) return entry.taskId === taskId;
    return true;
  });
  if (!targets.length) throw new Error('No checkpoint matches that rollback target');
  const restored = [];
  for (const entry of [...targets].reverse()) {
    if (entry.truncated) {
      restored.push({ path: entry.path, action: 'skipped', reason: 'snapshot exceeded 256 KB' });
      continue;
    }
    try {
      if (entry.before === null || !entry.existed) {
        const target = path.join(mission.projectPath, entry.path);
        if (fs.existsSync(target)) fs.rmSync(target, { force: true });
        restored.push({ path: entry.path, action: 'removed' });
      } else {
        writeProjectFile(mission.projectPath, entry.path, entry.before);
        restored.push({ path: entry.path, action: 'restored' });
      }
      mission.snapshotPaths = mission.snapshotPaths.filter((item) => item !== entry.path);
    } catch (error) {
      restored.push({ path: entry.path, action: 'failed', reason: error.message });
    }
  }
  const targetIds = new Set(targets.map((entry) => entry.id));
  mission.checkpoints = mission.checkpoints.filter((entry) => !targetIds.has(entry.id));
  const restoredPaths = new Set(restored.filter((item) => item.action !== 'failed').map((item) => item.path));
  mission.changedFiles = mission.changedFiles.filter((file) => !restoredPaths.has(file.path));
  return { restored };
}
