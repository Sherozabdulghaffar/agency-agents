import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import { findAgent } from './catalog.js';
import { getSettings, upsertRun, getRun, deleteRun, getProject } from './store.js';
import { liveCapable, resolveRoute, streamChat } from './ai.js';
import { simulateDeliverable } from './simulate.js';
import { createPlan, normalizeIncomingPlan, materializeSteps } from './planner.js';
import { extractFileBlocks, writeProjectFile, listProjectFiles } from './tools.js';
import { analyseMission, assignOwnership, coverage, mentions } from './mission.js';
import { verifyDeliverable, renderReport } from './verify.js';
import { heuristicCritique, liveCritique, reviseDeliverable } from './critic.js';
import { gatherContext, renderContext } from './agentloop.js';
import { readProjectMemory, recordRunMemory } from './memory.js';
import {
  preflightQuestions,
  parseAgentQuestion,
  mergeClarifications,
  clarificationLines,
  matchAnswers,
} from './clarify.js';

const bus = new EventEmitter();
bus.setMaxListeners(200);
const activeRuns = new Map();

const now = () => new Date().toISOString();

// Elapsed time is accumulated in segments. A pause ends the active segment and
// a resume starts a new one, so the clock keeps the work already done instead
// of restarting from zero every time the operator answers a question.
function startClock(run) {
  if (!run.startedAt) run.startedAt = now();
  if (!Number.isFinite(run.elapsedMs)) run.elapsedMs = 0;
  run.activeSince = Date.now();
}

function stopClock(run) {
  if (Number.isFinite(run.activeSince)) {
    run.elapsedMs = (run.elapsedMs || 0) + Math.max(0, Date.now() - run.activeSince);
  }
  run.activeSince = null;
}

function emit(run, type, payload = {}) {
  bus.emit(`run:${run.id}`, { type, payload, at: now() });
}

export function subscribeRun(id, listener) {
  const channel = `run:${id}`;
  bus.on(channel, listener);
  return () => bus.off(channel, listener);
}

function log(run, message, level = 'info') {
  run.logs.push({ ts: now(), level, message });
  if (run.logs.length > 500) run.logs.shift();
  emit(run, 'log', { message, level });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function titleFor(mission, presetTitle) {
  if (presetTitle) return presetTitle;
  const first = mission.split(/[.!?\n]/)[0].trim();
  return first.length > 72 ? `${first.slice(0, 69)}…` : first || 'Untitled mission';
}

function tierFor(step) {
  if (step.gate) return 'reviewer';
  const name = step.agentName.toLowerCase();
  if (
    step.division === 'product' ||
    step.division === 'project-management' ||
    /architect|strategist|manager|chief|orchestrator|consultant/.test(name)
  ) {
    return 'lead';
  }
  return 'specialist';
}

function truncate(text, limit) {
  if (!text) return '';
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n\n…[truncated ${text.length - limit} characters for context budget]`;
}

/** The structured brief every agent receives, so no one works from vibes. */
function missionBrief(mission) {
  if (!mission) return '';
  const lines = ['## Mission intelligence (read this before writing)'];
  lines.push(`- Goal: ${mission.goal}`);
  lines.push(`- Product / subject: ${mission.product}`);
  lines.push(`- Audience: ${mission.audience}`);
  if (mission.timeline) lines.push(`- Timeline: ${mission.timeline.label}`);
  if (mission.budget) lines.push(`- Budget: ${mission.budget.raw}`);
  if (mission.stack.length) lines.push(`- Stack: ${mission.stack.join(', ')}`);
  if (mission.compliance.length) lines.push(`- Compliance: ${mission.compliance.join(', ')}`);
  if (mission.metrics.length) lines.push(`- Stated targets: ${mission.metrics.map((m) => `${m.value} ${m.unit}`).join(', ')}`);
  if (mission.requirements.length) {
    lines.push('- Requirements extracted from the brief:');
    for (const req of mission.requirements.slice(0, 12)) lines.push(`  - ${req.id}: ${truncate(req.text, 160)}`);
  }
  if (mission.acceptance.length) {
    lines.push('- Acceptance checks a reviewer will apply:');
    for (const check of mission.acceptance.slice(0, 8)) lines.push(`  - ${truncate(check, 180)}`);
  }
  if (mission.ambiguities.length) {
    lines.push('- Unresolved ambiguities (state your assumption, do not silently guess):');
    for (const item of mission.ambiguities.slice(0, 4)) lines.push(`  - ${item}`);
  }
  if (mission.risks.length) {
    lines.push('- Known risks:');
    for (const item of mission.risks.slice(0, 4)) lines.push(`  - ${item}`);
  }
  lines.push(
    'Rules: address the requirement IDs that belong to your workstream explicitly. Never invent numbers that are not in the brief — label estimates. If the brief is silent, write the assumption instead of inventing a fact.'
  );
  return lines.join('\n');
}

/** Provider capacity errors (request too large, per-minute limits). */
function isCapacityError(message) {
  return /\b413\b|\b429\b|request too large|too many tokens|rate limit|tokens per minute|\bTPM\b|context length/i.test(
    String(message || '')
  );
}

function buildSystemPrompt(agent, step, run, budget = 1) {
  const protocol = [
    '## Operating context: Agency OS',
    'You are one specialist inside an orchestrated multi-agent workflow. The orchestrator has already selected the team, defined your assignment and attached upstream deliverables.',
    'Never guess a fact that changes the deliverable. If finishing requires something only the operator knows — a real brand or legal name, an existing URL or platform, a budget, a hard date, a target number — write one line exactly as "ASK_USER: <the single question>" and stop there. The run pauses, the operator answers, and you are re-dispatched with the answer. Use it at most once per assignment, and never when the brief or the confirmed facts already answer it.',
    'For everything else, make a reasonable assumption and label it explicitly as an assumption.',
    '',
    '### Non-negotiable delivery standards',
    '- Produce the artifact itself, not a description of how you would produce it.',
    '- Use clear Markdown with headings, tables where they help, and explicit decisions.',
    '- Separate verified facts from assumptions and recommendations. Never invent evidence, metrics, quotes or test results.',
    '- Name trade-offs, failure modes and open questions with owners.',
    run?.projectPath
      ? '- You cannot browse the web or run shell commands. You CAN read files that were surfaced to you and create or update files by emitting file blocks (see “Workspace tools” below). Do not claim any other live capability.'
      : '- You have no live tools in this run. Do not claim to have browsed, executed code, deployed, or measured anything you did not receive in context.',
    '- Keep the output focused: roughly 700–1,600 words unless the assignment demands more.',
    step.gate
      ? '- This is a QUALITY GATE. Be skeptical. Cross-check claims against upstream artifacts and the verification evidence attached. Default to NEEDS WORK. Your final line must be exactly "GATE: GO" or "GATE: NO-GO".'
      : '- End with a short handoff note for the next specialist.',
    '- A reviewer will automatically check your output for placeholders, unsupported numbers, brief coverage and file syntax. Defects block certification, so fix them before you finish.',
  ].join('\n');

  const workspace = run?.projectPath
    ? [
        '',
        '### Workspace tools',
        `You are working inside this project folder: ${run.projectPath}`,
        'To create or modify a file, emit a fenced block whose info string is exactly file:<relative path>. Example:',
        '',
        '```file:src/index.html',
        '<!doctype html>',
        '<html lang="en"><head><meta charset="utf-8"><title>Page</title></head></html>',
        '```',
        '',
        'Rules:',
        '- Use relative paths only, inside the project folder. Never use .. or absolute paths.',
        '- Write the COMPLETE file contents. No placeholders, no “rest unchanged”, no “...” stubs.',
        '- Files you emit are written to disk automatically and then syntax-checked.',
        '- You may update existing files listed in your brief; leave unrelated behavior intact.',
      ].join('\n')
    : '';

  const memory = run?.memoryText
    ? ['', '### Agency memory from earlier missions in this project', truncate(run.memoryText, Math.round(2500 * budget))].join('\n')
    : '';

  // Persona is the largest block. At full budget it stays rich; on a limited
  // provider tier it shrinks first so the assignment and mission survive.
  const persona = truncate(agent.prompt, Math.round(12000 * budget));
  return [persona, '---', protocol, missionBrief(run?.missionModel), workspace, memory]
    .filter(Boolean)
    .join('\n\n');
}

function buildUserPrompt(run, step, contextText = '', budget = 1) {
  const byId = new Map(run.steps.map((s) => [s.id, s]));
  const deps = step.dependsOn.map((id) => byId.get(id)).filter(Boolean);
  const sections = [];

  sections.push(`# MISSION\n${run.mission}`);
  if (run.rationale) sections.push(`# ORCHESTRATOR RATIONALE\n${run.rationale}`);
  if (run.answers?.length) {
    sections.push(
      `# CONFIRMED FACTS FROM THE OPERATOR\nThe operator answered these in this run. They are authoritative: do not re-litigate or contradict them, and do not ask for them again.\n\n${run.answers
        .map((entry) => `- Q: ${entry.question}\n  A: ${entry.answer}`)
        .join('\n')}`
    );
  }
  if (run.projectPath) {
    const existing = listProjectFiles(run.projectPath, { max: 60 }).filter((file) => file.type === 'file');
    sections.push(
      `# PROJECT WORKSPACE\nFolder: \`${run.projectPath}\`\n${
        existing.length
          ? `Existing files:\n${existing.map((file) => `- ${file.path}`).join('\n')}`
          : 'The folder is empty — create the initial files.'
      }`
    );
  }
  const owned = (step.claimed || [])
    .map((id) => (run.missionModel?.requirements || []).find((req) => req.id === id))
    .filter(Boolean);
  sections.push(
    `# YOUR ASSIGNMENT\n**${step.title}**\n\n${step.task}\n\nYou are ${step.agentName} (${step.divisionLabel}).${
      step.role ? `\nYour role on this mission: ${step.role}.` : ''
    }${
      owned.length
        ? `\n\nYou are accountable for these requirements. Address each by ID:\n${owned
            .map((req) => `- ${req.id}: ${req.text}`)
            .join('\n')}`
        : ''
    }`
  );

  if (contextText) sections.push(contextText);

  const upstream = [];
  for (const dep of deps) {
    const artifact = run.artifacts.find((a) => a.stepId === dep.id);
    if (artifact) {
      const report = dep.verification
        ? `\n\n_Automatic verification:_ ${dep.verification.score}/100 · ${dep.verification.failed} failing check(s)${
            dep.verification.failed ? ` (${dep.verification.checks.filter((c) => c.status === 'fail').map((c) => c.label).join('; ')})` : ''
          }`
        : '';
      upstream.push(`### ${dep.agentName} — ${dep.title}\n${truncate(artifact.content, Math.round(6000 * budget))}${report}`);
    }
  }
  if (upstream.length) {
    sections.push(
      `# UPSTREAM DELIVERABLES\nTreat these as inputs — verify important claims rather than accepting them.${step.gate ? '\n\n## AUTOMATIC VERIFICATION EVIDENCE (use this, do not trust assurances)' : ''}\n\n${upstream.join(
        '\n\n---\n\n'
      )}`
    );
  }

  const otherArtifacts = run.artifacts.filter((a) => !step.dependsOn.includes(a.stepId) && a.stepId !== step.id);
  if (otherArtifacts.length) {
    const summaries = otherArtifacts
      .slice(-8)
      .map((a) => `- **${a.agentName} · ${a.title}**: ${truncate(a.content.replace(/[#>*\n]/g, ' '), 420)}`);
    sections.push(`# OTHER AGENCY OUTPUTS (summary)\n${summaries.join('\n')}`);
  }

  if (step.gate) {
    const reports = deps
      .filter((dep) => dep.verification)
      .map((dep) => renderReport(dep.verification, `${dep.agentName} — ${dep.title}`));
    if (reports.length) {
      sections.push(
        `# VERIFICATION REPORTS\nThese checks were run automatically against the artifacts. Any failing check is a finding you must report.\n\n${reports.join(
          '\n\n'
        )}`
      );
    }
    const claimed = new Set(deps.flatMap((dep) => dep.claimed || []));
    const requirements = run.missionModel?.requirements || [];
    const unclaimed = requirements.filter((req) => !claimed.has(req.id));
    if (requirements.length) {
      sections.push(
        `# REQUIREMENT COVERAGE (claimed ownership)\n${claimed.size}/${requirements.length} requirement(s) are explicitly claimed by an upstream workstream. Unclaimed: ${
          unclaimed.map((req) => `${req.id} “${req.text}”`).join('; ') || 'none'
        }.\nA requirement is covered only if a specialist claims it and addresses it. Silence is not coverage.`
      );
    }
  }

  if (step.remediation) {
    sections.push(
      '# GATE FEEDBACK TO RESOLVE\nThis is a remediation pass. Address the gate findings directly, and explicitly mark what changed.'
    );
  }
  if (step.revisionOf) {
    sections.push(
      '# SELF-CRITIQUE TO RESOLVE\nA reviewer found the defects listed in the previous message. Produce the corrected deliverable.'
    );
  }

  sections.push(
    `# BEFORE YOU FINISH\n- State what you produced and what the next specialist must do with it.\n${
      step.gate ? '- Give a scorecard and end with GATE: GO or GATE: NO-GO.' : '- Flag assumptions and open questions.'
    }`
  );
  return sections.join('\n\n');
}

function parseVerdict(step, text) {
  if (!step.gate) return null;
  // The assignment brief itself can contain the literal "GATE: GO or GATE: NO-GO",
  // so always trust the LAST marker the agent wrote, not the first match.
  const markers = [...text.matchAll(/GATE:\s*(NO[-\s]?GO|GO)\b/gi)];
  if (markers.length) {
    const last = markers[markers.length - 1][1];
    return /^NO/i.test(last) ? 'NO-GO' : 'GO';
  }
  const tail = text.slice(-1200);
  if (/NO[-\s]?GO|NEEDS WORK|NOT READY|FAIL(?:ED)?/i.test(tail)) return 'NO-GO';
  if (/\bGO\b|PASS|READY/i.test(tail)) return 'GO';
  return 'NO-GO';
}

function extractFindings(text) {
  const findings = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = /^\s*[-*]\s*(?:\[(?:BLOCKING|MAJOR|MINOR)\]\s*)?\*\*\[?(BLOCKING|MAJOR|MINOR)\]?\*\*:?\s*(.+)$/i.exec(line);
    const loose = /^\s*[-*]\s*\*\*\[?(BLOCKING|MAJOR|MINOR)\]?\*\*:?\s*(.+)$/i.exec(line);
    const picked = match || loose;
    if (picked) findings.push({ severity: picked[1].toLowerCase(), text: picked[2].trim() });
  }
  if (!findings.length) {
    for (const line of String(text || '').split(/\r?\n/)) {
      if (/^###\s*(finding|blocker|blocking)/i.test(line.trim())) {
        findings.push({ severity: 'major', text: line.replace(/^#+\s*/, '').trim() });
      }
    }
  }
  return findings.slice(0, 8);
}

function addArtifact(run, step, content) {
  const artifact = {
    id: crypto.randomUUID(),
    stepId: step.id,
    agentSlug: step.agentSlug,
    agentName: step.agentName,
    division: step.division,
    emoji: step.emoji,
    title: step.title,
    content,
    createdAt: now(),
    gate: step.gate,
    verdict: step.verdict || null,
    model: step.model,
    verification: step.verification
      ? {
          score: step.verification.score,
          passed: step.verification.passed,
          failed: step.verification.failed,
          warned: step.verification.warned,
        }
      : null,
    findings: step.findings?.length ? step.findings : null,
  };
  run.artifacts.push(artifact);
  step.artifactId = artifact.id;
  return artifact;
}

function trackFile(run, info, step) {
  run.files = run.files || [];
  const entry = {
    ...info,
    agentName: step.agentName,
    agentSlug: step.agentSlug,
    stepId: step.id,
    at: now(),
  };
  const index = run.files.findIndex((file) => file.path === info.path);
  if (index === -1) run.files.push(entry);
  else run.files[index] = entry;
  return entry;
}

/** Every deliverable is also saved as a real Markdown file in the project. */
function writeArtifactFile(run, step) {
  if (!run.projectPath || !step.output) return [];
  const relative = `docs/agency/${String(step.index + 1).padStart(2, '0')}-${step.agentSlug}.md`;
  try {
    const info = writeProjectFile(run.projectPath, relative, step.output);
    trackFile(run, info, step);
    return [info];
  } catch (error) {
    log(run, `Could not save the deliverable to ${relative}: ${error.message}`, 'warn');
    return [];
  }
}

/** Write every ```file:path block an agent emitted into the project folder. */
function applyStepFiles(run, step) {
  if (!run.projectPath) return [];
  const blocks = extractFileBlocks(step.output || '');
  const written = [];
  for (const block of blocks) {
    try {
      const info = writeProjectFile(run.projectPath, block.path, block.content);
      trackFile(run, info, step);
      written.push(info);
      log(run, `Wrote ${info.path} (${info.bytes} bytes) into the project folder.`, 'success');
    } catch (error) {
      log(run, `Skipped ${block.path}: ${error.message}`, 'warn');
    }
  }
  return written;
}

function markStats(run) {
  const completed = run.steps.filter((s) => s.status === 'completed').length;
  const scored = run.steps.filter((s) => s.verification && !s.gate);
  run.stats = {
    steps: run.steps.length,
    completed,
    failed: run.steps.filter((s) => s.status === 'failed').length,
    gates: run.steps.filter((s) => s.gate).length,
    artifacts: run.artifacts.length,
    verified: scored.length,
    avgScore: scored.length
      ? Math.round(scored.reduce((sum, step) => sum + step.verification.score, 0) / scored.length)
      : null,
    revisions: run.steps.reduce((sum, step) => sum + (step.revisions || 0), 0),
    tools: run.steps.reduce((sum, step) => sum + (step.tools?.length || 0), 0),
    tokens: run.steps.reduce(
      (sum, step) => sum + (step.usage ? (step.usage.input || 0) + (step.usage.output || 0) : 0),
      0
    ),
    chars: run.artifacts.reduce((sum, a) => sum + a.content.length, 0),
    questions: run.questions?.length || 0,
    answersGiven: run.answers?.length || 0,
    durationMs:
      (run.elapsedMs || 0) +
      (run.status === 'running' && Number.isFinite(run.activeSince)
        ? Math.max(0, Date.now() - run.activeSince)
        : 0),
  };
}

function summariseChecks(report) {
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
    files: report.files,
  };
}

async function produceStep(run, step, context, { system, user, route, temperature, maxTokens, fileMode }) {
  const { settings, simulation, controller } = context;
  if (simulation) {
    const upstreamArtifacts = step.dependsOn
      .map((id) => {
        const dep = run.steps.find((s) => s.id === id);
        const artifact = run.artifacts.find((a) => a.stepId === id);
        return artifact
          ? { agentName: dep?.agentName, title: dep?.title, content: artifact.content, covered: dep?.claimed || [] }
          : null;
      })
      .filter(Boolean);
    const result = simulateDeliverable({
      agent: findAgent(step.agentSlug),
      mission: run.mission,
      task: step.task,
      upstream: upstreamArtifacts,
      gate: step.gate,
      revision: Boolean(step.remediation),
      fileMode,
      projectName: run.projectName,
      model: run.missionModel,
      feedback: step.feedback || '',
      stepTitle: step.title,
      ownedIds: step.claimed || [],
    });
    const full = typeof result === 'string' ? result : result.content;
    if (result && typeof result === 'object') {
      step.claimed = result.covered || [];
      step.findings = (result.findings || []).map((finding) => ({ severity: 'major', text: finding }));
      step.simulationVerdict = result.verdict || null;
    }
    const chunkSize = 48;
    for (let i = 0; i < full.length; i += chunkSize) {
      if (run.cancelRequested) throw new Error('cancelled');
      const chunk = full.slice(i, i + chunkSize);
      step.output += chunk;
      emit(run, 'step.delta', { stepId: step.id, text: chunk });
      if (i % (chunkSize * 4) === 0) await delay(Number(process.env.SIM_DELAY_MS || 10));
    }
    step.usage = { input: 0, output: 0, simulated: true };
    return;
  }

  const result = await streamChat({
    settings,
    route,
    system,
    user,
    signal: controller.signal,
    temperature,
    maxTokens,
    onDelta: (text) => {
      step.output += text;
      emit(run, 'step.delta', { stepId: step.id, text });
    },
  });
  step.output = result.text || step.output;
  step.usage = result.usage || null;
}

async function runStep(run, step, context) {
  const { settings, simulation, controller } = context;
  step.status = 'running';
  step.startedAt = now();
  step.output = '';
  emit(run, 'step.started', {
    stepId: step.id,
    status: step.status,
    startedAt: step.startedAt,
  });

  const agent = findAgent(step.agentSlug);
  if (!agent) {
    step.status = 'failed';
    step.error = `Agent ${step.agentSlug} is no longer available`;
    emit(run, 'step.failed', { stepId: step.id, error: step.error });
    return;
  }

  const route = resolveRoute(settings, tierFor(step));
  step.model = {
    provider: route.provider,
    providerLabel: route.providerLabel,
    model: route.model,
    tier: route.tier,
    label: simulation ? 'Local analyst' : route.label,
    simulated: simulation,
  };

  const execution = settings.execution || {};
  const maxAttempts = simulation ? 1 : Math.max(1, Number(execution.maxAttempts) || 2);
  const temperature = step.gate
    ? Number(execution.gateTemperature ?? 0.25)
    : Number(execution.temperature ?? 0.55);
  // Requested completion size counts against the provider's per-request and
  // per-minute budget, so it shrinks alongside the prompt when capacity is tight.
  let maxTokens = step.gate
    ? Number(execution.gateMaxTokens ?? 2400)
    : Number(execution.maxTokens ?? 3200);

  // Only one engineer scaffolds the project and only one designer writes the
  // design direction — parallel agents must not race to invent the same files.
  let fileMode = null;
  if (run.projectPath && !step.gate && simulation) {
    const firstFor = (division) =>
      run.steps
        .filter((candidate) => candidate.division === division && !candidate.gate)
        .sort((a, b) => a.index - b.index)[0]?.id;
    const scaffolded = (run.files || []).some((file) => file.path === 'index.html');
    if (step.division === 'engineering' && !scaffolded && step.id === firstFor('engineering')) fileMode = 'site';
    else if (
      step.division === 'design' &&
      !(run.files || []).some((file) => file.path.startsWith('docs/design')) &&
      step.id === firstFor('design')
    ) {
      fileMode = 'design';
    }
  }

  // Live agents inspect the real workspace before writing. This is the tool-use
  // step: it reads files and searches symbols instead of guessing their shape.
  let contextText = '';
  step.tools = [];
  if (!simulation && run.projectPath && step.gate === false && execution.toolUse !== false) {
    const gathered = await gatherContext({
      settings,
      route: resolveRoute(settings, 'fast'),
      projectPath: run.projectPath,
      step,
      mission: run.missionModel,
      signal: controller.signal,
    }).catch(() => null);
    if (gathered?.files?.length || gathered?.activity?.length) {
      step.tools = gathered.activity || [];
      step.contextFiles = gathered.files.map((file) => file.path);
      contextText = renderContext(gathered);
      for (const activity of step.tools) log(run, `${step.agentName}: ${activity.text}`, 'info');
      if (step.tools.length) emit(run, 'step.activity', { stepId: step.id, tools: step.tools });
    }
  }

  let promptBudget = 1;
  let attemptLimit = maxAttempts;
  while (step.attempts < attemptLimit) {
    step.attempts += 1;
    step.output = '';
    const system = buildSystemPrompt(agent, step, run, promptBudget);
    const user = buildUserPrompt(run, step, contextText, promptBudget);
    try {
      await produceStep(run, step, context, { system, user, route, temperature, maxTokens, fileMode });

      if (!step.output.trim()) throw new Error('Model returned an empty response');

      // A specialist may stop and ask instead of inventing a fact. The question
      // is surfaced to the operator, the run pauses, and this step is re-run
      // from scratch once the answer is in hand.
      const agentQuestion = run.simulation ? null : parseAgentQuestion(step.output);
      const agentQuestionLimit = Math.max(0, Number(execution.maxAgentQuestions ?? 2));
      if (agentQuestion && run.agentQuestions < agentQuestionLimit) {
        run.agentQuestions += 1;
        run.paused = true;
        run.stage = 'agent';
        run.pendingQuestion = { stepId: step.id, agentName: step.agentName, question: agentQuestion };
        run.questions = [
          {
            id: `agent-${run.agentQuestions}`,
            field: 'agent',
            question: agentQuestion,
            why: `${step.agentName} cannot finish without this fact, and will not invent it.`,
            placeholder: 'Answer in your own words',
          },
        ];
        step.status = 'awaiting_input';
        step.output = '';
        step.attempts = 0;
        step.error = null;
        log(run, `${step.agentName} asked the operator: ${agentQuestion}`, 'warn');
        emit(run, 'run.questions', { questions: run.questions, stepId: step.id, agentName: step.agentName });
        markStats(run);
        upsertRun(run);
        return;
      }

      // Verification runs on every deliverable, in both modes.
      let report = verifyDeliverable({ step, content: step.output, mission: run.missionModel });
      step.verification = summariseChecks(report);
      if (!step.claimed) step.claimed = coverage(run.missionModel, step.output).ids || [];
      let critique = heuristicCritique({ step, content: step.output, mission: run.missionModel, report });

      // The model critic + revision loop: critique the work, then make the same
      // specialist fix the concrete defects. One revision per step.
      if (!simulation && execution.selfCritique !== false) {
        const maxRevisions = Math.max(0, Number(execution.maxRevisions ?? 1));
        const modelCritique = await liveCritique({
          settings,
          route: resolveRoute(settings, 'fast'),
          step,
          mission: run.missionModel,
          content: step.output,
          report,
          signal: controller.signal,
        }).catch(() => null);
        if (modelCritique) {
          critique = {
            ...modelCritique,
            issues: [...modelCritique.issues, ...critique.issues.filter((issue) => issue.severity === 'blocking')].slice(0, 8),
            blocking: modelCritique.blocking || critique.blocking,
          };
        }
        const needsRevision =
          critique.blocking || critique.issues.filter((issue) => issue.severity === 'major').length >= 2;
        if (needsRevision && step.revisions < maxRevisions) {
          log(run, `${step.agentName} self-review found ${critique.issues.length} defect(s); revising before handoff.`, 'warn');
          emit(run, 'step.revising', { stepId: step.id, issues: critique.issues.slice(0, 5) });
          const revised = await reviseDeliverable({
            settings,
            route,
            step,
            mission: run.missionModel,
            content: step.output,
            critique,
            signal: controller.signal,
            maxTokens,
          });
          if (revised) {
            step.revisions += 1;
            step.output = revised;
            emit(run, 'step.delta', { stepId: step.id, text: '\n\n' });
            report = verifyDeliverable({ step, content: step.output, mission: run.missionModel });
            step.verification = summariseChecks(report);
            critique = heuristicCritique({ step, content: step.output, mission: run.missionModel, report });
            log(run, `${step.agentName} revised its deliverable (quality ${report.score}/100).`, 'success');
          }
        }
      }

      step.verdict = step.gate ? step.simulationVerdict || parseVerdict(step, step.output) : null;
      step.findings = step.findings?.length ? step.findings : step.gate ? extractFindings(step.output) : null;
      step.critique = {
        score: critique.score,
        source: critique.source,
        strengths: critique.strengths?.slice(0, 4) || [],
        issues: critique.issues.slice(0, 6),
      };
      step.reasoning = {
        requirements: (run.missionModel?.requirements || []).slice(0, 6).map((req) => `${req.id}: ${truncate(req.text, 110)}`),
        constraints: [
          run.missionModel?.timeline ? `Timeline ${run.missionModel.timeline.label}` : null,
          run.missionModel?.budget ? `Budget ${run.missionModel.budget.raw}` : null,
          run.missionModel?.compliance?.length ? `Compliance ${run.missionModel.compliance.join(', ')}` : null,
        ].filter(Boolean),
        tools: step.tools || [],
        contextFiles: step.contextFiles || [],
        critique: step.critique.issues.map((issue) => `[${issue.severity}] ${issue.issue}`),
        score: step.verification?.score ?? null,
        revisions: step.revisions || 0,
      };
      step.status = 'completed';
      // A capacity retry can succeed after an earlier attempt failed; leaving
      // that message on the step would report a finished agent as broken.
      step.error = null;
      step.retries = Math.max(0, step.attempts - 1);
      step.finishedAt = now();
      step.chars = step.output.length;
      const artifact = addArtifact(run, step, step.output);
      const written = [...writeArtifactFile(run, step), ...applyStepFiles(run, step)];
      markStats(run);
      upsertRun(run);
      emit(run, 'step.completed', {
        stepId: step.id,
        artifactId: artifact.id,
        verdict: step.verdict,
        chars: step.chars,
        usage: step.usage,
        finishedAt: step.finishedAt,
        files: written,
        verification: step.verification,
        critique: step.critique,
        reasoning: step.reasoning,
      });
      if (step.gate) {
        emit(run, 'gate.result', { stepId: step.id, verdict: step.verdict, findings: step.findings || [] });
        log(run, `Quality gate "${step.title}" → ${step.verdict}`, step.verdict === 'GO' ? 'success' : 'warn');
      }
      log(
        run,
        `${step.agentName} verified at ${step.verification.score}/100 (${step.verification.passed} pass / ${step.verification.warned} warn / ${step.verification.failed} fail).`,
        step.verification.failed ? 'warn' : 'success'
      );
      return;
    } catch (error) {
      step.error = error.message || String(error);
      if (run.cancelRequested || controller.signal.aborted) throw new Error('cancelled');
      const capacity = isCapacityError(step.error);
      const retryAfterMs = Number(error?.retryAfterMs) || 0;
      if (capacity) {
        // Fail forward on a small provider tier: send less context and wait
        // longer, instead of burning the whole run on one rejected request.
        promptBudget = Math.max(0.4, promptBudget * 0.55);
        maxTokens = Math.max(900, Math.round(maxTokens * 0.6));
        attemptLimit = Math.min(maxAttempts + 3, Math.max(attemptLimit, step.attempts + 1));
      }
      if (step.attempts < attemptLimit) {
        log(
          run,
          `${step.agentName} attempt ${step.attempts} failed (${step.error}); ${
            capacity ? `shrinking the prompt to ${Math.round(promptBudget * 100)}% and backing off` : 'retrying'
          }.`,
          'warn'
        );
        await delay(capacity ? Math.max(retryAfterMs, 4000 * step.attempts) + Math.random() * 1500 : 700);
        continue;
      }
      step.status = 'failed';
      step.finishedAt = now();
      markStats(run);
      upsertRun(run);
      emit(run, 'step.failed', { stepId: step.id, error: step.error });
      log(run, `${step.agentName} failed: ${step.error}`, 'error');
      return;
    }
  }
}

const OWNER_HINTS = [
  { pattern: /requirement|scope|non-goal|unaddressed|coverage/i, division: 'product' },
  { pattern: /placeholder|unclosed|syntax|file|build|implementation/i, division: 'engineering' },
  { pattern: /figure|number|evidence|claim|source/i, division: 'research' },
  { pattern: /test|verification|regression/i, division: 'testing' },
  { pattern: /timeline|dependency|milestone/i, division: 'project-management' },
  { pattern: /security|auth|secret/i, division: 'security' },
  { pattern: /design|accessib|screen/i, division: 'design' },
];

function scoreTarget(step, finding) {
  const text = `${step.agentName} ${step.title} ${step.task || ''}`.toLowerCase();
  let score = 0;
  for (const token of String(finding).toLowerCase().split(/[^a-z0-9]+/)) {
    if (token.length > 4 && text.includes(token)) score += 2;
  }
  const hint = OWNER_HINTS.find((entry) => entry.pattern.test(finding));
  if (hint && step.division === hint.division) score += 5;
  return score;
}

/** Which specialists should fix the gate's findings? */
function pickTargets(run, gate) {
  const candidates = run.steps.filter((step) => !step.gate && step.status === 'completed');
  if (!candidates.length) return [];
  const findings = (gate.findings || []).map((finding) => finding.text || finding);
  if (!findings.length) return [candidates[candidates.length - 1]];
  const scored = candidates
    .map((step) => ({
      step,
      score: findings.reduce((sum, finding) => sum + scoreTarget(step, finding), 0),
    }))
    .sort((a, b) => b.score - a.score);
  const picked = [scored[0].step];
  if (scored[1] && scored[1].score >= Math.max(4, scored[0].score * 0.6) && new Set(findings).size > 2) {
    picked.push(scored[1].step);
  }
  return picked;
}

async function handleGateRemediation(run, executed, context) {
  const settings = context.settings;
  const failedGates = executed.filter(
    (step) => step.gate && step.status === 'completed' && step.verdict === 'NO-GO' && !step.remediated
  );
  for (const gate of failedGates) {
    gate.remediated = true;
    const maxRemediations = Math.max(0, Number(settings.execution?.maxRemediations ?? 1));
    if (settings.execution?.autoRemediate === false || maxRemediations === 0) {
      run.needsAttention = true;
      run.blockers = [...new Set([...(run.blockers || []), ...(gate.findings || []).map((finding) => finding.text)])];
      log(run, 'Gate rejected the workstream. Auto-remediation is disabled — escalating to human review.', 'warn');
      continue;
    }
    if (run.remediationCount >= maxRemediations) {
      run.needsAttention = true;
      run.blockers = [...new Set([...(run.blockers || []), ...(gate.findings || []).map((finding) => finding.text)])];
      log(run, `Gate still NO-GO after remediation. Escalating to human review.`, 'warn');
      continue;
    }
    const targets = pickTargets(run, gate);
    if (!targets.length) {
      run.needsAttention = true;
      continue;
    }
    const feedback = truncate(
      (gate.findings || []).map((finding) => `[${finding.severity || 'major'}] ${finding.text}`).join('\n') ||
        run.artifacts.find((a) => a.stepId === gate.id)?.content ||
        'The quality gate returned NO-GO.',
      6000
    );
    run.remediationCount += 1;
    const remediationSteps = [];
    for (const target of targets) {
      const agent = findAgent(target.agentSlug);
      if (!agent) continue;
      const revisionIndex = run.steps.length + 1;
      const remediation = {
        id: `revision-${revisionIndex}-${target.agentSlug}`,
        index: run.steps.length,
        agentSlug: target.agentSlug,
        agentName: target.agentName,
        division: target.division,
        divisionLabel: target.divisionLabel,
        emoji: target.emoji,
        color: target.color,
        title: `Remediation · ${target.title}`,
        task: `The quality gate rejected the workstream. Resolve the findings below and produce a revised, stronger deliverable.\n\n${feedback}`,
        dependsOn: [gate.id],
        gate: false,
        remediation: true,
        feedback,
        status: 'pending',
        output: '',
        chars: 0,
        attempts: 0,
        revisions: 0,
        startedAt: null,
        finishedAt: null,
        verdict: null,
        model: null,
        usage: null,
        error: null,
      };
      run.steps.push(remediation);
      remediationSteps.push(remediation);
      log(run, `Dispatched ${target.agentName} to remediate: ${(gate.findings || []).slice(0, 2).map((f) => f.text).join(' / ') || 'gate findings'}.`, 'warn');
    }
    if (!remediationSteps.length) {
      run.needsAttention = true;
      continue;
    }
    // A re-check must audit the whole package, not only the patch: otherwise it
    // re-reports every requirement the untouched workstreams already owned.
    const scope = (gate.dependsOn || []).filter((id) => id !== gate.id);
    const recheckIndex = run.steps.length + 1;
    const recheck = {
      id: `recheck-${recheckIndex}`,
      index: run.steps.length,
      agentSlug: gate.agentSlug,
      agentName: gate.agentName,
      division: gate.division,
      divisionLabel: gate.divisionLabel,
      emoji: gate.emoji,
      title: 'Re-check after remediation',
      task:
        'Re-audit the workstream after remediation. Verify that each previous finding was actually resolved. Default to NEEDS WORK. End with GATE: GO or GATE: NO-GO.',
      dependsOn: [...new Set([...scope, ...remediationSteps.map((step) => step.id)])],
      gate: true,
      remediation: false,
      status: 'pending',
      output: '',
      chars: 0,
      attempts: 0,
      revisions: 0,
      startedAt: null,
      finishedAt: null,
      verdict: null,
      model: null,
      usage: null,
      error: null,
    };
    run.steps.push(recheck);
    emit(run, 'steps.created', {
      steps: [...remediationSteps, recheck].map((s) => ({
        id: s.id,
        index: s.index,
        agentName: s.agentName,
        agentSlug: s.agentSlug,
        emoji: s.emoji,
        division: s.division,
        title: s.title,
        gate: s.gate,
        status: s.status,
        dependsOn: s.dependsOn,
      })),
    });
    markStats(run);
    upsertRun(run);
  }
}

async function execute(run) {
  const settings = getSettings();
  const simulation = settings.mode === 'simulation' || !liveCapable(settings);
  run.simulation = simulation;
  run.status = 'running';
  startClock(run);
  const controller = new AbortController();
  activeRuns.set(run.id, { controller });
  // Paused from the queue before the first wave was dispatched.
  if (run.paused) {
    run.status = 'paused';
    run.pauseRequested = false;
    stopClock(run);
    markStats(run);
    upsertRun(run);
    emit(run, 'run.paused', { status: run.status, stats: run.stats });
    activeRuns.delete(run.id);
    return;
  }
  markStats(run);
  upsertRun(run);
  emit(run, 'run.started', { simulation, at: run.startedAt });
  log(
    run,
    simulation
      ? `Local analyst mode: ${run.steps.length} agents will reason deterministically over the brief (no provider configured).`
      : `Workflow started with ${run.steps.length} agents across ${new Set(run.steps.map((s) => s.division)).size} divisions.`
  );
  if (run.missionModel) log(run, `Mission read: ${run.missionModel.summary}.`);

  const context = { settings, simulation, controller };

  try {
    for (let wave = 0; wave < 80; wave += 1) {
      if (run.cancelRequested) throw new Error('cancelled');
      if (run.paused) break;
      const ready = run.steps.filter(
        (step) =>
          step.status === 'pending' &&
          step.dependsOn.every((depId) => {
            const dep = run.steps.find((s) => s.id === depId);
            return dep && ['completed', 'skipped'].includes(dep.status);
          })
      );
      if (!ready.length) break;

      const concurrency = Math.max(1, Number(settings.execution?.concurrency) || 4);
      log(run, `Wave ${wave + 1}: dispatching ${ready.map((s) => s.agentName).join(', ')}.`);
      for (let index = 0; index < ready.length; index += concurrency) {
        await Promise.all(ready.slice(index, index + concurrency).map((step) => runStep(run, step, context)));
        if (run.paused) break;
        if (run.steps.some((s) => s.status === 'failed')) break;
      }
      markStats(run);
      upsertRun(run);

      if (run.paused) break;
      if (run.steps.some((s) => s.status === 'failed')) break;
      await handleGateRemediation(run, ready, context);
    }

    if (run.cancelRequested) throw new Error('cancelled');

    if (run.paused) {
      // A question pause must keep the needs_input contract the answers route
      // checks; a manual pause is its own state and resumes without answers.
      run.status = run.questions?.length ? 'needs_input' : 'paused';
      run.finishedAt = null;
      stopClock(run);
      markStats(run);
      upsertRun(run);
      log(
        run,
        run.status === 'paused'
          ? 'Run paused by the operator. Resume it when ready.'
          : 'Run paused until the operator answers the question above.',
        'warn'
      );
      return;
    }

    const pending = run.steps.filter((s) => s.status === 'pending');
    const failed = run.steps.filter((s) => s.status === 'failed');
    if (failed.length) {
      run.status = 'failed';
      run.error = `Step failed: ${failed[0].agentName} — ${failed[0].error}`;
      log(run, 'Workflow halted because a specialist step failed.', 'error');
    } else if (pending.length) {
      run.status = 'failed';
      run.error = 'Workflow could not resolve dependencies for remaining steps.';
      log(run, run.error, 'error');
    } else if (run.needsAttention) {
      run.status = 'needs_attention';
      log(run, 'Workflow complete with unresolved gate findings. Human review recommended.', 'warn');
    } else {
      run.status = 'completed';
      log(
        run,
        `Workflow complete. Average deliverable quality ${run.stats?.avgScore ?? 'n/a'}/100 across ${
          run.stats?.verified || 0
        } verified artifact(s).`,
        'success'
      );
    }
  } catch (error) {
    if (run.cancelRequested || error.message === 'cancelled') {
      run.status = 'cancelled';
      run.error = null;
      log(run, 'Run cancelled by operator.', 'warn');
      for (const step of run.steps) {
        if (step.status === 'pending' || step.status === 'running') {
          step.status = 'skipped';
          step.finishedAt = now();
        }
      }
    } else {
      run.status = 'failed';
      run.error = error.message || String(error);
      log(run, `Workflow failed: ${run.error}`, 'error');
    }
  } finally {
    const paused = Boolean(run.paused);
    if (!paused) run.finishedAt = now();
    stopClock(run);
    markStats(run);
    // Store durable decisions for the next mission in this project.
    if (!paused && run.projectPath && run.artifacts.length) {
      const saved = recordRunMemory({
        projectPath: run.projectPath,
        run,
        mission: run.missionModel,
        critiqueSummary: run.stats?.avgScore ? `reviewers scored the package ${run.stats.avgScore}/100` : '',
      });
      if (saved) log(run, `Project memory updated (${saved.bytes} bytes appended).`, 'info');
    }
    activeRuns.delete(run.id);
    upsertRun(run);
    emit(run, paused ? 'run.paused' : 'run.finished', {
      status: run.status,
      error: run.error,
      finishedAt: run.finishedAt,
      stats: run.stats,
      blockers: run.blockers || [],
      questions: paused ? run.questions || [] : undefined,
    });
  }
}

export async function startRun(input) {
  const settings = getSettings();
  let plan;
  if (input.plan?.steps?.length) {
    const normalized = normalizeIncomingPlan(input.plan);
    const mission = String(input.mission || input.plan.mission || '').trim();
    if (!mission) throw new Error('A mission is required');
    plan = {
      mission,
      source: normalized.source,
      title: input.plan.title || 'Custom workflow',
      rationale: normalized.rationale,
      steps: materializeSteps(normalized.steps, mission),
      missing: [],
      presetId: input.presetId || null,
    };
  } else {
    plan = await createPlan({
      mission: input.mission,
      presetId: input.presetId,
      manualAgents: input.manualAgents,
      parallel: input.parallel,
      includeGate: input.includeGate,
      template: input.template,
      settings,
    });
  }

  if (!plan.steps.length) throw new Error('The plan has no executable steps');

  const project = input.projectId ? getProject(input.projectId) : null;
  if (input.projectId && !project) throw new Error('Project not found');

  const simulation = getSettings().mode === 'simulation' || !liveCapable(getSettings());
  const missionModel = analyseMission(plan.mission, { projectName: project?.name || '' });
  const memory = project?.path ? readProjectMemory(project.path) : { text: '', entries: 0 };
  // Distribute scope before execution: each requirement gets one accountable
  // specialist, so no requirement is silently dropped or triple-covered.
  const ownership = assignOwnership(plan.steps, missionModel);

  const run = {
    id: crypto.randomUUID(),
    title:
      String(input.title || '').trim() ||
      titleFor(plan.mission, plan.source === 'preset' ? plan.title : null),
    mission: plan.mission,
    baseMission: plan.mission,
    rationale: plan.rationale,
    source: plan.source,
    presetId: plan.presetId || null,
    projectId: project?.id || null,
    projectName: project?.name || null,
    projectPath: project?.path || null,
    missionModel,
    memoryText: memory.text || '',
    memoryEntries: memory.entries || 0,
    files: [],
    templateName: input.template?.name || null,
    status: 'queued',
    createdAt: now(),
    startedAt: null,
    finishedAt: null,
    elapsedMs: 0,
    activeSince: null,
    simulation,
    needsAttention: false,
    cancelRequested: false,
    pauseRequested: false,
    rollbacks: [],
    remediationCount: 0,
    blockers: [],
    error: null,
    stage: null,
    paused: false,
    questions: [],
    answers: [],
    pendingQuestion: null,
    agentQuestions: 0,
    steps: plan.steps.map((step) => ({
      ...step,
      revisions: step.revisions || 0,
      claimed: ownership[step.id] || [],
    })),
    artifacts: [],
    logs: [],
    stats: {
      steps: plan.steps.length,
      completed: 0,
      failed: 0,
      gates: 0,
      artifacts: 0,
      verified: 0,
      avgScore: null,
      revisions: 0,
      tools: 0,
      tokens: 0,
      chars: 0,
      durationMs: 0,
    },
    missing: plan.missing || [],
  };
    upsertRun(run);

  // No guesswork: hold the team at the gate before spending a single model call
  // if the brief is missing a fact that changes the deliverable.
  const clarifyEnabled = settings.execution?.clarify !== false && input.skipClarify !== true;
  const questions = clarifyEnabled
    ? preflightQuestions(missionModel, { limit: Number(settings.execution?.maxQuestions ?? 3) })
    : [];
  if (questions.length) {
    run.questions = questions;
    run.stage = 'preflight';
    run.status = 'needs_input';
    log(run, `Holding the team: ${questions.length} fact(s) only the operator can supply.`);
    emit(run, 'run.questions', { questions });
    markStats(run);
    upsertRun(run);
    return run;
  }

  setImmediate(() => {
    execute(run).catch((error) => {
      console.error('[engine] Unhandled run error:', error);
    });
  });
  return run;
}

/**
 * The operator answered. Merge the facts into the mission, re-derive the model
 * and ownership, then continue exactly where the run stopped.
 */
export async function answerRun(id, submitted = []) {
  const run = getRun(id);
  if (!run) throw new Error('Run not found');
  if (run.status !== 'needs_input') throw new Error('This run is not waiting for an answer');
  const matched = matchAnswers(run.questions || [], submitted);
  if (!matched.length) throw new Error('Answer at least one question');

  const stage = run.stage;
  const resumingStep = run.pendingQuestion?.stepId || null;

  run.answers = [...(run.answers || []), ...matched];
  run.questions = [];
  run.paused = false;
  run.stage = null;
  run.pendingQuestion = null;
  run.status = 'queued';
  run.finishedAt = null;
  run.mission = mergeClarifications(run.baseMission || run.mission, run.answers);
  // Answers are structured facts, not just text: they override parsed guesses.
  // Re-derive the brief with the confirmed facts, but reuse the requirement IDs
  // the run was already working against. The gate credits coverage by ID, so a
  // fresh R1..Rn would let it certify work against a different requirement.
  run.missionModel = analyseMission(run.mission, {
    projectName: run.projectName || '',
    answers: run.answers,
    previousRequirements: run.missionModel?.requirements || [],
  });
  const validRequirementIds = new Set((run.missionModel.requirements || []).map((req) => req.id));
  for (const step of run.steps) {
    if (Array.isArray(step.claimed)) {
      step.claimed = step.claimed.filter((id) => validRequirementIds.has(id));
    }
  }

  // New facts can introduce requirements: re-balance who owns what.
  const ownership = assignOwnership(run.steps, run.missionModel);
  for (const step of run.steps) {
    if (['pending', 'failed', 'awaiting_input'].includes(step.status)) {
      step.claimed = ownership[step.id] || [];
    }
    if (step.id === resumingStep) {
      step.status = 'pending';
      step.output = '';
      step.chars = 0;
      step.verdict = null;
      step.findings = null;
      step.verification = null;
      step.error = null;
      step.attempts = 0;
      step.startedAt = null;
      step.finishedAt = null;
    }
  }

  log(
    run,
    `Operator answered ${matched.length} question(s); ${
      stage === 'agent' ? 're-dispatching the paused specialist' : 'dispatching the team'
    }.`,
    'success'
  );
  markStats(run);
  upsertRun(run);
  emit(run, 'run.resumed', { answers: matched.length, stage });

  setImmediate(() => {
    execute(run).catch((error) => {
      console.error('[engine] Unhandled run error:', error);
    });
  });
  return run;
}

/**
 * Operator pause. The flag is honoured at the next step boundary: in-flight
 * model calls are allowed to finish so no partial deliverable is lost.
 */
export function pauseRun(id) {
  const run = getRun(id);
  if (!run) return null;
  if (!['queued', 'running'].includes(run.status)) {
    throw new Error('Only a queued or running run can be paused');
  }
  run.paused = true;
  run.pauseRequested = true;
  run.stage = 'manual';
  log(run, 'Pause requested; the run holds at the next step boundary.', 'warn');
  markStats(run);
  upsertRun(run);
  emit(run, 'run.pausing', { stepId: null });
  return run;
}

/** Continue a manually paused run from the next pending step. */
export function resumeRun(id) {
  const run = getRun(id);
  if (!run) return null;
  if (run.status !== 'paused') throw new Error('This run is not paused');
  run.paused = false;
  run.pauseRequested = false;
  run.stage = null;
  run.status = 'queued';
  run.finishedAt = null;
  log(run, 'Run resumed by the operator.', 'success');
  markStats(run);
  upsertRun(run);
  emit(run, 'run.resumed', { answers: 0, stage: 'manual' });
  setImmediate(() => {
    execute(run).catch((error) => {
      console.error('[engine] Unhandled run error:', error);
    });
  });
  return run;
}

/**
 * Roll back to a checkpoint: the chosen step and everything after it run again.
 * Their artifacts leave the blackboard so downstream agents cannot build on
 * revoked work. Files already written to the project stay on disk; they are
 * overwritten when the re-run writes them again.
 */
export function rollbackRun(id, stepId) {
  const run = getRun(id);
  if (!run) throw new Error('Run not found');
  if (['queued', 'running'].includes(run.status)) {
    throw new Error('Pause the run before rolling it back');
  }
  if (run.status === 'needs_input') throw new Error('Answer the open question before rolling back');
  const target = run.steps.find((step) => step.id === stepId);
  if (!target) throw new Error('Step not found');
  const cutoff = Number.isFinite(target.index) ? target.index : 0;
  const affected = run.steps.filter((step) =>
    Number.isFinite(step.index) ? step.index >= cutoff : false
  );
  if (!affected.length) throw new Error('Nothing to roll back');
  const affectedIds = new Set(affected.map((step) => step.id));

  for (const step of affected) {
    step.status = 'pending';
    step.output = '';
    step.chars = 0;
    step.startedAt = null;
    step.finishedAt = null;
    step.attempts = 0;
    step.revisions = 0;
    step.verdict = null;
    step.findings = null;
    step.verification = null;
    step.critique = null;
    step.reasoning = null;
    step.simulationVerdict = null;
    step.error = null;
    step.artifactId = null;
    step.model = null;
    step.usage = null;
    step.claimed = [];
  }
  run.artifacts = run.artifacts.filter((artifact) => !affectedIds.has(artifact.stepId));
  run.files = (run.files || []).filter((file) => !affectedIds.has(file.stepId));
  const ownership = assignOwnership(run.steps, run.missionModel);
  for (const step of affected) step.claimed = ownership[step.id] || [];

  run.needsAttention = false;
  run.error = null;
  run.paused = false;
  run.pauseRequested = false;
  run.stage = null;
  run.pendingQuestion = null;
  run.questions = [];
  run.finishedAt = null;
  run.status = 'queued';
  run.rollbacks = [
    ...(run.rollbacks || []),
    { at: now(), stepId: target.id, title: target.title, index: cutoff },
  ];
  log(
    run,
    `Rolled back to “${target.title}”. ${affected.length} step(s) will run again; files already on disk stay until overwritten.`,
    'warn'
  );
  markStats(run);
  upsertRun(run);
  emit(run, 'run.rollback', { stepId: target.id, steps: affected.length });
  setImmediate(() => {
    execute(run).catch((error) => {
      console.error('[engine] Unhandled run error:', error);
    });
  });
  return run;
}

export function cancelRun(id) {
  const run = getRun(id);
  if (!run) return null;
  if (['completed', 'failed', 'cancelled', 'needs_attention'].includes(run.status)) return run;
  run.cancelRequested = true;
  run.paused = false;
  run.stage = null;
  run.questions = [];
  run.status = 'cancelled';
  run.finishedAt = now();
  const active = activeRuns.get(id);
  if (active) active.controller.abort(new Error('cancelled'));
  markStats(run);
  upsertRun(run);
  emit(run, 'run.cancelled', { at: run.finishedAt });
  return run;
}

export function removeRun(id) {
  const active = activeRuns.get(id);
  if (active) active.controller.abort(new Error('cancelled'));
  activeRuns.delete(id);
  deleteRun(id);
}

export { getRun };
