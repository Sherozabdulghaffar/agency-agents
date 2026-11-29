// The Agency Team Architect. Replaces fixed rosters with a reasoned team:
// model-selected when a provider is live, archetype-driven otherwise. Both
// paths guarantee the seats a mission actually needs are filled.

import { agentSummary, findAgent } from './catalog.js';
import { liveCapable, resolveRoute, streamChat } from './ai.js';

const ROLE_BY_DIVISION = {
  engineering: 'Implementation',
  design: 'Experience & visual',
  testing: 'Verification',
  product: 'Problem framing',
  'project-management': 'Coordination',
  marketing: 'Growth',
  'paid-media': 'Paid media',
  sales: 'Revenue',
  security: 'Security',
  research: 'Evidence',
  finance: 'Economics',
  specialized: 'Specialist',
  academic: 'Analysis',
  gis: 'Geospatial',
  healthcare: 'Clinical',
  'spatial-computing': 'Spatial',
  'game-development': 'Game systems',
  support: 'Customer success',
};

// A mission needs jobs done, not merely agents ranked. Each archetype is a seat
// with a hiring test; if the best-ranked agent cannot do the job, the seat is
// filled by the strongest agent who can.
const SEATS = {
  build: [
    {
      role: 'Problem framing',
      test: /product manager|sprint prioritizer|product owner/i,
      division: 'product',
      why: 'Turns the brief into scope, non-goals and success criteria before anyone builds.',
    },
    {
      role: 'System architecture',
      test: /backend architect|software architect|realtime collaboration|api platform/i,
      division: 'engineering',
      why: 'Owns the data model, interfaces and the decisions that are expensive to change later.',
    },
    {
      role: 'Implementation',
      test: /frontend developer|senior developer|rapid prototyper|full-?stack/i,
      division: 'engineering',
      why: 'Writes the working vertical slice rather than describing one.',
    },
    {
      role: 'Experience & visual design',
      test: /ui designer|ux architect|ux researcher/i,
      division: 'design',
      why: 'Owns the primary path, states and accessibility so the build has a target.',
    },
    {
      role: 'Verification',
      test: /test results analyzer|test automation|api tester|evidence collector|accessibility auditor/i,
      division: 'testing',
      why: 'Turns acceptance criteria into executed checks with recorded evidence.',
    },
    {
      role: 'Delivery & dependencies',
      test: /senior project manager|project shepherd|studio producer/i,
      division: 'project-management',
      why: 'Keeps the critical path, owners and risks visible while the team executes.',
    },
  ],
  growth: [
    {
      role: 'Audience & market intelligence',
      test: /trend researcher|ux researcher|feedback synthesizer/i,
      why: 'Grounds the campaign in what the audience actually talks about.',
    },
    {
      role: 'Narrative & content',
      test: /content creator|brand guardian|visual storyteller/i,
      why: 'Owns the message, proof and content system.',
    },
    {
      role: 'Channel execution',
      test: /twitter|instagram|reddit|linkedin|tiktok|social|seo|email|newsletter/i,
      why: 'Adapts the message to the channel instead of cross-posting it.',
    },
    {
      role: 'Measurement & attribution',
      test: /analytics reporter|experiment tracker/i,
      why: 'Defines what success means before spend or volume increases.',
    },
    {
      role: 'Coordination',
      test: /project manager|studio producer|project shepherd/i,
      division: 'project-management',
      why: 'Sequences the launch and keeps owners accountable.',
    },
  ],
  audit: [
    {
      role: 'Threat model',
      test: /security architect/i,
      division: 'security',
      why: 'Maps assets, trust boundaries and the highest-exploitability paths.',
    },
    {
      role: 'Application review',
      test: /application security|code reviewer|privacy engineer/i,
      division: 'security',
      why: 'Reviews the real surface: auth, input handling, tenancy and secrets.',
    },
    {
      role: 'Adversarial testing',
      test: /penetration|api tester|test automation/i,
      why: 'Proves exploitability instead of assuming it.',
    },
    {
      role: 'Compliance evidence',
      test: /compliance auditor|evidence collector/i,
      why: 'Separates technical controls from organisational claims and demands evidence.',
    },
    {
      role: 'Remediation owner',
      test: /incident response|sre|backend architect/i,
      division: 'engineering',
      why: 'Owns the fix and the verification that it holds.',
    },
  ],
  research: [
    {
      role: 'Market evidence',
      test: /trend researcher|market|research/i,
      division: 'research',
      why: 'Establishes what is observed versus assumed about the market.',
    },
    {
      role: 'User evidence',
      test: /ux researcher|persona walkthrough/i,
      division: 'design',
      why: 'Tests the problem against real user jobs and friction.',
    },
    {
      role: 'Synthesis',
      test: /feedback synthesizer|technical writer|research/i,
      why: 'Resolves contradictions and produces one traceable conclusion.',
    },
    {
      role: 'Product implication',
      test: /product manager|sprint prioritizer/i,
      division: 'product',
      why: 'Turns evidence into a decision the team can act on.',
    },
    {
      role: 'Challenge',
      test: /reality checker|evidence collector/i,
      division: 'testing',
      why: 'Attacks the conclusion before the market does.',
    },
  ],
  general: [
    {
      role: 'Problem framing',
      test: /product manager|sprint prioritizer|project shepherd/i,
      why: 'Defines the outcome and the boundaries before work spreads.',
    },
    {
      role: 'Domain specialist',
      test: /./,
      why: 'Brings the deepest expertise for the stated domain.',
    },
    {
      role: 'Implementation',
      test: /developer|engineer|architect|designer|specialist/i,
      why: 'Produces the concrete artifact rather than advice.',
    },
    {
      role: 'Verification',
      test: /reality checker|evidence collector|test|auditor/i,
      division: 'testing',
      why: 'Checks the claims against evidence before sign-off.',
    },
  ],
};

const GATE_NAME = 'Reality Checker';

function roleTokens(agent) {
  return new Set(
    agent.name
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((token) => token.length > 2 && !['the', 'and', 'developer', 'engineer'].includes(token))
  );
}

function duplicateRole(team, agent) {
  const candidate = roleTokens(agent);
  return team.some((entry) => {
    const existing = roleTokens(entry.agent);
    return [...candidate].filter((token) => existing.has(token)).length >= 2;
  });
}

function divisionLabel(agent) {
  return agent.divisionLabel || agent.division;
}

function fallbackRole(agent) {
  return `${divisionLabel(agent)} · ${ROLE_BY_DIVISION[agent.division] || 'Specialist'}`;
}

function seatsFor(profile) {
  return SEATS[profile?.label] || SEATS.general;
}

function bestForSeat(source, seat, used) {
  const matches = (entry) =>
    !used.has(entry.agent.slug) &&
    seat.test.test(entry.agent.name) &&
    (!seat.division || entry.agent.division === seat.division);
  const exact = source.find(matches);
  if (exact) return exact;
  // No name match: fall back to the highest-ranked agent in the seat's division.
  if (seat.division) {
    return source.find((entry) => !used.has(entry.agent.slug) && entry.agent.division === seat.division) || null;
  }
  return null;
}

/** Deterministic composition: fill real seats, then deepen with the best remaining. */
export function heuristicTeam({ ranked = [], profile = {}, size = 5, mission = '' }) {
  const pool = ranked.filter((entry) => entry.score > 0.5);
  const source = pool.length >= size ? pool : ranked;
  const team = [];
  const used = new Set();

  const add = (agent, role, why) => {
    if (!agent || team.length >= size || used.has(agent.slug)) return false;
    if (duplicateRole(team, agent)) return false;
    used.add(agent.slug);
    team.push({ agent, role, why });
    return true;
  };

  for (const seat of seatsFor(profile)) {
    if (team.length >= size) break;
    const candidate = bestForSeat(source, seat, used);
    if (candidate) add(candidate.agent, seat.role, seat.why);
  }

  for (const entry of source) {
    if (team.length >= size) break;
    add(entry.agent, fallbackRole(entry.agent), `Highest remaining fit for “${String(mission).slice(0, 60)}…”.`);
  }

  return {
    team: team.slice(0, size),
    rationale: `Composed ${team.length} seats over ${ranked.length} scored agents: ${team
      .map((entry) => entry.role)
      .join(', ')}. Each seat exists because the mission needs that job done, not because the agent scored well.`,
    source: 'scored',
  };
}

function ensureCoverage(team, ranked, profile, size, mission) {
  const required =
    profile.label === 'build'
      ? ['engineering', 'design', 'testing']
      : profile.label === 'audit'
        ? ['security', 'testing']
        : profile.label === 'growth'
          ? ['marketing']
          : profile.label === 'research'
            ? ['research']
            : [];
  const next = [...team];
  for (const division of required) {
    if (next.some((entry) => entry.agent.division === division) || next.length >= size) continue;
    const candidate = ranked.find(
      (entry) => entry.agent.division === division && !next.some((pick) => pick.agent.slug === entry.agent.slug)
    )?.agent;
    if (candidate) {
      next.push({
        agent: candidate,
        role: `${divisionLabel(candidate)} · ${ROLE_BY_DIVISION[division]}`,
        why: `Added to guarantee ${division} coverage on a ${profile.label} mission.`,
      });
    }
  }
  if (next.length < Math.min(3, size)) {
    const seeded = heuristicTeam({ ranked, profile, size, mission });
    for (const entry of seeded.team) {
      if (next.length >= size) break;
      if (!next.some((pick) => pick.agent.slug === entry.agent.slug)) next.push(entry);
    }
  }
  return next.slice(0, size);
}

function normalise(rawTeam, ranked, profile, size, mission) {
  const bySlug = new Map(ranked.map((entry) => [entry.agent.slug, entry.agent]));
  const team = [];
  for (const item of rawTeam) {
    const agent =
      bySlug.get(String(item.agent || '').toLowerCase()) ||
      findAgent(item.agent) ||
      findAgent(item.name);
    if (!agent || agent.name.toLowerCase().includes(GATE_NAME.toLowerCase())) continue;
    if (team.some((entry) => entry.agent.slug === agent.slug)) continue;
    team.push({
      agent,
      role: String(item.role || fallbackRole(agent)).slice(0, 80),
      why: String(item.why || 'Selected for this brief.').slice(0, 220),
    });
    if (team.length >= size) break;
  }
  return ensureCoverage(team, ranked, profile, size, mission);
}

export function teamPublic(team) {
  return team.map((entry) => ({
    ...agentSummary(entry.agent),
    role: entry.role,
    why: entry.why,
  }));
}

export async function selectTeam({ mission, settings, ranked = [], profile = {}, size = 5 }) {
  const fallback = heuristicTeam({ ranked, profile, size, mission });
  if (!liveCapable(settings) || settings.mode === 'simulation' || settings.planner?.autoTeam === false) {
    return fallback;
  }

  const shortlist = ranked.slice(0, 28).map(({ agent }) => ({
    slug: agent.slug,
    name: agent.name,
    division: agent.divisionLabel,
    description: (agent.description || '').slice(0, 200),
  }));

  try {
    const route = resolveRoute(settings, 'fast');
    const result = await streamChat({
      settings,
      route,
      tier: 'fast',
      system: [
        'You are the Agency OS Team Architect. Compose the smallest team that can finish the mission brief.',
        `Pick 3–${size} agents, each covering a distinct seat: ${seatsFor(profile)
          .map((seat) => seat.role)
          .join(', ')}.`,
        'No two agents with the same role. For build missions include implementation, design and verification owners.',
        'Choose ONLY from the shortlist. Never invent an agent or a slug.',
        'Return ONLY valid JSON: {"rationale":"one paragraph","team":[{"agent":"slug","role":"short role","why":"why this agent, tied to a deliverable"}]}',
      ].join('\n'),
      user: `MISSION BRIEF:\n${String(mission).slice(0, 4000)}\n\nSHORTLIST:\n${shortlist
        .map((agent) => `- ${agent.slug} · ${agent.name} · ${agent.division} — ${agent.description}`)
        .join('\n')}\n\nCompose the team now.`,
      maxTokens: 900,
      temperature: 0.25,
      signal: AbortSignal.timeout(40000),
    });
    const text = result.text || '';
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start === -1 || end === -1) throw new Error('Team Architect did not return JSON');
    const parsed = JSON.parse(text.slice(start, end + 1));
    const team = normalise(Array.isArray(parsed.team) ? parsed.team : [], ranked, profile, size, mission);
    if (team.length < 2) throw new Error('Team Architect returned too few agents');
    return {
      team,
      rationale: String(parsed.rationale || 'Composed by the Team Architect model.').slice(0, 900),
      source: 'ai',
    };
  } catch (error) {
    return {
      ...fallback,
      rationale: `${fallback.rationale} (Team Architect model unavailable: ${error.message})`,
    };
  }
}
