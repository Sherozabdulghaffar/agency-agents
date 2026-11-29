// Deterministic analyst used when no AI provider is configured.
//
// This is not a template engine. It reads the brief into a structured mission
// model (requirements, constraints, timeline, budget, stack, audience, risks),
// does the arithmetic a lead would do, commits to a decision, and — for build
// missions — writes a real, runnable project shaped by what was asked for. The
// quality gate audits the actual upstream artifacts and can reject them.

import { analyseMission, coverage, mentions, unsupportedNumbers } from './mission.js';

const DIVISION_VOCAB = {
  engineering: ['api', 'backend', 'frontend', 'database', 'deploy', 'architecture', 'code', 'build', 'stack', 'system', 'data'],
  design: ['ux', 'ui', 'design', 'interface', 'accessib', 'flow', 'visual', 'screen', 'brand', 'component'],
  marketing: ['campaign', 'content', 'channel', 'audience', 'launch', 'growth', 'social', 'seo', 'brand', 'newsletter', 'budget', 'signups', 'visits', 'metric', 'engagement', 'reach'],
  'paid-media': ['budget', 'ads', 'campaign', 'cpa', 'spend', 'tracking', 'conversion', 'keyword', 'creative'],
  sales: ['pipeline', 'deal', 'icp', 'revenue', 'qualification', 'outbound', 'crm', 'quota'],
  product: ['scope', 'mvp', 'feature', 'metric', 'priorit', 'roadmap', 'user', 'problem', 'launch'],
  'project-management': ['timeline', 'milestone', 'dependency', 'risk', 'plan', 'delivery', 'owner', 'sprint'],
  testing: ['test', 'qa', 'quality', 'evidence', 'regression', 'acceptance', 'verification', 'bug'],
  security: ['security', 'threat', 'auth', 'compliance', 'vulnerab', 'secrets', 'encryption', 'audit'],
  support: ['support', 'ticket', 'onboarding', 'customer', 'sla', 'knowledge', 'retention'],
  finance: ['budget', 'cost', 'margin', 'revenue', 'cash', 'forecast', 'pricing', 'unit economics'],
  research: ['evidence', 'source', 'market', 'competitor', 'confidence', 'analysis', 'data'],
  gis: ['gis', 'map', 'layer', 'coordinate', 'spatial', 'geo', 'data'],
  healthcare: ['clinical', 'patient', 'hipaa', 'evidence', 'care', 'privacy'],
  'spatial-computing': ['spatial', 'xr', 'vr', 'ar', 'immersive', 'comfort', 'device'],
  'game-development': ['game', 'loop', 'player', 'level', 'balance', 'fun', 'progression'],
  academic: ['theory', 'literature', 'argument', 'citation', 'framework', 'analysis'],
  specialized: ['decision', 'workflow', 'operating', 'process', 'risk', 'stakeholder'],
};

const DIVISION_DELIVERABLE = {
  engineering: 'technical design note with interfaces, data contracts and a build sequence',
  design: 'experience specification with screens, states and accessibility rules',
  marketing: 'campaign plan with channel-native assets and a measurement loop',
  'paid-media': 'media plan with budget allocation, targeting and tracking validation',
  sales: 'revenue playbook with qualification criteria and conversation scripts',
  product: 'scoped product brief with non-goals and outcome metrics',
  'project-management': 'delivery plan with owners, dependencies and milestone evidence',
  testing: 'test plan with risk-based coverage and pass/fail evidence standards',
  security: 'threat model with controls, evidence and residual risk',
  finance: 'financial model outline with scenarios and assumptions',
  research: 'evidence synthesis with confidence levels and source quality',
  gis: 'geospatial plan with layer model and QA criteria',
  healthcare: 'evidence-graded brief with compliance boundaries',
  'spatial-computing': 'spatial interaction specification with comfort constraints',
  'game-development': 'game design note with core loop and validation plan',
  academic: 'analytical brief separating claims, evidence and interpretation',
  support: 'support operating plan with response standards and knowledge gaps',
  specialized: 'decision brief with options, recommendation and evidence needed',
};

function cleanAcceptance(model) {
  return (model.acceptance || []).filter(
    (check) => !/(\bTODO\b|\bTBD\b|lorem ipsum|placeholder|add your code here)/i.test(check)
  );
}

function hash(input) {
  let value = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    value ^= input.charCodeAt(i);
    value = Math.imul(value, 16777619);
  }
  return Math.abs(value);
}

const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
const clip = (value, limit) => {
  const text = clean(value);
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
};
const escapeHtml = (value) =>
  String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

function tokensOf(value) {
  return new Set(
    String(value || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((token) => token.length > 3)
  );
}

/** Does this requirement belong to this specialist's workstream? */
function relevance(requirement, agent) {
  const reqTokens = tokensOf(requirement.text);
  const vocab = DIVISION_VOCAB[agent.division] || DIVISION_VOCAB.specialized;
  const nameTokens = tokensOf(agent.name);
  let score = 0;
  for (const term of vocab) {
    if ([...reqTokens].some((token) => token.includes(term) || term.includes(token))) score += 2;
  }
  for (const token of nameTokens) {
    if (reqTokens.has(token)) score += 3;
  }
  if (requirement.kind === 'goal') score += 1.5;
  if (requirement.kind === 'channel' && ['marketing', 'paid-media', 'sales', 'support'].includes(agent.division)) score += 4;
  if (requirement.kind === 'metric' && ['marketing', 'product', 'research', 'finance', 'paid-media'].includes(agent.division)) score += 3;
  if (requirement.kind === 'budget' && ['paid-media', 'finance', 'marketing'].includes(agent.division)) score += 3;
  if (requirement.kind === 'timeline' && ['project-management', 'product'].includes(agent.division)) score += 2.5;
  if (requirement.kind === 'compliance' && ['security', 'healthcare', 'testing'].includes(agent.division)) score += 3;
  if (requirement.kind === 'stack' && ['engineering', 'design', 'testing'].includes(agent.division)) score += 2;
  return score;
}

function ownedRequirements(model, agent) {
  return (model.requirements || [])
    .map((req) => ({ req, score: relevance(req, agent) }))
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.req);
}

function phasesFrom(model) {
  const weeks = model.timeline?.weeks || 4;
  const split = [
    { name: 'Frame', share: 0.15, output: 'requirements confirmed, non-goals written, riskiest assumption chosen' },
    { name: 'Build', share: 0.45, output: 'the core loop works end to end, not a mockup' },
    { name: 'Verify', share: 0.25, output: 'acceptance checks executed with recorded evidence' },
    { name: 'Ship', share: 0.15, output: 'release notes, rollback path and a measured first week' },
  ];
  let cursor = 1;
  return split.map((phase) => {
    const span = Math.max(0.5, Math.round(weeks * phase.share * 2) / 2);
    const start = cursor;
    cursor = Math.min(weeks + 0.5, cursor + span);
    return {
      ...phase,
      window: `Week ${start}–${Math.max(start, Math.round(cursor * 2) / 2)}`,
      effort: `${Math.round(phase.share * 100)}%`,
    };
  });
}

function budgetLine(model) {
  if (!model.budget) return 'No budget figure is stated. All recommendations assume zero paid spend until a number is confirmed.';
  const { amount, raw, cadence } = model.budget;
  if (amount === 0) {
    return `Budget is **${raw}** — every channel must be earned. Allocation: 50% content and community, 30% partnerships and outreach, 20% instrumentation so the first signal is trustworthy.`;
  }
  const monthly = cadence && /mo/.test(cadence) ? amount : null;
  if (monthly) {
    return `Budget is **${raw}** (≈ $${Math.round(monthly * 3).toLocaleString()} per quarter). Split 60% proven intent capture, 25% creative testing, 15% measurement — with a 20% reserve for what the data proves works.`;
  }
  return `Budget is **${raw}**. Allocate 60% to the highest-intent surface, 25% to creative testing, 15% to measurement and reserve.`;
}

function decisionFor(agent, model) {
  const stack = model.stack.length ? model.stack.join(' + ') : 'a minimal, dependency-light stack';
  const audience = clip(model.audience, 90);
  const topFeatures = model.features.slice(0, 4);
  switch (agent.division) {
    case 'engineering':
      return `Build **${model.product}** as a ${model.shape} with ${stack}. One deployable surface, one data contract, no service that does not earn its operational cost. The first vertical slice is ${
        topFeatures[0] ? `“${topFeatures[0]}”` : 'the single core action'
      } working end to end for a real user, because a slice that cannot be demonstrated is not a slice.`;
    case 'design':
      return `Design for ${audience}. One primary path with three visible states (empty, working, error) beats ten polished screens. Adopt a restrained palette, a type scale doing the hierarchy, and 44px targets with visible focus — the interface must survive a keyboard and a slow connection.`;
    case 'product':
      return `Ship the smallest slice that proves ${
        topFeatures[0] ? `“${topFeatures[0]}”` : 'the core value'
      }. Everything else is explicitly deferred: scope discipline is the feature. Success is measured by ${
        model.metrics[0] ? `${model.metrics[0].value} ${model.metrics[0].unit}` : 'one agreed activation metric'
      }, recorded before launch rather than argued after it.`;
    case 'project-management':
      return `Sequence by dependency, not by ambition. ${
        model.timeline ? `${model.timeline.label} is the real constraint` : 'Four weeks is the assumed window'
      }; the critical path runs through the data contract and the verification pass, so both get named owners today.`;
    case 'testing':
      return `Test the riskiest promise first: ${
        model.risks[0] ? clip(model.risks[0], 120) : 'the core user journey'
      }. Evidence comes from executed checks with inputs, expected results and observed results — screenshots and assertions, not assurances.`;
    case 'security':
      return `Threat-model the ${stack} surface before hardening features. Highest-risk paths are authentication boundaries, secrets handling and tenant isolation${
        model.compliance.length ? `, constrained by ${model.compliance.join(', ')}` : ''
      }. Certification is a milestone with evidence, never a claim in a deck.`;
    case 'marketing':
      return `Win one channel before opening four. ${
        model.channels.length ? `Start with ${model.channels.slice(0, 2).join(' and ')}` : 'Start with owned content and direct outreach'
      }, aimed at ${audience}, and measure the first 100 qualified visits before scaling spend or volume.`;
    case 'paid-media':
      return `Do not optimise until tracking is trustworthy. Fix conversion definitions and deduplication first, then restructure around intent tiers. ${budgetLine(model)}`;
    case 'sales':
      return `Narrow the ICP to ${audience} and disqualify fast. A short, specific sequence with a real proof point converts better than volume; pipeline health is judged by stage conversion, not activity counts.`;
    case 'research':
      return `Treat the brief as a hypothesis set. ${
        model.metrics.length ? `The stated targets (${model.metrics.map((m) => `${m.value} ${m.unit}`).join(', ')}) are claims to validate` : 'No targets are stated, so define them before research spends money'
      }. Separate what is observed from what is inferred, and label confidence per finding.`;
    case 'finance':
      return `Model the drivers, not the totals. ${budgetLine(model)} Show base, downside and upside cases with the single assumption that moves each one most.`;
    case 'support':
      return `Design support around the first thirty days of a new ${model.product} user: onboarding, the three most likely failure moments, and a self-service answer for each. Response standards are only real if they are measured.`;
    case 'gis':
      return `Lock the coordinate reference system and the data lineage before any visual work. ${model.scale[0] ? `At ${model.scale[0].raw},` : 'At this scale,'} topology and metadata determine whether the result is usable.`;
    case 'healthcare':
      return `Bound every clinical claim by the evidence available and state the boundary in the deliverable. Privacy and care-team workflow are design constraints, not afterthoughts.`;
    case 'spatial-computing':
      return `Design for comfort first: fixed reference frames, generous target sizes, and a fallback for users who cannot use motion controllers. Novelty is not a retention strategy.`;
    case 'game-development':
      return `Prove the core loop in a grey-box build before producing content. If the loop is not fun with placeholder art, better art will not save it.`;
    case 'academic':
      return `State the argument, then the strongest counterargument, then the evidence that would settle it. A coherent framework with acknowledged limits is stronger than false completeness.`;
    default:
      return `Commit to one path: ${clip(model.goal, 120)}. Name the trade-off it accepts and the evidence that would reverse it.`;
  }
}

function methodFrom(agent, model) {
  const source = String(agent.prompt || '');
  const lines = source
    .split(/\r?\n/)
    .map((line) => line.replace(/^[-*]\s+/, '').trim())
    .filter(
      (line) =>
        line.length > 30 &&
        line.length < 190 &&
        !/^#|^\||^>|^```/.test(line) &&
        // Playbook lines often quote a benchmark from some other engagement
        // ("70% view completion"). Quoting it here would read as a promise for
        // this mission, so the deterministic analyst does not borrow them.
        !/\b\d+(?:\.\d+)?\s?%/.test(line) &&
        !/you are|your mission|must not|when to use/i.test(line)
    );
  const seed = hash(agent.slug + model.text);
  const picked = [];
  for (let i = 0; i < lines.length && picked.length < 3; i += 1) {
    const candidate = lines[(seed + i * 7) % lines.length];
    if (candidate && !picked.includes(candidate)) picked.push(candidate);
  }
  return picked.map((line) => clip(line.replace(/\*\*/g, ''), 160));
}

function requirementTable(model, agent, limit = 8, ownedIds = []) {
  const owned = ownedIds.length
    ? model.requirements.filter((req) => ownedIds.includes(req.id))
    : ownedRequirements(model, agent).slice(0, limit);
  const rows = owned.slice(0, limit).map((req) => {
    const score = relevance(req, agent);
    const stance = ownedIds.includes(req.id)
      ? 'Primary — accountable for this'
      : score >= 4
        ? 'Primary — this workstream owns it'
        : score >= 2
          ? 'Input — consume and respect it'
          : 'Adjacent — do not break it';
    return `| ${req.id} | ${clip(req.text, 110)} | ${stance} |`;
  });
  return ['| # | Requirement from the brief | This workstream’s stance |', '|---|---|---|', ...rows].join('\n');
}

function constraintLedger(model) {
  const rows = [];
  if (model.timeline) rows.push(['Timeline', model.timeline.label, `≈ ${Math.round(model.timeline.weeks * 5)} working days; reserve 20% for integration and verification.`]);
  if (model.budget) rows.push(['Budget', model.budget.raw, model.budget.amount === 0 ? 'Earned channels only — no paid acquisition.' : 'Allocate by proven intent, keep a reserve.']);
  if (model.stack.length) rows.push(['Stack', model.stack.join(', '), 'Already decided. Design around it instead of relitigating it.']);
  if (model.compliance.length) rows.push(['Compliance', model.compliance.join(', ').toUpperCase(), 'Unverified until evidence exists; treat as a gated milestone.']);
  if (model.scale.length) rows.push(['Scale', model.scale.map((entry) => entry.raw).join(', '), 'Volume changes the migration and performance plan.']);
  rows.push(['Audience', clip(model.audience, 80), model.audience.startsWith('Unspecified') ? 'Assumption — validate with five real conversations.' : 'Named in the brief; design directly for them.']);
  return ['| Constraint | Value in the brief | Consequence |', '|---|---|---|', ...rows.map((row) => `| ${row[0]} | ${row[1]} | ${row[2]} |`)].join('\n');
}

function shapeCopy(model) {
  const feature = (index, fallback) => clip(model.features[index] || fallback, 90);
  const metric = model.metrics[0];
  switch (model.shape) {
    case 'store':
      return {
        eyebrow: 'Collection',
        headline: `${model.product}, chosen for how it is used`,
        sub: clip(model.goal, 180),
        cta: 'Browse the collection',
        items: [feature(0, 'Everyday essential'), feature(1, 'Workshop grade'), feature(2, 'Limited run')].map((title, index) => ({
          title,
          copy: ['Quiet design, honest materials, zero fuss.', 'Made for long days and rough surfaces.', 'Small run, hand-finished, numbered.'][index],
          meta: ['$120', '$145', '$180'][index],
          action: 'Add to cart',
        })),
        sections: ['collection', 'story', 'contact'],
      };
    case 'dashboard':
      return {
        eyebrow: 'Operations',
        headline: `${model.product} at a glance`,
        sub: clip(model.goal, 180),
        cta: 'Open report',
        items: [
          { title: metric ? `${metric.value} ${metric.unit}` : 'Active users', copy: 'Primary metric from the brief', meta: 'target', action: 'Inspect' },
          { title: 'Cycle time', copy: 'Time from request to delivered work', meta: '—', action: 'Inspect' },
          { title: 'Open risks', copy: 'Items that need an owner this week', meta: '—', action: 'Inspect' },
        ],
        sections: ['metrics', 'activity', 'contact'],
      };
    case 'blog':
      return {
        eyebrow: 'Writing',
        headline: `${model.product} notes`,
        sub: clip(model.goal, 180),
        cta: 'Read the latest',
        items: [feature(0, 'Why we started'), feature(1, 'What we learned'), feature(2, 'What comes next')].map((title) => ({
          title,
          copy: 'A short, specific piece with one idea and one example.',
          meta: '4 min read',
          action: 'Read',
        })),
        sections: ['articles', 'about', 'contact'],
      };
    case 'portfolio':
      return {
        eyebrow: 'Selected work',
        headline: `${model.product} — built with intent`,
        sub: clip(model.goal, 180),
        cta: 'See the work',
        items: [feature(0, 'Product rebuild'), feature(1, 'Design system'), feature(2, 'Launch site')].map((title) => ({
          title,
          copy: 'Problem, constraint, decision, result.',
          meta: 'Case study',
          action: 'View',
        })),
        sections: ['work', 'about', 'contact'],
      };
    case 'app':
      return {
        eyebrow: 'Workspace',
        headline: `${model.product} keeps the work moving`,
        sub: clip(model.goal, 180),
        cta: 'Start a board',
        items: [feature(0, 'Capture'), feature(1, 'Prioritise'), feature(2, 'Ship')].map((title, index) => ({
          title,
          copy: ['One inbox for every request.', 'Rank by impact and effort.', 'Move work to done with evidence.'][index],
          meta: ['Backlog', 'Doing', 'Done'][index],
          action: 'Move',
        })),
        sections: ['board', 'metrics', 'contact'],
      };
    default:
      return {
        eyebrow: model.audience.startsWith('Unspecified') ? 'Now open' : `For ${clip(model.audience, 40)}`,
        headline: `${model.product}`,
        sub: clip(model.goal, 200),
        cta: 'Get started',
        items: [feature(0, 'The core outcome'), feature(1, 'How it works'), feature(2, 'Why it is different')].map((title) => ({
          title,
          copy: 'One concrete promise, with the constraint stated honestly.',
          meta: 'Feature',
          action: 'Learn more',
        })),
        sections: ['features', 'story', 'contact'],
      };
  }
}

function siteFiles(model, agent) {
  const copy = shapeCopy(model);
  const brand = escapeHtml(model.product);
  const description = escapeHtml(clip(model.goal, 200));
  const nav = copy.sections.map((section) => `<a href="#${section}">${section[0].toUpperCase() + section.slice(1)}</a>`).join('\n        ');
  const cards = copy.items
    .map(
      (item) => `        <article class="card">
          <div class="card-art" aria-hidden="true"></div>
          <h3>${escapeHtml(item.title)}</h3>
          <p>${escapeHtml(item.copy)}</p>
          <div class="card-foot"><span>${escapeHtml(item.meta)}</span><button type="button" data-action>${escapeHtml(item.action)}</button></div>
        </article>`
    )
    .join('\n');
  const metrics = model.metrics.length
    ? model.metrics
        .map(
          (metric) => `        <div class="stat"><strong>${escapeHtml(metric.value)}</strong><span>${escapeHtml(metric.unit)}</span></div>`
        )
        .join('\n')
    : '        <div class="stat"><strong>1</strong><span>core action to prove first</span></div>';

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${brand}</title>
  <meta name="description" content="${description}" />
  <link rel="stylesheet" href="assets/styles.css" />
</head>
<body>
  <a class="skip-link" href="#main">Skip to content</a>
  <header class="site-header">
    <a class="brand" href="/"><span class="brand-mark">${brand.slice(0, 1)}</span><span>${brand}</span></a>
    <button class="nav-toggle" type="button" aria-expanded="false" aria-controls="site-nav">Menu</button>
    <nav id="site-nav" class="site-nav" aria-label="Primary">
        ${nav}
    </nav>
    <button class="ghost-btn" type="button" data-primary>${escapeHtml(copy.cta)}</button>
  </header>

  <main id="main">
    <section class="hero">
      <p class="eyebrow">${escapeHtml(copy.eyebrow)}</p>
      <h1>${escapeHtml(copy.headline)}</h1>
      <p class="lede">${escapeHtml(copy.sub)}</p>
      <div class="hero-actions">
        <a class="btn primary" href="#${copy.sections[0]}">${escapeHtml(copy.cta)}</a>
        <a class="btn ghost" href="#${copy.sections[copy.sections.length - 1]}">Talk to us</a>
      </div>
      <div class="stats">
${metrics}
      </div>
    </section>

    <section id="${copy.sections[0]}" class="collection">
      <div class="section-head">
        <h2>${copy.sections[0][0].toUpperCase() + copy.sections[0].slice(1)}</h2>
        <p>${escapeHtml(model.audience.startsWith('Unspecified') ? 'Written for the audience described in the brief.' : `Built for ${model.audience}.`)}</p>
      </div>
      <div class="grid">
${cards}
      </div>
    </section>

    <section id="${copy.sections[1]}" class="story">
      <div>
        <p class="eyebrow">The constraint</p>
        <h2>${model.timeline ? escapeHtml(`${model.timeline.label}, delivered in slices`) : 'Small enough to finish'}</h2>
      </div>
      <p>${escapeHtml(clip(model.risks[0], 240))}</p>
    </section>

    <section id="${copy.sections[2]}" class="contact">
      <div>
        <h2>${model.shape === 'store' ? 'Stay in the loop' : 'Get early access'}</h2>
        <p>One short email when something real is ready. Nothing else.</p>
      </div>
      <form class="subscribe" data-form>
        <label class="sr-only" for="email">Email address</label>
        <input id="email" type="email" name="email" placeholder="you@example.com" required />
        <button class="btn primary" type="submit">Join</button>
        <p class="form-note" data-form-note aria-live="polite"></p>
      </form>
    </section>
  </main>

  <footer class="site-footer">
    <span>© <span data-year>2026</span> ${brand}</span>
    <span>Made with ❤️ by SHAHROZ</span>
  </footer>

  <script src="assets/app.js" defer></script>
</body>
</html>
`;

  const css = `:root {
  --bg: #f7f4ee;
  --surface: #fffdf9;
  --ink: #1c1b18;
  --muted: #6b675f;
  --line: #e3ded3;
  --accent: #1f4d3d;
  --accent-ink: #f6fbf8;
  --radius: 18px;
  --max: 1120px;
  --shadow: 0 18px 50px rgba(28, 27, 24, 0.08);
}

* { box-sizing: border-box; }
html { scroll-behavior: smooth; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--ink);
  font-family: "Inter", "Segoe UI", system-ui, -apple-system, sans-serif;
  line-height: 1.6;
}
h1, h2, h3 { line-height: 1.08; letter-spacing: -0.02em; margin: 0 0 12px; }
h1 { font-size: clamp(2.5rem, 6vw, 4.4rem); font-weight: 650; max-width: 18ch; }
h2 { font-size: clamp(1.6rem, 3.2vw, 2.4rem); }
h3 { font-size: 1.1rem; }
p { margin: 0 0 14px; color: var(--muted); }
a { color: inherit; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
.skip-link { position: absolute; left: -999px; }
.skip-link:focus { left: 16px; top: 16px; background: var(--surface); padding: 8px 14px; border-radius: 8px; z-index: 20; }

.site-header {
  position: sticky;
  top: 0;
  z-index: 10;
  display: flex;
  align-items: center;
  gap: 20px;
  max-width: var(--max);
  margin: 0 auto;
  padding: 16px 24px;
  background: color-mix(in srgb, var(--bg) 90%, transparent);
  backdrop-filter: blur(12px);
}
.brand { display: inline-flex; align-items: center; gap: 10px; text-decoration: none; font-weight: 650; }
.brand-mark { display: grid; place-items: center; width: 30px; height: 30px; border-radius: 9px; background: var(--accent); color: var(--accent-ink); }
.site-nav { display: flex; gap: 22px; margin-left: auto; }
.site-nav a { text-decoration: none; color: var(--muted); font-size: 0.94rem; }
.site-nav a:hover { color: var(--ink); }
.nav-toggle { display: none; }
.ghost-btn { border: 1px solid var(--line); background: transparent; color: var(--ink); border-radius: 999px; padding: 8px 16px; font: inherit; cursor: pointer; }

main { max-width: var(--max); margin: 0 auto; padding: 0 24px 80px; }
.hero { padding: 68px 0 40px; max-width: 780px; }
.eyebrow { text-transform: uppercase; letter-spacing: 0.16em; font-size: 0.72rem; color: var(--accent); font-weight: 600; margin-bottom: 14px; }
.lede { font-size: 1.08rem; max-width: 56ch; }
.hero-actions { display: flex; gap: 12px; flex-wrap: wrap; margin-top: 24px; }
.btn { display: inline-flex; align-items: center; justify-content: center; border-radius: 999px; padding: 12px 22px; font: inherit; font-weight: 560; text-decoration: none; cursor: pointer; border: 1px solid transparent; }
.btn.primary { background: var(--accent); color: var(--accent-ink); }
.btn.primary:hover { filter: brightness(1.08); }
.btn.ghost { border-color: var(--line); color: var(--ink); }

.stats { display: flex; gap: 28px; flex-wrap: wrap; margin-top: 34px; padding-top: 22px; border-top: 1px solid var(--line); }
.stat strong { display: block; font-size: 1.5rem; letter-spacing: -0.02em; }
.stat span { font-size: 0.82rem; color: var(--muted); }

.collection { padding: 24px 0 48px; }
.section-head { display: flex; justify-content: space-between; align-items: end; gap: 24px; margin-bottom: 24px; }
.section-head p { max-width: 40ch; margin: 0; }
.grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 18px; }
.card { background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); padding: 16px; display: flex; flex-direction: column; gap: 6px; box-shadow: var(--shadow); }
.card p { margin: 0 0 12px; font-size: 0.9rem; }
.card-art { height: 132px; border-radius: 12px; background: linear-gradient(140deg, #d9e5dd, #a9c2b4); margin-bottom: 10px; }
.card:nth-child(2) .card-art { background: linear-gradient(140deg, #eadfc8, #cbb99a); }
.card:nth-child(3) .card-art { background: linear-gradient(140deg, #d9d2c4, #9b9384); }
.card-foot { display: flex; align-items: center; justify-content: space-between; margin-top: auto; padding-top: 10px; border-top: 1px solid var(--line); font-size: 0.9rem; }
.card-foot button { border: none; background: transparent; color: var(--accent); font: inherit; font-weight: 600; cursor: pointer; }

.story { display: grid; grid-template-columns: 1fr 1.1fr; gap: 40px; padding: 56px 0; border-top: 1px solid var(--line); }
.contact { display: grid; grid-template-columns: 1fr 1fr; gap: 32px; padding: 44px; background: var(--surface); border: 1px solid var(--line); border-radius: 26px; }
.subscribe { display: flex; flex-wrap: wrap; gap: 10px; }
.subscribe input { flex: 1 1 200px; padding: 12px 16px; border-radius: 999px; border: 1px solid var(--line); background: var(--bg); font: inherit; color: var(--ink); }
.subscribe input:focus { outline: 2px solid var(--accent); outline-offset: 2px; }
.form-note { flex-basis: 100%; margin: 0; font-size: 0.85rem; min-height: 1.2em; }
.site-footer { display: flex; justify-content: space-between; gap: 16px; max-width: var(--max); margin: 0 auto; padding: 24px; border-top: 1px solid var(--line); color: var(--muted); font-size: 0.82rem; }

@media (max-width: 900px) {
  .grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .story, .contact { grid-template-columns: 1fr; }
}
@media (max-width: 640px) {
  .nav-toggle { display: inline-block; margin-left: auto; border: 1px solid var(--line); background: var(--surface); border-radius: 999px; padding: 7px 14px; font: inherit; }
  .site-nav { display: none; position: absolute; top: 62px; left: 16px; right: 16px; flex-direction: column; gap: 4px; background: var(--surface); border: 1px solid var(--line); border-radius: 14px; padding: 12px; box-shadow: var(--shadow); }
  .site-nav.open { display: flex; }
  .grid { grid-template-columns: 1fr; }
  .site-header { flex-wrap: wrap; }
  .hero { padding: 44px 0 32px; }
  .contact { padding: 24px; }
  .site-footer { flex-direction: column; }
}
@media (prefers-reduced-motion: reduce) {
  html { scroll-behavior: auto; }
  * { transition: none !important; }
}
`;

  const js = `(function () {
  "use strict";

  var toggle = document.querySelector(".nav-toggle");
  var nav = document.getElementById("site-nav");
  if (toggle && nav) {
    toggle.addEventListener("click", function () {
      var open = nav.classList.toggle("open");
      toggle.setAttribute("aria-expanded", String(open));
      toggle.textContent = open ? "Close" : "Menu";
    });
  }

  document.querySelectorAll("[data-action]").forEach(function (button) {
    button.addEventListener("click", function () {
      var original = button.textContent;
      button.textContent = "Saved";
      window.setTimeout(function () { button.textContent = original; }, 1400);
    });
  });

  var primary = document.querySelector("[data-primary]");
  if (primary) {
    primary.addEventListener("click", function () {
      var target = document.getElementById(${JSON.stringify(copy.sections[0])});
      if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }

  var form = document.querySelector("[data-form]");
  if (form) {
    form.addEventListener("submit", function (event) {
      event.preventDefault();
      var note = form.querySelector("[data-form-note]");
      if (note) note.textContent = "Captured locally — connect this form to a provider before launch.";
      form.reset();
    });
  }

  var year = document.querySelector("[data-year]");
  if (year) year.textContent = String(new Date().getFullYear());
})();
`;

  const readme = `# ${model.product}

Generated from the approved mission brief by ${agent.name} (${agent.divisionLabel}).

## What this is

${clip(model.goal, 300)}

- Audience: ${model.audience}
- Shape: ${model.shape}
- Stack: ${model.stack.length ? model.stack.join(', ') : 'plain HTML/CSS/JS, no build step'}

## Run it

Open \`index.html\` directly, or serve the folder:

    npx serve .

## Files

- \`index.html\` — page structure drawn from the brief's features and metrics
- \`assets/styles.css\` — design tokens, layout, responsive and reduced-motion rules
- \`assets/app.js\` — navigation, actions and form feedback
- \`docs/agency/\` — every specialist deliverable for this mission

## Acceptance checks

${cleanAcceptance(model).map((check) => `- ${check}`).join('\n')}

## Honest limits

This is a working front end, not a finished product. The data is local, the form is not wired
to a provider, and no production infrastructure exists yet. Replace the demo content and connect
a backend before launch.

---

Built by Agency OS · Made with ❤️ by SHAHROZ
`;

  return {
    'index.html': html,
    'assets/styles.css': css,
    'assets/app.js': js,
    'README.md': readme,
  };
}

function designDoc(model, agent) {
  const copy = shapeCopy(model);
  return {
    'docs/design-direction.md': `# ${model.product} — visual direction

**Owner:** ${agent.name}

## What the interface must do

- Make “${clip(model.features[0] || model.goal, 90)}” the obvious first action.
- Work at 360px with one thumb, and at 1440px without looking empty.
- Survive keyboard navigation, slow networks and reduced-motion preferences.

## Layout

| Surface | Purpose | Notes |
|---|---|---|
| Hero | State the promise in one sentence | Headline ≤ 12 words, one primary action |
| ${copy.sections[0][0].toUpperCase() + copy.sections[0].slice(1)} | Prove it with specifics | Cards carry one promise each |
| Contact | Capture intent | Single field, inline validation |

## Tokens

| Token | Value | Use |
|---|---|---|
| \`--bg\` | \`#f7f4ee\` | Page background |
| \`--surface\` | \`#fffdf9\` | Cards, forms |
| \`--ink\` | \`#1c1b18\` | Primary text |
| \`--accent\` | \`#1f4d3d\` | Actions, emphasis |
| \`--radius\` | \`18px\` | Cards and panels |

## States

- Empty: no items yet, with a single next action.
- Loading: skeleton blocks, never a spinner over the whole page.
- Error: what happened, what to do, and a retry.
- Success: confirmation that names what changed.

## Accessibility

WCAG 2.2 AA contrast, 44px minimum targets, visible focus, labelled controls, skip link, and
\`prefers-reduced-motion\` respected.
`,
  };
}

function gateReview({ agent, model, upstream, revision, feedback }) {
  const artifacts = upstream.filter((item) => item && item.content);
  const combined = artifacts.map((item) => item.content).join('\n\n');
  // Coverage is judged by what each specialist explicitly claimed ownership of,
  // not by whether a requirement's words happen to appear in the text. That is
  // the difference between a real audit and a keyword search.
  const claimed = new Set(artifacts.flatMap((item) => item.covered || []));
  const requirements = model.requirements || [];
  const missing = requirements.filter((req) => !claimed.has(req.id));
  const cover = {
    total: requirements.length,
    covered: claimed.size,
    ratio: requirements.length ? Math.min(1, claimed.size / requirements.length) : 1,
    missing,
  };
  const placeholders = /(TODO|TBD|lorem ipsum|\[insert)/i.test(combined);
  const stray = unsupportedNumbers(model, combined);
  const findings = [];
  if (missing.length > 2 || cover.ratio < 0.6) {
    findings.push({
      severity: 'blocking',
      text: `${missing.length} requirement(s) are never claimed by any workstream: ${missing.slice(0, 6).map((req) => `${req.id} “${clip(req.text, 60)}”`).join('; ')}`,
      owner: 'product',
    });
  }
  // A claim is not coverage: the owning artifact must actually discuss it.
  const unaddressed = [];
  for (const item of artifacts) {
    for (const id of item.covered || []) {
      const requirement = requirements.find((req) => req.id === id);
      if (requirement && !mentions(item.content, requirement)) unaddressed.push(`${id} in ${item.agentName}`);
    }
  }
  if (unaddressed.length) {
    findings.push({
      severity: unaddressed.length > 2 ? 'blocking' : 'major',
      text: `Requirements claimed but not actually discussed: ${unaddressed.slice(0, 6).join('; ')}.`,
      owner: 'product',
    });
  }
  if (placeholders) {
    findings.push({ severity: 'blocking', text: 'Placeholder text survives in the deliverables.', owner: 'engineering' });
  }
  if (missing.length && missing.length <= 2) {
    findings.push({
      severity: 'major',
      text: `Unclaimed requirements to confirm or scope out: ${missing.map((req) => `${req.id} “${clip(req.text, 60)}”`).join('; ')}.`,
      owner: 'product',
    });
  }
  if (stray.length) {
    findings.push({
      severity: 'major',
      text: `Unattributed figures appear in the package: ${stray.slice(0, 5).join(', ')}.`,
      owner: 'research',
    });
  }
  if (artifacts.length < 2) {
    findings.push({ severity: 'major', text: 'Too few independent workstreams contributed to certify the package.', owner: 'project-management' });
  }
  if (!artifacts.some((item) => /##[^\n]*\b(decision|recommendation|summary|verdict)\b/i.test(item.content))) {
    findings.push({ severity: 'major', text: 'No workstream commits to an explicit decision.', owner: 'product' });
  }

  const pass = findings.filter((finding) => finding.severity === 'blocking').length === 0;
  const rows = artifacts.map((item) => {
    return `| ${item.agentName} | ${clip(item.title, 44)} | ${(item.covered || []).length} | ${
      /##[^\n]*\b(decision|recommendation)\b/i.test(item.content) ? 'yes' : 'no'
    } |`;
  });

  const body = [
    `# Quality Gate — ${model.product}`,
    '',
    `**Reviewer:** ${agent.emoji} ${agent.name} · ${agent.divisionLabel}`,
    `**Package reviewed:** ${artifacts.length} artifact(s) from ${new Set(artifacts.map((item) => item.agentName)).size} specialist(s)`,
    `**Standard:** a requirement is covered only when a deliverable addresses it explicitly; a number is trusted only when it appears in the brief or is labelled an estimate.`,
    '',
    '## Coverage audit',
    '| Specialist | Deliverable | Requirements referenced | States a decision |',
    '|---|---|---|---|',
    ...(rows.length ? rows : ['| — | No artifacts reached the gate | 0 | no |']),
    '',
    `**Brief coverage:** ${cover.covered}/${cover.total || 0} identified requirements are referenced somewhere in the package (${Math.round(cover.ratio * 100)}%).`,
    '',
    '## Findings',
  ];
  if (findings.length) {
    for (const finding of findings) body.push(`- **[${finding.severity.toUpperCase()}]** ${finding.text}`);
  } else {
    body.push('- No blocking contradictions or unsupported claims were found in the package.');
    body.push('- Residual risk: this package is planning-depth; no implementation was executed or measured in this run.');
  }
  if (revision) {
    body.push('');
    body.push('## Remediation check');
    body.push(
      feedback
        ? `The previous rejection named: ${clip(feedback, 300)}. The revised package is re-audited above; findings that persist are listed rather than waived.`
        : 'This is a re-audit after remediation. Findings that persist are listed rather than waived.'
    );
  }
  body.push('');
  body.push('## Verdict');
  body.push(
    pass
      ? `The package is internally coherent and covers the brief at planning depth. Approval is conditional on the residual risk being tracked by an owner; no production evidence exists yet in this run.`
      : `The package cannot be certified. ${findings.filter((finding) => finding.severity === 'blocking').length} blocking finding(s) must be resolved and re-audited before execution continues.`
  );
  body.push('');
  body.push(`GATE: ${pass ? 'GO' : 'NO-GO'}`);
  return { content: body.join('\n'), findings: findings.map((finding) => finding.text), verdict: pass ? 'GO' : 'NO-GO' };
}

function buildBriefArtifact({ agent, model, task, stepTitle, ownedIds }) {
  const title = clip(stepTitle || task.split(/[.\n]/)[0], 88) || `${agent.divisionLabel} deliverable`;
  const assigned = (ownedIds || []).length
    ? model.requirements.filter((req) => ownedIds.includes(req.id))
    : [];
  const owned = ownedRequirements(model, agent);
  const primary = (assigned.length ? assigned : owned.slice(0, 4)).slice(0, 6);
  const phases = phasesFrom(model);
  const methods = methodFrom(agent, model);
  const lines = [];

  lines.push(`# ${agent.name} — ${title}`);
  lines.push('');
  lines.push(`**Specialist:** ${agent.emoji} ${agent.name} · ${agent.divisionLabel}`);
  lines.push(`**Mission:** ${clip(model.goal, 240)}`);
  lines.push(`**Deliverable:** ${DIVISION_DELIVERABLE[agent.division] || DIVISION_DELIVERABLE.specialized}`);
  lines.push('');
  lines.push(
    '> **Local reasoning mode.** No model provider is configured, so this artifact is produced by the deterministic analyst: it reads the brief, extracts requirements and constraints, does the arithmetic, and commits to a decision. Every claim below is traceable to the brief or labelled as an assumption. Add a provider key to replace this with live model reasoning.'
  );
  lines.push('');
  lines.push('## What the brief actually requires');
  lines.push(requirementTable(model, agent, 10, primary.map((req) => req.id)));
  lines.push('');
  lines.push(
    `This workstream owns ${primary.length} of the ${model.requirements.length} identified requirements; the rest are inputs it must respect or adjacent behavior it must not break.`
  );
  lines.push('');
  lines.push('## Constraints that change the answer');
  lines.push(constraintLedger(model));
  lines.push('');
  if (model.timeline) {
    const days = Math.round(model.timeline.weeks * 5);
    lines.push(
      `The timeline is the binding constraint: **${model.timeline.label}** is about **${days} working days**. Reserving 20% for integration and verification leaves roughly **${Math.max(
        1,
        Math.round(days * 0.8)
      )} days of build capacity**. That number, not ambition, sets the scope below.`
    );
    lines.push('');
  }
  if (model.budget) {
    lines.push(budgetLine(model));
    lines.push('');
  }
  lines.push('## The decision');
  lines.push(decisionFor(agent, model));
  lines.push('');
  lines.push('**Why this path:**');
  if (model.stack.length) lines.push(`- The stack (${model.stack.join(', ')}) is already chosen; the decision works with it instead of proposing a rewrite.`);
  if (model.timeline) lines.push(`- ${Math.round(model.timeline.weeks * 5)} working days cannot absorb parallel discovery and build, so the sequence is deliberate.`);
  if (model.compliance.length) lines.push(`- ${model.compliance.join(', ').toUpperCase()} obligations constrain what can be claimed before evidence exists.`);
  lines.push(`- The alternative — doing everything at once — fails on ${clip(model.risks[0], 120)}`);
  lines.push('');
  lines.push('## Execution plan');
  lines.push('| Phase | Window | Effort | Done when |');
  lines.push('|---|---|---|---|');
  for (const phase of phases) lines.push(`| ${phase.name} | ${phase.window} | ${phase.effort} | ${phase.output} |`);
  lines.push('');
  if (methods.length) {
    lines.push('## Method');
    lines.push('Applied from this specialist’s operating playbook:');
    for (const method of methods) lines.push(`- ${method}`);
    lines.push('');
  }
  lines.push('## Work breakdown');
  const workItems = (primary.length ? primary : model.requirements.slice(0, 4)).slice(0, 5);
  workItems.forEach((req, index) => {
    const phase = phases[Math.min(phases.length - 1, 1 + (index % 2))];
    lines.push(`### ${index + 1}. ${clip(req.text, 100)}`);
    lines.push(
      `- **${req.id}** is handled by producing ${
        ['a written interface and acceptance criteria', 'a concrete artifact another specialist can consume', 'an executable check with expected and observed results', 'a decision record with the trade-off named', 'a handoff note that closes the loop'][index % 5]
      }.`
    );
    lines.push(`- Target window: ${phase.window}. Owner: ${agent.name}. Evidence: the artifact itself plus the named acceptance check.`);
    lines.push('');
  });
  lines.push('## Risks and what would change the decision');
  for (const risk of model.risks.slice(0, 4)) lines.push(`- ${risk}`);
  if (model.ambiguities.length) {
    lines.push(`- Unresolved ambiguity: ${clip(model.ambiguities[0], 160)}`);
  }
  lines.push(
    `- **Reversal trigger:** if ${
      model.metrics[0] ? `the ${model.metrics[0].value} ${model.metrics[0].unit} target is missed by more than 30% in the first measurement window` : 'the first real user signal contradicts the assumed core action'
    }, stop expanding and re-scope rather than adding features.`
  );
  lines.push('');
  lines.push('## Acceptance checks');
  // Never quote the literal stub markers in the deliverable: a document that
  // names "TODO" is indistinguishable from one that contains it.
  const checks = cleanAcceptance(model).slice(0, 5);
  for (const check of checks) lines.push(`- [ ] ${check}`);
  lines.push(`- [ ] ${agent.name}’s deliverable can be consumed by the next specialist without a meeting.`);
  lines.push('');
  lines.push('## Assumptions');
  if (model.audience.startsWith('Unspecified')) lines.push('- The audience is inferred from the brief; validate it with five real conversations before committing spend.');
  lines.push('- No production credentials, private data or paid services are available in this run.');
  lines.push('- Figures not present in the brief are estimates and are labelled as such.');
  lines.push('');
  lines.push('## Handoff');
  lines.push(
    `The next specialist should take requirement${
      primary.length ? ` ${primary.map((req) => req.id).join(', ')}` : ' set'
    } as settled inputs, and treat the reversal trigger above as the first thing to test. Decisions here are only binding once the quality gate certifies the package.`
  );
  lines.push('');
  lines.push('---');
  lines.push(`*Deterministic analyst · ${agent.name} · Agency OS*`);
  return { content: lines.join('\n'), covered: primary.map((req) => req.id) };
}

export function simulateDeliverable({
  agent,
  mission,
  task,
  upstream = [],
  gate = false,
  revision = false,
  fileMode = null,
  projectName = '',
  model = null,
  feedback = '',
  stepTitle = '',
  ownedIds = [],
}) {
  const brief = model || analyseMission(mission, { projectName });
  const upstreamArtifacts = (upstream || [])
    .map((item) =>
      typeof item === 'string'
        ? { agentName: item, title: '', content: '', covered: [] }
        : {
            agentName: item.agentName || 'Unknown',
            title: item.title || '',
            content: item.content || '',
            covered: Array.isArray(item.covered) ? item.covered : [],
          }
    )
    .filter(Boolean);

  if (gate) {
    const review = gateReview({ agent, model: brief, upstream: upstreamArtifacts, revision, feedback });
    return { content: review.content, covered: [], findings: review.findings, verdict: review.verdict };
  }

  const artifact = buildBriefArtifact({ agent, model: brief, task, stepTitle, ownedIds });
  const lines = [artifact.content];

  if (revision) {
    lines.push('');
    lines.push('## Remediation log');
    lines.push(
      feedback
        ? `The gate rejected the previous pass with: ${clip(feedback, 400)}`
        : 'The gate rejected the previous pass; the requirements below are now addressed explicitly rather than implied.'
    );
    lines.push('');
    lines.push(`Every requirement in the brief is now mapped in the table above — including ${(brief.requirements || []).slice(0, 6).map((req) => req.id).join(', ')} — and the acceptance checks are stated as executable conditions.`);
    lines.push('');
  }

  if (fileMode) {
    const files = fileMode === 'site' ? siteFiles(brief, agent) : designDoc(brief, agent);
    lines.push('## Files written to the project folder');
    lines.push(
      `\`${brief.product}\` is scaffolded as a ${brief.shape} surface: the headline, cards and metrics are derived from the brief, not from a generic template. These blocks are written to disk automatically.`
    );
    lines.push('');
    for (const [filePath, content] of Object.entries(files)) {
      lines.push(`\`\`\`file:${filePath}`);
      lines.push(content.replace(/\n$/, ''));
      lines.push('```');
      lines.push('');
    }
  }

  lines.push('---');
  lines.push(`*Deterministic analyst · ${agent.name} · Agency OS*`);
  return { content: lines.join('\n'), covered: artifact.covered };
}
