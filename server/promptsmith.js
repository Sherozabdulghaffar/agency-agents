// The Prompt Engineer. Every request is rewritten into a mission brief before
// any agent is dispatched, and nothing runs until the brief is approved.

import { liveCapable, resolveRoute, streamChat } from './ai.js';

const SYSTEM = [
  'You are the Agency OS Prompt Engineer.',
  'Rewrite the user request as a compact, testable mission brief for a team of specialists.',
  'Return ONLY valid JSON: {"title":"max 6 words","rationale":"why this framing","prompt":"the brief in Markdown"}.',
  'The brief must contain these headings exactly: Objective, Context, Scope, Deliverables, Constraints, Acceptance checks, Assumptions.',
  'Preserve the user intent: never add features they did not ask for.',
  'Replace vague adjectives with measurable requirements, or move them to Assumptions.',
  'If the request implies software, name the files and their responsibilities.',
  'Keep the brief under 320 words. No preamble, no code fences around the whole answer.',
].join('\n');

function cleanTitle(value, fallback) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return fallback;
  return text.length > 60 ? `${text.slice(0, 57)}…` : text;
}

function titleFrom(text) {
  const line = String(text).replace(/\s+/g, ' ').trim();
  if (!line) return 'New mission';
  return line.length > 52 ? `${line.slice(0, 49)}…` : line;
}

function detect(text) {
  const value = String(text || '').toLowerCase();
  const has = (...terms) => terms.some((term) => value.includes(term));
  return {
    code: has('website', 'site', 'app', 'build', 'dashboard', 'api', 'page', 'store', 'shop', 'game', 'bot'),
    audit: has('audit', 'security', 'review', 'compliance', 'test'),
    content: has('copy', 'blog', 'article', 'newsletter', 'campaign', 'marketing'),
    question: /^(what|why|how|when|where|who|can you explain|is there)\b/i.test(value.trim()),
  };
}

function localDraft({ text, mode, project }) {
  const flags = detect(text);
  const isAsk = mode === 'ask' || (flags.question && !flags.code);
  const deliverables = [];

  if (isAsk) {
    deliverables.push('- A direct answer of at most 200 words, with the reasoning behind it.');
    deliverables.push('- Any follow-up that would materially change the answer.');
  } else if (flags.code) {
    deliverables.push('- Working files written into the project folder — complete contents, no placeholders.');
    deliverables.push('- A short README stating how to run or open the result.');
    deliverables.push('- A design or structure note the next specialist can act on.');
  } else {
    deliverables.push('- One decision-ready artifact for the requested workstream.');
    deliverables.push('- A short summary of risks and assumptions.');
  }
  if (flags.audit) deliverables.push('- An evidence list with each finding tied to an artifact or check.');

  const constraints = [
    '- Stay inside the project folder; never read or write outside it.',
    '- Do not invent facts, metrics or files that do not exist.',
    '- State assumptions explicitly instead of silently filling gaps.',
  ];
  if (flags.code) constraints.push('- Prefer plain, dependency-light implementations that run immediately.');

  const acceptance = isAsk
    ? ['- The answer addresses the exact question asked.', '- No unsupported claims.']
    : [
        '- Every deliverable exists as a real file or concrete artifact.',
        '- A reviewer can follow the README and get the described result.',
        '- No placeholder markers (TODO, lorem ipsum, "add your code here") remain.',
      ];
  if (flags.audit) acceptance.push('- Every finding cites evidence or is labelled as a hypothesis.');

  const brief = [
    '## Objective',
    String(text).trim(),
    '',
    '## Context',
    project
      ? `Project “${project.name}” at \`${project.path}\`. Work happens inside this folder; existing files are the source of truth.`
      : 'No project folder is attached, so keep outputs self-contained.',
    '',
    `## Scope`,
    `- In: ${isAsk ? 'a direct answer grounded in the request.' : 'the work described in the objective.'}`,
    `- Out: unrequested features, rewrites of unrelated code, and anything requiring credentials or paid services.`,
    '',
    '## Deliverables',
    ...deliverables,
    '',
    '## Constraints',
    ...constraints,
    '',
    '## Acceptance checks',
    ...acceptance,
    '',
    '## Assumptions',
    `- The request is complete as written; gaps are filled conservatively and marked in the deliverable.`,
    `- ${flags.code ? 'A modern browser or Node runtime is available for verification.' : 'A human reviewer makes the final decision.'}`,
  ].join('\n');

  return {
    title: cleanTitle('', titleFrom(text)),
    rationale: isAsk
      ? 'Framed as a direct answer so no specialist team is dispatched for a question.'
      : 'Framed as an outcome-first brief with named deliverables and observable acceptance checks.',
    prompt: brief,
    source: 'local',
  };
}

function extractJson(text) {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('Prompt Engineer did not return JSON');
  return JSON.parse(candidate.slice(start, end + 1));
}

export async function draftPrompt({ text, mode = 'build', project = null, settings }) {
  const fallback = localDraft({ text, mode, project });
  if (!liveCapable(settings) || settings.mode === 'simulation') return fallback;

  try {
    const route = resolveRoute(settings, 'fast');
    const result = await streamChat({
      settings,
      route,
      tier: 'fast',
      system: SYSTEM,
      user: [
        `USER REQUEST:\n${String(text).trim()}`,
        `MODE: ${mode === 'ask' ? 'question — answer, do not dispatch a build team' : 'build — the agency will produce files'}`,
        `PROJECT: ${project ? `${project.name} (${project.path})` : 'none attached'}`,
        'Write the mission brief now.',
      ].join('\n\n'),
      maxTokens: 1100,
      temperature: 0.2,
      signal: AbortSignal.timeout(45000),
    });
    const parsed = extractJson(result.text);
    const prompt = String(parsed.prompt || '').trim();
    if (prompt.length < 120) throw new Error('brief was too short');
    return {
      title: cleanTitle(parsed.title, titleFrom(text)),
      rationale: String(parsed.rationale || 'Drafted by the Prompt Engineer model.').slice(0, 400),
      prompt: prompt.slice(0, 8000),
      source: 'ai',
      model: result.model || null,
    };
  } catch (error) {
    return { ...fallback, rationale: `${fallback.rationale} (Prompt model unavailable: ${error.message})` };
  }
}
