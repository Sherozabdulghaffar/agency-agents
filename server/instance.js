// Single-writer engine registry.
//
// `data/state.json` may only be written by one engine process. The desktop
// shell therefore reuses an engine that is already running instead of starting
// a second one, and a plain `npm run dev` / `npm start` that finds a live
// engine forwards to it rather than opening a competing writer.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = process.env.AGENCY_DATA_DIR
  ? path.resolve(process.env.AGENCY_DATA_DIR)
  : path.join(__dirname, '..', 'data');
export const LOCK_FILE = path.join(DATA_DIR, 'engine.lock');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function engineUrl(port, host = '127.0.0.1') {
  const loopback = !host || host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  return `http://${loopback}:${port}`;
}

export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return error.code === 'EPERM';
  }
}

export function readLock() {
  try {
    const parsed = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    if (!Number.isInteger(parsed.pid) || typeof parsed.url !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

async function answers(url, timeoutMs = 1500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${url}/api/health`, {
      signal: controller.signal,
      cache: 'no-store',
    });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The engine that currently owns the state file, or null.
 * A lock left behind by a dead process is removed.
 */
export async function findRunningEngine({ waitMs = 0 } = {}) {
  const lock = readLock();
  if (!lock) return null;

  if (lock.pid !== process.pid && !processAlive(lock.pid)) {
    releaseLock(lock.pid);
    return null;
  }

  const deadline = Date.now() + Math.max(0, waitMs);
  for (;;) {
    if (await answers(lock.url)) return { ...lock, healthy: true };
    if (Date.now() >= deadline) return { ...lock, healthy: false };
    await sleep(200);
  }
}

export function releaseLock(pid = process.pid) {
  const lock = readLock();
  // Never remove a lock another live process took over.
  if (lock && lock.pid !== pid) return false;
  try {
    fs.unlinkSync(LOCK_FILE);
    return true;
  } catch {
    return false;
  }
}

function lockRecord({ port = null, host = '127.0.0.1', url = null } = {}) {
  return {
    pid: process.pid,
    port,
    host,
    url: url || (port ? engineUrl(port, host) : null),
    startedAt: new Date().toISOString(),
    token: crypto.randomUUID(),
  };
}

/**
 * Atomically create the lock. Returns the record, or null when another
 * process already holds it.
 */
export function claimLock(meta = {}) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const record = lockRecord(meta);
  const body = JSON.stringify(record, null, 2);
  const tmp = `${LOCK_FILE}.${process.pid}.${record.token}.tmp`;
  fs.writeFileSync(tmp, body);
  try {
    // Hard links are atomic and refuse to replace an existing lock, so two
    // engines booting at the same moment cannot both win.
    fs.linkSync(tmp, LOCK_FILE);
    return record;
  } catch (error) {
    if (error.code === 'EEXIST') return null;
    try {
      fs.writeFileSync(LOCK_FILE, body, { flag: 'wx' });
      return record;
    } catch (inner) {
      if (inner.code === 'EEXIST') return null;
      throw inner;
    }
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* temp file cleanup is best effort */
    }
  }
}

/** Refresh the lock (e.g. with the real port once the server is listening). */
export function updateLock(patch = {}) {
  const lock = readLock();
  if (!lock || lock.pid !== process.pid) return null;
  const record = { ...lock, ...patch, pid: process.pid };
  const tmp = `${LOCK_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2));
  fs.renameSync(tmp, LOCK_FILE);
  return record;
}

/**
 * Stay reachable on `port` while the real engine keeps serving `target`.
 * Used when a second `npm run dev` starts: no second writer, but the UI and
 * the Vite proxy still have something to talk to.
 */
export function forwardToEngine({ target, port, host = '127.0.0.1' }) {
  return new Promise((resolve, reject) => {
    const upstreamUrl = new URL(target);
    const server = http.createServer((req, res) => {
      const upstream = http.request(
        {
          hostname: upstreamUrl.hostname,
          port: upstreamUrl.port,
          method: req.method,
          path: req.url,
          headers: { ...req.headers, host: upstreamUrl.host },
        },
        (response) => {
          res.writeHead(response.statusCode || 502, response.headers);
          response.pipe(res);
        }
      );
      upstream.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
        }
        res.end(JSON.stringify({ error: `The engine at ${target} stopped responding.` }));
      });
      req.pipe(upstream);
    });
    server.on('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}
