// The Agency Lead: a real agent that owns a mission, works alongside its
// specialists, watches them, steers them, reviews their output, edits files
// itself, verifies with tools, and only finishes when the runtime agrees the
// work is actually done.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  appendChatMessage,
  getChat,
  getMission,
  getProject,
  getSettings,
  upsertMission,
} from './store.js';
import { analyseMission } from './mission.js';
import { matchAnswers, mergeClarifications } from './clarify.js';
import { emitMission } from './missionbus.js';
import { leadSystemPrompt, leadUserPrompt } from './prompts.js';
import { liveMode, runModel } from './model.js';
import {
  deleteMissionFile,
  editMissionFile,
  explainSilence,
  listFolder,
  openTarget,
  packageDeployable,
  projectFileTree,
  readMissionFile,
  rollbackMission,
  runProjectCommand,
  searchProjectFiles,
  tail,
  writeMissionFile,
  writeMissionFiles,
} from './toolrun.js';
import { createTask, pump, resetTask, retryTask } from './workers.js';
import { verifyFiles } from './verify.js';
import { heuristicPlan } from './planner.js';

const now = () => new Date().toISOString();
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const activeMissions = new Set();

const ACTIONS = new Set([
  'list_files',
  'read_file',
  'search',
  'write_file',
  'write_files',
  'edit_file',
  'delete_file',
  'run_command',
  'open_url',
  'list_folder',
  'delegate',
  'check_tasks',
  'steer_task',
  'retry_task',
  'cancel_task',
  'review_artifact',
  'ask_user',
  'update_plan',
  'rollback',
  'package_deploy',
  'finish',
]);

function startClock(mission) {
  if (!mission.startedAt) mission.startedAt = now();
  if (!Number.isFinite(mission.elapsedMs)) mission.elapsedMs = 0;
  mission.activeSince = Date.now();
}

function stopClock(mission) {
  if (Number.isFinite(mission.activeSince)) {
    mission.elapsedMs = (mission.elapsedMs || 0) + Math.max(0, Date.now() - mission.activeSince);
  }
  mission.activeSince = null;
}

function elapsed(mission) {
  return (
    (mission.elapsedMs || 0) +
    (Number.isFinite(mission.activeSince) ? Math.max(0, Date.now() - mission.activeSince) : 0)
  );
}

export function missionStats(mission) {
  const tasks = mission.tasks || [];
  return {
    durationMs: elapsed(mission),
    actions: mission.actions || 0,
    tokens: mission.tokens || 0,
    tasks: tasks.length,
    completed: tasks.filter((task) => task.status === 'completed').length,
    failed: tasks.filter((task) => task.status === 'failed').length,
    running: tasks.filter((task) => ['running', 'reviewing'].includes(task.status)).length,
    changed: mission.changedFiles?.length || 0,
    reviewed: mission.reviewedTasks?.length || 0,
    progress: tasks.length
      ? Math.round(
          (tasks.filter((task) => ['completed', 'skipped', 'failed', 'cancelled'].includes(task.status)).length /
            tasks.length) *
            100
        )
      : mission.status === 'completed'
        ? 100
        : 0,
  };
}

function journal(mission, kind, observation, extra = {}) {
  mission.journal = mission.journal || [];
  mission.journal.push({
    at: now(),
    kind,
    observation: String(observation || '').slice(0, 3000),
    ...extra,
  });
  if (mission.journal.length > 160) mission.journal.shift();
  emitMission(mission, 'mission.log', {
    kind,
    action: extra.action || null,
    level: kind === 'error' || kind === 'repair' ? 'warn' : 'info',
    message: tail(observation, 400),
  });
}

const TOOL_SPECS = [
  ['list_files', 'List the project as a folder tree. The tree is already in your prompt; use this only to expand one subfolder.', { path: { type: 'string', description: 'optional subfolder' } }, []],
  ['read_file', 'Read a file, or a window of it with offset/limit line numbers. Read before you edit.', { path: { type: 'string' }, offset: { type: 'number', description: 'first line, 1-based' }, limit: { type: 'number', description: 'how many lines' } }, ['path']],
  ['search', 'Find a literal string across project files.', { query: { type: 'string' } }, ['query']],
  ['write_file', 'Write one complete file. Content is the WHOLE file, never a diff.', { path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']],
  ['write_files', 'Write several complete files in one action. Prefer this over repeated write_file.', { files: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } } }, ['files']],
  ['edit_file', 'Replace one exact, unique snippet in an existing file. Cheapest way to change a large file.', { path: { type: 'string' }, find: { type: 'string' }, replace: { type: 'string' } }, ['path', 'find', 'replace']],
  ['delete_file', 'Delete one file.', { path: { type: 'string' } }, ['path']],
  ['run_command', 'Run a command on this computer (any program, shell operators, pipes, redirects, downloads). Runs in the project folder unless you pass cwd.', { command: { type: 'string' }, cwd: { type: 'string', description: 'optional absolute working folder' } }, ['command']],
  ['open_url', 'Open a URL, an application (chrome, explorer, cmd, notepad) or a folder on this computer with the desktop default handler.', { target: { type: 'string' } }, ['target']],
  ['list_folder', 'List any folder on this computer, not just the project. Pass an absolute path.', { path: { type: 'string' } }, ['path']],
  ['delegate', 'Hand a bounded task to a specialist.', { agentSlug: { type: 'string' }, title: { type: 'string' }, brief: { type: 'string' }, dependsOn: { type: 'array', items: { type: 'string' } } }, ['agentSlug', 'title', 'brief']],
  ['check_tasks', 'Read the team board and each specialist output so far.', {}, []],
  ['steer_task', 'Send guidance to a queued or running specialist.', { taskId: { type: 'string' }, message: { type: 'string' } }, ['taskId', 'message']],
  ['retry_task', 'Requeue a failed or weak task with guidance naming the defect.', { taskId: { type: 'string' }, guidance: { type: 'string' } }, ['taskId']],
  ['cancel_task', 'Stop a specialist that is going the wrong way, and waive its task.', { taskId: { type: 'string' }, reason: { type: 'string' } }, ['taskId']],
  ['review_artifact', 'Read a finished or failed specialist artifact and its failing checks.', { taskId: { type: 'string' } }, ['taskId']],
  ['ask_user', 'Ask the operator one blocking fact. Only when progress is impossible without it.', { question: { type: 'string' }, why: { type: 'string' } }, ['question']],
  ['update_plan', 'Record the current plan on the mission board.', { plan: { type: 'string' } }, ['plan']],
  ['rollback', 'Restore files from a checkpoint.', { path: { type: 'string' }, taskId: { type: 'string' } }, []],
  [
    'package_deploy',
    'Build the project and freeze a verified deploy bundle under deploy/ with a manifest and the exact upload commands. Use this for any deploy request before asking the operator for a target.',
    { target: { type: 'string' }, build: { type: 'boolean' } },
    [],
  ],
  [
    'finish',
    'Close the mission. Only when the work is done and verified. Use blocked:true with a reason when the request needs something this workspace cannot provide — say what is missing instead of looping on tools.',
    {
      summary: { type: 'string' },
      waive: { type: 'array', items: { type: 'string' } },
      blocked: { type: 'boolean' },
      reason: { type: 'string' },
    },
    ['summary'],
  ],
];

export function leadTools() {
  return TOOL_SPECS.map(([name, description, properties, required]) => ({
    name,
    description,
    parameters: { type: 'object', properties, required },
  }));
}

/** Native tool calls are the reliable path; the JSON-in-text protocol stays as
 * a fallback for models that do not support tools. */
function actionFromResult(result) {
  const call = (result?.toolCalls || []).find((entry) => ACTIONS.has(entry.name));
  if (call) {
    return {
      thought: String(result?.text || '').replace(/\s+/g, ' ').trim().slice(0, 400),
      action: call.name,
      args: call.args && typeof call.args === 'object' ? call.args : {},
    };
  }
  return parseAction(result?.text);
}

export function parseAction(text) {
  const raw = String(text || '');
  let candidate = null;
  const fenced = /```(?:action|json)?\s*([\s\S]*?)```/i.exec(raw);
  if (fenced) candidate = fenced[1].trim();
  if (!candidate) {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start !== -1 && end > start) candidate = raw.slice(start, end + 1);
  }
  if (!candidate) return parseLooseAction(raw);
  try {
    const parsed = JSON.parse(candidate);
    const action = String(parsed.action || parsed.tool || '').trim();
    if (!ACTIONS.has(action)) return parseLooseAction(raw);
    const args = parsed.args && typeof parsed.args === 'object' ? parsed.args : {};
    return { thought: String(parsed.thought || '').slice(0, 400), action, args };
  } catch {
    return parseLooseAction(raw);
  }
}

/** Small models write `list_files{}` or `finish{"args":{…}}` instead of clean
 * JSON. Accept the tool name so a formatting slip does not cost a whole turn. */
function parseLooseAction(text) {
  const raw = String(text || '').trim();
  if (!raw || raw.length > 1200) return null;
  const match = /([a-z_]+)\s*(\{[\s\S]*\})\s*$/i.exec(raw) || /([a-z_]+)\s*\{\s*\}\s*$/i.exec(raw);
  if (!match) return null;
  const action = match[1].toLowerCase();
  if (!ACTIONS.has(action)) return null;
  let args = {};
  if (match[2]) {
    try {
      const parsed = JSON.parse(match[2]);
      args = parsed.args && typeof parsed.args === 'object' ? parsed.args : parsed;
    } catch {
      args = {};
    }
  }
  return { thought: '', action, args: args && typeof args === 'object' ? args : {} };
}

function fileList(mission, subpath = '') {
  if (!mission.projectPath) return '(no project folder attached)';
  const tree = projectFileTree(mission.projectPath, { subpath, maxFiles: 220 });
  return `${tree.count} file(s)\n${tree.text}`;
}

function refreshFileList(mission) {
  mission.__fileList = fileList(mission);
  return mission.__fileList;
}

/** Read a file back and run the same static checks specialists get, so the
 * Lead learns about a broken guard or placeholder in its own write at once. */
function fileNotes(mission, relative) {
  if (!/\.(js|mjs|cjs|json|html?|css)$/i.test(String(relative || ''))) return '';
  try {
    const file = readMissionFile(mission, relative);
    const issues = verifyFiles(`\`\`\`file:${relative}\n${file.content}\n\`\`\``).flatMap(
      (entry) => entry.issues || []
    );
    return issues.length ? `\nAutomatic checks flagged ${relative}: ${issues.slice(0, 4).join('; ')}` : '';
  } catch {
    return '';
  }
}

function requireInspected(mission, paths = []) {
  // The tree and the key files are already in the prompt, so a Lead that was
  // given the project does not need to spend an action proving it looked.
  if (!mission.projectPath || mission.inspected || mission.filesSupplied) return;
  // A brand-new file has nothing to read first. Requiring a read to create one
  // deadlocked a whole mission, so creation is always allowed.
  const creatingOnly =
    paths.length > 0 &&
    paths.every((relative) => {
      try {
        return !fs.existsSync(path.join(mission.projectPath, String(relative)));
      } catch {
        return false;
      }
    });
  if (creatingOnly) return;
  const tree = projectFileTree(mission.projectPath, { maxFiles: 5 });
  if (tree.count > 0) {
    throw new Error(
      'Read one real file before writing (read_file or search). The project tree alone is not enough to edit safely.'
    );
  }
}

function board(mission) {
  if (!mission.tasks?.length) return 'No specialists delegated yet.';
  return mission.tasks
    .map((task) => {
      const review = (mission.reviewedTasks || []).includes(task.id)
        ? 'reviewed'
        : (mission.waivedTasks || []).includes(task.id)
          ? 'waived'
          : 'not reviewed';
      return `${task.id} · ${task.agentName} · ${task.title} · ${task.status} · ${review}${
        task.verification ? ` · ${task.verification.score}/100` : ''
      }${task.error ? ` · ${tail(task.error, 160)}` : ''}`;
    })
    .join('\n');
}

function guard(mission) {
  mission.loopGuard = mission.loopGuard || {
    last: null,
    repeats: 0,
    stall: 0,
    nudges: 0,
    cache: {},
  };
  if (!mission.loopGuard.cache) mission.loopGuard.cache = {};
  return mission.loopGuard;
}

function stateFingerprint(mission) {
  // Contributions are deliberately absent: running the same failing command
  // five times must not look like progress and reset the loop guard.
  return [
    mission.writes || 0,
    (mission.tasks || []).map((task) => `${task.id}:${task.status}`).join(','),
    (mission.reviewedTasks || []).length,
    (mission.waivedTasks || []).length,
    (mission.planNote || '').length,
  ].join('|');
}

function actionFingerprint(action) {
  let args = '';
  try {
    args = JSON.stringify(action.args || {});
  } catch {
    args = String(action.args || '');
  }
  return `${action.action}:${args}`;
}

function autoSummary(mission) {
  const changed = [...new Set((mission.changedFiles || []).map((file) => file.path))];
  const tasks = mission.tasks || [];
  const done = tasks.filter((task) => task.status === 'completed');
  return [
    changed.length
      ? `Delivered ${changed.length} file(s): ${changed.slice(0, 8).join(', ')}.`
      : 'No files needed changing.',
    done.length
      ? `${done.length}/${tasks.length} specialist task(s) completed and reviewed.`
      : tasks.length
        ? 'No specialist task completed.'
        : 'No specialists were needed.',
    'Every exit gate was satisfied.',
  ]
    .filter(Boolean)
    .join(' ');
}

function canFinish(mission) {
  const reasons = [];
  if (!mission.directContributions) {
    reasons.push('You have not written, edited, or run anything yourself. Do the work; do not only delegate.');
  }
  if ((mission.writes || 0) > 0 && !mission.verifiedOwnWork) {
    reasons.push('Read or run something to verify the files you changed before finishing.');
  }
  const unsettled = (mission.tasks || []).filter((task) =>
    ['queued', 'running', 'reviewing', 'awaiting_input'].includes(task.status)
  );
  if (unsettled.length) {
    reasons.push(`Team tasks still running: ${unsettled.map((task) => `${task.id} ${task.title}`).join(', ')}.`);
  }
  const reviewed = new Set([...(mission.reviewedTasks || []), ...(mission.waivedTasks || [])]);
  const unreviewed = (mission.tasks || []).filter(
    (task) => task.status === 'completed' && !reviewed.has(task.id)
  );
  if (unreviewed.length) {
    reasons.push(
      `Review these completed specialist artifacts first: ${unreviewed
        .map((task) => `${task.id} ${task.title}`)
        .join(', ')}.`
    );
  }
  const failed = (mission.tasks || []).filter(
    (task) => task.status === 'failed' && !(mission.waivedTasks || []).includes(task.id)
  );
  if (failed.length) {
    reasons.push(
      `Retry or waive failed tasks: ${failed.map((task) => `${task.id} ${task.title}`).join(', ')}.`
    );
  }
  return reasons;
}

function askOperator(mission, question, field = 'lead', why = '') {
  mission.questions = [
    {
      id: `lead-${(mission.journal || []).length + 1}`,
      field,
      question: String(question || '').slice(0, 600),
      why: why || 'The Lead needs this fact to continue without guessing.',
      placeholder: 'Your answer',
    },
  ];
  mission.pendingQuestion = { taskId: null, agentName: 'Agency Lead', question: mission.questions[0].question };
  mission.stage = field;
  mission.status = 'needs_input';
  stopClock(mission);
  upsertMission(mission);
  emitMission(mission, 'mission.question', { questions: mission.questions, stage: field });
}

function completeMission(mission, summary) {
  mission.status = 'completed';
  mission.finishedAt = now();
  mission.summary = String(summary || 'Mission complete.').slice(0, 2400);
  stopClock(mission);
  const changed = (mission.changedFiles || []).slice(-24);
  const tasks = mission.tasks || [];
  const body = [
    `**Mission complete — ${mission.title}**`,
    '',
    mission.summary,
    '',
    `**Changed directly by the Lead / team (${changed.length})**`,
    changed.length
      ? changed.map((file) => `- \`${file.path}\`${file.deleted ? ' (deleted)' : ''}${file.taskId ? ` · ${file.taskId}` : ''}`).join('\n')
      : '- no files were changed',
    '',
    '**Team**',
    tasks.length
      ? tasks
          .map(
            (task) =>
              `- ${task.agentName} — ${task.title} · ${task.status}${
                task.verification ? ` · ${task.verification.score}/100` : ''
              }`
          )
          .join('\n')
      : '- no specialists were needed',
  ].join('\n');
  appendChatMessage(mission.chatId, {
    id: crypto.randomUUID(),
    role: 'assistant',
    content: `Mission complete: ${mission.summary}`,
    at: now(),
    mode: 'build',
    missionId: mission.id,
    parts: [{ type: 'text', text: body }],
  });
  upsertMission(mission);
  emitMission(mission, 'mission.completed', { mission: { id: mission.id, status: mission.status, summary: mission.summary } });
}

async function executeAction(mission, action) {
  const args = action.args || {};
  switch (action.action) {
    case 'list_files': {
      mission.inspected = true;
      if (!mission.projectPath) return NULL;
      const subpath = String(args.path || '')
        .replace(/^\.([/\\]|$)/, '')
        .replace(/^[/\\]+|[/\\]+$/g, '');
      if (subpath) return fileList(mission, subpath);
      return mission.__fileList || refreshFileList(mission);
    }
    case 'read_file': {
      const file = readMissionFile(mission, args.path, { offset: args.offset, limit: args.limit });
      mission.inspected = true;
      mission.verifiedOwnWork = true;
      const span = file.lines ? ` · lines ${file.from}–${file.to} of ${file.lines}` : '';
      return `${file.path} (${file.size} bytes${file.truncated ? ` · excerpt${span}` : ''}):\n\`\`\`\n${file.content}\n\`\`\``;
    }
    case 'search': {
      const hits = searchProjectFiles(mission.projectPath, args.query);
      mission.inspected = true;
      mission.verifiedOwnWork = true;
      return hits.length
        ? `${hits.length} match(es) for “${args.query}”:\n${hits.join('\n')}`
        : `No matches for “${args.query}”.`;
    }
    case 'write_file': {
      requireInspected(mission, [args.path]);
      const info = writeMissionFile(mission, args.path, String(args.content ?? ''));
      mission.directContributions = (mission.directContributions || 0) + 1;
      mission.writes = (mission.writes || 0) + 1;
      mission.inspected = true;
      mission.verifiedOwnWork = false;
      return `Wrote ${info.path} (${info.bytes} bytes).${fileNotes(mission, info.path)}`;
    }
    case 'write_files': {
      requireInspected(
        mission,
        (Array.isArray(args.files) ? args.files : []).map((file) => file?.path).filter(Boolean)
      );
      const written = writeMissionFiles(mission, args.files);
      mission.directContributions = (mission.directContributions || 0) + written.length;
      mission.writes = (mission.writes || 0) + written.length;
      mission.inspected = true;
      mission.verifiedOwnWork = false;
      const notes = (Array.isArray(args.files) ? args.files : [])
        .slice(0, 6)
        .map((file) => (file?.path ? fileNotes(mission, String(file.path)) : ''))
        .filter(Boolean)
        .join('');
      return `Wrote ${written.length} file(s):\n${written.map((line) => `- ${line}`).join('\n')}${notes}`;
    }
    case 'edit_file': {
      requireInspected(mission);
      const info = editMissionFile(mission, args.path, String(args.find ?? ''), String(args.replace ?? ''));
      mission.directContributions = (mission.directContributions || 0) + 1;
      mission.writes = (mission.writes || 0) + 1;
      mission.inspected = true;
      mission.verifiedOwnWork = false;
      return `Edited ${info.path} (${info.bytes} bytes).${fileNotes(mission, info.path)}`;
    }
    case 'delete_file': {
      requireInspected(mission);
      deleteMissionFile(mission, args.path);
      mission.directContributions = (mission.directContributions || 0) + 1;
      mission.writes = (mission.writes || 0) + 1;
      mission.verifiedOwnWork = false;
      return `Deleted ${args.path}.`;
    }
    case 'run_command': {
      const result = await runProjectCommand(mission.projectPath, args.command, {
        extraAllowlist: getSettings().execution?.conductor?.commandAllowlist || [],
        timeoutMs: getSettings().execution?.conductor?.commandTimeoutMs || 120000,
        cwd: args.cwd,
      });
      // A command that failed or never started is not work done. Counting it as
      // one let a mission with nothing delivered claim every gate was satisfied.
      if (result.code === 0) {
        mission.directContributions = (mission.directContributions || 0) + 1;
      }
      mission.verifiedOwnWork = result.code === 0;
      return [
        `$ ${result.command}`,
        `exit ${result.code} in ${result.durationMs}ms${result.timedOut ? ' (timed out)' : ''}`,
        result.stdout ? result.stdout : '',
        result.stderr ? `stderr:\n${result.stderr}` : '',
        !result.stdout && !result.stderr
          ? `(no output on stdout or stderr — exit 0 alone proves nothing)${explainSilence(mission, result.command)}`
          : '',
      ]
        .filter(Boolean)
        .join('\n');
    }
    case 'open_url': {
      const opened = await openTarget(args.target, { base: mission.projectPath });
      return `Opened ${opened.target} with the ${opened.how}.`;
    }
    case 'list_folder': {
      return listFolder(args.path, { base: mission.projectPath });
    }
    case 'delegate': {
      const brief = String(args.brief || '').trim();
      if (brief.length < 20) {
        throw new Error(
          'A delegate brief must say what to produce and for whom, in at least one full sentence. Write the brief, then delegate again.'
        );
      }
      const task = createTask(mission, {
        agentSlug: args.agentSlug,
        agentName: args.agentName,
        title: args.title,
        brief,
        dependsOn: args.dependsOn || [],
      });
      return `Started ${task.id} — ${task.agentName} · ${task.title}. It can read the project and write files itself. Keep working; use check_tasks to watch it.`;
    }
    case 'check_tasks': {
      const details = (mission.tasks || [])
        .slice(0, 8)
        .map((task) => {
          const failing = (task.verification?.checks || []).filter((check) => check.status !== 'pass');
          return [
            `${task.id} · ${task.agentName} · ${task.status}${
              task.verification ? ` · ${task.verification.score}/100` : ''
            }`,
            task.files?.length ? `  files: ${task.files.join(', ')}` : '',
            task.commands?.length
              ? `  ran: ${task.commands
                  .slice(-3)
                  .map(
                    (cmd) =>
                      `\`${cmd.command}\` → exit ${cmd.code}${cmd.stdout ? `: ${tail(String(cmd.stdout).replace(/\s+/g, ' '), 220)}` : ''}`
                  )
                  .join(' | ')}`
              : '',
            failing.length
              ? `  checks: ${failing
                  .map((check) => `${check.status === 'fail' ? 'FAIL' : 'warn'} ${check.label}${check.detail ? ` (${check.detail})` : ''}`)
                  .join('; ')}`
              : '',
            task.error ? `  error: ${tail(task.error, 300)}` : '',
            `  ${tail(task.output || '(no output yet)', task.status === 'running' ? 700 : 1000)}`,
          ]
            .filter(Boolean)
            .join('\n');
        })
        .join('\n');
      return `${board(mission)}\n\n${details || 'No tasks yet.'}`;
    }
    case 'cancel_task': {
      const task = (mission.tasks || []).find(
        (entry) => entry.id === args.taskId || entry.agentSlug === args.taskId
      );
      if (!task) throw new Error(`Task ${args.taskId} not found. Team: ${board(mission)}`);
      if (['completed', 'cancelled', 'skipped'].includes(task.status)) {
        throw new Error(`Task ${task.id} is already ${task.status}; use retry_task to run it again.`);
      }
      task.status = 'cancelled';
      task.finishedAt = now();
      task.error = `Stopped by the Lead${args.reason ? `: ${String(args.reason).slice(0, 200)}` : '.'}`;
      mission.waivedTasks = [...new Set([...(mission.waivedTasks || []), task.id])];
      emitMission(mission, 'mission.task', { task });
      return `Cancelled ${task.id} (${task.agentName}) and waived it, so it no longer blocks finishing.`;
    }
    case 'steer_task': {
      const task = (mission.tasks || []).find(
        (entry) =>
          entry.id === args.taskId ||
          entry.agentSlug === args.taskId ||
          entry.agentName === args.taskId
      );
      if (!task) throw new Error(`Task ${args.taskId} not found`);
      if (['completed', 'failed', 'cancelled', 'skipped'].includes(task.status)) {
        throw new Error(`Task ${task.id} is ${task.status}; steer a queued or running task instead`);
      }
      const message = String(args.message || '').trim();
      if (!message) throw new Error('steer_task needs a message');
      task.guidance = [...(task.guidance || []), message.slice(0, 600)];
      emitMission(mission, 'mission.task', { task });
      return `Guidance queued for ${task.id} (${task.agentName}); it will be applied before its next attempt.`;
    }
    case 'retry_task': {
      const task = (mission.tasks || []).find(
        (entry) => entry.id === args.taskId || entry.agentSlug === args.taskId
      );
      if (!task) throw new Error(`Task ${args.taskId} not found`);
      if (!['failed', 'completed', 'cancelled'].includes(task.status)) {
        throw new Error(`Task ${task.id} is ${task.status}; only a finished, failed, or cancelled task can be retried`);
      }
      const guidance = String(args.guidance || '').trim();
      if (guidance) task.guidance = [...(task.guidance || []), guidance.slice(0, 600)];
      mission.reviewedTasks = (mission.reviewedTasks || []).filter((entry) => entry !== task.id);
      retryTask(mission, task.id);
      return `Requeued ${task.id} — ${task.agentName} · ${task.title}.${guidance ? ` Guidance: ${guidance}` : ''}`;
    }
    case 'review_artifact': {
      const task = (mission.tasks || []).find(
        (entry) => entry.id === args.taskId || entry.agentSlug === args.taskId
      );
      if (!task) throw new Error(`Task ${args.taskId} not found. Team: ${board(mission)}`);
      if (['queued', 'running', 'reviewing'].includes(task.status)) {
        throw new Error(`Task ${task.id} is still ${task.status}. Keep working and check_tasks again shortly.`);
      }
      // A failed artifact is still worth reading: the Lead needs the defect to
      // write useful retry guidance. Throwing here made it retry five times.
      const artifact = (mission.artifacts || []).find((entry) => entry.taskId === task.id);
      const body = artifact?.content || task.output || task.error || '(no output was produced)';
      const checks = (task.verification?.checks || []).filter((check) => check.pass === false);
      mission.reviewedTasks = [...new Set([...(mission.reviewedTasks || []), task.id])];
      return [
        `Reviewed ${task.id} — ${task.agentName} · ${task.title} · ${task.status}`,
        `Verification: ${task.verification ? `${task.verification.score}/100, ${task.verification.failed ?? checks.length} failing` : 'not scored'}`,
        checks.length
          ? `Failing checks:\n${checks
              .slice(0, 8)
              .map((check) => `- ${check.label || check.id}: ${tail(check.detail || check.message || '', 200)}`)
              .join('\n')}`
          : '',
        task.error ? `Error: ${tail(task.error, 500)}` : '',
        '',
        tail(body, 5000),
      ]
        .filter(Boolean)
        .join('\n');
    }
    case 'ask_user': {
      askOperator(mission, args.question, 'lead', args.why);
      return 'Waiting for the operator.';
    }
    case 'update_plan': {
      mission.planNote = String(args.plan || '').slice(0, 4000);
      return 'Plan recorded on the mission board.';
    }
    case 'rollback': {
      const result = rollbackMission(mission, {
        path: args.path,
        taskId: args.taskId,
        checkpointId: args.checkpointId,
      });
      return `Rollback: ${result.restored
        .map((entry) => `${entry.path} ${entry.action}`)
        .join(', ')}`;
    }
    case 'package_deploy': {
      const summary = await packageDeployable(mission, {
        target: args.target,
        build: args.build !== false,
      });
      mission.directContributions = (mission.directContributions || 0) + 1;
      mission.writes = (mission.writes || 0) + 1;
      mission.verifiedOwnWork = false;
      return summary;
    }
    case 'finish': {
      mission.finishAttempted = true;
      // Some requests genuinely need something this workspace does not have:
      // a deploy target, credentials, an external service. Looping on tools
      // cannot solve that, so the honest move is one clear question.
      if (args.blocked) {
        const reason = String(args.reason || args.summary || '').trim();
        askOperator(
          mission,
          reason || 'I cannot complete this with the tools and access available here. What should I do instead?',
          'lead'
        );
        journal(mission, 'system', 'The Lead stopped to ask the operator instead of looping on tools.');
        return 'Asked the operator. The mission is paused until they answer.';
      }
      if (Array.isArray(args.waive)) {
        mission.waivedTasks = [...new Set([...(mission.waivedTasks || []), ...args.waive.map(String)])];
      }
      const reasons = canFinish(mission);
      if (reasons.length) throw new Error(`Cannot finish yet: ${reasons.join(' ')}`);
      completeMission(mission, args.summary);
      return 'Mission completed.';
    }
    default:
      throw new Error(`Unknown action "${action.action}"`);
  }
}

const NULL = '(no project folder attached)';

const NOOP_ACTIONS = new Set(['list_files', 'read_file', 'search', 'check_tasks']);

/** A budget is a deadline, not a place to strand the operator. Deliver what
 * exists and name what is still open, instead of ending on a question. */
function wrapUp(mission, reason) {
  const reasons = canFinish(mission);
  const tasks = mission.tasks || [];
  const completedTasks = tasks.filter((task) => task.status === 'completed');
  const changed = [...new Set((mission.changedFiles || []).map((file) => file.path))];
  mission.partial = true;
  mission.unmet = reasons.slice(0, 12);
  mission.budgetStop = reason;
  const summary = [
    `I stopped at the ${reason} and delivered what was finished.`,
    '',
    changed.length
      ? `**${changed.length} file(s) changed:** ${changed.slice(0, 12).join(', ')}`
      : 'No files were changed.',
    completedTasks.length
      ? `**${completedTasks.length}/${tasks.length} specialist task(s) completed.**`
      : tasks.length
        ? 'No specialist task completed.'
        : 'No specialists were needed.',
    reasons.length
      ? `**Still open**\n${reasons.map((item) => `- ${item}`).join('\n')}`
      : 'Every exit gate was satisfied.',
  ]
    .filter(Boolean)
    .join('\n');
  journal(
    mission,
    'system',
    `Wrapped up at the ${reason}. ${reasons.length ? `${reasons.length} item(s) left open.` : 'All gates satisfied.'}`
  );
  completeMission(mission, summary);
  return mission;
}

async function runLead(mission) {
  const budget = mission.budget || {};
  const maxActions = Math.max(1, Number(budget.maxActions) || 30);
  const maxTokens = Math.max(2000, Number(budget.maxTokens) || 120000);
  const wallClockMs = Math.max(60000, Number(budget.wallClockMs) || 45 * 60000);
  const tools = leadTools();
  const guardState = guard(mission);
  guardState.counts = guardState.counts || {};
  mission.repairs = mission.repairs || 0;
  let lastState = stateFingerprint(mission);

  while (true) {
    if (mission.cancelRequested) {
      mission.status = 'cancelled';
      mission.finishedAt = now();
      return;
    }
    if (mission.pauseRequested) {
      mission.pauseRequested = false;
      mission.status = 'paused';
      return;
    }
    if ((mission.questions || []).length) {
      mission.status = 'needs_input';
      return;
    }

    const remaining = maxActions - (mission.actions || 0);
    if (remaining <= 0) return wrapUp(mission, `${maxActions}-action budget`);
    if ((mission.tokens || 0) > maxTokens) return wrapUp(mission, 'token budget');
    if (elapsed(mission) > wallClockMs) return wrapUp(mission, 'wall-clock limit');

    // The world moves while the Lead thinks — a specialist finishes, a task
    // fails. Clear the loop guards the moment anything actually changes, or a
    // legitimate re-check gets blocked forever.
    const currentState = stateFingerprint(mission);
    if (currentState !== lastState) {
      guardState.stall = 0;
      guardState.blocked = 0;
      guardState.waits = 0;
      guardState.counts = {};
      lastState = currentState;
    }

    // Once the Lead has tried to finish and every gate is now clear, stop
    // paying for extra turns. A small model will happily review the same
    // artifact forever; a real engineer closes the job.
    if (mission.finishAttempted) {
      const gates = canFinish(mission);
      if (!gates.length) {
        journal(mission, 'system', 'Every exit gate is satisfied; closing the mission.');
        completeMission(mission, autoSummary(mission));
        return;
      }
      mission.repairHint = 'Every exit gate is satisfied. Call finish now with a summary — do not call any other tool.';
    }

    // Specialists take real time. When the Lead has run out of useful reads
    // and the team is still working, wait for them instead of paying for
    // another model call or closing the mission underneath them.
    const busy = (mission.tasks || []).some((task) =>
      ['queued', 'running', 'reviewing'].includes(task.status)
    );
    if (busy && guardState.blocked >= 1) {
      guardState.waits = (guardState.waits || 0) + 1;
      if (guardState.waits === 1) {
        const running = (mission.tasks || []).filter((task) => ['queued', 'running'].includes(task.status));
        journal(
          mission,
          'system',
          `Waiting for ${running.map((task) => `${task.id} ${task.agentName}`).join(', ') || 'the team'} to finish before checking again.`
        );
      }
      if (guardState.waits <= 400) {
        await delay(300);
        continue;
      }
    }

    const wrapUpPhase = remaining <= 3;
    if (wrapUpPhase && !mission.wrapUpPhase) {
      mission.wrapUpPhase = true;
      journal(mission, 'system', `${remaining} action(s) left; switching to wrap-up.`);
    }
    const blockers = canFinish(mission);

    refreshFileList(mission);
    upsertMission(mission);
    const result = await runModel({
      tier: 'lead',
      system: leadSystemPrompt({ wrapUp: wrapUpPhase }),
      user: leadUserPrompt(mission, { blockers, wrapUp: wrapUpPhase }),
      onDelta: (text) => emitMission(mission, 'mission.lead.delta', { text }),
      maxTokens: 6000,
      temperature: 0.25,
      tools,
    });
    mission.actions += 1;
    if (result?.usage) {
      mission.tokens = (mission.tokens || 0) + (result.usage.input || 0) + (result.usage.output || 0);
    }

    const action = actionFromResult(result);
    if (!action) {
      const cutOff = ['length', 'max_tokens', 'MAX_TOKENS'].includes(result?.finishReason);
      mission.repairs += 1;
      if (cutOff) {
        mission.truncations = (mission.truncations || 0) + 1;
        // Re-sending the same oversized call just truncates again. Say exactly
        // what to change, and keep saying it until a real action lands.
        mission.repairHint =
          'Your last reply was cut off before the action closed. Do not resend it unchanged. Write ONE file per call with fewer than 120 lines, then use edit_file to add the rest of the content.';
      }
      journal(
        mission,
        'repair',
        cutOff
          ? 'The reply was cut off before the action closed. Re-send it smaller: write_files with fewer files, or edit_file for a large file.'
          : `No valid action in the reply: ${tail(result?.text || '', 300)}`
      );
      if (mission.repairs > 3) return wrapUp(mission, 'repeated invalid replies');
      upsertMission(mission);
      await delay(20);
      continue;
    }
    mission.repairs = 0;
    mission.repairHint = null;

    const fingerprint = actionFingerprint(action);
    const seen = guardState.counts[fingerprint] || 0;
    // Repeating the same call cannot teach anything new once the world has
    // stopped changing. Say so once, then stop paying for it — this is what
    // burned 13 of 14 actions on list_files and 13 more on review_artifact.
    const stalledRepeat = seen >= 2 && stateFingerprint(mission) === lastState;
    if ((NOOP_ACTIONS.has(action.action) && seen >= 2) || stalledRepeat) {
      guardState.blocked = (guardState.blocked || 0) + 1;
      const cached = guardState.cache[fingerprint] || '(unchanged result)';
      // A repeated read is harmless: answer it from the cache so the agent is
      // never left without the information it asked for. Only writes are refused.
      const readOnly = NOOP_ACTIONS.has(action.action);
      const observation = readOnly
        ? `You already asked this ${seen} times and nothing has changed since, so here is the same answer again:\n\n${tail(cached, 1200)}\n\nDo not repeat this call. Take a different action now — write_file, edit_file, run_command, delegate, or finish.`
        : `Blocked: you have already run ${action.action} with these exact arguments ${seen} times and the result has not changed. Repeating it cannot help. Take a different action now — write_files, edit_file, run_command, delegate, or finish.\n\nUnchanged result:\n${tail(cached, 1200)}`;
      journal(mission, 'repair', `Blocked a repeated ${action.action} call.`, { action: action.action });
      emitMission(mission, 'mission.action', {
        action: action.action,
        thought: action.thought,
        observation: tail(observation, 900),
        stats: missionStats(mission),
      });
      upsertMission(mission);
      // Stop paying for a loop only when nothing at all has been produced yet;
      // a mission that has already written something should keep its budget.
      if (guardState.blocked >= 3 && !busy && !mission.writes) {
        return wrapUp(mission, 'a loop of repeated reads');
      }
      await delay(20);
      continue;
    }

    let observation = '';
    try {
      observation = await executeAction(mission, action);
      journal(mission, 'action', observation, {
        action: action.action,
        args: JSON.stringify(action.args || {}).slice(0, 300),
        thought: action.thought,
      });
    } catch (error) {
      observation = `${action.action} failed: ${error.message}`;
      journal(mission, 'error', observation, { action: action.action });
    }
    guardState.cache[fingerprint] = observation;
    guardState.counts[fingerprint] = seen + 1;

    const nextState = stateFingerprint(mission);
    if (nextState === lastState) {
      guardState.stall += 1;
    } else {
      guardState.stall = 0;
      guardState.blocked = 0;
      guardState.waits = 0;
      guardState.counts = {};
      lastState = nextState;
    }
    if (guardState.stall === 6) {
      guardState.nudges += 1;
      journal(mission, 'repair', 'Six actions without measurable progress; pushing the Lead to a concrete change.');
    }

    emitMission(mission, 'mission.action', {
      action: action.action,
      thought: action.thought,
      observation: tail(observation, 900),
      stats: missionStats(mission),
    });
    upsertMission(mission);

    if (['completed', 'needs_input', 'paused', 'cancelled'].includes(mission.status)) return;
    if (guardState.stall >= 12) return wrapUp(mission, 'twelve actions without progress');
    await delay(20);
  }
}

function scriptedDelegates(mission) {
  try {
    const plan = heuristicPlan(mission.brief || mission.goal, getSettings());
    return (plan.steps || [])
      .filter((step) => !step.gate)
      .slice(0, 2)
      .map((step) => ({
        action: 'delegate',
        args: {
          agentSlug: step.agent.slug,
          title: step.title,
          brief: step.task,
          dependsOn: [],
        },
      }));
  } catch {
    return [];
  }
}

function briefFile(mission) {
  const requirements = (mission.model?.requirements || [])
    .map((req) => `- ${req.id}: ${req.text}`)
    .join('\n');
  return [
    `# Lead brief — ${mission.title}`,
    '',
    mission.goal,
    '',
    '## Requirements',
    requirements || '- none extracted',
    '',
    '## Team',
    'Dispatched by the Agency Lead. Each specialist is accountable for its own task.',
  ].join('\n');
}

function pauseIfRequested(mission) {
  if (!mission.pauseRequested) return false;
  mission.pauseRequested = false;
  mission.status = 'paused';
  journal(mission, 'system', 'Mission paused by the operator.');
  return true;
}

async function runScripted(mission) {
  if (pauseIfRequested(mission)) return;
  if (!mission.scriptDone) {
    const delegates = scriptedDelegates(mission);
    const actions = [
      { thought: 'Inspect the project before touching it.', action: 'list_files', args: {} },
      {
        thought: 'Write the lead brief so the team shares one plan.',
        action: 'write_file',
        args: { path: 'docs/agency/lead-brief.md', content: briefFile(mission) },
      },
      ...delegates,
      { thought: 'Check what the team has produced.', action: 'check_tasks', args: {} },
    ];
    for (const action of actions) {
      if (mission.cancelRequested || (mission.questions || []).length) break;
      if (pauseIfRequested(mission)) return;
      mission.actions += 1;
      let observation = '';
      try {
        observation = await executeAction(mission, action);
        journal(mission, 'action', observation, { action: action.action, thought: action.thought });
      } catch (error) {
        observation = `${action.action} failed: ${error.message}`;
        journal(mission, 'error', observation, { action: action.action });
      }
      emitMission(mission, 'mission.action', {
        action: action.action,
        thought: action.thought,
        observation: tail(observation, 900),
        stats: missionStats(mission),
      });
      upsertMission(mission);
      await delay(30);
    }
    mission.scriptDone = true;
  }

  const deadline = Date.now() + 30000;
  while (
    mission.tasks.some((task) => ['queued', 'running', 'reviewing'].includes(task.status)) &&
    Date.now() < deadline &&
    !mission.cancelRequested
  ) {
    if (pauseIfRequested(mission)) return;
    await delay(120);
  }
  if (pauseIfRequested(mission)) return;

  for (const task of mission.tasks.filter((entry) => entry.status === 'completed')) {
    if ((mission.reviewedTasks || []).includes(task.id)) continue;
    mission.actions += 1;
    try {
      const observation = await executeAction(mission, {
        action: 'review_artifact',
        args: { taskId: task.id },
      });
      journal(mission, 'action', observation, { action: 'review_artifact' });
      emitMission(mission, 'mission.action', { action: 'review_artifact', observation: tail(observation, 400), stats: missionStats(mission) });
    } catch (error) {
      journal(mission, 'error', `review_artifact failed: ${error.message}`, { action: 'review_artifact' });
    }
    await delay(20);
  }

  mission.actions += 1;
  try {
    journal(
      mission,
      'action',
      await executeAction(mission, {
        action: 'read_file',
        args: { path: 'docs/agency/lead-brief.md' },
      }),
      { action: 'read_file' }
    );
  } catch {
    /* the brief is best-effort verification */
  }

  if (mission.status === 'running') {
    mission.actions += 1;
    try {
      const observation = await executeAction(mission, {
        action: 'finish',
        args: { summary: `Local analyst delivery for “${mission.title}”.` },
      });
      journal(mission, 'action', observation, { action: 'finish' });
    } catch (error) {
      journal(mission, 'error', `finish failed: ${error.message}`, { action: 'finish' });
      askOperator(
        mission,
        `I could not close this mission: ${error.message}. Tell me how to proceed.`
      );
    }
  }
}

export async function runMission(mission) {
  if (!mission) return mission;
  if (activeMissions.has(mission.id)) return mission;
  if (['completed', 'cancelled', 'needs_input'].includes(mission.status)) return mission;
  activeMissions.add(mission.id);
  mission.status = 'running';
  mission.stage = 'lead';
  mission.error = null;
  mission.finishedAt = null;
  startClock(mission);
  emitMission(mission, 'mission.started', { status: 'running', simulation: mission.simulation });
  upsertMission(mission);
  pump(mission);
  try {
    if (mission.simulation) await runScripted(mission);
    else await runLead(mission);
  } catch (error) {
    mission.status = 'failed';
    mission.error = error.message || String(error);
    stopClock(mission);
    journal(mission, 'error', `Mission failed: ${mission.error}`);
  } finally {
    if (['completed', 'failed', 'cancelled'].includes(mission.status)) {
      mission.finishedAt = mission.finishedAt || now();
    }
    stopClock(mission);
    upsertMission(mission);
    emitMission(mission, 'mission.status', {
      status: mission.status,
      error: mission.error,
      stats: missionStats(mission),
    });
    activeMissions.delete(mission.id);
  }
  return mission;
}

export function startMission({
  chatId,
  goal,
  brief,
  projectId = null,
  title = 'Mission',
  mode = 'build',
}) {
  const chat = getChat(chatId);
  if (!chat) throw new Error('Chat not found');
  const project = projectId ? getProject(projectId) : getProject(chat.projectId);
  const text = String(brief || goal || '').trim();
  if (text.length < 8) throw new Error('A mission needs a concrete brief');
  const settings = getSettings();
  const mission = {
    id: crypto.randomUUID(),
    chatId,
    projectId: project?.id || null,
    projectName: project?.name || null,
    projectPath: project?.path || null,
    title: String(title || 'Mission').slice(0, 120),
    goal: String(goal || text).slice(0, 8000),
    brief: text.slice(0, 12000),
    baseBrief: text.slice(0, 12000),
    mode,
    status: 'queued',
    stage: 'lead',
    simulation: !liveMode(settings),
    model: analyseMission(text, { projectName: project?.name || '' }),
    tasks: [],
    artifacts: [],
    journal: [],
    questions: [],
    answers: [],
    pendingQuestion: null,
    agentQuestions: 0,
    checkpoints: [],
    snapshotPaths: [],
    changedFiles: [],
    reviewedTasks: [],
    waivedTasks: [],
    actions: 0,
    tokens: 0,
    repairs: 0,
    directContributions: 0,
    writes: 0,
    inspected: false,
    verifiedOwnWork: false,
    budget: {
      maxActions: Number(settings.execution?.conductor?.maxActions) || 30,
      maxTokens: Number(settings.execution?.conductor?.maxTokens) || 120000,
      wallClockMs: Number(settings.execution?.conductor?.wallClockMs) || 45 * 60000,
    },
    error: null,
    pauseRequested: false,
    cancelRequested: false,
    createdAt: now(),
    startedAt: null,
    finishedAt: null,
    elapsedMs: 0,
    activeSince: null,
  };
  upsertMission(mission);
  emitMission(mission, 'mission.created', { mission: { id: mission.id, title: mission.title } });
  setImmediate(() => {
    runMission(mission).catch((error) => {
      console.error('[conductor] Unhandled mission error:', error);
    });
  });
  return mission;
}

export function pauseMission(id) {
  const mission = getMission(id);
  if (!mission) return null;
  if (!['queued', 'running'].includes(mission.status)) {
    throw new Error('Only a queued or running mission can be paused');
  }
  mission.pauseRequested = true;
  journal(mission, 'system', 'Pause requested; the Lead holds at the next action boundary.');
  upsertMission(mission);
  emitMission(mission, 'mission.pausing', {});
  return mission;
}

export function resumeMission(id) {
  const mission = getMission(id);
  if (!mission) return null;
  if (mission.status !== 'paused') throw new Error('This mission is not paused');
  mission.pauseRequested = false;
  mission.cancelRequested = false;
  mission.finishedAt = null;
  mission.status = 'queued';
  journal(mission, 'system', 'Mission resumed by the operator.');
  upsertMission(mission);
  emitMission(mission, 'mission.resumed', {});
  setImmediate(() => {
    runMission(mission).catch((error) => console.error('[conductor] Resume failed:', error));
  });
  return mission;
}

export function cancelMission(id) {
  const mission = getMission(id);
  if (!mission) return null;
  if (['completed', 'cancelled'].includes(mission.status)) return mission;
  mission.cancelRequested = true;
  mission.pauseRequested = false;
  mission.status = 'cancelled';
  mission.finishedAt = now();
  mission.questions = [];
  mission.pendingQuestion = null;
  stopClock(mission);
  journal(mission, 'system', 'Mission cancelled by the operator.');
  upsertMission(mission);
  emitMission(mission, 'mission.cancelled', {});
  return mission;
}

/** Retry the whole mission or one failed task, from the journaled state. */
export function retryMission(id, { taskId = null } = {}) {
  const mission = getMission(id);
  if (!mission) return null;
  if (['queued', 'running', 'needs_input'].includes(mission.status)) {
    throw new Error('This mission is still active; pause it before retrying');
  }
  let retried = 0;
  if (taskId) {
    retryTask(mission, taskId);
    retried = 1;
  } else {
    for (const task of mission.tasks) {
      if (task.status === 'failed' || task.status === 'cancelled' || task.status === 'awaiting_input') {
        resetTask(task);
        retried += 1;
      }
    }
  }
  mission.error = null;
  mission.cancelRequested = false;
  mission.pauseRequested = false;
  mission.finishedAt = null;
  mission.status = 'queued';
  journal(
    mission,
    'system',
    retried
      ? `Retrying ${retried} task(s) after the operator asked for another attempt.`
      : 'Mission restarted by the operator.'
  );
  upsertMission(mission);
  emitMission(mission, 'mission.retry', { taskId, retried });
  setImmediate(() => {
    runMission(mission).catch((error) => console.error('[conductor] Retry failed:', error));
  });
  return mission;
}

export function steerMission(id, message) {
  const mission = getMission(id);
  if (!mission) return null;
  const text = String(message || '').trim();
  if (!text) throw new Error('A steering message is required');
  journal(mission, 'operator', `Operator to the Lead: ${text.slice(0, 600)}`);
  upsertMission(mission);
  emitMission(mission, 'mission.steer', { message: text.slice(0, 600) });
  return mission;
}

/** Queue a directive straight onto a running specialist's next attempt. */
export function steerMissionTask(id, taskId, message) {
  const mission = getMission(id);
  if (!mission) return null;
  const task = (mission.tasks || []).find((entry) => entry.id === taskId);
  if (!task) throw new Error(`Task ${taskId} not found`);
  if (['completed', 'failed', 'cancelled', 'skipped'].includes(task.status)) {
    throw new Error(`Task ${task.id} is ${task.status}; guidance can only reach a queued or running task`);
  }
  const text = String(message || '').trim();
  if (!text) throw new Error('A steering message is required');
  task.guidance = [...(task.guidance || []), text.slice(0, 600)];
  journal(mission, 'operator', `Guidance queued for ${task.agentName} (${task.id}): ${text.slice(0, 400)}`);
  upsertMission(mission);
  emitMission(mission, 'mission.task', { task });
  emitMission(mission, 'mission.steer', { taskId: task.id, message: text.slice(0, 600) });
  return mission;
}

export function answerMission(id, submitted = []) {
  const mission = getMission(id);
  if (!mission) return null;
  if (mission.status !== 'needs_input') throw new Error('This mission is not waiting for an answer');
  const matched = matchAnswers(mission.questions || [], submitted);
  if (!matched.length) throw new Error('Answer at least one question');

  const resumingTask = mission.pendingQuestion?.taskId || null;
  mission.answers = [...(mission.answers || []), ...matched];
  mission.brief = mergeClarifications(mission.baseBrief || mission.brief, mission.answers);
  mission.model = analyseMission(mission.brief, {
    previousRequirements: mission.model?.requirements || [],
    answers: mission.answers,
  });
  mission.questions = [];
  mission.pendingQuestion = null;
  mission.stage = 'lead';
  mission.finishedAt = null;
  mission.error = null;
  mission.status = 'queued';

  for (const task of mission.tasks) {
    if (task.status === 'awaiting_input' && (!resumingTask || task.id === resumingTask)) {
      resetTask(task);
    }
  }
  journal(mission, 'system', `Operator answered ${matched.length} question(s); resuming.`);
  upsertMission(mission);
  emitMission(mission, 'mission.resumed', { answers: matched.length });
  setImmediate(() => {
    runMission(mission).catch((error) => console.error('[conductor] Resume after answer failed:', error));
  });
  return mission;
}

/** Restore files from checkpoints and reset exactly the tasks that wrote them. */
export function rollbackMissionFiles(id, target = {}) {
  const mission = getMission(id);
  if (!mission) return null;
  if (['queued', 'running'].includes(mission.status)) {
    throw new Error('Pause the mission before rolling back');
  }
  const affected = new Set(
    (mission.checkpoints || [])
      .filter((entry) => {
        if (target.checkpointId) return entry.id === target.checkpointId;
        if (target.path) return entry.path === target.path;
        if (target.taskId) return entry.taskId === target.taskId;
        return true;
      })
      .map((entry) => entry.taskId)
      .filter(Boolean)
  );
  const result = rollbackMission(mission, target);
  for (const task of mission.tasks) {
    if (affected.has(task.id)) resetTask(task);
  }
  mission.finishedAt = null;
  mission.status = 'paused';
  journal(
    mission,
    'system',
    `Rolled back ${result.restored.length} file(s). ${affected.size} task(s) reset and ready to retry.`
  );
  upsertMission(mission);
  emitMission(mission, 'mission.rollback', { restored: result.restored });
  return { mission, restored: result.restored };
}
