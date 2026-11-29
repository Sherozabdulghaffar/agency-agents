// Specialists as live workers: one task each, streamed, verifiable, steerable.
// They run concurrently while the Lead keeps working. A worker consumes any
// guidance queued for it before its next attempt and says so in the log.

import crypto from 'node:crypto';
import { findAgent } from './catalog.js';
import { getSettings, upsertMission } from './store.js';
import { emitMission } from './missionbus.js';
import { liveMode, runModel } from './model.js';
import { workerSystemPrompt, workerUserPrompt } from './prompts.js';
import { simulateDeliverable } from './simulate.js';
import { verifyDeliverable } from './verify.js';
import { parseAgentQuestion } from './clarify.js';
import { extractFileBlocks } from './tools.js';
import {
  editMissionFile,
  explainSilence,
  listFolder,
  openTarget,
  packageDeployable,
  projectFileTree,
  readMissionFile,
  runProjectCommand,
  searchProjectFiles,
  tail,
  writeMissionFile,
  writeMissionFiles,
} from './toolrun.js';

const now = () => new Date().toISOString();
// Task ids are per mission (every mission has a T1), so the lock must be too —
// otherwise two missions in different chats block each other's first task.
const runningTasks = new Set();
const taskKey = (mission, task) => `${mission.id}:${task.id}`;

function tierFor(agent) {
  if (!agent) return 'specialist';
  if (agent.division === 'product' || agent.division === 'project-management') return 'lead';
  if (/architect|strategist|manager|chief|orchestrator|consultant/i.test(agent.name || '')) return 'lead';
  return 'specialist';
}

function summarise(report) {
  return {
    score: report.score,
    passed: report.passed,
    failed: report.failed,
    warned: report.warned,
    words: report.words,
    blocking: report.blocking,
    checks: report.checks.map((check) => ({
      id: check.id,
      label: check.label,
      status: check.status,
      detail: check.detail,
    })),
  };
}

/* Specialists run with the same real tools as the Lead. Without them a
 * specialist can only describe work it has never seen, which is why their
 * output used to be confident guesswork. */
const WORKER_ACTIONS = new Set([
  'list_files',
  'read_file',
  'search',
  'run_command',
  'open_url',
  'list_folder',
  'write_file',
  'write_files',
  'edit_file',
  'package_deploy',
]);
const MAX_TOOL_STEPS = 8;

export function workerTools() {
  return [
    {
      name: 'list_files',
      description: 'List the project folder tree, or one subfolder of it.',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: [] },
    },
    {
      name: 'read_file',
      description: 'Read a file before you describe or change it. Use offset/limit for a long file.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          offset: { type: 'number', description: 'first line, 1-based' },
          limit: { type: 'number', description: 'how many lines' },
        },
        required: ['path'],
      },
    },
    {
      name: 'search',
      description: 'Find a literal string across the project files.',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    },
    {
      name: 'run_command',
      description:
        'Run a command on this computer with the real shell (any program, pipes, redirects, downloads, npm, node) to actually verify your work. Optional cwd sets the folder.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          cwd: { type: 'string', description: 'optional absolute working folder' },
        },
        required: ['command'],
      },
    },
    {
      name: 'open_url',
      description:
        'Open a URL, an app (chrome, explorer, cmd) or a folder on this computer with the desktop default handler.',
      parameters: {
        type: 'object',
        properties: { target: { type: 'string' } },
        required: ['target'],
      },
    },
    {
      name: 'list_folder',
      description: 'List any folder on this computer by absolute path.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
    },
    {
      name: 'write_file',
      description: 'Write one complete file into the project.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content'],
      },
    },
    {
      name: 'write_files',
      description: 'Write several complete files in one call.',
      parameters: {
        type: 'object',
        properties: {
          files: {
            type: 'array',
            items: {
              type: 'object',
              properties: { path: { type: 'string' }, content: { type: 'string' } },
              required: ['path', 'content'],
            },
          },
        },
        required: ['files'],
      },
    },
    {
      name: 'edit_file',
      description: 'Replace one exact, unique snippet in an existing file.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, find: { type: 'string' }, replace: { type: 'string' } },
        required: ['path', 'find', 'replace'],
      },
    },
  ];
}

/** Text-only providers get the same tools as a single JSON action. */
function parseWorkerAction(text) {
  const raw = String(text || '');
  const fenced = /```(?:action|json)?\s*([\s\S]*?)```/i.exec(raw);
  let candidate = fenced ? fenced[1].trim() : null;
  // Only treat a bare reply as an action when it is short; a full deliverable
  // that happens to contain JSON must never be eaten as a tool call.
  if (!candidate && raw.trim().length <= 800) {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start !== -1 && end > start) candidate = raw.slice(start, end + 1);
  }
  if (!candidate) return null;
  try {
    const parsed = JSON.parse(candidate);
    const name = String(parsed.action || parsed.tool || '').trim();
    if (!WORKER_ACTIONS.has(name)) return null;
    return { name, args: parsed.args && typeof parsed.args === 'object' ? parsed.args : {} };
  } catch {
    return null;
  }
}

async function runWorkerTool(mission, task, call) {
  const args = call.args || {};
  task.files = task.files || [];
  const note = (path) => {
    if (!task.files.includes(path)) task.files.push(path);
  };
  switch (call.name) {
    case 'list_files':
      return projectFileTree(mission.projectPath, { subpath: String(args.path || '') }).text;
    case 'read_file': {
      const file = readMissionFile(mission, args.path, { offset: args.offset, limit: args.limit });
      const span = file.lines ? ` · lines ${file.from}–${file.to} of ${file.lines}` : '';
      return `${file.path} (${file.size} bytes${file.truncated ? ` · excerpt${span}` : ''}):\n\`\`\`\n${file.content}\n\`\`\``;
    }
    case 'search': {
      const hits = searchProjectFiles(mission.projectPath, args.query);
      return hits.length ? `${hits.length} match(es):\n${hits.join('\n')}` : `No matches for “${args.query}”.`;
    }
    case 'package_deploy': {
      const summary = await packageDeployable(mission, {
        target: args.target,
        build: args.build !== false,
      });
      note('deploy/manifest.json');
      note('deploy/README.md');
      return summary;
    }
    case 'run_command': {
      // Same real runner the Lead uses: full shell on this computer by default,
      // timeout and truncated output. The result is kept on the task so both the
      // specialist and the Lead can see what actually ran.
      const result = await runProjectCommand(mission.projectPath, args.command, {
        extraAllowlist: getSettings().execution?.conductor?.commandAllowlist || [],
        timeoutMs: getSettings().execution?.conductor?.commandTimeoutMs || 120000,
        cwd: args.cwd,
      });
      const record = {
        command: result.command,
        code: result.code,
        timedOut: result.timedOut,
        durationMs: result.durationMs,
        at: now(),
        stdout: tail(result.stdout, 1500),
        stderr: tail(result.stderr, 700),
      };
      task.commands = [...(task.commands || []), record].slice(-6);
      task.lastCommand = { command: record.command, code: record.code };
      emitMission(mission, 'mission.log', {
        level: record.code === 0 ? 'info' : 'warn',
        message: `${task.agentName} ran \`${record.command}\` → exit ${record.code}`,
      });
      return [
        `$ ${result.command}`,
        `exit ${result.code} in ${result.durationMs}ms${result.timedOut ? ' (timed out)' : ''}`,
        result.stdout ? tail(result.stdout, 1500) : '',
        result.stderr ? `stderr:\n${tail(result.stderr, 700)}` : '',
        !result.stdout && !result.stderr
          ? `(no output on stdout or stderr — a clean exit is not evidence that anything worked)${explainSilence(mission, result.command)}`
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
    case 'write_file': {
      const info = writeMissionFile(mission, args.path, String(args.content ?? ''), task.id);
      note(info.path);
      emitMission(mission, 'mission.file', { taskId: task.id, path: info.path, bytes: info.bytes });
      return `Wrote ${info.path} (${info.bytes} bytes).`;
    }
    case 'write_files': {
      const written = writeMissionFiles(mission, args.files, task.id);
      for (const file of Array.isArray(args.files) ? args.files : []) {
        if (file?.path) note(String(file.path));
      }
      return `Wrote ${written.length} file(s): ${written.join(', ')}`;
    }
    case 'edit_file': {
      const info = editMissionFile(
        mission,
        args.path,
        String(args.find ?? ''),
        String(args.replace ?? ''),
        task.id
      );
      note(info.path);
      return `Edited ${info.path} (${info.bytes} bytes).`;
    }
    default:
      throw new Error(`Unknown tool "${call.name}"`);
  }
}

const ESCALATE = /^escalate\b/i;

/** A specialist stopped to ask. The Lead who assigned the task answers first —
 * it has the brief and the project — and only a genuinely unknowable fact goes
 * to the operator. Small models ask far too readily to page a human every time. */
async function resolveAgentQuestion(mission, task, question) {
  if ((task.answersFromLead || []).length >= 2) return null;
  try {
    const result = await runModel({
      tier: 'lead',
      system: [
        'You are the Agency Lead. One of your specialists stopped to ask you a question.',
        'Answer it yourself from the mission brief, the task brief and the project. Be decisive and concrete.',
        'Never ask for permission and never restate the question. Give the fact or the decision in one or two sentences.',
        'Only if the answer depends on something neither the brief nor the project can contain, reply with exactly: ESCALATE',
      ].join('\n'),
      user: [
        `# MISSION\n${mission.brief || mission.goal || ''}`,
        `# TASK ASSIGNED TO ${task.agentName}\n${task.title}\n${task.brief}`,
        `# FILES  ALREADY CHANGED\n${[...new Set((mission.changedFiles || []).map((file) => file.path))].join(', ') || 'none'}`,
        `# THE QUESTION\n${question}`,
        '# YOUR ANSWER',
      ].join('\n\n'),
      maxTokens: 400,
      temperature: 0.2,
    });
    const answer = String(result?.text || '').trim();
    if (!answer || ESCALATE.test(answer)) return null;
    return answer.slice(0, 800);
  } catch {
    return null;
  }
}

function resolveDependencies(mission, dependsOn = []) {
  const ids = [];
  for (const raw of dependsOn || []) {
    const value = String(raw ?? '').trim();
    if (!value) continue;
    if (mission.tasks.some((task) => task.id === value)) {
      ids.push(value);
      continue;
    }
    const numeric = Number(value);
    if (Number.isInteger(numeric) && numeric >= 0 && mission.tasks[numeric]) {
      ids.push(mission.tasks[numeric].id);
      continue;
    }
    const byAgent = [...mission.tasks]
      .reverse()
      .find((task) => task.agentSlug === value || task.id.toLowerCase() === value.toLowerCase());
    if (byAgent) ids.push(byAgent.id);
  }
  return [...new Set(ids)];
}

export function createTask(mission, { agentSlug, agentName, title, brief, dependsOn = [] } = {}) {
  if (!mission) throw new Error('Mission not found');
  const agent = findAgent(agentSlug) || findAgent(agentName);
  if (!agent) throw new Error(`Unknown specialist "${agentName || agentSlug}"`);
  const task = {
    id: `T${mission.tasks.length + 1}`,
    title: String(title || `${agent.divisionLabel} task`).slice(0, 140),
    agentSlug: agent.slug,
    agentName: agent.name,
    division: agent.division,
    divisionLabel: agent.divisionLabel,
    emoji: agent.emoji,
    brief: String(brief || mission.goal || mission.brief || '').slice(0, 5000),
    dependsOn: resolveDependencies(mission, dependsOn),
    status: 'queued',
    attempts: 0,
    output: '',
    chars: 0,
    guidance: [],
    guidanceApplied: [],
    files: [],
    commands: [],
    toolSteps: 0,
    verification: null,
    artifactId: null,
    error: null,
    createdAt: now(),
    startedAt: null,
    finishedAt: null,
  };
  mission.tasks.push(task);
  emitMission(mission, 'mission.task', { task });
  upsertMission(mission);
  pump(mission);
  return task;
}

/** Start every queued task whose dependencies are settled, up to concurrency. */
export function pump(mission) {
  if (!mission || mission.status !== 'running' || mission.cancelRequested) return;
  const settings = getSettings();
  const configured =
    settings.execution?.conductor?.concurrency ?? settings.execution?.concurrency ?? 3;
  const concurrency = Math.max(1, Math.min(8, Number(configured) || 3));
  let slots = concurrency - mission.tasks.filter((task) => task.status === 'running' || task.status === 'reviewing').length;
  if (slots <= 0) return;
  for (const task of mission.tasks) {
    if (slots <= 0) break;
    if (task.status !== 'queued' || runningTasks.has(taskKey(mission, task))) continue;
    const deps = task.dependsOn
      .map((id) => mission.tasks.find((entry) => entry.id === id))
      .filter(Boolean);
    if (deps.some((dep) => ['queued', 'running', 'reviewing', 'awaiting_input'].includes(dep.status))) continue;
    if (deps.some((dep) => dep.status === 'failed' || dep.status === 'cancelled')) {
      task.status = 'skipped';
      task.error = 'A dependency failed; this task was skipped.';
      emitMission(mission, 'mission.task', { task });
      continue;
    }
    slots -= 1;
    runTask(mission, task);
  }
}

async function runTask(mission, task) {
  const lock = taskKey(mission, task);
  if (runningTasks.has(lock)) return;
  runningTasks.add(lock);
  task.status = 'running';
  task.startedAt = task.startedAt || now();
  task.error = null;
  emitMission(mission, 'mission.task', { task });
  upsertMission(mission);

  const settings = getSettings();
  const agent = findAgent(task.agentSlug);
  const maxAttempts = Math.max(1, Math.min(5, Number(settings.execution?.maxAttempts) || 2));
  try {
    if (!agent) throw new Error(`Agent ${task.agentSlug} is no longer available`);
    task.attempts = 0;
    while (task.attempts < maxAttempts) {
      if (mission.cancelRequested) {
        task.status = 'cancelled';
        task.finishedAt = now();
        emitMission(mission, 'mission.task', { task });
        upsertMission(mission);
        return;
      }
      task.attempts += 1;
      const guidance = task.guidance.splice(0);
      if (guidance.length) {
        task.guidanceApplied = [...(task.guidanceApplied || []), ...guidance];
        emitMission(mission, 'mission.log', {
          level: 'warn',
          message: `${task.agentName} received guidance: ${guidance.join(' ')}`,
        });
      }

      let text = '';
      if (!liveMode(settings)) {
        const result = simulateDeliverable({
          agent,
          mission: mission.brief || mission.goal || '',
          task: task.brief,
          gate: false,
          revision: task.attempts > 1,
          fileMode: Boolean(mission.projectPath),
          projectName: mission.projectName,
          model: mission.model,
          feedback: (task.guidanceApplied || []).join('\n'),
          stepTitle: task.title,
          ownedIds: [],
        });
        text = typeof result === 'string' ? result : result.content;
      } else {
        // A specialist works like a small agent: it may read, search and write
        // for a few steps, then answer with its deliverable. Text-only models
        // get the same tools as one JSON action.
        const workLog = [];
        const tools = workerTools();
        const toolBudget = Math.max(0, Math.min(10, Number(settings.execution?.toolSteps) || MAX_TOOL_STEPS));
        const tree = mission.projectPath
          ? projectFileTree(mission.projectPath, { maxFiles: 160 }).text
          : '';
        for (let round = 0; round <= toolBudget; round += 1) {
          task.output = '';
          const result = await runModel({
            tier: tierFor(agent),
            system: workerSystemPrompt(agent, mission),
            user: workerUserPrompt(mission, task, agent, { workLog, tree }),
            onDelta: (delta) => {
              task.output += delta;
              task.chars = task.output.length;
              emitMission(mission, 'mission.task.delta', { taskId: task.id, text: delta });
            },
            maxTokens: Math.max(Number(settings.execution?.maxTokens) || 3000, 4000),
            temperature: Number(settings.execution?.temperature) || 0.5,
            tools: round < toolBudget ? tools : null,
          });
          task.usage = result.usage || null;
          if (mission.cancelRequested) break;
          // The Lead may have cancelled this task while the model was thinking;
          // a late reply must never revive it.
          if (task.status === 'cancelled') return;

          const calls = (result.toolCalls || []).filter((call) => WORKER_ACTIONS.has(call.name));
          const protocol = calls.length ? null : parseWorkerAction(result.text);
          const pending = calls.length
            ? calls
            : protocol
              ? [{ name: protocol.name, args: protocol.args }]
              : [];

          if (pending.length && round < toolBudget) {
            for (const call of pending) {
              try {
                const observation = await runWorkerTool(mission, task, call);
                workLog.push({ tool: call.name, args: call.args, observation });
              } catch (error) {
                workLog.push({
                  tool: call.name,
                  args: call.args,
                  observation: `${call.name} failed: ${error.message}`,
                });
              }
            }
            task.toolSteps = (task.toolSteps || 0) + pending.length;
            emitMission(mission, 'mission.task', { task });
            upsertMission(mission);
            continue;
          }

          text = String(result.text || task.output || '').trim();
          break;
        }
        if (!text) {
          text = [
            `# ${task.title}`,
            '',
            `Delivered by ${task.agentName}.`,
            task.files.length ? `Files written: ${task.files.join(', ')}` : 'No files were written.',
          ].join('\n');
        }
      }

      if (mission.cancelRequested) {
        task.status = 'cancelled';
        task.finishedAt = now();
        emitMission(mission, 'mission.task', { task });
        upsertMission(mission);
        return;
      }

      task.output = text;
      task.chars = text.length;

      // A specialist may stop and ask rather than invent a fact.
      const question = liveMode(settings) ? parseAgentQuestion(text) : null;
      const questionLimit = Math.max(0, Number(settings.execution?.maxAgentQuestions ?? 2));
      if (question && (mission.agentQuestions || 0) < questionLimit) {
        const answer = await resolveAgentQuestion(mission, task, question);
        if (answer) {
          mission.agentQuestions = (mission.agentQuestions || 0) + 1;
          task.answersFromLead = [...(task.answersFromLead || []), { question, answer }];
          task.guidance.push(`The Lead answered your question “${question}”: ${answer}`);
          // Resolving a question is not a failed attempt.
          task.attempts = Math.max(0, task.attempts - 1);
          emitMission(mission, 'mission.log', {
            level: 'info',
            message: `${task.agentName} asked “${question.slice(0, 120)}” — the Lead answered it.`,
          });
          upsertMission(mission);
          continue;
        }
        mission.agentQuestions = (mission.agentQuestions || 0) + 1;
        mission.pendingQuestion = { taskId: task.id, agentName: task.agentName, question };
        mission.questions = [
          {
            id: `agent-${mission.agentQuestions}`,
            field: 'agent',
            question,
            why: `${task.agentName} cannot finish without this fact, and will not invent it.`,
            placeholder: 'Answer in your own words',
          },
        ];
        mission.stage = 'agent';
        mission.status = 'needs_input';
        task.status = 'awaiting_input';
        task.output = '';
        emitMission(mission, 'mission.question', { questions: mission.questions, taskId: task.id });
        upsertMission(mission);
        return;
      }

      const writtenFiles = [];
      for (const block of extractFileBlocks(text)) {
        try {
          const info = writeMissionFile(mission, block.path, block.content, task.id);
          task.files.push(info.path);
          writtenFiles.push({ path: info.path, content: block.content });
          emitMission(mission, 'mission.file', { taskId: task.id, path: info.path, bytes: info.bytes });
        } catch (error) {
          task.fileErrors = [...(task.fileErrors || []), `${block.path}: ${error.message}`].slice(-4);
        }
      }

      // Anything the specialist wrote with tools is part of the delivery, so
      // grade the real bytes — syntax, placeholders, JSON — not just prose.
      const bodies = [];
      for (const filePath of [...new Set(task.files)].slice(0, 12)) {
        try {
          const file = readMissionFile(mission, filePath);
          bodies.push(`\`\`\`file:${file.path}\n${file.content}\n\`\`\``);
        } catch {
          /* a later edit may have removed it */
        }
      }
      const report = verifyDeliverable({
        step: { gate: false },
        content: bodies.length ? `${text}\n\n${bodies.join('\n\n')}` : text,
        mission: mission.model,
        skipShape: bodies.length > 0 && text.trim().length < 600,
      });
      task.verification = summarise(report);
      if (report.blocking && task.attempts < maxAttempts) {
        const failing = report.checks
          .filter((check) => check.status === 'fail')
          .map((check) => check.label)
          .join('; ');
        task.guidance.push(`Fix these failing checks before finishing: ${failing}.`);
        emitMission(mission, 'mission.log', {
          level: 'warn',
          message: `${task.agentName} scored ${report.score}/100; retrying with the failing checks.`,
        });
        continue;
      }
      break;
    }

    if (task.status === 'cancelled') return;
    task.status = task.verification?.blocking ? 'failed' : 'completed';
    task.finishedAt = now();
    if (task.status === 'failed') {
      task.error = `Automatic checks still failing: ${(task.verification?.checks || [])
        .filter((check) => check.status === 'fail')
        .map((check) => check.label)
        .join('; ')}`;
    } else {
      const artifact = {
        id: crypto.randomUUID(),
        taskId: task.id,
        agentSlug: task.agentSlug,
        agentName: task.agentName,
        division: task.division,
        emoji: task.emoji,
        title: task.title,
        content: task.output,
        createdAt: now(),
        verification: task.verification,
      };
      mission.artifacts.push(artifact);
      task.artifactId = artifact.id;
      emitMission(mission, 'mission.artifact', { artifact: { ...artifact, content: tail(artifact.content, 600) } });
    }
    emitMission(mission, 'mission.task', { task });
    upsertMission(mission);
    if (mission.status === 'running') pump(mission);
  } catch (error) {
    task.status = 'failed';
    task.error = error.message;
    task.finishedAt = now();
    emitMission(mission, 'mission.task', { task });
    upsertMission(mission);
    if (mission.status === 'running') pump(mission);
  } finally {
    runningTasks.delete(lock);
  }
}

export function resetTask(task) {
  task.status = 'queued';
  task.output = '';
  task.chars = 0;
  task.attempts = 0;
  task.error = null;
  task.verification = null;
  task.artifactId = null;
      task.files = [];
    task.commands = [];
    task.toolSteps = 0;
    task.lastCommand = null;
    task.startedAt = null;
  task.finishedAt = null;
  task.guidance = task.guidance || [];
  return task;
}

export function retryTask(mission, taskId) {
  const task = mission.tasks.find((entry) => entry.id === taskId);
  if (!task) throw new Error(`Task ${taskId} not found`);
  resetTask(task);
  emitMission(mission, 'mission.task', { task });
  upsertMission(mission);
  pump(mission);
  return task;
}
