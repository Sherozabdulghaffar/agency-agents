// Agency OS desktop shell. Starts the local orchestration engine as a child
// process on a private loopback port and renders the built UI in a native
// window — no browser tab, no manual server start.

import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findRunningEngine, releaseLock } from '../server/instance.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..');

const PACKAGED = app.isPackaged;
// Mutable state must never live inside the install directory (or app.asar).
const DATA_DIR = PACKAGED ? path.join(app.getPath('userData'), 'data') : path.join(APP_ROOT, 'data');
const LOG_FILE = path.join(DATA_DIR, 'desktop.log');
const AGENT_ROOT = PACKAGED ? path.join(process.resourcesPath, 'agency') : path.resolve(APP_ROOT, '..');
const WORKSPACE_DIR = PACKAGED
  ? path.join(app.getPath('documents'), 'Agency Workspace')
  : path.join(APP_ROOT, 'workspace');

let mainWindow = null;
let serverProcess = null;
let serverPort = null;

function log(message) {
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${message}\n`);
  } catch {
    /* logging must never break startup */
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function waitForServer(url, timeoutMs = 30000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(`${url}/api/health`, { cache: 'no-store' });
      if (response.ok) return true;
    } catch {
      /* engine not listening yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

function startServer(port) {
  log(`Starting engine on 127.0.0.1:${port}`);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(WORKSPACE_DIR, { recursive: true });
  serverProcess = spawn(process.execPath, [path.join(APP_ROOT, 'server', 'index.js')], {
    // cwd cannot point inside app.asar, so packaged builds run from the exe dir.
    cwd: PACKAGED ? path.dirname(process.execPath) : APP_ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      AGENCY_DESKTOP: '1',
      AGENCY_DATA_DIR: DATA_DIR,
      AGENCY_AGENT_ROOT: AGENT_ROOT,
      AGENCY_WORKSPACE_DIR: WORKSPACE_DIR,
      ELECTRON_RUN_AS_NODE: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  serverProcess.stdout?.on('data', (chunk) => log(`engine: ${chunk.toString().trim()}`));
  serverProcess.stderr?.on('data', (chunk) => log(`engine error: ${chunk.toString().trim()}`));
  const childPid = serverProcess.pid;
  serverProcess.on('exit', (code) => {
    log(`Engine exited with code ${code}`);
    // Engine processes release their own lock on a clean exit; a killed one
    // leaves it behind, so drop it if it still points at this child.
    if (childPid) releaseLock(childPid);
    serverProcess = null;
  });
}

function stopServer() {
  if (!serverProcess) return;
  try {
    serverProcess.kill();
  } catch {
    /* already stopped */
  }
  serverProcess = null;
}

function createWindow(url) {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1040,
    minHeight: 680,
    backgroundColor: '#0a0c0b',
    title: 'Agency OS',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:/i.test(target)) shell.openExternal(target);
    return { action: 'deny' };
  });

  mainWindow.loadURL(url);
}

ipcMain.handle('pick-folder', async () => {
  if (!mainWindow) return null;
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose a project folder',
    buttonLabel: 'Use this folder',
    properties: ['openDirectory', 'createDirectory'],
  });
  return result.canceled ? null : result.filePaths[0] || null;
});

ipcMain.handle('open-path', async (event, target) => {
  if (typeof target !== 'string' || !path.isAbsolute(target)) return 'Invalid path';
  if (!fs.existsSync(target)) return 'Path does not exist';
  return shell.openPath(target);
});

ipcMain.handle('open-external', async (event, target) => {
  if (typeof target !== 'string' || !/^https?:/i.test(target)) return false;
  await shell.openExternal(target);
  return true;
});

async function boot() {
  const distIndex = path.join(APP_ROOT, 'dist', 'index.html');
  if (!process.env.AGENCY_DESKTOP_URL && !fs.existsSync(distIndex)) {
    dialog.showErrorBox(
      'Agency OS is not built yet',
      'The UI bundle is missing. Run "npm run desktop" (which builds first) from the studio folder.'
    );
    app.quit();
    return;
  }

  if (process.env.AGENCY_DESKTOP_URL) {
    createWindow(process.env.AGENCY_DESKTOP_URL);
    return;
  }

  // A dev server (or another desktop launch) may already own state.json.
  // Reuse that engine instead of starting a second writer.
  const existing = await findRunningEngine({ waitMs: 3000 });
  if (existing?.healthy) {
    log(`Reusing the engine already running at ${existing.url}`);
    serverPort = existing.port;
    createWindow(existing.url);
    return;
  }

  serverPort = await freePort();
  startServer(serverPort);
  const url = `http://127.0.0.1:${serverPort}`;
  const ready = await waitForServer(url);
  if (!ready) {
    dialog.showErrorBox(
      'Agency OS could not start',
      `The local engine did not answer. See ${LOG_FILE} for details.`
    );
    stopServer();
    app.quit();
    return;
  }
  createWindow(url);
}

app.setAppUserModelId('com.shahroz.agencyos');

if (!app.requestSingleInstanceLock()) {
  // A second window would spawn a second engine against the same state file.
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady().then(boot).catch((error) => {
    log(`Boot failure: ${error.stack || error.message}`);
    dialog.showErrorBox('Agency OS failed to start', String(error.message || error));
    app.quit();
  });
}

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0 && serverPort) {
    createWindow(`http://127.0.0.1:${serverPort}`);
  }
});

app.on('window-all-closed', () => {
  stopServer();
  app.quit();
});

app.on('before-quit', stopServer);
