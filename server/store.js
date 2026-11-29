import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SETTINGS, PROVIDER_CATALOG } from './config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.AGENCY_DATA_DIR
  ? path.resolve(process.env.AGENCY_DATA_DIR)
  : path.join(__dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const MAX_RUNS = 40;
const MAX_MISSIONS = 30;

let state = {
  settings: structuredClone(DEFAULT_SETTINGS),
  runs: [],
  templates: [],
  projects: [],
  chats: [],
  missions: [],
  activeProjectId: null,
};
let saveTimer = null;
let lastStamp = null;

function ensureDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function load() {
  ensureDir();
  if (!fs.existsSync(STATE_FILE)) return;
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    state = {
      settings: migrateSettings(mergeSettings(parsed.settings || {}), parsed.settings || {}),
      runs: Array.isArray(parsed.runs) ? parsed.runs : [],
      templates: Array.isArray(parsed.templates) ? parsed.templates : [],
      projects: Array.isArray(parsed.projects) ? parsed.projects : [],
      chats: Array.isArray(parsed.chats) ? parsed.chats : [],
      missions: Array.isArray(parsed.missions) ? parsed.missions : [],
      activeProjectId: parsed.activeProjectId || null,
    };
  } catch (error) {
    console.warn('[store] Could not read state.json, starting fresh:', error.message);
  }
}

const SETTINGS_SCHEMA = 2;
let migrated = false;

/** The Lead loop shipped with a 14-action / 60k-token / 3.5-minute budget that
 * ended every mission mid-flight. Restore the real defaults once, without
 * touching providers, keys or routing. */
function migrateSettings(merged, stored) {
  if (Number(stored?.schemaVersion) >= SETTINGS_SCHEMA) return merged;
  const conductor = merged.execution.conductor || {};
  merged.execution.conductor = {
    ...conductor,
    maxActions: Math.max(Number(conductor.maxActions) || 0, 30),
    maxTokens: Math.max(Number(conductor.maxTokens) || 0, 120000),
    wallClockMs: Math.max(Number(conductor.wallClockMs) || 0, 45 * 60000),
  };
  if (Number(merged.execution.maxAgentQuestions) < 1) merged.execution.maxAgentQuestions = 2;
  merged.schemaVersion = SETTINGS_SCHEMA;
  migrated = true;
  return merged;
}

function mergeSettings(input) {
  const merged = structuredClone(DEFAULT_SETTINGS);
  if (input.mode) merged.mode = input.mode;
  for (const [id, provider] of Object.entries(input.providers || {})) {
    if (!merged.providers[id]) merged.providers[id] = {};
    merged.providers[id] = { ...merged.providers[id], ...provider };
  }
  for (const [tier, route] of Object.entries(input.routing || {})) {
    merged.routing[tier] = { ...merged.routing[tier], ...route };
  }
  merged.planner = { ...merged.planner, ...(input.planner || {}) };
  merged.meter = { ...merged.meter, ...(input.meter || {}) };
  merged.app = { ...merged.app, ...(input.app || {}) };
  merged.execution = { ...merged.execution, ...(input.execution || {}) };
  return merged;
}

function clampNumber(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function cleanText(value, fallback, max) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : fallback;
}

function stateStamp() {
  try {
    const stat = fs.statSync(STATE_FILE);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
}

function readStateFile() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function recordTime(record) {
  let latest = 0;
  for (const value of [record?.updatedAt, record?.finishedAt, record?.startedAt, record?.createdAt]) {
    const time = Date.parse(value);
    if (Number.isFinite(time) && time > latest) latest = time;
  }
  return latest;
}

function mergeList(localList, externalList) {
  const merged = new Map();
  for (const item of externalList) {
    if (item && item.id) merged.set(item.id, item);
  }
  for (const item of localList) {
    if (!item || !item.id) continue;
    const external = merged.get(item.id);
    if (!external || recordTime(item) >= recordTime(external)) merged.set(item.id, item);
  }
  return [...merged.values()];
}

/** Keep records another writer added or updated instead of dropping them. */
function mergeExternalState(local, external) {
  return {
    settings: local.settings,
    runs: mergeList(local.runs, Array.isArray(external.runs) ? external.runs : [])
      .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
      .slice(0, MAX_RUNS),
    templates: mergeList(local.templates, Array.isArray(external.templates) ? external.templates : []),
    projects: mergeList(local.projects, Array.isArray(external.projects) ? external.projects : []),
    chats: mergeList(local.chats, Array.isArray(external.chats) ? external.chats : []),
    missions: mergeList(local.missions, Array.isArray(external.missions) ? external.missions : [])
      .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
      .slice(0, MAX_MISSIONS),
    activeProjectId: local.activeProjectId || external.activeProjectId || null,
  };
}

function persistNow() {
  ensureDir();
  const before = stateStamp();
  // state.json changed since our own last write: merge that content in rather
  // than overwriting it with our (now stale) copy.
  if (before && lastStamp && before !== lastStamp) {
    const external = readStateFile();
    if (external) state = mergeExternalState(state, external);
  }
  const tmp = `${STATE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, STATE_FILE);
  lastStamp = stateStamp();
}

export function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      persistNow();
    } catch (error) {
      console.warn('[store] Save failed:', error.message);
    }
  }, 120);
  if (typeof saveTimer.unref === 'function') saveTimer.unref();
}

/** Write any debounced change right away (used on shutdown). */
export function flush() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  try {
    persistNow();
  } catch (error) {
    console.warn('[store] Save failed:', error.message);
  }
}

load();
lastStamp = stateStamp();
if (migrated) {
  console.log('[store] Migrated settings to schema', SETTINGS_SCHEMA, '— Lead budget restored to 30 actions / 120k tokens / 45 min.');
  save();
}

export function getSettings() {
  return state.settings;
}

export function updateSettings(payload = {}) {
  const current = state.settings;
  if (payload.mode && ['auto', 'live', 'simulation'].includes(payload.mode)) {
    current.mode = payload.mode;
  }
  for (const [id, incoming] of Object.entries(payload.providers || {})) {
    if (!current.providers[id]) current.providers[id] = { apiKey: '', baseUrl: '', model: '' };
    const valid = PROVIDER_CATALOG[id];
    if (typeof incoming.baseUrl === 'string' && incoming.baseUrl.trim()) {
      current.providers[id].baseUrl = incoming.baseUrl.trim();
    }
    if (typeof incoming.model === 'string' && incoming.model.trim()) {
      current.providers[id].model = incoming.model.trim();
    }
    if (typeof incoming.apiKey === 'string') {
      if (incoming.apiKey === '__clear__') current.providers[id].apiKey = '';
      else if (incoming.apiKey.trim()) current.providers[id].apiKey = incoming.apiKey.trim();
    }
    if (valid && !current.providers[id].baseUrl) current.providers[id].baseUrl = valid.baseUrl;
  }
  for (const [tier, incoming] of Object.entries(payload.routing || {})) {
    if (!current.routing[tier]) current.routing[tier] = { provider: 'openai', model: 'gpt-4o-mini' };
    if (incoming.provider) current.routing[tier].provider = incoming.provider;
    if (incoming.model) current.routing[tier].model = incoming.model;
  }
  if (payload.planner) current.planner = { ...current.planner, ...payload.planner };

  if (payload.meter) {
    const meter = payload.meter;
    current.meter = current.meter || {};
    if (typeof meter.enabled === 'boolean') current.meter.enabled = meter.enabled;
    current.meter.requestsPerMinute = Math.round(
      clampNumber(meter.requestsPerMinute, current.meter.requestsPerMinute, 1, 100000)
    );
    current.meter.tokensPerMinute = Math.round(
      clampNumber(meter.tokensPerMinute, current.meter.tokensPerMinute, 100, 100000000)
    );
    current.meter.tokensPerDay = Math.round(
      clampNumber(meter.tokensPerDay, current.meter.tokensPerDay, 100, 10000000000)
    );
    current.meter.maxWaitMs = Math.round(
      clampNumber(meter.maxWaitMs, current.meter.maxWaitMs, 0, 600000)
    );
  }

  if (payload.app) {
    const app = payload.app;
    current.app = current.app || {};
    current.app.name = cleanText(app.name, current.app.name, 40);
    current.app.tagline = cleanText(app.tagline, current.app.tagline, 80);
    current.app.owner = cleanText(app.owner, current.app.owner, 60);
    current.app.credit = cleanText(app.credit, current.app.credit, 120);
    if (typeof app.accent === 'string') current.app.accent = app.accent.slice(0, 24);
    if (['light', 'dark', 'system'].includes(app.theme)) current.app.theme = app.theme;
    if (['compact', 'comfortable'].includes(app.density)) current.app.density = app.density;
    if (typeof app.reduceMotion === 'boolean') current.app.reduceMotion = app.reduceMotion;
    if (typeof app.showGrid === 'boolean') current.app.showGrid = app.showGrid;
  }

  if (payload.execution) {
    const exec = payload.execution;
    current.execution = current.execution || {};
    current.execution.concurrency = Math.round(clampNumber(exec.concurrency, current.execution.concurrency, 1, 12));
    current.execution.maxAttempts = Math.round(clampNumber(exec.maxAttempts, current.execution.maxAttempts, 1, 5));
    current.execution.temperature = clampNumber(exec.temperature, current.execution.temperature, 0, 1.5);
    current.execution.gateTemperature = clampNumber(exec.gateTemperature, current.execution.gateTemperature, 0, 1.5);
    current.execution.maxTokens = Math.round(clampNumber(exec.maxTokens, current.execution.maxTokens, 256, 16000));
    current.execution.gateMaxTokens = Math.round(
      clampNumber(exec.gateMaxTokens, current.execution.gateMaxTokens, 256, 16000)
    );
    if (typeof exec.autoRemediate === 'boolean') current.execution.autoRemediate = exec.autoRemediate;
    if (typeof exec.toolUse === 'boolean') current.execution.toolUse = exec.toolUse;
    if (typeof exec.selfCritique === 'boolean') current.execution.selfCritique = exec.selfCritique;
    if (typeof exec.clarify === 'boolean') current.execution.clarify = exec.clarify;
    current.execution.maxQuestions = Math.round(
      clampNumber(exec.maxQuestions, current.execution.maxQuestions, 0, 5)
    );
    current.execution.maxAgentQuestions = Math.round(
      clampNumber(exec.maxAgentQuestions, current.execution.maxAgentQuestions, 0, 3)
    );
    current.execution.maxRevisions = Math.round(
      clampNumber(exec.maxRevisions, current.execution.maxRevisions, 0, 3)
    );
    current.execution.maxRemediations = Math.round(
      clampNumber(exec.maxRemediations, current.execution.maxRemediations, 0, 4)
    );

    // The Lead loop's own budget. Limits pause the mission instead of silently
    // truncating work.
    const conductor = exec.conductor || {};
    current.execution.conductor = current.execution.conductor || {};
    current.execution.conductor.maxActions = Math.round(
      clampNumber(conductor.maxActions, current.execution.conductor.maxActions, 5, 120)
    );
    current.execution.conductor.maxTokens = Math.round(
      clampNumber(conductor.maxTokens, current.execution.conductor.maxTokens, 5000, 2000000)
    );
    current.execution.conductor.wallClockMs = Math.round(
      clampNumber(conductor.wallClockMs, current.execution.conductor.wallClockMs, 60000, 4 * 60 * 60000)
    );
    current.execution.conductor.concurrency = Math.round(
      clampNumber(conductor.concurrency, current.execution.conductor.concurrency, 1, 8)
    );
    // How long one command may run before it is killed. Specialists and the
    // Lead share the same bound, so a runaway script cannot hang a mission.
    current.execution.conductor.commandTimeoutMs = Math.round(
      clampNumber(
        conductor.commandTimeoutMs,
        current.execution.conductor.commandTimeoutMs || 120000,
        200,
        600000
      )
    );
    if (typeof conductor.autoReview === 'boolean') {
      current.execution.conductor.autoReview = conductor.autoReview;
    }
    // Real shell on this machine. Off switches commands back to the allowlist.
    if (typeof conductor.fullComputer === 'boolean') {
      current.execution.conductor.fullComputer = conductor.fullComputer;
    }
    if (Array.isArray(conductor.commandAllowlist)) {
      current.execution.conductor.commandAllowlist = conductor.commandAllowlist
        .map((entry) => String(entry).trim())
        .filter(Boolean)
        .slice(0, 20);
    }
  }

  save();
  return current;
}

export function resetSettings() {
  state.settings = structuredClone(DEFAULT_SETTINGS);
  save();
  return state.settings;
}

export function clearData({ runs = false, templates = false } = {}) {
  if (runs) state.runs = [];
  if (templates) state.templates = [];
  save();
  return { runs: state.runs.length, templates: state.templates.length };
}

export function exportConfig() {
  return {
    product: 'Agency OS',
    version: 1,
    exportedAt: new Date().toISOString(),
    settings: publicSettings(),
  };
}

/** Settings safe to send to the browser — secrets are reduced to a boolean. */
export function publicSettings() {
  const copy = structuredClone(state.settings);
  for (const [id, provider] of Object.entries(copy.providers)) {
    copy.providers[id] = {
      ...provider,
      apiKey: '',
      hasKey: Boolean(provider.apiKey || process.env[PROVIDER_CATALOG[id]?.env]),
      env: PROVIDER_CATALOG[id]?.env || '',
    };
  }
  return copy;
}

export function listRuns() {
  return state.runs.map((run) => ({
    id: run.id,
    title: run.title,
    mission: run.mission,
    presetId: run.presetId,
    status: run.status,
    createdAt: run.createdAt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    simulation: run.simulation,
    stats: run.stats,
    agents: run.steps.map((s) => ({
      slug: s.agentSlug,
      name: s.agentName,
      emoji: s.emoji,
      division: s.division,
    })),
  }));
}

export function getRun(id) {
  return state.runs.find((run) => run.id === id) || null;
}

export function upsertRun(run) {
  const index = state.runs.findIndex((r) => r.id === run.id);
  if (index === -1) state.runs.unshift(run);
  else state.runs[index] = run;
  if (state.runs.length > MAX_RUNS) {
    state.runs = state.runs
      .slice()
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .slice(0, MAX_RUNS);
  }
  save();
}

export function deleteRun(id) {
  state.runs = state.runs.filter((run) => run.id !== id);
  save();
}

export function listTemplates() {
  return state.templates;
}

export function saveTemplate(template) {
  const index = state.templates.findIndex((t) => t.id === template.id);
  if (index === -1) state.templates.unshift(template);
  else state.templates[index] = template;
  save();
  return template;
}

export function deleteTemplate(id) {
  state.templates = state.templates.filter((t) => t.id !== id);
  save();
}

export function getTemplate(id) {
  return state.templates.find((t) => t.id === id) || null;
}

/* ------------------------------------------------------------------ *
 * Projects (folders agents actually work in) and chats
 * ------------------------------------------------------------------ */

export function listProjects() {
  return state.projects.map((project) => ({
    ...project,
    chatCount: state.chats.filter((chat) => chat.projectId === project.id).length,
  }));
}

export function getProject(id) {
  return state.projects.find((project) => project.id === id) || null;
}

export function getActiveProjectId() {
  return state.activeProjectId;
}

export function setActiveProject(id) {
  if (id === null) state.activeProjectId = null;
  else if (getProject(id)) state.activeProjectId = id;
  save();
  return state.activeProjectId;
}

export function createProject({ name, path: projectPath, description = '' } = {}) {
  const cleanPath = String(projectPath || '').trim();
  if (!cleanPath) throw new Error('A project folder is required');
  const existing = state.projects.find((project) => project.path === cleanPath);
  if (existing) {
    state.activeProjectId = existing.id;
    save();
    return existing;
  }
  const project = {
    id: crypto.randomUUID(),
    name:
      String(name || '').trim() || path.basename(cleanPath).replace(/[-_]+/g, ' ') || 'Untitled project',
    path: cleanPath,
    description: String(description || '').slice(0, 400),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  state.projects.unshift(project);
  state.activeProjectId = project.id;
  save();
  return project;
}

export function updateProject(id, patch = {}) {
  const project = getProject(id);
  if (!project) return null;
  if (typeof patch.name === 'string' && patch.name.trim()) project.name = patch.name.trim().slice(0, 80);
  if (typeof patch.description === 'string') project.description = patch.description.slice(0, 400);
  project.updatedAt = new Date().toISOString();
  save();
  return project;
}

export function deleteProject(id) {
  state.projects = state.projects.filter((project) => project.id !== id);
  state.chats = state.chats.filter((chat) => chat.projectId !== id);
  if (state.activeProjectId === id) state.activeProjectId = state.projects[0]?.id || null;
  save();
  return { ok: true };
}

export function listChats(projectId) {
  return state.chats
    .filter((chat) => !projectId || chat.projectId === projectId)
    .slice()
    .sort((a, b) => new Date(b.updatedAt || b.createdAt) - new Date(a.updatedAt || a.createdAt))
    .map((chat) => {
      const last = chat.messages[chat.messages.length - 1];
      return {
        id: chat.id,
        projectId: chat.projectId,
        title: chat.title,
        archived: Boolean(chat.archived),
        createdAt: chat.createdAt,
        updatedAt: chat.updatedAt,
        messageCount: chat.messages.length,
        lastMessage: last ? last.content.replace(/[#*`>\n]/g, ' ').slice(0, 120) : '',
        runId: [...chat.messages].reverse().find((message) => message.runId)?.runId || null,
      };
    });
}

export function getChat(id) {
  return state.chats.find((chat) => chat.id === id) || null;
}

export function createChat({ projectId, title = 'New chat', dispatch = 'lead' } = {}) {
  if (!getProject(projectId)) throw new Error('Project not found');
  const chat = {
    id: crypto.randomUUID(),
    projectId,
    title: String(title || 'New chat').slice(0, 90),
    dispatch: dispatch === 'team' ? 'team' : 'lead',
    archived: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    messages: [],
  };
  state.chats.unshift(chat);
  save();
  return chat;
}

export function updateChat(id, patch = {}) {
  const chat = getChat(id);
  if (!chat) return null;
  if (typeof patch.title === 'string' && patch.title.trim()) chat.title = patch.title.trim().slice(0, 90);
  if (patch.dispatch === 'lead' || patch.dispatch === 'team') chat.dispatch = patch.dispatch;
  if (typeof patch.archived === 'boolean') chat.archived = patch.archived;
  chat.updatedAt = new Date().toISOString();
  save();
  return chat;
}

export function deleteChat(id) {
  state.chats = state.chats.filter((chat) => chat.id !== id);
  save();
  return { ok: true };
}

export function appendChatMessage(chatId, message) {
  const chat = getChat(chatId);
  if (!chat) throw new Error('Chat not found');
  chat.messages.push(message);
  chat.updatedAt = new Date().toISOString();
  save();
  return chat;
}

/* ------------------------------------------------------------------ *
 * Missions (Lead-owned work with a live task board)
 * ------------------------------------------------------------------ */

export function listMissions(chatId = null) {
  return state.missions
    .filter((mission) => !chatId || mission.chatId === chatId)
    .slice()
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
    .map((mission) => ({
      id: mission.id,
      chatId: mission.chatId,
      title: mission.title,
      goal: mission.goal,
      status: mission.status,
      createdAt: mission.createdAt,
      updatedAt: mission.updatedAt,
      summary: mission.summary || '',
      stats: {
        actions: mission.actions || 0,
        tasks: mission.tasks?.length || 0,
        completed: mission.tasks?.filter((task) => task.status === 'completed').length || 0,
        failed: mission.tasks?.filter((task) => task.status === 'failed').length || 0,
        changed: mission.changedFiles?.length || 0,
      },
    }));
}

export function getMission(id) {
  return state.missions.find((mission) => mission.id === id) || null;
}

export function upsertMission(mission) {
  if (!mission || !mission.id) return null;
  mission.updatedAt = new Date().toISOString();
  const index = state.missions.findIndex((entry) => entry.id === mission.id);
  if (index === -1) state.missions.unshift(mission);
  else state.missions[index] = mission;
  if (state.missions.length > MAX_MISSIONS) {
    state.missions = state.missions
      .slice()
      .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
      .slice(0, MAX_MISSIONS);
  }
  save();
  return mission;
}

export function deleteMission(id) {
  state.missions = state.missions.filter((mission) => mission.id !== id);
  save();
  return { ok: true };
}
