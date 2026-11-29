import { loadAgents, findAgent, agentSummary, DIVISIONS } from './catalog.js';
import { getPreset, buildPresetSteps } from './presets.js';
import { liveCapable, resolveRoute, streamChat } from './ai.js';
import { selectTeam, teamPublic } from './teamsetter.js';

const GATE_AGENT_HINTS = ['reality checker', 'evidence collector'];

// Concepts in a mission map to the kind of specialist who can actually do the
// work. These are matched against agent names and descriptions with word
// boundaries, so "build" no longer matches an unrelated "ui" substring.
const INTENT_EXPANSIONS = {
  website: ['web', 'frontend', 'ui', 'ux', 'design', 'designer', 'responsive', 'accessibility', 'seo', 'content', 'ecommerce', 'storefront', 'landing'],
  site: ['web', 'frontend', 'ui', 'ux', 'design', 'designer', 'responsive', 'content'],
  webpage: ['web', 'frontend', 'ui', 'ux', 'design', 'accessibility'],
  web: ['frontend', 'ui', 'ux', 'design', 'accessibility'],
  shop: ['ecommerce', 'storefront', 'cart', 'catalog', 'payments', 'product'],
  store: ['ecommerce', 'storefront', 'cart', 'catalog', 'product'],
  ecommerce: ['storefront', 'cart', 'catalog', 'payments', 'product'],
  shoes: ['ecommerce', 'storefront', 'catalog', 'product', 'retail', 'brand'],
  build: ['developer', 'engineer', 'architect', 'prototyper', 'implementation'],
  app: ['developer', 'engineer', 'frontend', 'backend', 'mobile', 'api'],
  mobile: ['ios', 'android', 'react native', 'mobile', 'app'],
  game: ['unity', 'unreal', 'godot', 'gameplay', 'game'],
  ai: ['ai', 'llm', 'agent', 'prompt', 'model'],
  agent: ['agent', 'orchestrator', 'orchestration', 'llm', 'prompt'],
  launch: ['marketing', 'growth', 'campaign', 'content', 'social', 'launch'],
  campaign: ['marketing', 'growth', 'content', 'social', 'paid', 'brand'],
  brand: ['brand', 'design', 'content', 'visual'],
  design: ['ui', 'ux', 'designer', 'visual', 'prototype'],
  audit: ['audit', 'review', 'security', 'test', 'compliance'],
  security: ['security', 'threat', 'penetration', 'compliance', 'owasp'],
  data: ['data', 'analytics', 'database', 'sql', 'pipeline'],
  api: ['api', 'backend', 'endpoint', 'integration'],
  community: ['community', 'social', 'engagement', 'content'],
  content: ['content', 'copy', 'writer', 'editorial', 'seo'],
  seo: ['seo', 'search', 'content', 'analytics'],
  research: ['research', 'analyst', 'insight', 'evidence'],
  frontend: ['frontend', 'ui', 'web', 'react', 'accessibility', 'developer'],
  backend: ['backend', 'api', 'database', 'server', 'integration', 'developer'],
  fullstack: ['fullstack', 'frontend', 'backend', 'developer', 'engineer'],
  fullstackdev: ['fullstack', 'frontend', 'backend', 'developer', 'engineer'],
  prototype: ['prototyper', 'prototype', 'developer', 'designer'],
  mvp: ['developer', 'engineer', 'architect', 'prototyper', 'product', 'frontend'],
  saas: ['developer', 'engineer', 'architect', 'product', 'frontend', 'backend', 'api'],
  dashboard: ['analytics', 'data', 'frontend', 'ui', 'visualization', 'product'],
  landing: ['landing', 'web', 'frontend', 'ui', 'design', 'content', 'seo'],
  portfolio: ['web', 'frontend', 'ui', 'design', 'visual', 'content'],
  blog: ['web', 'frontend', 'cms', 'content', 'seo', 'editorial'],
  react: ['frontend', 'developer', 'engineer', 'ui', 'javascript', 'typescript'],
  nextjs: ['frontend', 'developer', 'engineer', 'fullstack'],
  node: ['backend', 'developer', 'engineer', 'api'],
  python: ['backend', 'developer', 'engineer', 'data'],
  database: ['database', 'data', 'backend', 'sql'],
  checkout: ['checkout', 'payments', 'cart', 'conversion', 'ecommerce'],
  accessibility: ['accessibility', 'a11y', 'wcag', 'inclusive', 'audit'],
  testing: ['test', 'qa', 'quality', 'validation', 'evidence'],
};

// Generic verbs describe the ask, not the specialist. Matching them directly
// would pull in agents whose descriptions merely mention "build".
const GENERIC_MISSION_WORDS = new Set([
  'build', 'make', 'create', 'need', 'want', 'help', 'with', 'from', 'that',
  'this', 'the', 'and', 'for', 'our', 'your', 'you', 'me', 'my', 'we', 'us',
  'to', 'of', 'in', 'on', 'a', 'an',
]);

const BUILD_SIGNALS = [
  'website', 'site', 'webpage', 'web app', 'app', 'application', 'mvp', 'saas',
  'dashboard', 'store', 'shop', 'ecommerce', 'portfolio', 'blog', 'landing page',
  'landing', 'clone', 'crud', 'frontend', 'backend', 'fullstack', 'full-stack',
  'react', 'next.js', 'nextjs', 'node', 'api', 'database', 'platform', 'tool',
  'game', 'extension', 'bot', 'automation',
];

const DIVISION_ASSIGNMENT = {
  engineering: 'Own the engineering workstream: system design, interfaces, implementation approach, failure modes and verification. Produce a technical artifact another engineer can execute without a meeting.',
  design: 'Own the experience and visual workstream: user flows, information hierarchy, component specification, states and accessibility. Produce a design specification implementable by engineering.',
  marketing: 'Own the marketing workstream: audience, narrative, channel strategy, content and measurement. Produce a campaign or content plan tied to measurable outcomes.',
  'paid-media': 'Own the paid-media workstream: account structure, budget, targeting, creative and measurement integrity. Produce an actionable media plan with evidence-labelled assumptions.',
  sales: 'Own the revenue workstream: ICP, qualification, messaging, pipeline strategy and deal execution. Produce a playbook a rep can use immediately.',
  product: 'Own the product workstream: problem framing, scope, prioritisation, success metrics and non-goals. Produce a decision-ready product artifact.',
  'project-management': 'Own planning and coordination: work breakdown, dependencies, milestones, ownership, risks and acceptance evidence. Produce an executable delivery plan.',
  testing: 'Own quality: risk-based test coverage, evidence standards, release blockers and certification criteria. Produce a test and evidence plan that can actually be executed.',
  security: 'Own security: threat model, attack surface, controls, verification and remediation priority. Produce a security artifact with evidence and residual risk stated.',
  support: 'Own support and customer success: ticket drivers, response model, onboarding, knowledge and health signals. Produce an operating plan proportional to the stage.',
  'spatial-computing': 'Own the spatial experience: interaction model, comfort, scale, performance and device constraints. Produce a spatial specification grounded in real hardware limits.',
  specialized: 'Own the specialist workstream. Apply the domain expertise in your instructions, state assumptions, and produce a practical decision artifact.',
  finance: 'Own the financial workstream: drivers, scenarios, controls and risk. Produce a model outline and recommendation with assumptions explicit.',
  'game-development': 'Own the game-development workstream: core loop, systems, content pipeline, performance budgets and playtest hypotheses. Produce a design and validation plan.',
  academic: 'Own the scholarly analysis: frameworks, prior art, coherence, counterexamples and evidence quality. Produce an analytical brief with claims and caveats separated.',
  gis: 'Own the geospatial workstream: data sources, coordinate systems, layer model, analysis and QA. Produce a geospatial plan with validation criteria.',
  healthcare: 'Own the healthcare workstream: evidence standards, clinical boundaries, privacy and care-team workflow. Produce a compliant, evidence-graded artifact.',
  research: 'Own evidence synthesis: source quality, convergence, contradictions and confidence. Produce a traceable synthesis that separates evidence from interpretation.',
};

function hash(input) {
  let value = 0;
  for (let i = 0; i < input.length; i += 1) value = (value * 31 + input.charCodeAt(i)) | 0;
  return Math.abs(value);
}

function tokensOf(text) {
  return new Set(
    String(text)
      .toLowerCase()
      .split(/[^a-z0-9&+]+/)
      .filter((t) => t.length > 2)
  );
}

function isGateAgent(agent) {
  const name = agent.name.toLowerCase();
  return GATE_AGENT_HINTS.some((hint) => name.includes(hint));
}

function escapeTerm(term) {
  return term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Whole-word/phrase match so "ui" cannot match "build". */
function containsTerm(haystack, term) {
  const pattern = new RegExp(`(^|[^a-z0-9])${escapeTerm(term)}([^a-z0-9]|$)`, 'i');
  return pattern.test(haystack);
}

// A single build-ish noun ("web application", "site visits") must not outvote a
// brief whose actual job is something else. Each family is scored by how many
// distinct signals it carries plus whether the opening sentence uses that
// family's verb, and the highest score decides the mission label.
const AUDIT_SIGNALS = [
  'audit', 'security', 'compliance', 'review', 'soc 2', 'soc2', 'penetration',
  'pen test', 'gdpr', 'hipaa', 'owasp', 'threat model', 'threat', 'incident response',
  'hardening', 'harden', 'secrets', 'vulnerab', 'pci', 'iso 27001', 'access control',
  'encryption', 'red team', 'blue team',
];

const GROWTH_SIGNALS = [
  'marketing', 'campaign', 'go-to-market', 'launch', 'growth', 'content', 'seo',
  'social', 'brand', 'newsletter', 'signups', 'sign-ups', 'channels', 'audience',
  'paid media', 'paid search', 'engagement', 'funnel', 'conversion', 'reach',
];

const RESEARCH_SIGNALS = [
  'research', 'analysis', 'synthesize', 'synthesis', 'evidence', 'market study',
  'competitive', 'survey', 'interview', 'landscape',
];

const LEAD_VERBS = {
  build: ['build', 'create', 'make', 'design', 'develop', 'ship', 'implement', 'prototype', 'clone', 'redesign'],
  audit: ['harden', 'audit', 'review', 'secure', 'assess', 'migrate', 'fix', 'penetration test'],
  growth: ['launch', 'grow', 'market', 'promote', 'campaign', 'run'],
  research: ['research', 'investigate', 'analyse', 'analyze', 'evaluate', 'compare', 'map'],
};

function signalScore(text, terms, weight) {
  let score = 0;
  for (const term of terms) {
    if (containsTerm(text, term)) score += weight;
  }
  return score;
}

/** What kind of mission is this? Used for team shape, phases and file work. */
export function intentProfile(mission) {
  const text = String(mission || '').toLowerCase();
  const leading = (/^[^.!?\n]{0,160}/.exec(text) || [''])[0];
  const leadsWith = (verbs) => verbs.some((verb) => containsTerm(leading, verb));

  const scores = {
    build: signalScore(text, BUILD_SIGNALS, 1.8) + (leadsWith(LEAD_VERBS.build) ? 4 : 0),
    audit: signalScore(text, AUDIT_SIGNALS, 3) + (leadsWith(LEAD_VERBS.audit) ? 4 : 0),
    growth: signalScore(text, GROWTH_SIGNALS, 2.4) + (leadsWith(LEAD_VERBS.growth) ? 3.5 : 0),
    research: signalScore(text, RESEARCH_SIGNALS, 2.2) + (leadsWith(LEAD_VERBS.research) ? 3 : 0),
  };
  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const label = ranked[0][1] >= 3 ? ranked[0][0] : 'general';
  return {
    build: label === 'build',
    audit: label === 'audit',
    marketing: label === 'growth',
    research: label === 'research',
    wantsCode: label === 'build',
    teamSize: label === 'build' ? 6 : 5,
    scores,
    label,
  };
}

// Niche specialists are excellent inside their domain and wrong everywhere else.
// A USWDS or GIS specialist should not win a generic web-app build just because
// its description mentions "web".
const NICHE_TERMS = [
  'gis', 'geospatial', 'uswds', 'section 508', 'xr', 'spatial', 'aviation', 'healthcare',
  'clinical', 'unity', 'unreal', 'godot', 'drupal', 'servicenow', 'feishu', 'filament',
  'solidity', 'gaussdb', 'iot', 'firmware', 'embedded', 'salesforce', 'sap', 'workday',
  'wechat', 'baidu', 'pdf', 'i18n', 'rust', 'cobol', 'mainframe', 'quantum',
  // Platform specialists: right when the brief names the platform, wrong as a
  // default for a generic landing page.
  'wordpress', 'woocommerce', 'elementor', 'webflow', 'cms', 'squarespace', 'ghost',
];

function scoreAgent(agent, missionTokens, expansions, missionText = '') {
  const name = agent.name.toLowerCase();
  const desc = `${agent.description || ''} ${agent.vibe || ''}`.toLowerCase();
  let score = 0;

  for (const term of NICHE_TERMS) {
    if (containsTerm(name, term) && !containsTerm(missionText, term)) score -= 4;
  }

  // Role vocabulary implied by the mission, scored against this agent only.
  for (const term of expansions) {
    if (containsTerm(name, term)) score += 2.4;
    else if (containsTerm(desc, term)) score += 1.1;
  }

  // Direct overlap with the mission's own words. Name matches mean more.
  for (const token of missionTokens) {
    if (GENERIC_MISSION_WORDS.has(token)) continue;
    if (containsTerm(name, token)) score += 3;
    else if (containsTerm(desc, token)) score += 1.5;
  }

  score += ((hash(agent.slug) % 100) / 100) * 0.4;
  return score;
}

export function rankAgents(mission) {
  const text = String(mission || '').toLowerCase();
  const missionTokens = tokensOf(text);
  const expansions = [];
  const seenTerms = new Set();

  for (const [concept, terms] of Object.entries(INTENT_EXPANSIONS)) {
    if (!containsTerm(text, concept)) continue;
    for (const term of terms) {
      if (seenTerms.has(term)) continue;
      seenTerms.add(term);
      expansions.push(term);
    }
  }

  return loadAgents()
    .filter((agent) => !isGateAgent(agent))
    .map((agent) => ({ agent, score: scoreAgent(agent, missionTokens, expansions, text) }))
    .sort((a, b) => b.score - a.score);
}

function attachRoles(steps, selection) {
  const bySlug = new Map((selection?.team || []).map((entry) => [entry.agent.slug, entry]));
  return steps.map((step) => {
    const entry = bySlug.get(step.agentSlug);
    return entry ? { ...step, role: entry.role, why: entry.why } : step;
  });
}

function defaultTask(agent, mission) {
  const assignment = DIVISION_ASSIGNMENT[agent.division] || DIVISION_ASSIGNMENT.specialized;
  return `${assignment}

Mission context: ${mission}

Deliverable standard: concrete, internally consistent, assumption-aware, and ready for the next specialist to consume. Include decisions, trade-offs, risks and the evidence that would change the recommendation.`;
}

export function buildManualSteps(agentQueries, mission, { parallel = false, includeGate = true } = {}) {
  const agents = [];
  for (const query of agentQueries) {
    const agent = findAgent(query);
    if (agent && !agents.some((a) => a.slug === agent.slug)) agents.push(agent);
  }
  if (!agents.length) return { steps: [], missing: agentQueries };
  const keys = agents.map((_, index) => `m${index}`);
  const steps = agents.map((agent, index) => ({
    key: keys[index],
    agent,
    title: `${agent.divisionLabel} workstream`,
    task: defaultTask(agent, mission),
    deps: parallel ? [] : index === 0 ? [] : [keys[index - 1]],
    gate: false,
  }));
  if (includeGate) {
    const gateAgent = findAgent('Reality Checker');
    if (gateAgent && !agents.some((a) => a.slug === gateAgent.slug)) {
      steps.push({
        key: 'gate-auto',
        agent: gateAgent,
        title: 'Quality & readiness gate',
        task:
          'Audit the full workstream for coherence, evidence and readiness. Cross-check every claim against the upstream artifacts. Default to NEEDS WORK. List specific blockers and end with GATE: GO or GATE: NO-GO.',
        deps: steps.map((s) => s.key),
        gate: true,
      });
    }
  }
  return { steps, missing: [] };
}

/** Turn planner-level steps (key/deps) into engine steps with stable ids. */
export function materializeSteps(steps, mission) {
  const idByKey = new Map();
  steps.forEach((step, index) => idByKey.set(step.key || `s${index}`, `step-${index + 1}`));
  return steps.map((step, index) => {
    const id = idByKey.get(step.key || `s${index}`);
    const agent = step.agent;
    if (!agent) throw new Error(`Unknown agent in plan step "${step.title}"`);
    return {
      id,
      index,
      agentSlug: agent.slug,
      agentName: agent.name,
      division: agent.division,
      divisionLabel: agent.divisionLabel,
      emoji: agent.emoji,
      color: agent.color,
      title: step.title || `${agent.divisionLabel} workstream`,
      task: step.task || defaultTask(agent, mission),
      role: step.role || null,
      why: step.why || null,
      dependsOn: (step.deps || [])
        .map((dep) => idByKey.get(dep))
        .filter(Boolean),
      gate: Boolean(step.gate),
      remediation: Boolean(step.remediation),
      status: 'pending',
      output: '',
      chars: 0,
      attempts: 0,
      startedAt: null,
      finishedAt: null,
      verdict: null,
      model: null,
      usage: null,
      error: null,
    };
  });
}

function extractJson(text) {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('Planner did not return JSON');
  return JSON.parse(candidate.slice(start, end + 1));
}

async function aiPlan(mission, settings, selection = null) {
  const chosen = selection?.team || [];
  const shortlist = (chosen.length ? chosen.map((entry) => entry.agent) : rankAgents(mission).map((entry) => entry.agent))
    .slice(0, 30)
    .map((agent) => ({
      slug: agent.slug,
      name: agent.name,
      division: agent.divisionLabel,
      description: agent.description.slice(0, 220),
    }));
  const route = resolveRoute(settings, 'fast');
  const system = [
    'You are the Agency OS mission planner. You design compact, high-leverage multi-agent workflows.',
    'The Team Architect has already selected the ASSIGNED TEAM. Use each member exactly once, in dependency order, and do not substitute agents.',
    'For build or product missions, include at least two hands-on implementation/design agents and a tester — not only strategists.',
    'Order the work into a DAG: discovery can run in parallel, execution depends on discovery, synthesis depends on execution.',
    'Include exactly one final quality gate using the Reality Checker agent when the mission has deliverables that need certification.',
    'Return ONLY valid JSON, no prose, matching:',
    '{"rationale":"one short paragraph","steps":[{"agent":"slug","title":"short title","task":"specific, self-contained assignment","dependsOn":[0],"gate":false}]}',
    'dependsOn contains zero-based indexes of EARLIER steps only. Every task must state concrete deliverables. Do not invent agent slugs.',
  ].join('\n');
  const assigned = chosen.length
    ? chosen.map((entry) => `- ${entry.agent.slug} · ${entry.agent.name} · ${entry.role} — ${entry.why}`).join('\n')
    : '(choose from the shortlist)';
  const user = `MISSION:\n${mission}\n\nASSIGNED TEAM:\n${assigned}\n\nAVAILABLE AGENTS (shortlist):\n${shortlist
    .map((a) => `- ${a.slug} · ${a.name} · ${a.division} — ${a.description}`)
    .join('\n')}\n\nDesign the workflow now.`;
  const result = await streamChat({
    settings,
    route,
    tier: 'fast',
    system,
    user,
    maxTokens: 2400,
    temperature: 0.35,
  });
  const parsed = extractJson(result.text);
  const steps = [];
  const seenAgents = new Set();
  for (const [index, raw] of (parsed.steps || []).slice(0, 10).entries()) {
    const agent = findAgent(raw.agent) || loadAgents().find((a) => a.slug === raw.agent);
    if (!agent || seenAgents.has(agent.slug)) continue;
    seenAgents.add(agent.slug);
    const deps = (raw.dependsOn || [])
      .map((n) => Number(n))
      .filter((n) => Number.isInteger(n) && n >= 0 && n < index)
      .map((n) => `ai${n}`);
    steps.push({
      key: `ai${index}`,
      agent,
      title: raw.title || `${agent.divisionLabel} workstream`,
      task: raw.task || defaultTask(agent, mission),
      deps,
      gate: Boolean(raw.gate),
    });
  }
  if (steps.length < 2) throw new Error('AI planner returned too few steps');
  if (!steps.some((s) => s.gate)) {
    const gateAgent = findAgent('Reality Checker');
    if (gateAgent && !seenAgents.has(gateAgent.slug)) {
      steps.push({
        key: 'ai-gate',
        agent: gateAgent,
        title: 'Quality & readiness gate',
        task:
          'Audit every upstream deliverable for coherence, evidence and readiness. Default to NEEDS WORK. List specific blockers and end with GATE: GO or GATE: NO-GO.',
        deps: steps.map((s) => s.key),
        gate: true,
      });
    }
  }
  return {
    steps,
    source: 'ai',
    rationale: String(parsed.rationale || 'Planned by the mission planner model.').slice(0, 1200),
  };
}

export function heuristicPlan(mission, settings, selection = null) {
  const includeGate = settings?.planner?.includeGate !== false;
  const profile = intentProfile(mission);
  const selected = (selection?.team || []).map((entry) => entry.agent);
  if (!selected.length) {
    rankAgents(mission)
      .slice(0, profile.teamSize)
      .forEach((entry) => selected.push(entry.agent));
  }
  const gateAgent = includeGate ? findAgent('Reality Checker') : null;
  if (!selected.length) {
    const fallback = findAgent('Agents Orchestrator') || loadAgents()[0];
    selected.push(fallback);
  }
  // `selected` may contain agent objects or agent-name strings (from selection
  // or rankAgents). Resolve every entry to a real agent object before touching
  // .division / .slug / .divisionLabel so heuristicPlan never crashes.
  const selectedAgents = selected
    .map((agent) => (typeof agent === 'string' ? findAgent(agent) : agent))
    .filter((agent) => agent && typeof agent === 'object');

  const leadPattern = /architect|strategist|orchestrator|product manager|chief|director|lead|planner/i;
  const discovery = selectedAgents
    .filter(
      (agent) =>
        agent.division === 'product' ||
        agent.division === 'project-management' ||
        leadPattern.test(agent.name)
    )
    .slice(0, 2);
  if (!discovery.length && selectedAgents.length) discovery.push(selectedAgents[0]);
  const build = selectedAgents.filter(
    (agent) => !discovery.some((picked) => picked.slug === agent.slug)
  );
  const effectiveSelected = [...discovery, ...build];
  const fileInstruction = profile.wantsCode
    ? `\n\n## Workspace delivery (required)\nCreate the real files, not a description of them. Emit every file as a fenced block whose info string is exactly \`file:<relative path>\`, for example:\n\n\`\`\`file:index.html\n<!doctype html>\n...\n\`\`\`\n\nWrite complete, runnable contents with no placeholders. Do not claim a file exists unless you emitted it.`
    : '';
  const steps = [];
  discovery.forEach((agent, index) => {
    steps.push({
      key: `h${index}`,
      agent,
      title: `${agent.divisionLabel} discovery`,
      task: `${DIVISION_ASSIGNMENT[agent.division] || DIVISION_ASSIGNMENT.specialized}

Phase: discovery (${profile.label} mission). Mission context: ${mission}

Establish the facts, constraints, audience and success criteria this mission depends on. Produce a concrete discovery artifact with assumptions, risks, non-goals and the evidence that would change your conclusion.${fileInstruction}`,
      deps: [],
      gate: false,
    });
  });
  build.forEach((agent, index) => {
    steps.push({
      key: `b${index}`,
      agent,
      title: `${agent.divisionLabel} execution`,
      task: `${defaultTask(agent, mission)}

Phase: execution (${profile.label} mission). Use the discovery artifacts as inputs. Produce the actual deliverable for your workstream, not a plan to make one later.${fileInstruction}`,
      deps: discovery.map((_, di) => `h${di}`),
      gate: false,
    });
  });
  if (gateAgent && !effectiveSelected.some((a) => a.slug === gateAgent.slug)) {
    steps.push({
      key: 'gate',
      agent: gateAgent,
      title: 'Quality & readiness gate',
      task:
        'Audit the full team output against the mission. Cross-check every claim against upstream artifacts. Default to NEEDS WORK. Identify contradictions, unsupported claims and missing evidence. End with GATE: GO or GATE: NO-GO.',
      deps: steps.map((s) => s.key),
      gate: true,
    });
  }
  return {
    steps,
    source: 'heuristic',
    rationale: `${selection?.rationale || `Deterministic plan from the scored roster.`} Grouped into discovery → execution across ${new Set(
      effectiveSelected.map((agent) => agent.division)
    ).size} divisions, with an evidence gate appended.`,
    profile,
  };
}

function planFromTemplate(template, mission) {
  const agents = template.steps.map((step) => findAgent(step.agentSlug));
  const steps = template.steps
    .map((step, index) => {
      const agent = agents[index] || findAgent(step.agentName);
      if (!agent) return null;
      return {
        key: `t${index}`,
        agent,
        title: step.title,
        task: step.task.replaceAll('{{mission}}', mission),
        deps: (step.dependsOn || []).map((n) => `t${n}`).filter((_, i, arr) => arr.indexOf(_) === i),
        gate: Boolean(step.gate),
      };
    })
    .filter(Boolean);
  return { steps, source: 'template', rationale: `Loaded saved workflow “${template.name}”.` };
}

/** Normalise a plan returned to the client and sent back on launch. */
export function normalizeIncomingPlan(plan) {
  if (!plan?.steps?.length) throw new Error('Plan has no steps');
  const steps = plan.steps.map((step, index) => {
    const agent = findAgent(step.agentSlug) || findAgent(step.agentName) || findAgent(step.agent);
    if (!agent) throw new Error(`Unknown agent "${step.agentName || step.agentSlug}"`);
    return {
      key: `p${index}`,
      agent,
      title: step.title,
      task: step.task,
      deps: (step.dependsOn || [])
        .map((dep) => {
          if (typeof dep === 'string') {
            const sourceIndex = plan.steps.findIndex((s) => s.id === dep || s.key === dep);
            if (sourceIndex !== -1) return `p${sourceIndex}`;
            const depIndex = plan.steps.findIndex((s) => s.agentSlug === dep);
            return depIndex === -1 ? null : `p${depIndex}`;
          }
          const numeric = Number(dep);
          return Number.isInteger(numeric) && numeric >= 0 && numeric < plan.steps.length ? `p${numeric}` : null;
        })
        .filter(Boolean),
      gate: Boolean(step.gate),
      remediation: Boolean(step.remediation),
      role: step.role || null,
      why: step.why || null,
    };
  });
  return { steps, source: 'plan', rationale: plan.rationale || 'Launching a pre-built plan.' };
}

function withPlannerTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`planner model timed out after ${Math.round(ms / 1000)}s`)),
      ms
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

export async function createPlan({ mission, presetId, manualAgents, parallel, includeGate, template, settings }) {
  const cleanMission = String(mission || '').trim();
  if (!cleanMission) throw new Error('A mission is required');

  if (presetId) {
    const preset = getPreset(presetId);
    if (!preset) throw new Error(`Unknown preset "${presetId}"`);
    const built = buildPresetSteps(preset, cleanMission);
    return {
      mission: cleanMission,
      source: 'preset',
      presetId,
      title: preset.name,
      rationale: `${preset.name} playbook: ${preset.tagline}`,
      steps: materializeSteps(built.steps, cleanMission),
      missing: built.missing,
    };
  }

  if (template) {
    const built = planFromTemplate(template, cleanMission);
    return {
      mission: cleanMission,
      source: 'template',
      title: template.name,
      rationale: built.rationale,
      steps: materializeSteps(built.steps, cleanMission),
      missing: [],
    };
  }

  if (Array.isArray(manualAgents) && manualAgents.length) {
    const built = buildManualSteps(manualAgents, cleanMission, {
      parallel: Boolean(parallel),
      includeGate: includeGate !== false,
    });
    return {
      mission: cleanMission,
      source: 'manual',
      title: 'Custom agency workflow',
      rationale: `Manual team of ${built.steps.length} agents. ${parallel ? 'Specialists run in parallel.' : 'Specialists run in sequence.'}`,
      steps: materializeSteps(built.steps, cleanMission),
      missing: built.missing,
    };
  }

  const profile = intentProfile(cleanMission);
  const ranked = rankAgents(cleanMission);
  const selection = await selectTeam({
    mission: cleanMission,
    settings,
    ranked,
    profile,
    size: profile.teamSize,
  });
  const team = teamPublic(selection.team);

  if (liveCapable(settings) && settings.mode !== 'simulation' && settings.planner?.autoTeam !== false) {
    try {
      const planned = await withPlannerTimeout(
        aiPlan(cleanMission, settings, selection),
        Number(settings.planner?.timeoutMs) || 45000
      );
      return {
        mission: cleanMission,
        source: 'ai',
        title: 'AI-planned mission',
        rationale: `${planned.rationale} ${selection.rationale}`,
        team,
        steps: attachRoles(materializeSteps(planned.steps, cleanMission), selection),
        missing: [],
      };
    } catch (error) {
      const fallback = heuristicPlan(cleanMission, settings, selection);
      return {
        mission: cleanMission,
        source: 'heuristic',
        title: 'Auto-planned mission',
        rationale: `${fallback.rationale} (Planner model unavailable: ${error.message})`,
        team,
        steps: attachRoles(materializeSteps(fallback.steps, cleanMission), selection),
        missing: [],
      };
    }
  }

  const planned = heuristicPlan(cleanMission, settings, selection);
  return {
    mission: cleanMission,
    source: planned.source,
    title: 'Auto-planned mission',
    rationale: planned.rationale,
    team,
    steps: attachRoles(materializeSteps(planned.steps, cleanMission), selection),
    missing: [],
  };
}

export function planPublic(plan) {
  return {
    mission: plan.mission,
    source: plan.source,
    presetId: plan.presetId || null,
    title: plan.title,
    rationale: plan.rationale,
    team: plan.team || [],
    missing: plan.missing || [],
    steps: plan.steps.map((step) => ({
      ...step,
      divisionLabel:
        step.divisionLabel || DIVISIONS[step.division]?.label || step.division,
      agentInfo: agentSummary(findAgent(step.agentSlug)),
    })),
  };
}
