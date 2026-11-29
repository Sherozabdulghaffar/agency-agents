import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Packaged builds ship the roster as an extra resource; dev runs use the repo.
export const REPO_ROOT = process.env.AGENCY_AGENT_ROOT
  ? path.resolve(process.env.AGENCY_AGENT_ROOT)
  : path.resolve(__dirname, '..', '..');

// Division metadata mirrors the agency's own structure.
export const DIVISIONS = {
  engineering: { label: 'Engineering', icon: '💻', tagline: 'Building the future, one commit at a time.' },
  design: { label: 'Design', icon: '🎨', tagline: 'Making it beautiful, usable, and delightful.' },
  marketing: { label: 'Marketing', icon: '📢', tagline: 'Growing an audience, one authentic interaction at a time.' },
  'paid-media': { label: 'Paid Media', icon: '💰', tagline: 'Turning ad spend into measurable business outcomes.' },
  sales: { label: 'Sales', icon: '💼', tagline: 'Turning pipeline into revenue through craft, not CRM busywork.' },
  product: { label: 'Product', icon: '📊', tagline: 'Building the right thing at the right time.' },
  'project-management': { label: 'Project Management', icon: '🎬', tagline: 'Keeping the trains running on time (and under budget).' },
  testing: { label: 'Testing', icon: '🧪', tagline: 'Breaking things so users don’t have to.' },
  security: { label: 'Security', icon: '🔒', tagline: 'Defending the stack — from secure design to breach response.' },
  support: { label: 'Support', icon: '🛟', tagline: 'The backbone of the operation.' },
  'spatial-computing': { label: 'Spatial Computing', icon: '🥽', tagline: 'Building the immersive future.' },
  specialized: { label: 'Specialized', icon: '🎯', tagline: 'The unique specialists who don’t fit in a box.' },
  finance: { label: 'Finance', icon: '💵', tagline: 'Accounting, analysis, tax strategy, and investment research.' },
  'game-development': { label: 'Game Development', icon: '🎮', tagline: 'Building worlds, systems, and experiences across every engine.' },
  academic: { label: 'Academic', icon: '📚', tagline: 'Scholarly rigor for world-building, storytelling, and narrative design.' },
  gis: { label: 'GIS', icon: '🌍', tagline: 'Mapping the Earth and extracting intelligence from geospatial data.' },
  healthcare: { label: 'Healthcare', icon: '🏥', tagline: 'AI agents for regulated clinical and sovereign health contexts.' },
  research: { label: 'Research', icon: '🔍', tagline: 'Finding, evaluating, and synthesizing existing evidence.' },
};

const AGENT_DIRS = Object.keys(DIVISIONS);

function unquote(value) {
  const v = value.trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    return v.slice(1, -1).replace(/\\"/g, '"').replace(/''/g, "'");
  }
  return v;
}

/** Minimal, dependency-free YAML frontmatter reader (flat scalars + folded blocks). */
function parseFrontmatter(text) {
  if (!text.startsWith('---')) return null;
  const close = text.indexOf('\n---', 3);
  if (close === -1) return null;
  const raw = text.slice(4, close);
  const lines = raw.split(/\r?\n/);
  const data = {};
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[i]);
    if (!match) continue;
    const key = match[1];
    let value = match[2];
    if (/^[>|][+-]?$/.test(value.trim())) {
      const block = [];
      while (i + 1 < lines.length && /^\s+/.test(lines[i + 1])) {
        block.push(lines[++i].trim());
      }
      value = block.join(' ');
    } else {
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) {
        value += ` ${lines[++i].trim()}`;
      }
    }
    data[key] = unquote(value);
  }
  const body = text.slice(close + 4).replace(/^\r?\n/, '');
  return { data, body };
}

export function slugify(value) {
  return String(value)
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/\+/g, ' plus ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function walkMarkdown(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkMarkdown(full));
    else if (entry.isFile() && entry.name.endsWith('.md')) out.push(full);
  }
  return out;
}

let cache = null;

export function loadAgents({ fresh = false } = {}) {
  if (cache && !fresh) return cache;
  const agents = [];
  for (const division of AGENT_DIRS) {
    const dir = path.join(REPO_ROOT, division);
    for (const file of walkMarkdown(dir)) {
      const text = fs.readFileSync(file, 'utf8');
      const parsed = parseFrontmatter(text);
      if (!parsed || !parsed.data.name) continue;
      const relative = path.relative(REPO_ROOT, file).split(path.sep).join('/');
      const name = parsed.data.name;
      const description = parsed.data.description || parsed.data.vibe || '';
      const subsections = [...parsed.body.matchAll(/^#{2,3}\s+(.+)$/gm)]
        .map((m) => m[1].replace(/[*_`]/g, '').trim())
        .filter(Boolean)
        .slice(0, 10);
      agents.push({
        slug: slugify(name),
        name,
        division,
        divisionLabel: DIVISIONS[division].label,
        emoji: parsed.data.emoji || DIVISIONS[division].icon,
        color: parsed.data.color || 'gray',
        description,
        vibe: parsed.data.vibe || '',
        tools: parsed.data.tools || '',
        prompt: parsed.body.trim(),
        promptChars: parsed.body.trim().length,
        file: relative,
        sections: subsections,
      });
    }
  }
  const seen = new Map();
  for (const agent of agents) {
    if (!seen.has(agent.slug)) seen.set(agent.slug, agent);
  }
  cache = [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
  return cache;
}

function normalize(value) {
  return String(value).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** Resilient lookup used by presets and planner output. */
export function findAgent(query) {
  const agents = loadAgents();
  const q = normalize(query);
  if (!q) return null;
  const exact = agents.find((a) => normalize(a.name) === q);
  if (exact) return exact;
  const qSlug = slugify(query);
  const slugExact = agents.find((a) => a.slug === qSlug);
  if (slugExact) return slugExact;

  let best = null;
  let bestScore = 0;
  for (const agent of agents) {
    const name = normalize(agent.name);
    const haystack = `${name} ${normalize(agent.description)} ${agent.slug} ${normalize(agent.divisionLabel)}`;
    let score = 0;
    if (name.includes(q)) score = 80 + q.length;
    else if (q.includes(name)) score = 60 + name.length;
    else if (agent.slug.includes(qSlug)) score = 50 + qSlug.length;
    else {
      const tokens = q.split(' ').filter((t) => t.length > 2);
      const hits = tokens.filter((t) => haystack.includes(t)).length;
      if (tokens.length && hits === tokens.length) score = 35 + hits * 2;
      else score = hits * 3;
    }
    if (score > bestScore) {
      bestScore = score;
      best = agent;
    }
  }
  return bestScore >= 3 ? best : null;
}

export function agentSummary(agent) {
  if (!agent) return null;
  return {
    slug: agent.slug,
    name: agent.name,
    division: agent.division,
    divisionLabel: agent.divisionLabel,
    emoji: agent.emoji,
    color: agent.color,
    description: agent.description,
    vibe: agent.vibe,
    tools: agent.tools,
    promptChars: agent.promptChars,
    file: agent.file,
    sections: agent.sections,
  };
}

export function divisionSummary() {
  const agents = loadAgents();
  return Object.entries(DIVISIONS).map(([id, meta]) => ({
    id,
    ...meta,
    count: agents.filter((a) => a.division === id).length,
  }));
}
