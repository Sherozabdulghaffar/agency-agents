// Mission intelligence. Before a single agent runs, the brief is read the way a
// senior lead would read it: what is being asked, for whom, under which real
// constraints, and what evidence would prove it is done. Everything downstream
// (planning, agent prompts, simulation, gates) reasons over this structure
// instead of treating the mission as an opaque string.

const TECH_TERMS = [
  'react', 'next.js', 'nextjs', 'node', 'express', 'postgres', 'postgresql', 'mongodb',
  'mysql', 'sqlite', 'python', 'django', 'flask', 'fastapi', 'vue', 'svelte', 'typescript',
  'javascript', 'tailwind', 'stripe', 'auth0', 'aws', 'vercel', 'railway', 'docker',
  'kubernetes', 'redis', 'graphql', 'rest', 'sql', 'supabase', 'firebase', 'wordpress',
  'shopify', 'unity', 'unreal', 'godot', 'flutter', 'react native', 'swift', 'kotlin',
  'figma', 'maplibre', 'arcgis', 'three.js', 'bun', 'deno',
];

const CHANNEL_TERMS = [
  'twitter', 'x/twitter', 'instagram', 'reddit', 'newsletter', 'linkedin', 'tiktok',
  'youtube', 'email', 'seo', 'paid search', 'google ads', 'meta ads', 'facebook',
  'discord', 'product hunt', 'community', 'blog', 'webinar', 'podcast',
];

const COMPLIANCE_TERMS = [
  'soc 2', 'soc2', 'gdpr', 'hipaa', 'pci', 'wcag', 'accessibility', 'iso 27001',
  'ferpa', 'ccpa', 'zero-downtime', 'audit log',
];

const AUDIENCE_PATTERNS = [
  /\bfor\s+([a-z][a-z0-9 ,&/+'-]{3,70}?)(?:[.;]|,\s*(?:with|using|in|on|budget|goal|target|stack|deploy|within|over)\b)/i,
  /\btarget(?:ed|ing)?\s+(?:at\s+)?([a-z][a-z0-9 ,&/+'-]{3,70}?)(?:[.;]|,\s*(?:with|using|in|on)\b)/i,
  /\b(?:audience|customers?|users?)\s*(?:is|are|:)\s*([a-z][a-z0-9 ,&/+'-]{3,70}?)(?:[.;]|$)/i,
];

const MOJIBAKE_SAFE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g;

function normalise(input) {
  return String(input || '')
    .replace(/\r\n?/g, '\n')
    .replace(MOJIBAKE_SAFE, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function sentences(text) {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((line) => line.replace(/^[-*•\d.)\s]+/, '').trim())
    .filter((line) => line.length > 2);
}

function unique(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const key = String(item).toLowerCase().trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function titleCase(value) {
  return String(value || '')
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => (word.length > 2 ? word[0].toUpperCase() + word.slice(1) : word))
    .join(' ');
}

function splitList(value) {
  // Stop at the end of the enumerated list. "auth, cards, voting. Goal: 200
  // signups" must not turn the goal into a feature.
  const bounded = String(value || '').split(/[.;]\s+(?=[A-Z])/)[0];
  return unique(
    bounded
      .split(/[,;]|\band\b|\bplus\b|\n/)
      .map((item) => item.replace(/^[-*•\d.)\s]+/, '').trim())
      .filter((item) => item.length > 2 && item.length < 100)
  );
}

const NUMBER_WORDS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
  nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30,
};

function numeralise(text) {
  return String(text).replace(
    /\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty)\b/gi,
    (word) => String(NUMBER_WORDS[word.toLowerCase()] ?? word)
  );
}

function afterLabel(text, labels) {
  for (const label of labels) {
    const pattern = new RegExp(`${label}\\s*:?\\s*([^\\n]{3,400})`, 'i');
    const match = pattern.exec(text);
    if (match) return match[1].trim();
  }
  return '';
}

function parseMoney(raw) {
  const match = /([\d][\d,.]*)\s*(k|m|million|thousand)?/i.exec(raw);
  if (!match) return null;
  const base = Number(match[1].replace(/,/g, ''));
  if (!Number.isFinite(base)) return null;
  const suffix = (match[2] || '').toLowerCase();
  const multiplier = suffix === 'k' || suffix === 'thousand' ? 1000 : suffix === 'm' || suffix === 'million' ? 1000000 : 1;
  return base * multiplier;
}

/** Budgets arrive as text from the operator, not only as "$X" in the brief. */
function parseBudgetValue(value) {
  const text = String(value || '');
  if (/\b(no|none|zero|nil|nothing|free|organic|earned|bootstrap)\b/i.test(text)) {
    return { raw: 'no paid budget ($0)', amount: 0, cadence: null };
  }
  const match = /(?:\$|usd\s*)\s?(\d[\d,.]*)\s*(k|m|million|thousand)?/i.exec(text);
  if (!match) return null;
  return {
    raw: text.replace(/\s+/g, ' ').slice(0, 60),
    amount: parseMoney(match[1] + (match[2] || '')),
    cadence: null,
  };
}

function parseMetricValue(value) {
  // Allow a couple of qualifier words: "300 newsletter signups", "40 demo requests".
  const match =
    /([\d][\d,.]*)\s+(?:[a-z-]+\s+){0,2}(%|qualified site visits|site visits|visits|signups|sign-ups|customers|users|people|subscribers|downloads|installs|conversions|leads)/i.exec(
      String(value || '')
    );
  if (!match) return null;
  return { value: match[1], unit: match[2].toLowerCase() };
}

function parseTimeline(input) {
  const text = numeralise(input);
  const weeks = /(\d+(?:\.\d+)?)\s*(?:-|–|to)?\s*(\d+(?:\.\d+)?)?\s*weeks?/i.exec(text);
  const months = /(\d+)\s*(?:-|–|to)?\s*(\d+)?\s*months?/i.exec(text);
  const quarters = /(\d+)\s*quarters?/i.exec(text);
  const days = /(\d+)\s*days?/i.exec(text);
  if (weeks) {
    const value = Number(weeks[2] || weeks[1]);
    return { raw: weeks[0], weeks: value, label: value === 1 ? weeks[0] : `${weeks[0]} (~${value} weeks)` };
  }
  if (months) {
    const value = Number(months[2] || months[1]) * 4.345;
    return { raw: months[0], weeks: Math.round(value), label: months[0] };
  }
  if (quarters) return { raw: quarters[0], weeks: Number(quarters[1]) * 13, label: quarters[0] };
  if (days) return { raw: days[0], weeks: Number(days[1]) / 7, label: days[0] };
  return null;
}

/** Which app shape is being asked for? Drives real file scaffolding. */
export function productShape(text) {
  const value = String(text || '').toLowerCase();
  const has = (...terms) => terms.some((term) => value.includes(term));
  if (has('dashboard', 'analytics panel', 'admin panel', 'metrics view')) return 'dashboard';
  if (has('store', 'shop', 'ecommerce', 'e-commerce', 'checkout', 'cart', 'catalog', 'product page')) return 'store';
  if (has('blog', 'cms', 'article', 'editorial')) return 'blog';
  if (has('portfolio', 'showcase', 'gallery')) return 'portfolio';
  if (has('saas', 'platform', 'workspace', 'tool', 'app', 'application', 'mvp')) return 'app';
  if (has('landing', 'marketing site', 'waitlist', 'website', 'site')) return 'landing';
  return 'landing';
}

const requirementKey = (text) =>
  String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/**
 * Requirement IDs are what the gate credits coverage against, so they must
 * survive a re-derivation. When an operator answer re-reads the brief, reuse
 * the ID each unchanged requirement already had (matched on normalised text)
 * and give genuinely new requirements IDs above every ID ever seen. Without
 * this, adding one requirement at the front renumbers R1..Rn and the gate
 * certifies work against the wrong ask.
 */
export function reconcileRequirementIds(requirements, previous = []) {
  const priorIds = new Map();
  for (const req of previous || []) {
    const key = requirementKey(req?.text);
    if (key && req?.id && !priorIds.has(key)) priorIds.set(key, req.id);
  }
  const assigned = new Set();
  const next = (requirements || []).map((req) => ({ ...req, id: null }));
  for (const req of next) {
    const prior = priorIds.get(requirementKey(req.text));
    if (prior && !assigned.has(prior)) {
      req.id = prior;
      assigned.add(prior);
    }
  }
  let counter = 0;
  for (const id of [...assigned, ...(previous || []).map((req) => req?.id)]) {
    const value = Number(String(id || '').replace(/^R/i, ''));
    if (Number.isFinite(value)) counter = Math.max(counter, value);
  }
  for (const req of next) {
    if (req.id) continue;
    counter += 1;
    req.id = `R${counter}`;
  }
  return next;
}

export function analyseMission(input, { projectName = '', answers = [], previousRequirements = [] } = {}) {
  const text = normalise(input);
  const lower = text.toLowerCase();
  const lines = sentences(text);
  const primary = lines[0] || 'Untitled mission';

  const goals = [];
  for (const line of lines.slice(0, 6)) {
    if (/^(build|create|make|design|develop|launch|ship|deliver|produce|write|audit|review|evaluate|harden|design|plan|research|migrate|refactor)\b/i.test(line)) {
      goals.push(line.replace(/\s+/g, ' ').trim());
    }
  }
  if (!goals.length) goals.push(primary);

  // Explicit requirement/enumerations carry the real scope.
  const scopeRaw =
    afterLabel(text, ['core scope', 'requirements?', 'must have', 'must-haves', 'features?', 'include', 'includes', 'covering', 'cover']) ||
    '';
  const features = splitList(scopeRaw).slice(0, 12);

  const deliverableRaw = afterLabel(text, ['deliverables?', 'deliver', 'outputs?', 'produce']);
  const deliverables = splitList(deliverableRaw).slice(0, 10);

  const constraintLines = lines.filter((line) =>
    /(budget|deadline|timeline|within|solo|team of|only|must|no |zero|compliance|gdpr|hipaa|soc 2|wcag|offline|mobile|desktop|air-?gapped|maximum|minimum|limit)/i.test(
      line
    )
  );

  const stack = unique(TECH_TERMS.filter((term) => lower.includes(term))).slice(0, 10);
  const channels = unique(CHANNEL_TERMS.filter((term) => lower.includes(term))).slice(0, 10);
  const compliance = unique(COMPLIANCE_TERMS.filter((term) => lower.includes(term))).slice(0, 8);
  let timeline = parseTimeline(text);

  const budgetMatches = [...text.matchAll(/(?:\$|usd\s*)\s?([\d][\d,.]*)\s*(k|m|million|thousand)?(?:\s*\/?\s*(month|mo|year))?/gi)];
  let budget = budgetMatches
    .map((match) => ({
      raw: match[0].trim().replace(/[.,;:]+$/, ''),
      amount: parseMoney(match[1] + (match[2] || '')),
      cadence: match[3] ? match[3].toLowerCase() : null,
    }))
    .filter((entry) => entry.amount !== null)[0] || null;
  // "No budget" is a real constraint with a number: it rules out paid spend.
  if (!budget && /\b(?:no|zero|nil|without (?:a|any))\s+(?:paid\s+)?budget\b|\bbudget\s*:?\s*(?:\$|usd\s*)?0\b/i.test(text)) {
    budget = { raw: 'no paid budget ($0)', amount: 0, cadence: null };
  }

  const metricMatches = [...text.matchAll(/\b([\d][\d,.]*)\s*(%|qualified site visits|site visits|visits|signups|sign-ups|customers|users|people|subscribers|downloads|installs|conversions|leads)\b/gi)]
    .map((match) => ({ value: match[1], unit: match[2].toLowerCase() }))
    .slice(0, 8);

  const scaleMatches = [...text.matchAll(/\b([\d][\d,.]*)\s*(?:-|–|to)?\s*([\d][\d,.]*)?\s*(acre|customers|tenants|seats|employees|nodes|devices|rooms|buildings|records|requests\/second|rps)\b/gi)]
    .map((match) => ({
      raw: match[0],
      low: Number(match[1].replace(/,/g, '')),
      high: match[2] ? Number(match[2].replace(/,/g, '')) : null,
      unit: match[3].toLowerCase(),
    }))
    .slice(0, 6);

  let audience = '';
  for (const pattern of AUDIENCE_PATTERNS) {
    const match = pattern.exec(text);
    if (!match) continue;
    const candidate = match[1].replace(/\s+/g, ' ').trim();
    // "for a coffee subscription called Beanline" is the product, not the
    // audience. Naming it as the audience would silently skip the question.
    if (
      /^(a|an|the)\s/i.test(candidate) ||
      /\b(called|named)\b/i.test(candidate) ||
      candidate.split(/\s+/).length > 8
    ) {
      continue;
    }
    audience = candidate;
    break;
  }
  if (!audience && /remote|team|manager|developer|founder|student|patient|shopper|customer/i.test(text)) {
    const match = /(remote [a-z ]+|enterprise [a-z ]+|mid-market [a-z ]+|small business [a-z ]*|student[s]?|patient[s]?|developer[s]?|founder[s]?)/i.exec(text);
    if (match) audience = match[1].trim();
  }

  // Facts confirmed by the operator outrank anything parsed from the brief.
  for (const entry of answers) {
    const value = String(entry?.answer || '').trim();
    if (!value) continue;
    if (entry.questionId === 'audience' && !/^(n\/a|none|unknown)$/i.test(value)) {
      audience = `Operator-confirmed: ${value}`.slice(0, 220);
    } else if (entry.questionId === 'deadline') {
      timeline = parseTimeline(value) || timeline;
    } else if (entry.questionId === 'budget') {
      budget = parseBudgetValue(value) || budget;
    } else if (entry.questionId === 'success') {
      const parsed = parseMetricValue(value);
      if (parsed) metricMatches.unshift(parsed);
    }
  }

  let product = '';
  const named = /\b(?:called|named)\s+["“']?([A-Z][\w.-]{2,30})/i.exec(text);
  if (named) product = named[1];
  const quoted = /["“]([A-Z][\w .-]{2,40})["”]/.exec(text);
  if (!product && quoted) product = quoted[1];
  if (!product && projectName && projectName !== 'Agency Workspace') product = projectName;
  if (!product) {
    const noun =
      /\b(?:build|create|design|develop|launch|ship|deliver|produce|harden|audit|review|redesign|rebuild|migrate|improve|fix|plan)\s+(?:a|an|the)\s+([a-z][a-z0-9 -]{2,50})/i.exec(
        text
      );
    if (noun) {
      const phrase = noun[1]
        .replace(/\b(that|which|for|with|using|to|called|named|before|after|within|by|across|on)\b.*$/i, '')
        .trim();
      const words = phrase.split(/\s+/).filter(Boolean).slice(0, 4).join(' ');
      if (words.length > 3) product = titleCase(words);
    }
  }
  if (!product) product = titleFromMission(text);

  const ambiguities = [];
  if (!audience) ambiguities.push('The primary audience is never named, so every audience claim is an assumption.');
  if (!timeline) ambiguities.push('No delivery timeline is stated; the plan assumes a four-week first slice.');
  if (!metricMatches.length) ambiguities.push('No measurable success metric is stated; define one before launch.');
  if (!compliance.length && /enterprise|bank|health|patient|payment/i.test(text)) {
    ambiguities.push('Enterprise/regulated context is implied but no compliance standard is named.');
  }
  if (features.length < 2) ambiguities.push('Scope is described in prose only; treat the feature list below as proposed, not confirmed.');

  const risks = [];
  if (timeline && timeline.weeks <= 6) {
    risks.push(`Timeline compression: ${timeline.label} leaves little room for discovery; protect the core loop and cut scope explicitly.`);
  }
  if (budget && budget.amount === 0) {
    risks.push('Zero budget: every channel must be earned (content, community, partnerships); paid acquisition is off the table.');
  }
  if (compliance.length) {
    risks.push(`Compliance claims (${compliance.join(', ')}) are unverifiable without artifacts; treat certification as a gated milestone, not a promise.`);
  }
  if (scaleMatches.some((entry) => /customers|tenants|records/.test(entry.unit) && Math.max(entry.low, entry.high || 0) >= 100)) {
    risks.push('Migration at existing scale: the rollout must be reversible and staged, with data verification before and after.');
  }
  if (/\bsolo\b|one developer|single developer/i.test(text)) {
    risks.push('Single-operator delivery: parallel workstreams compete for one person; sequence by dependency, not by ambition.');
  }
  if (!risks.length) {
    risks.push('Scope drift: without a written non-goal list, adjacent requests will erode the delivery window.');
  }

  const requirements = [];
  // Briefs often say "no placeholders (TODO, lorem ipsum)" in their acceptance
  // section. That sentence is a rule, not a requirement, and importing it would
  // poison every later placeholder check.
  const STUB_MARKER = /(\bTODO\b|\bTBD\b|lorem ipsum|add your code here|\[insert)/i;
  const tokensFor = (value) =>
    new Set(String(value).toLowerCase().split(/[^a-z0-9]+/).filter((token) => token.length > 3));
  const pushRequirement = (value, kind) => {
    const clean = String(value).replace(/\s+/g, ' ').replace(/[.;:,]+$/, '').trim();
    if (clean.length < 4 || STUB_MARKER.test(clean)) return;
    const tokens = tokensFor(clean);
    // The same ask arrives as a goal, a feature and a constraint line. One
    // requirement per real ask, or coverage maths rewards duplication.
    const duplicate = requirements.some((entry) => {
      if (entry.text.toLowerCase() === clean.toLowerCase()) return true;
      const other = tokensFor(entry.text);
      if (!tokens.size || !other.size) return false;
      const overlap = [...tokens].filter((token) => other.has(token)).length;
      return overlap / Math.min(tokens.size, other.size) >= 0.6;
    });
    if (duplicate) return;
    requirements.push({ id: `R${requirements.length + 1}`, text: clean, kind });
  };
  pushRequirement(String(goals[0]).slice(0, 160), 'goal');
  for (const feature of features) pushRequirement(feature, 'feature');
  for (const item of compliance) {
    if (requirements.some((entry) => entry.text.toLowerCase().includes(item.toLowerCase()))) continue;
    pushRequirement(`Meet ${item.toUpperCase()} requirements`, 'compliance');
  }
  const constraintReqs = constraintLines.filter(
    (line) =>
      !stack.some((term) => line.toLowerCase().includes(term)) &&
      !/^budget/i.test(line.trim()) &&
      !/^requirements?\b/i.test(line.trim())
  );
  for (const constraint of constraintReqs.slice(0, 3)) pushRequirement(String(constraint).slice(0, 140), 'constraint');
  if (stack.length) pushRequirement(`Use the stated stack: ${stack.join(', ')}`, 'stack');
  if (deliverables.length) for (const item of deliverables.slice(0, 4)) pushRequirement(item, 'deliverable');
  // Channels, targets, money and time are scope on a growth or delivery brief:
  // a plan that ignores any of them has not answered the mission.
  if (channels.length >= 2) {
    pushRequirement(`Reach the audience through the stated channels: ${channels.join(', ')}`, 'channel');
  }
  if (metricMatches.length) {
    pushRequirement(
      `Hit the stated goal: ${metricMatches.map((entry) => `${entry.value} ${entry.unit}`).join(' and ')}`,
      'metric'
    );
  }
  if (budget) {
    pushRequirement(
      `Operate within the stated budget: ${budget.raw}${budget.amount === 0 ? ' (earned channels only)' : ''}`,
      'budget'
    );
  }
  if (timeline) pushRequirement(`Deliver within ${timeline.label}`, 'timeline');

  // Keep IDs stable across a pause before anything downstream reads them.
  const stableRequirements = reconcileRequirementIds(requirements, previousRequirements);
  requirements.length = 0;
  requirements.push(...stableRequirements);

  const acceptance = [
    ...requirements.slice(0, 6).map((req) => `A${req.id.slice(1)} — ${req.text} is addressed with a concrete artifact, not an intention.`),
    'No placeholders (TODO, TBD, “add your code here”, lorem ipsum) survive in any deliverable.',
    'Every number quoted in a deliverable matches the brief or is labelled as an estimate.',
  ];
  if (compliance.length) acceptance.push(`Claims about ${compliance.join(', ')} cite evidence or are marked as unverified.`);

  const keywords = unique([
    ...stack,
    ...channels,
    ...compliance,
    ...features.flatMap((feature) => feature.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 3)),
    ...lower.split(/[^a-z0-9]+/).filter((word) => word.length > 5),
  ]).slice(0, 80);

  return {
    text,
    goal: goals[0],
    goals: unique(goals).slice(0, 5),
    product,
    audience: audience || 'Unspecified — infer from the brief and label the assumption',
    shape: productShape(text),
    stack,
    channels,
    compliance,
    timeline,
    budget,
    metrics: metricMatches,
    scale: scaleMatches,
    features,
    deliverables,
    constraints: constraintLines.slice(0, 8),
    requirements,
    acceptance,
    risks,
    ambiguities,
    keywords,
    summary: `${product} · ${requirements.length} requirements · ${
      timeline ? timeline.label : 'no stated timeline'
    }${compliance.length ? ` · ${compliance.join('/')}` : ''}`,
  };
}

function titleFromMission(text) {
  const words = String(text || '')
    .replace(
      /^(build|create|make|design|develop|launch|ship|deliver|produce|harden|audit|review|plan|redesign|migrate|refactor|improve|fix)\s+(a|an|the)?\s*/i,
      ''
    )
    .replace(/[^a-z0-9 ]+/gi, ' ')
    .trim()
    .split(/\s+/)
    .slice(0, 2);
  return titleCase(words.join(' ')) || 'Mission';
}

/** Does a deliverable actually discuss this requirement, or merely list its ID? */
export function mentions(content, requirement) {
  const body = String(content || '').toLowerCase();
  const tokens = String(requirement?.text || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 3);
  if (!tokens.length) return true;
  const hits = tokens.filter((token) => body.includes(token)).length;
  return hits >= Math.min(2, tokens.length);
}

/**
 * Scope distribution: every requirement gets exactly one accountable owner.
 * This is what stops the "everyone mentions everything, nobody owns it" failure
 * that makes multi-agent output feel unintelligent.
 */
export function assignOwnership(steps, mission) {
  const owners = new Map();
  const candidates = (steps || []).filter((step) => !step.gate).map((step) => ({ step, load: 0 }));
  if (!candidates.length) return {};
  for (const requirement of mission?.requirements || []) {
    let best = null;
    let bestScore = -Infinity;
    for (const entry of candidates) {
      const score = relevanceFor(requirement, entry.step) - entry.load * 2.1;
      if (score > bestScore) {
        bestScore = score;
        best = entry;
      }
    }
    if (!best) continue;
    best.load += 1;
    if (!owners.has(best.step.id)) owners.set(best.step.id, []);
    owners.get(best.step.id).push(requirement.id);
  }
  return Object.fromEntries(owners.entries());
}

function relevanceFor(requirement, step) {
  const reqTokens = new Set(
    String(requirement.text || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((token) => token.length > 3)
  );
  const text = `${step.agentName || ''} ${step.title || ''} ${step.task || ''}`.toLowerCase();
  let score = 0;
  for (const token of reqTokens) if (text.includes(token)) score += 2.5;
  if (requirement.kind === 'goal' && /product manager|product|architect|manager|lead/i.test(text)) score += 3.5;
  if (requirement.kind === 'stack' && /engineer|developer|architect/i.test(text)) score += 4;
  if (requirement.kind === 'compliance' && /security|test|compliance|audit/i.test(text)) score += 4;
  // Product capabilities are framed before they are built: weight the seats
  // that can actually own a feature, then let load balancing spread them.
  if (requirement.kind === 'channel' && /market|growth|paid|sales|social|content/i.test(text)) score += 4;
  if (requirement.kind === 'metric' && /market|growth|product|research|analytics|finance/i.test(text)) score += 3.5;
  if (requirement.kind === 'budget' && /paid|finance|market|growth|budget/i.test(text)) score += 3.5;
  if (requirement.kind === 'timeline' && /project|product|producer|delivery|program/i.test(text)) score += 3;
  if (requirement.kind === 'feature') {
    if (/product manager|sprint prioritizer|product/i.test(text)) score += 2.4;
    else if (/engineer|developer|architect/i.test(text)) score += 2;
    else if (/design|ui|ux/i.test(text)) score += 1.6;
    else if (/test|qa|evidence/i.test(text)) score += 0.8;
  }
  return score;
}

/** How much of the brief a piece of work actually references. */
export function coverage(mission, content) {
  const body = String(content || '').toLowerCase();
  const reqs = (mission?.requirements || []).filter((req) => req.kind !== 'goal');
  if (!reqs.length) {
    const hits = (mission?.keywords || []).filter((keyword) => body.includes(keyword));
    return { total: 0, covered: hits.length, ratio: hits.length ? 1 : 0, missing: [], hits };
  }
  const covered = [];
  const missing = [];
  for (const req of reqs) {
    const tokens = req.text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((token) => token.length > 3);
    const hit = tokens.some((token) => body.includes(token));
    if (hit) covered.push(req.id);
    else missing.push(req);
  }
  return {
    total: reqs.length,
    covered: covered.length,
    ratio: covered.length / reqs.length,
    missing,
    ids: covered,
  };
}

/**
 * Numbers presented as outcomes that did not come from the brief. Planning
 * arithmetic (working days, effort splits) is legitimate and is not flagged;
 * performance claims and currency figures are.
 */
export function unsupportedNumbers(mission, content) {
  // Code fences are implementation detail (a 90% CSS colour is not a claim).
  const body = String(content || '').replace(/```[\s\S]*?```/g, ' ');
  const allowed = new Set();
  for (const source of [mission?.text || '', ...(mission?.metrics || []).map((m) => m.value)]) {
    for (const match of String(source).matchAll(/\d[\d,.]*/g)) allowed.add(match[0].replace(/[,.]$/, ''));
  }
  const CLAIM_UNIT = /^(%|users?|customers?|visits?|signups?|sign-ups?|subscribers?|downloads?|conversions?|leads?|orders?)$/i;
  const CLAIM_CONTEXT = /(increase|reduce|improve|convert|conversion|churn|retention|faster|saved|lift|drop|grew|growth|rate|at least|target|revenue|mrr|arr|cost per|roas|cpa)/i;
  const claims = [];
  for (const match of body.matchAll(/\b(\d{2,}(?:\.\d+)?)\s*(%|users?|customers?|visits?|signups?|sign-ups?|subscribers?|downloads?|conversions?|leads?|orders?)?/gi)) {
    const value = match[1];
    const unit = (match[2] || '').toLowerCase();
    if (allowed.has(value)) continue;
    if (Number(value) > 1000000) continue;
    const context = body.slice(Math.max(0, match.index - 80), match.index + 60);
    if (/estimate|assum|hypothes|projected|range|~|≈|about|roughly/i.test(context)) continue;
    if (!unit && !/\$|usd|revenue|mrr|arr|cost/i.test(context)) continue;
    if (unit && !CLAIM_UNIT.test(unit) && !/\$|usd/i.test(context)) continue;
    if (!CLAIM_CONTEXT.test(context)) continue;
    claims.push(match[0].trim());
  }
  // Currency figures are always claims: they must come from the brief.
  for (const match of body.matchAll(/\$\s?(\d[\d,.]*)\s*(k|m)?/gi)) {
    const value = match[1].replace(/,/g, '');
    if (allowed.has(match[1])) continue;
    if ([...allowed].some((entry) => entry.replace(/[,]/g, '') === value)) continue;
    const context = body.slice(Math.max(0, match.index - 70), match.index + 40);
    if (/budget|estimate|assum|price|pricing|cost|\.\.\./i.test(context)) continue;
    claims.push(match[0].trim());
  }
  return unique(claims).slice(0, 10);
}
