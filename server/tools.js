// Real workspace tools. Every path is resolved inside the project folder so an
// agent (or a model reply) can never read or write outside the folder the user
// selected in the app.

import fs from 'node:fs';
import path from 'node:path';

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  '.cache',
  '.turbo',
  'dist',
  'build',
  'coverage',
  '.svelte-kit',
  '__pycache__',
  '.venv',
]);

const MAX_READ_BYTES = 400 * 1024;
const MAX_WRITE_BYTES = 1024 * 1024;

const toPosix = (value) => value.split(path.sep).join('/');

export function resolveInside(root, relative = '.') {
  if (!root) throw new Error('No project folder is selected');
  const rootAbs = path.resolve(root);
  const cleaned = String(relative || '.').replace(/^[\\/]+/, '');
  const target = path.resolve(rootAbs, cleaned);
  if (target !== rootAbs && !target.startsWith(rootAbs + path.sep)) {
    throw new Error(`Path "${relative}" escapes the project folder`);
  }
  return target;
}

export function ensureDir(dir) {
  if (!dir) throw new Error('A folder path is required');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function assertWritableRelative(relative) {
  const value = String(relative || '').trim();
  if (!value) throw new Error('A file path is required');
  if (value.length > 240) throw new Error('File path is too long');
  if (path.isAbsolute(value)) throw new Error('Use a path relative to the project folder');
  const normalized = value.replace(/\\/g, '/');
  if (normalized.split('/').some((part) => part === '..')) {
    throw new Error('Path traversal is not allowed');
  }
  if (normalized.startsWith('.git/') || normalized === '.git') {
    throw new Error('Refusing to write inside .git');
  }
  return normalized.replace(/^\.\//, '');
}

/** Write a UTF-8 file (creating folders) inside the project root. */
export function writeProjectFile(root, relative, content = '') {
  const safeRelative = assertWritableRelative(relative);
  const target = resolveInside(root, safeRelative);
  const rootAbs = path.resolve(root);
  if (target === rootAbs) throw new Error('A file path is required');
  const text = String(content ?? '');
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > MAX_WRITE_BYTES) {
    throw new Error(`File "${safeRelative}" is larger than 1 MB`);
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text, 'utf8');
  return { path: safeRelative, bytes };
}

export function readProjectFile(root, relative) {
  const safeRelative = assertWritableRelative(relative);
  const target = resolveInside(root, safeRelative);
  const stat = fs.statSync(target);
  if (!stat.isFile()) throw new Error('Not a file');
  const truncated = stat.size > MAX_READ_BYTES;
  const buffer = Buffer.alloc(Math.min(stat.size, MAX_READ_BYTES));
  const fd = fs.openSync(target, 'r');
  try {
    fs.readSync(fd, buffer, 0, buffer.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  return {
    path: safeRelative,
    content: buffer.toString('utf8'),
    size: stat.size,
    modified: stat.mtime.toISOString(),
    truncated,
  };
}

export function listProjectFiles(root, { max = 600 } = {}) {
  const base = path.resolve(root);
  const out = [];
  const walk = (dir, depth) => {
    if (out.length >= max || depth > 6) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort(
      (a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name)
    );
    for (const entry of entries) {
      if (out.length >= max) return;
      if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const rel = toPosix(path.relative(base, full));
      if (entry.isDirectory()) {
        out.push({ path: rel, type: 'dir' });
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        let size = 0;
        let modified = null;
        try {
          const stat = fs.statSync(full);
          size = stat.size;
          modified = stat.mtime.toISOString();
        } catch {
          /* file may disappear during scan */
        }
        out.push({ path: rel, type: 'file', size, modified });
      }
    }
  };
  if (fs.existsSync(base)) walk(base, 0);
  return out;
}

export function deleteProjectFile(root, relative) {
  const safeRelative = assertWritableRelative(relative);
  const target = resolveInside(root, safeRelative);
  if (target === path.resolve(root)) throw new Error('Refusing to delete the project folder');
  if (!fs.existsSync(target)) throw new Error('File not found');
  fs.rmSync(target, { recursive: true, force: true });
  return { path: safeRelative };
}

/**
 * The file protocol agents use:
 *
 * ```file:src/index.html
 * ...complete file contents...
 * ```
 *
 * Returns one entry per path; the last block for a path wins.
 */
export function extractFileBlocks(text) {
  if (!text) return [];
  const blocks = new Map();
  const fence = /```[^\n`]*?file:([^\n`]+)\n([\s\S]*?)```/gi;
  let match;
  while ((match = fence.exec(text)) !== null) {
    const rawPath = match[1]
      .trim()
      .replace(/^["'<[(]+/, '')
      .replace(/["'>\])]+$/, '')
      .trim();
    const content = match[2].replace(/\r\n/g, '\n').replace(/^\n/, '');
    if (!rawPath) continue;
    try {
      const safeRelative = assertWritableRelative(rawPath);
      if (Buffer.byteLength(content, 'utf8') > MAX_WRITE_BYTES) continue;
      blocks.set(safeRelative, content);
    } catch {
      /* ignore unsafe paths emitted by a model */
    }
  }
  return [...blocks.entries()].map(([filePath, content]) => ({ path: filePath, content }));
}

export function safeJoinForDisplay(root, relative) {
  try {
    return resolveInside(root, relative);
  } catch {
    return null;
  }
}
