import { findAgent, agentSummary } from './catalog.js';

// Each preset is a real multi-agent playbook drawn from the agency's own
// scenarios. Steps list agent names, a concrete assignment, and `deps` keys.
const PRESET_DEFS = [
  {
    id: 'startup-mvp',
    name: 'Startup MVP Sprint',
    icon: '🚀',
    division: 'Engineering × Product',
    tagline: 'Go from idea to a shippable MVP with research, architecture, build and a reality gate.',
    defaultMission:
      'Build an MVP for RetroBoard, a real-time team retrospective tool for remote teams (5–20 people). Four weeks to launch, solo developer, React + Node.js, deploy to Vercel + Railway. Core scope: auth, retro boards, cards, voting, action items.',
    steps: [
      {
        key: 'scope',
        agent: 'Sprint Prioritizer',
        title: 'Sprint plan & scope',
        task:
          'Turn the mission into a realistic 4-week sprint plan. Define weekly deliverables, explicit non-goals, acceptance criteria per sprint, and the single riskiest assumption to test first. Quote the mission requirements exactly; do not add luxury scope that was not requested.',
        deps: [],
      },
      {
        key: 'research',
        agent: 'UX Researcher',
        title: 'User & competitive research',
        task:
          'Run a fast competitive and user-research pass for this product. Identify table-stakes features, where competitors fall short, the primary persona, and one defensible differentiator. Produce a one-page research brief with evidence quality labelled.',
        deps: [],
      },
      {
        key: 'architecture',
        agent: 'Backend Architect',
        title: 'API & data architecture',
        task:
          'Using the sprint plan and research brief, design the system for the MVP. Deliver: SQL schema, REST endpoint list, realtime event contract, auth strategy, and the top three scalability risks with mitigations. Keep the design buildable by one developer in the stated timeline.',
        deps: ['scope', 'research'],
      },
      {
        key: 'frontend',
        agent: 'Frontend Developer',
        title: 'Frontend implementation plan',
        task:
          'Build the implementation plan for the core product experience against the API contract. Specify pages, components, state management, realtime behavior, loading/empty/error states, and accessibility requirements. Include the first vertical slice that proves the core loop end to end.',
        deps: ['architecture'],
      },
      {
        key: 'prototype',
        agent: 'Rapid Prototyper',
        title: 'Rapid functional prototype brief',
        task:
          'Define the fastest path to a working, demoable prototype using the architecture. Break the build into 48-hour increments, name what to fake versus implement, and specify the exact demo script that proves the product works.',
        deps: ['architecture'],
      },
      {
        key: 'launch',
        agent: 'Growth Hacker',
        title: 'Launch & acquisition plan',
        task:
          'Create a zero-budget launch plan for this product. Cover landing-page message, launch channels and sequence, the first 100 users, activation loop, and the week-one metrics that determine whether to iterate or reposition.',
        deps: ['scope', 'research'],
      },
      {
        key: 'gate',
        agent: 'Reality Checker',
        title: 'MVP readiness gate',
        task:
          'Audit the full plan for production-readiness and internal consistency. Cross-check every claim against the upstream artifacts. Default to NEEDS WORK. List blocking gaps, contradictions, unrealistic timelines and missing evidence. End with GATE: GO only if the plan is coherent, scoped and evidence-backed.',
        deps: ['frontend', 'prototype', 'launch', 'architecture'],
        gate: true,
      },
    ],
  },
  {
    id: 'marketing-campaign',
    name: 'Multi-Channel Campaign',
    icon: '📣',
    division: 'Marketing × Brand',
    tagline: 'One coordinated campaign across research, content, social channels, analytics and a brand gate.',
    defaultMission:
      'Launch a coordinated marketing campaign for a productivity app targeting remote engineering managers. Budget: $0 organic. Channels: X/Twitter, Instagram, Reddit and an owned newsletter. Goal: 2,000 qualified site visits and 300 signups in 30 days.',
    steps: [
      {
        key: 'trend',
        agent: 'Trend Researcher',
        title: 'Audience & trend intelligence',
        task:
          'Research the target audience and current conversation. Identify the three strongest cultural or professional tensions to hook into, the channels where this audience is actually active, and two competitor campaigns to learn from. Label each insight by evidence strength.',
        deps: [],
      },
      {
        key: 'content',
        agent: 'Content Creator',
        title: 'Campaign narrative & content system',
        task:
          'Using the research, write the campaign narrative: core promise, proof, three content pillars, a four-week editorial calendar, and hero copy for the landing page. Every piece must map to a channel and a funnel stage.',
        deps: ['trend'],
      },
      {
        key: 'twitter',
        agent: 'Twitter Engager',
        title: 'X/Twitter engagement plan',
        task:
          'Design the X/Twitter motion for this campaign: account positioning, 15 ready-to-post posts across formats, reply strategy, a founder-led thread, and daily engagement rituals. Include hooks, not generic advice.',
        deps: ['content'],
      },
      {
        key: 'instagram',
        agent: 'Instagram Curator',
        title: 'Instagram visual system',
        task:
          'Design the Instagram component: grid/aesthetic direction, 8 carousel concepts, reel hooks, caption framework, and a posting cadence that fits the campaign calendar. Specify visual continuity without requiring a photographer.',
        deps: ['content'],
      },
      {
        key: 'reddit',
        agent: 'Reddit Community Builder',
        title: 'Reddit community plan',
        task:
          'Identify the 5 most relevant subreddits, their rules and culture. Write a 30-day value-first participation plan with discussion prompts and 3 posts that would be welcomed rather than removed. No growth-hack spam.',
        deps: ['content'],
      },
      {
        key: 'analytics',
        agent: 'Analytics Reporter',
        title: 'Measurement & attribution plan',
        task:
          'Define the campaign measurement model: UTM taxonomy, landing-page conversion events, a simple attribution approach, weekly dashboard metrics, and alert thresholds. Connect every channel tactic to a measurable outcome.',
        deps: ['twitter', 'instagram', 'reddit'],
      },
      {
        key: 'gate',
        agent: 'Brand Guardian',
        title: 'Brand coherence gate',
        task:
          'Review all campaign assets for brand coherence, audience fit and reputational risk. Flag off-brand language, borrowed-interest clichés, channel-native violations and claims that cannot be substantiated. End with GATE: GO or GATE: NO-GO plus specific fixes.',
        deps: ['content', 'twitter', 'instagram', 'reddit', 'analytics'],
        gate: true,
      },
    ],
  },
  {
    id: 'enterprise-feature',
    name: 'Enterprise Feature Delivery',
    icon: '🏢',
    division: 'Product × Engineering × QA',
    tagline: 'Spec-to-ship delivery with scoping, architecture, design, implementation, experimentation and certification.',
    defaultMission:
      'Ship an enterprise SSO and role-based access-control feature for a B2B SaaS platform. Requirements: SAML + OIDC, SCIM provisioning, admin role management, audit logs, and a zero-downtime migration for 400 existing customers. Target: one quarter.',
    steps: [
      {
        key: 'scope',
        agent: 'Senior Project Manager',
        title: 'Scope, tasks & delivery plan',
        task:
          'Convert the mission into a realistic delivery plan: work breakdown, sequencing, owners, dependencies, acceptance criteria, and explicit non-goals. Quote requirements exactly and flag anything that is a hidden multi-quarter project.',
        deps: [],
      },
      {
        key: 'architecture',
        agent: 'Software Architect',
        title: 'Architecture & migration strategy',
        task:
          'Design the technical approach: identity model, auth flows, data schema changes, tenancy and role boundaries, audit pipeline, and a zero-downtime migration plan. Include trade-offs, failure modes and the decisions that need sign-off before code starts.',
        deps: ['scope'],
      },
      {
        key: 'design',
        agent: 'UI Designer',
        title: 'Admin experience design',
        task:
          'Design the admin experience for SSO configuration, role management and audit review. Specify information architecture, screen states, permission-specific views, error recovery, and accessibility requirements. Keep the first-run setup under 10 minutes.',
        deps: ['scope'],
      },
      {
        key: 'build',
        agent: 'Senior Developer',
        title: 'Implementation blueprint',
        task:
          'Produce the implementation blueprint against the architecture and design: module boundaries, API additions, migration jobs, feature flags, test strategy, and a staged rollout plan. Identify the riskiest code path and how to prove it works before enabling customers.',
        deps: ['architecture', 'design'],
      },
      {
        key: 'experiment',
        agent: 'Experiment Tracker',
        title: 'Rollout experiment plan',
        task:
          'Design the staged rollout experiment: cohorts, feature flags, leading indicators, guardrail metrics, sample-size logic, and the decision rule for expanding from 5% to 100%. Include rollback criteria.',
        deps: ['scope'],
      },
      {
        key: 'evidence',
        agent: 'Evidence Collector',
        title: 'Acceptance evidence pack',
        task:
          'Define and assemble the acceptance evidence for this feature: critical journeys, permission matrix checks, migration verification, audit-log correctness, and accessibility checks. State the exact pass/fail evidence required at each gate.',
        deps: ['build', 'design'],
      },
      {
        key: 'gate',
        agent: 'Reality Checker',
        title: 'Production readiness gate',
        task:
          'Certify or reject production readiness. Cross-check the scope, architecture, implementation blueprint, experiment plan and evidence pack. Default to NEEDS WORK. Require evidence for every claim and list concrete blockers. End with GATE: GO or GATE: NO-GO.',
        deps: ['build', 'experiment', 'evidence'],
        gate: true,
      },
    ],
  },
  {
    id: 'paid-media-takeover',
    name: 'Paid Media Takeover',
    icon: '💰',
    division: 'Paid Media × Analytics',
    tagline: 'Audit tracking, restructure the account, cut wasted spend and rebuild creative in 30 days.',
    defaultMission:
      'Take over a $120k/month Google Ads and Meta account for a mid-market B2B SaaS company. Conversion tracking is unreliable, spend is concentrated in two campaigns, and CPA has risen 40% in six months. Produce the first-30-days takeover plan.',
    steps: [
      {
        key: 'audit',
        agent: 'Paid Media Auditor',
        title: 'Account audit & opportunity map',
        task:
          'Run a structured account audit from the information available. Assess structure, budget concentration, bidding, match types, creative, landing pages, measurement and competitive position. Rank findings by expected impact and confidence.',
        deps: [],
      },
      {
        key: 'tracking',
        agent: 'Tracking & Measurement Specialist',
        title: 'Tracking integrity audit',
        task:
          'Audit the measurement stack: conversion definitions, deduplication, consent, server-side events, offline imports and attribution windows. State exactly what must be fixed before any optimisation decision is trustworthy, with a verification checklist.',
        deps: [],
      },
      {
        key: 'strategy',
        agent: 'PPC Campaign Strategist',
        title: 'Account restructure & budget plan',
        task:
          'Redesign the account architecture for the next 30 days. Cover campaign segmentation, budget allocation, bidding strategy, test calendar and scaling rules. Tie every structural choice to the audit and tracking findings.',
        deps: ['audit', 'tracking'],
      },
      {
        key: 'queries',
        agent: 'Search Query Analyst',
        title: 'Query & negative keyword plan',
        task:
          'Build the search-term triage system: intent segmentation, a negative-keyword architecture, n-gram analysis themes, and a weekly query-review ritual. Quantify the wasted-spend opportunity in ranges, with assumptions labelled.',
        deps: ['audit'],
      },
      {
        key: 'creative',
        agent: 'Ad Creative Strategist',
        title: 'Creative refresh system',
        task:
          'Design a 30-day creative testing program: messaging territories, RSA asset coverage, Meta concepts, hooks, and a fatigue-monitoring cadence. Map every concept to an audience and funnel stage.',
        deps: ['audit'],
      },
      {
        key: 'analytics',
        agent: 'Analytics Reporter',
        title: 'Takeover dashboard & cadence',
        task:
          'Define the reporting system for the takeover: daily anomaly checks, weekly performance review, monthly business review, metric definitions, and a dashboard layout. Include a forecast-recovery trajectory with explicit assumptions.',
        deps: ['strategy', 'queries', 'creative'],
      },
    ],
  },
  {
    id: 'full-agency-discovery',
    name: 'Full Agency Discovery',
    icon: '🌐',
    division: 'All Divisions',
    tagline: 'Deploy eight divisions in parallel on one opportunity, then synthesize and reality-check the blueprint.',
    defaultMission:
      'Evaluate the opportunity for an AI agent orchestration platform for mid-market companies. Determine whether to build, what the product should be, how to position it, how to launch it, and what the first 12 months of delivery should look like.',
    steps: [
      {
        key: 'trend',
        agent: 'Trend Researcher',
        title: 'Market validation',
        task:
          'Validate the market: demand signals, buyer segments, competitor landscape, pricing benchmarks, and the strongest reason this could fail. Produce a one-page market brief with confidence levels.',
        deps: [],
      },
      {
        key: 'ux',
        agent: 'UX Researcher',
        title: 'Users, jobs & journey',
        task:
          'Define the primary personas, their jobs-to-be-done, current workarounds, buying triggers, and the five moments of friction in the current workflow. Produce personas and a journey map with opportunity annotations.',
        deps: [],
      },
      {
        key: 'brand',
        agent: 'Brand Guardian',
        title: 'Positioning & brand strategy',
        task:
          'Develop positioning, naming direction, messaging hierarchy and brand personality for the opportunity. Ground every choice in the market and user context, and state what the brand must never sound like.',
        deps: [],
      },
      {
        key: 'architecture',
        agent: 'Backend Architect',
        title: 'Platform architecture',
        task:
          'Design the platform architecture: core services, data model, orchestration model, integration boundaries, security model, and build-versus-buy decisions. Include a phased architecture that avoids rebuilding at scale.',
        deps: [],
      },
      {
        key: 'growth',
        agent: 'Growth Hacker',
        title: 'Go-to-market & growth model',
        task:
          'Design the GTM motion: ICP, wedge, pricing, acquisition channels, activation loop, and the first 90-day experiments. Include a realistic path to the first 20 paying customers.',
        deps: [],
      },
      {
        key: 'support',
        agent: 'Support Responder',
        title: 'Support & success blueprint',
        task:
          'Design the support and customer-success operating model: tiers, onboarding, self-service, escalation, health scoring, and the knowledge base needed at launch. Keep it proportional to an early-stage company.',
        deps: [],
      },
      {
        key: 'xr',
        agent: 'XR Interface Architect',
        title: 'Spatial interface concept',
        task:
          'Specify a spatial-computing interface concept for the platform: spatial interaction model, information layering, comfort and accessibility constraints, and a credible first device target. Label it as an optional future surface, not MVP scope.',
        deps: [],
      },
      {
        key: 'shepherd',
        agent: 'Project Shepherd',
        title: 'Unified blueprint & execution plan',
        task:
          'Synthesize every upstream artifact into one coherent product blueprint. Resolve contradictions explicitly. Produce a 12-month phase plan, critical dependencies, staffing implications, top risks, and the decision the leadership team must make now.',
        deps: ['trend', 'ux', 'brand', 'architecture', 'growth', 'support', 'xr'],
      },
      {
        key: 'gate',
        agent: 'Reality Checker',
        title: 'Blueprint certification',
        task:
          'Cross-check the synthesized blueprint against every upstream artifact. Identify contradictions, unsupported claims, magical thinking and missing evidence. Default to NEEDS WORK. End with GATE: GO or GATE: NO-GO.',
        deps: ['shepherd'],
        gate: true,
      },
    ],
  },
  {
    id: 'smart-campus-digital-twin',
    name: 'Smart Campus Digital Twin',
    icon: '🛰️',
    division: 'GIS × Spatial',
    tagline: 'BIM, drone capture, GeoAI, 3D scenes and a web GIS dashboard, validated by a GIS QA gate.',
    defaultMission:
      'Build a digital twin for a 200-acre university campus. Combine Revit BIM models, drone reality capture, indoor floor plans and real-time IoT telemetry into a web-accessible 3D campus with a room finder and operations dashboard.',
    steps: [
      {
        key: 'consultant',
        agent: 'GIS Technical Consultant',
        title: 'Digital twin strategy',
        task:
          'Define the digital twin strategy: scope, data sources, platform choices, integration architecture, governance, phasing and success measures. Separate must-have operational value from demo-only spectacle.',
        deps: [],
      },
      {
        key: 'bim',
        agent: 'BIM/GIS Specialist',
        title: 'BIM-to-GIS conversion plan',
        task:
          'Plan the Revit/IFC to GIS conversion: level of detail, coordinate systems, indoor mapping model, facility-management attributes, and QA rules. Specify how building updates will be maintained after handover.',
        deps: ['consultant'],
      },
      {
        key: 'drone',
        agent: 'Drone/Reality Mapping',
        title: 'Reality capture plan',
        task:
          'Design the drone capture and processing plan: flight parameters, ground control, orthomosaic/DTM/DSM outputs, point-cloud classification, and acceptance tolerances. Include airspace and privacy compliance considerations.',
        deps: ['consultant'],
      },
      {
        key: 'web',
        agent: 'Web GIS Developer',
        title: 'Web GIS dashboard architecture',
        task:
          'Specify the web dashboard: MapLibre/ArcGIS stack, building and room layers, search and room-finder UX, IoT telemetry overlays, API contracts, performance budgets and offline/degraded behavior.',
        deps: ['bim', 'drone'],
      },
      {
        key: 'scene',
        agent: '3D & Scene Developer',
        title: '3D scene & flyover specification',
        task:
          'Design the 3D campus scene: terrain, 3D Tiles, building LODs, point-cloud integration, lighting, camera flights, interaction model and performance limits for browser delivery.',
        deps: ['bim', 'drone'],
      },
      {
        key: 'geoai',
        agent: 'GeoAI/ML Engineer',
        title: 'Automated feature extraction',
        task:
          'Define the GeoAI pipeline: building footprint extraction, tree canopy segmentation, change detection, model evaluation metrics and human-review thresholds. State expected accuracy ranges and how errors will be handled.',
        deps: ['drone'],
      },
      {
        key: 'gate',
        agent: 'GIS QA Engineer',
        title: 'Geospatial QA gate',
        task:
          'Validate the complete plan for geospatial correctness: CRS consistency, topology, metadata, accuracy assessment, lineage and publication readiness. Cross-check all upstream artifacts. End with GATE: GO or GATE: NO-GO and specific remediation items.',
        deps: ['web', 'scene', 'geoai'],
        gate: true,
      },
    ],
  },
  {
    id: 'security-hardening',
    name: 'Security Hardening Review',
    icon: '🛡️',
    division: 'Security × Compliance',
    tagline: 'Threat model, code-level review, secrets hygiene, adversarial testing and a compliance gate.',
    defaultMission:
      'Harden a customer-facing web application before enterprise launch. Stack: Next.js, Node API, PostgreSQL, Stripe billing, Auth0, AWS. Requirements: SOC 2 readiness, no hardcoded secrets, OWASP Top 10 coverage, and a documented incident response path.',
    steps: [
      {
        key: 'arch',
        agent: 'Security Architect',
        title: 'Threat model & trust boundaries',
        task:
          'Build the threat model: assets, actors, trust boundaries, data flows, STRIDE-style threats, and defense-in-depth controls. Prioritise by exploitability and business impact, and name the assumptions that need validation.',
        deps: [],
      },
      {
        key: 'appsec',
        agent: 'Application Security Engineer',
        title: 'Application security review',
        task:
          'Review the application surface: authentication, authorization, session handling, input validation, injection paths, SSRF, file upload, webhook verification and multi-tenant isolation. Provide concrete fixes with secure code patterns.',
        deps: ['arch'],
      },
      {
        key: 'secrets',
        agent: 'Secrets & Credential Hygiene Engineer',
        title: 'Secrets & credential audit',
        task:
          'Design the secrets audit and remediation plan: likely leak locations, scanning approach, vaulting, rotation, least-privilege credentials, CI exposure and leak-response runbook. Include a verification method for each control.',
        deps: ['arch'],
      },
      {
        key: 'pentest',
        agent: 'Penetration Tester',
        title: 'Adversarial test plan',
        task:
          'Produce an authorised penetration-test plan against the described attack surface: scope, rules of engagement, priority attack paths, test cases, evidence collection and reporting format. Do not invent results that were not observed.',
        deps: ['arch'],
      },
      {
        key: 'compliance',
        agent: 'Compliance Auditor',
        title: 'SOC 2 readiness map',
        task:
          'Map the mission to SOC 2 trust services criteria. Identify control gaps, evidence requirements, policy needs and a realistic readiness timeline. Distinguish technical controls from organisational ones and assign owners.',
        deps: ['arch'],
      },
      {
        key: 'gate',
        agent: 'Reality Checker',
        title: 'Launch security gate',
        task:
          'Cross-check every security claim for evidence and internal consistency. Reject unsupported assurances. Default to NEEDS WORK. List release-blocking findings, residual risk and required verification. End with GATE: GO or GATE: NO-GO.',
        deps: ['appsec', 'secrets', 'pentest', 'compliance'],
        gate: true,
      },
    ],
  },
];

export const PRESETS = PRESET_DEFS.map(({ steps, ...rest }) => ({
  ...rest,
  agentCount: steps.length,
}));

export function getPreset(id) {
  return PRESET_DEFS.find((preset) => preset.id === id) || null;
}

export function enrichPreset(preset) {
  return {
    ...preset,
    steps: preset.steps.map((step) => {
      const agent = findAgent(step.agent);
      return {
        key: step.key,
        agent: step.agent,
        title: step.title,
        task: step.task,
        deps: step.deps,
        gate: Boolean(step.gate),
        agentInfo: agentSummary(agent),
      };
    }),
  };
}

export function allPresets() {
  return PRESET_DEFS.map(enrichPreset);
}

/** Resolve preset steps to concrete agents, substituting the mission text. */
export function buildPresetSteps(preset, mission) {
  const resolved = [];
  const missing = [];
  for (const step of preset.steps) {
    const agent = findAgent(step.agent);
    if (!agent) {
      missing.push(step.agent);
      continue;
    }
    resolved.push({
      key: step.key,
      agent,
      title: step.title,
      task: step.task.replaceAll('{{mission}}', mission),
      deps: step.deps.filter((dep) => preset.steps.some((s) => s.key === dep)),
      gate: Boolean(step.gate),
    });
  }
  return { steps: resolved, missing };
}
