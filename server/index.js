import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  loadAgents,
  agentSummary,
  divisionSummary,
  findAgent,
  REPO_ROOT,
} from './catalog.js';
import {
  getSettings,
  updateSettings,
  publicSettings,
  resetSettings,
  clearData,
  exportConfig,
  listRuns,
  getRun,
  listTemplates,
  saveTemplate,
  deleteTemplate,
  getTemplate,
  listProjects,
  getProject,
  createProject,
  updateProject,
  deleteProject,
  setActiveProject,
  listChats,
  getChat,
  createChat,
  updateChat,
  deleteChat,
  listMissions,
  getMission,
  deleteMission,
  flush,
} from './store.js';
import {
  LOCK_FILE,
  claimLock,
  engineUrl,
  findRunningEngine,
  forwardToEngine,
  releaseLock,
  updateLock,
} from './instance.js';
import {
  ensureDir,
  listProjectFiles,
  readProjectFile,
  writeProjectFile,
  deleteProjectFile,
} from './tools.js';
import { sendChatMessage, approvePrompt, rejectPrompt } from './chat.js';
import { subscribeMission } from './missionbus.js';
import {
  startMission,
  pauseMission,
  resumeMission,
  cancelMission,
  retryMission,
  steerMission,
  steerMissionTask,
  answerMission,
  rollbackMissionFiles,
  missionStats,
} from './conductor.js';
import { meterSnapshot } from './meter.js';
import { allPresets } from './presets.js';
import { createPlan, planPublic } from './planner.js';
import {
  startRun,
  answerRun,
  pauseRun,
  resumeRun,
  rollbackRun,
  cancelRun,
  removeRun,
  subscribeRun,
} from './engine.js';
import { describeRoutes, liveCapable, testProvider } from './ai.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const requestedPort = Number(process.env.PORT);
const PORT = Number.isInteger(requestedPort) && requestedPort > 0 ? requestedPort : 4321;
const HOST = process.env.HOST || '127.0.0.1';

app.use(express.json({ limit: '6mb' }));

app.get('/api/health', (req, res) => {
  const agents = loadAgents();
  const settings = getSettings();
  res.json({
    ok: true,
    service: 'agency-os',
    agents: agents.length,
    divisions: divisionSummary().length,
    presets: allPresets().length,
    runs: listRuns().length,
    projects: listProjects().length,
    mode: settings.mode,
    app: settings.app,
    execution: settings.execution,
    live: liveCapable(settings),
    routes: describeRoutes(settings),
    meter: meterSnapshot(settings),
    repoRoot: REPO_ROOT,
    computer: {
      platform: process.platform,
      home: os.homedir(),
      fullComputer: settings.execution?.conductor?.fullComputer !== false,
      shell: process.env.ComSpec || (process.platform === 'win32' ? 'cmd.exe' : '/bin/sh'),
    },
    time: new Date().toISOString(),
  });
});

app.get('/api/agents', (req, res) => {
  const search = String(req.query.search || '').trim().toLowerCase();
  const division = String(req.query.division || '').trim();
  let agents = loadAgents();
  if (division) agents = agents.filter((a) => a.division === division);
  if (search) {
    agents = agents.filter((a) =>
      `${a.name} ${a.description} ${a.vibe} ${a.divisionLabel} ${a.tools}`
        .toLowerCase()
        .includes(search)
    );
  }
  res.json({
    total: loadAgents().length,
    filtered: agents.length,
    agents: agents.map(agentSummary),
  });
});

app.get('/api/agents/:slug', (req, res) => {
  const agent = loadAgents().find((a) => a.slug === req.params.slug);
  if (!agent) return res.status(404).json({ error: 'Agent not found' });
  res.json({ ...agentSummary(agent), prompt: agent.prompt });
});

app.get('/api/divisions', (req, res) => {
  res.json({ divisions: divisionSummary() });
});

app.get('/api/presets', (req, res) => {
  res.json({ presets: allPresets() });
});

app.get('/api/presets/:id', (req, res) => {
  const preset = allPresets().find((p) => p.id === req.params.id);
  if (!preset) return res.status(404).json({ error: 'Preset not found' });
  res.json({ preset });
});

app.get('/api/settings', (req, res) => {
  res.json({
    settings: publicSettings(),
    routes: describeRoutes(getSettings()),
    live: liveCapable(getSettings()),
  });
});

app.put('/api/settings', (req, res) => {
  const settings = updateSettings(req.body || {});
  res.json({
    settings: publicSettings(),
    routes: describeRoutes(settings),
    live: liveCapable(settings),
  });
});

app.get('/api/export', (req, res) => {
  res.json(exportConfig());
});

app.post('/api/import', (req, res) => {
  const incoming = req.body?.settings || req.body || {};
  if (!incoming || typeof incoming !== 'object') {
    return res.status(400).json({ error: 'A settings object is required' });
  }
  const settings = updateSettings(incoming);
  res.json({
    settings: publicSettings(),
    routes: describeRoutes(settings),
    live: liveCapable(settings),
  });
});

app.post('/api/settings/reset', (req, res) => {
  const settings = resetSettings();
  res.json({
    settings: publicSettings(),
    routes: describeRoutes(settings),
    live: liveCapable(settings),
  });
});

app.post('/api/data/clear', (req, res) => {
  const result = clearData({
    runs: Boolean(req.body?.runs),
    templates: Boolean(req.body?.templates),
  });
  res.json({ ok: true, remaining: result });
});

app.post('/api/settings/test', async (req, res) => {
  const providerId = req.body?.provider;
  if (!providerId) return res.status(400).json({ error: 'provider is required' });
  try {
    const result = await testProvider(getSettings(), providerId);
    res.json(result);
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

app.post('/api/plan', async (req, res) => {
  try {
    const plan = await createPlan({ ...req.body, settings: getSettings() });
    res.json({ plan: planPublic(plan) });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/runs', async (req, res) => {
  try {
    const run = await startRun(req.body || {});
    res.status(201).json({ run });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.get('/api/runs', (req, res) => {
  res.json({ runs: listRuns() });
});

app.get('/api/runs/:id', (req, res) => {
  const run = getRun(req.params.id);
  if (!run) return res.status(404).json({ error: 'Run not found' });
  res.json({ run });
});

app.get('/api/runs/:id/events', (req, res) => {
  const run = getRun(req.params.id);
  if (!run) return res.status(404).json({ error: 'Run not found' });

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(`retry: 2000\n\n`);
  res.write(`event: snapshot\ndata: ${JSON.stringify({ run })}\n\n`);

  const unsubscribe = subscribeRun(req.params.id, (event) => {
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  });
  const keepAlive = setInterval(() => res.write(': keepalive\n\n'), 15000);
  req.on('close', () => {
    clearInterval(keepAlive);
    unsubscribe();
  });
});

app.post('/api/runs/:id/answers', async (req, res) => {
  try {
    const run = await answerRun(req.params.id, req.body?.answers || []);
    res.json({ run });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/runs/:id/pause', (req, res) => {
  try {
    const run = pauseRun(req.params.id);
    if (!run) return res.status(404).json({ error: 'Run not found' });
    res.json({ run });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/runs/:id/resume', (req, res) => {
  try {
    const run = resumeRun(req.params.id);
    if (!run) return res.status(404).json({ error: 'Run not found' });
    res.json({ run });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/runs/:id/rollback', (req, res) => {
  try {
    const run = rollbackRun(req.params.id, req.body?.stepId);
    if (!run) return res.status(404).json({ error: 'Run not found' });
    res.json({ run });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/runs/:id/cancel', (req, res) => {
  const run = cancelRun(req.params.id);
  if (!run) return res.status(404).json({ error: 'Run not found' });
  res.json({ run });
});

app.delete('/api/runs/:id', (req, res) => {
  if (!getRun(req.params.id)) return res.status(404).json({ error: 'Run not found' });
  removeRun(req.params.id);
  res.json({ ok: true });
});

app.get('/api/templates', (req, res) => {
  res.json({ templates: listTemplates() });
});

app.post('/api/templates', (req, res) => {
  const { name, mission, plan } = req.body || {};
  if (!name || !plan?.steps?.length) {
    return res.status(400).json({ error: 'name and a plan with steps are required' });
  }
  const template = {
    id: crypto.randomUUID(),
    name: String(name).slice(0, 90),
    mission: String(mission || '').slice(0, 4000),
    createdAt: new Date().toISOString(),
    steps: plan.steps.map((step) => ({
      agentSlug: step.agentSlug,
      agentName: step.agentName,
      title: step.title,
      task: step.task,
      gate: Boolean(step.gate),
      dependsOn: (step.dependsOn || []).map((dep) => {
        if (typeof dep === 'number') return dep;
        const index = plan.steps.findIndex((s) => s.id === dep);
        return index === -1 ? null : index;
      }).filter((n) => n !== null),
    })),
  };
  saveTemplate(template);
  res.status(201).json({ template });
});

app.get('/api/templates/:id', (req, res) => {
  const template = getTemplate(req.params.id);
  if (!template) return res.status(404).json({ error: 'Template not found' });
  res.json({ template });
});

app.delete('/api/templates/:id', (req, res) => {
  deleteTemplate(req.params.id);
  res.json({ ok: true });
});

/* ----------------------------- file system ----------------------------- */

/** Places the folder picker offers first: drives on Windows, then the folders
 * people actually keep projects in. */
function folderPlaces() {
  const places = [];
  if (process.platform === 'win32') {
    for (let code = 65; code <= 90; code += 1) {
      const letter = String.fromCharCode(code);
      const root = `${letter}:\\`;
      try {
        if (fs.existsSync(root)) places.push({ name: `${letter}:`, path: root, kind: 'drive' });
      } catch {
        /* drive is not readable */
      }
    }
  } else {
    places.push({ name: '/', path: '/', kind: 'drive' });
  }
  const home = os.homedir();
  for (const [name, target] of [
    ['Home', home],
    ['Desktop', path.join(home, 'Desktop')],
    ['Documents', path.join(home, 'Documents')],
    ['Downloads', path.join(home, 'Downloads')],
    ['Videos', path.join(home, 'Videos')],
    ['Agency Workspace', process.env.AGENCY_WORKSPACE_DIR || path.join(__dirname, '..', 'workspace')],
  ]) {
    try {
      if (fs.statSync(target).isDirectory()) places.push({ name, path: target, kind: 'place' });
    } catch {
      /* folder is not there */
    }
  }
  const seen = new Set();
  return places.filter((entry) => (seen.has(entry.path) ? false : seen.add(entry.path)));
}

/** Browse the real computer so a project can be any folder, not one fixed path. */
app.get('/api/fs/browse', (req, res) => {
  const home = os.homedir();
  const requested = String(req.query.path || '').trim();
  const target = requested ? path.resolve(requested) : home;
  try {
    if (!fs.statSync(target).isDirectory()) return res.status(400).json({ error: 'That path is not a folder' });
  } catch {
    return res.status(404).json({ error: `Folder not found: ${target}` });
  }
  let entries = [];
  try {
    entries = fs
      .readdirSync(target, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => path.join(target, entry.name))
      .sort((a, b) => a.localeCompare(b));
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
  const parent = path.dirname(target);
  res.json({
    path: target,
    home,
    parent: parent === target ? null : parent,
    places: folderPlaces(),
    entries: entries.map((full) => ({ name: path.basename(full), path: full })),
  });
});

/* ------------------------------- projects ------------------------------ */

app.get('/api/projects', (req, res) => {
  res.json({ projects: listProjects() });
});

app.post('/api/projects', (req, res) => {
  const folder = String(req.body?.path || '').trim();
  if (!folder) return res.status(400).json({ error: 'A folder path is required' });
  try {
    const resolved = path.resolve(folder);
    ensureDir(resolved);
    const project = createProject({
      name: req.body?.name,
      path: resolved,
      description: req.body?.description,
    });
    res.status(201).json({ project });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.patch('/api/projects/:id', (req, res) => {
  const project = updateProject(req.params.id, req.body || {});
  if (!project) return res.status(404).json({ error: 'Project not found' });
  res.json({ project });
});

app.delete('/api/projects/:id', (req, res) => {
  if (!getProject(req.params.id)) return res.status(404).json({ error: 'Project not found' });
  deleteProject(req.params.id);
  res.json({ ok: true });
});

app.post('/api/projects/:id/activate', (req, res) => {
  res.json({ activeProjectId: setActiveProject(req.params.id) });
});

function requireProject(req, res) {
  const project = getProject(req.params.id);
  if (!project) {
    res.status(404).json({ error: 'Project not found' });
    return null;
  }
  return project;
}

app.get('/api/projects/:id/files', (req, res) => {
  const project = requireProject(req, res);
  if (!project) return;
  try {
    res.json({ project, files: listProjectFiles(project.path) });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.get('/api/projects/:id/file', (req, res) => {
  const project = requireProject(req, res);
  if (!project) return;
  try {
    res.json({ file: readProjectFile(project.path, String(req.query.path || '')) });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.put('/api/projects/:id/file', (req, res) => {
  const project = requireProject(req, res);
  if (!project) return;
  try {
    const content = req.body?.content ?? '';
    const info = writeProjectFile(project.path, req.body?.path, content);
    res.json({ file: { ...info, content } });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.delete('/api/projects/:id/file', (req, res) => {
  const project = requireProject(req, res);
  if (!project) return;
  try {
    deleteProjectFile(project.path, String(req.query.path || ''));
    res.json({ ok: true });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

/* -------------------------------- chats -------------------------------- */

app.get('/api/chats', (req, res) => {
  res.json({ chats: listChats(req.query.projectId ? String(req.query.projectId) : null) });
});

app.post('/api/chats', (req, res) => {
  try {
    const chat = createChat({ projectId: req.body?.projectId, title: req.body?.title });
    res.status(201).json({ chat });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.get('/api/chats/:id', (req, res) => {
  const chat = getChat(req.params.id);
  if (!chat) return res.status(404).json({ error: 'Chat not found' });
  res.json({ chat, project: getProject(chat.projectId) || null });
});

app.patch('/api/chats/:id', (req, res) => {
  const chat = updateChat(req.params.id, req.body || {});
  if (!chat) return res.status(404).json({ error: 'Chat not found' });
  res.json({ chat });
});

app.delete('/api/chats/:id', (req, res) => {
  deleteChat(req.params.id);
  res.json({ ok: true });
});

/* ------------------------------- missions ------------------------------ */

app.get('/api/missions', (req, res) => {
  res.json({ missions: listMissions(req.query.chatId ? String(req.query.chatId) : null) });
});

app.get('/api/missions/:id', (req, res) => {
  const mission = getMission(req.params.id);
  if (!mission) return res.status(404).json({ error: 'Mission not found' });
  res.json({ mission, stats: missionStats(mission) });
});

app.get('/api/missions/:id/events', (req, res) => {
  const mission = getMission(req.params.id);
  if (!mission) return res.status(404).json({ error: 'Mission not found' });
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(`retry: 2000\n\n`);
  res.write(
    `event: snapshot\ndata: ${JSON.stringify({ mission, stats: missionStats(mission) })}\n\n`
  );
  const unsubscribe = subscribeMission(req.params.id, (event) => {
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  });
  const keepAlive = setInterval(() => res.write(': keepalive\n\n'), 15000);
  req.on('close', () => {
    clearInterval(keepAlive);
    unsubscribe();
  });
});

app.post('/api/missions', async (req, res) => {
  try {
    const mission = startMission({
      chatId: req.body?.chatId,
      goal: req.body?.goal,
      brief: req.body?.brief,
      projectId: req.body?.projectId || null,
      title: req.body?.title,
    });
    res.status(201).json({ mission });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

function missionAction(handler) {
  return (req, res) => {
    try {
      const result = handler(req.params.id, req.body || {});
      if (!result) return res.status(404).json({ error: 'Mission not found' });
      res.json(result.mission ? result : { mission: result, stats: missionStats(result) });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  };
}

app.post('/api/missions/:id/pause', missionAction((id) => pauseMission(id)));
app.post('/api/missions/:id/resume', missionAction((id) => resumeMission(id)));
app.post('/api/missions/:id/cancel', missionAction((id) => cancelMission(id)));
app.post(
  '/api/missions/:id/retry',
  missionAction((id, body) => retryMission(id, { taskId: body.taskId || null }))
);
app.post(
  '/api/missions/:id/steer',
  missionAction((id, body) => steerMission(id, body.message))
);
app.post('/api/missions/:id/tasks/:taskId/steer', (req, res) => {
  try {
    const mission = steerMissionTask(req.params.id, req.params.taskId, req.body?.message);
    if (!mission) return res.status(404).json({ error: 'Mission not found' });
    res.json({ mission, stats: missionStats(mission) });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});
app.post(
  '/api/missions/:id/answer',
  missionAction((id, body) => answerMission(id, body.answers || []))
);
app.post(
  '/api/missions/:id/rollback',
  missionAction((id, body) =>
    rollbackMissionFiles(id, {
      path: body.path,
      taskId: body.taskId,
      checkpointId: body.checkpointId,
    })
  )
);

app.delete('/api/missions/:id', (req, res) => {
  if (!getMission(req.params.id)) return res.status(404).json({ error: 'Mission not found' });
  deleteMission(req.params.id);
  res.json({ ok: true });
});

app.get('/api/meter', (req, res) => {
  res.json({ meter: meterSnapshot(getSettings()) });
});

app.post('/api/chats/:id/prompts/:messageId/approve', async (req, res) => {
  try {
    const chat = await approvePrompt(req.params.id, req.params.messageId, {
      prompt: req.body?.prompt,
    });
    res.json({ chat });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/chats/:id/prompts/:messageId/reject', (req, res) => {
  try {
    const chat = rejectPrompt(req.params.id, req.params.messageId, {
      reason: req.body?.reason,
    });
    res.json({ chat });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/chats/:id/messages', async (req, res) => {
  try {
    const chat = await sendChatMessage(req.params.id, {
      content: req.body?.content,
      mode: req.body?.mode === 'ask' ? 'ask' : 'build',
      promptEngineer: req.body?.promptEngineer !== false,
      dispatch: req.body?.dispatch === 'team' ? 'team' : req.body?.dispatch === 'lead' ? 'lead' : null,
    });
    res.status(201).json({ chat });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.use('/api', (req, res) => {
  res.status(404).json({ error: 'Unknown API route' });
});

const dist = path.join(__dirname, '..', 'dist');
app.use(express.static(dist));
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  res.sendFile(path.join(dist, 'index.html'), (error) => {
    if (error) {
      res
        .status(200)
        .send('<h1>Agency OS API is running</h1><p>Start the UI with <code>npm run dev</code> or build with <code>npm run build</code>.</p>');
    }
  });
});

app.use((error, req, res, next) => {
  console.error('[api]', error);
  if (res.headersSent) return next(error);
  res.status(500).json({ error: error.message || 'Internal error' });
});

function ensureDefaultWorkspace() {
  if (listProjects().length) return;
  const dir = process.env.AGENCY_WORKSPACE_DIR
    ? path.resolve(process.env.AGENCY_WORKSPACE_DIR)
    : path.join(__dirname, '..', 'workspace');
  try {
    ensureDir(dir);
    createProject({
      name: 'Agency Workspace',
      path: dir,
      description: 'Default project folder. Missions write their deliverables and files here.',
    });
  } catch (error) {
    console.warn('[workspaces] Could not create the default folder:', error.message);
  }
}

let httpServer = null;
let shuttingDown = false;

function startServer() {
  ensureDefaultWorkspace();

  httpServer = app.listen(PORT, HOST, () => {
    const agents = loadAgents();
    const address = httpServer.address();
    const boundPort = typeof address === 'object' && address ? address.port : PORT;
    updateLock({ port: boundPort, url: engineUrl(boundPort, HOST) });
    console.log(`\n  ${getSettings().app?.name || 'AGENCY OS'} · orchestrator online`);
    console.log(`  http://localhost:${boundPort}`);
    console.log(`  ${agents.length} agents loaded from ${REPO_ROOT}`);
    console.log(`  ${liveCapable(getSettings()) ? 'AI providers configured' : 'Simulation mode (no AI key configured)'}\n`);
  });

  httpServer.on('error', (error) => {
    releaseLock();
    if (error.code === 'EADDRINUSE') {
      console.error(`\n  Port ${PORT} is already in use by another process. Stop it or set PORT.\n`);
    } else {
      console.error(`\n  Engine could not start: ${error.message}\n`);
    }
    process.exitCode = 1;
  });
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  flush();
  releaseLock();
  const done = () => process.exit(code);
  if (!httpServer) return done();
  httpServer.closeAllConnections?.();
  httpServer.close(done);
  setTimeout(done, 2000).unref();
}

// Only one process may own data/state.json: reuse a running engine instead of
// starting a second writer.
async function boot() {
  const existing = await findRunningEngine({ waitMs: 2000 });

  if (existing?.healthy) {
    if (existing.port === PORT) {
      console.log(`\n  Engine already running at ${existing.url} — this port is served by it.\n`);
      return;
    }
    try {
      await forwardToEngine({ target: existing.url, port: PORT, host: HOST });
      console.log(`\n  Engine already running at ${existing.url}`);
      console.log(`  Forwarding http://localhost:${PORT} → ${existing.url} (one writer, shared state)\n`);
      process.once('SIGINT', () => process.exit(0));
      process.once('SIGTERM', () => process.exit(0));
      return;
    } catch (error) {
      console.error(`\n  Engine already running at ${existing.url}; forwarding to it failed: ${error.message}\n`);
      process.exitCode = 1;
      return;
    }
  }

  if (existing) {
    console.error(
      `\n  An engine (pid ${existing.pid}) holds ${LOCK_FILE} at ${existing.url} but is not answering.` +
        `\n  Close that process, or delete the lock file if it is gone.\n`
    );
    process.exitCode = 1;
    return;
  }

  const claimed = claimLock({ port: PORT, host: HOST, url: engineUrl(PORT, HOST) });
  if (!claimed) {
    console.error(`\n  Another engine just took ${LOCK_FILE}. Refusing to start a second writer.\n`);
    process.exitCode = 1;
    return;
  }

  process.once('SIGINT', () => shutdown(0));
  process.once('SIGTERM', () => shutdown(0));
  process.once('exit', () => {
    try {
      flush();
    } catch {
      /* nothing left to persist */
    }
    releaseLock();
  });

  startServer();
}

boot().catch((error) => {
  console.error(`\n  Engine failed to start: ${error.message}\n`);
  flush();
  releaseLock();
  process.exitCode = 1;
});

export { app };
