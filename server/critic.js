// Self-critique and self-repair. A specialist is not finished when it stops
// typing; it is finished when its own work survives a skeptical review. The
// heuristic critic runs in every mode; the model critic runs when a provider is
// live. Either way the revision pass gets concrete defects, not "make it better".

import { verifyDeliverable, renderReport } from './verify.js';
import { liveCapable, resolveRoute, streamChat } from './ai.js';
import { unsupportedNumbers, coverage } from './mission.js';

function severityFor(status) {
  return status === 'fail' ? 'blocking' : 'minor';
}

/** Deterministic review: the same standard a senior reviewer would apply. */
export function heuristicCritique({ step, content, mission, report = null }) {
  const body = String(content || '');
  const verification = report || verifyDeliverable({ step, content: body, mission });
  const issues = [];

  for (const check of verification.checks) {
    if (check.status === 'pass') continue;
    issues.push({
      severity: severityFor(check.status),
      area: check.id,
      issue: `${check.label}${check.detail ? ` — ${check.detail}` : ''}`,
      fix:
        check.id === 'placeholders'
          ? 'Replace every placeholder with the real content or remove the section.'
          : check.id === 'grounding'
            ? 'Explicitly address the missing requirements, or state why each is out of scope.'
            : check.id === 'numbers'
              ? 'Remove invented metrics or relabel them as estimates with a source.'
              : check.id === 'files'
                ? 'Fix the reported file error and re-emit the complete file.'
                : 'Correct the gap before handing off.',
    });
  }

  if (!step?.gate) {
    const stray = unsupportedNumbers(mission, body);
    if (stray.length > 2 && !issues.some((issue) => issue.area === 'numbers')) {
      issues.push({
        severity: 'blocking',
        area: 'evidence',
        issue: `Unattributed figures: ${stray.join(', ')}`,
        fix: 'Tie each figure to the brief or label it explicitly as an assumption.',
      });
    }
    if (!/decision|recommend|we (will|should)|the plan is|verdict/i.test(body)) {
      issues.push({
        severity: 'major',
        area: 'decision',
        issue: 'The deliverable describes options but never commits to one.',
        fix: 'Add a short "Decision" section naming the chosen path and the reason.',
      });
    }
    if (!/(owner|responsible|assigned to|who)/i.test(body)) {
      issues.push({
        severity: 'minor',
        area: 'ownership',
        issue: 'No owner is named for the follow-up work.',
        fix: 'Assign each open action to a role or specialist.',
      });
    }
    const cover = coverage(mission, body);
    if (cover.total && cover.ratio < 0.5) {
      issues.push({
        severity: 'major',
        area: 'coverage',
        issue: `Only ${cover.covered}/${cover.total} brief requirements are referenced.`,
        fix: `Cover ${cover.missing.slice(0, 5).map((req) => req.id).join(', ')} explicitly or scope them out in writing.`,
      });
    }
  }

  const blocking = issues.some((issue) => issue.severity === 'blocking');
  const score = Math.max(
    0,
    Math.min(100, verification.score - issues.filter((issue) => issue.severity === 'major').length * 5)
  );
  return {
    score,
    issues,
    blocking,
    strengths: verification.checks.filter((check) => check.status === 'pass').map((check) => check.label).slice(0, 6),
    source: 'heuristic',
  };
}

function extractJson(text) {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('Critic did not return JSON');
  return JSON.parse(candidate.slice(start, end + 1));
}

/** A second model, primed to reject, reviews the deliverable. */
export async function liveCritique({ settings, route, step, mission, content, report, signal }) {
  if (!liveCapable(settings) || settings.mode === 'simulation') return null;
  const brief = [
    `MISSION: ${mission?.text || ''}`.slice(0, 3000),
    '',
    `REQUIREMENTS:\n${(mission?.requirements || []).map((req) => `${req.id}. ${req.text}`).join('\n').slice(0, 2000)}`,
    '',
    `ASSIGNMENT TO ${step?.agentName}: ${step?.title}\n${step?.task || ''}`.slice(0, 1600),
  ].join('\n');
  try {
    const result = await streamChat({
      settings,
      route,
      tier: 'fast',
      system: [
        'You are the Agency OS reviewer. You are skeptical by default.',
        'Review the deliverable against the mission, the requirements and the assignment.',
        'Only report defects that would change a decision or block a handoff. Do not rewrite the work.',
        'Check for: unsupported claims, invented numbers, missing requirements, internal contradictions, placeholder text, and missing evidence.',
        'Return ONLY JSON: {"score":0-100,"issues":[{"severity":"blocking|major|minor","area":"short","issue":"what is wrong","fix":"specific correction"}]}',
        'Return at most 5 issues, most severe first. Empty issues is allowed only if the work is genuinely ready.',
      ].join('\n'),
      user: `${brief}\n\nVERIFICATION REPORT:\n${renderReport(report)}\n\nDELIVERABLE:\n${String(content).slice(0, 12000)}\n\nReview it now.`,
      maxTokens: 900,
      temperature: 0.2,
      signal: signal || AbortSignal.timeout(60000),
    });
    const parsed = extractJson(result.text);
    const issues = (Array.isArray(parsed.issues) ? parsed.issues : [])
      .slice(0, 5)
      .map((issue) => ({
        severity: ['blocking', 'major', 'minor'].includes(issue.severity) ? issue.severity : 'major',
        area: String(issue.area || 'review').slice(0, 40),
        issue: String(issue.issue || 'Unspecified defect').slice(0, 300),
        fix: String(issue.fix || 'Correct the finding.').slice(0, 300),
      }));
    return {
      score: Number.isFinite(Number(parsed.score)) ? Math.max(0, Math.min(100, Number(parsed.score))) : 60,
      issues,
      blocking: issues.some((issue) => issue.severity === 'blocking'),
      strengths: [],
      source: 'model',
    };
  } catch {
    return null;
  }
}

/**
 * Revision pass: the same specialist rewrites its deliverable against the
 * concrete defect list. Returns the revised text, or null when it failed.
 */
export async function reviseDeliverable({ settings, route, step, mission, content, critique, signal, maxTokens }) {
  if (!liveCapable(settings) || settings.mode === 'simulation') return null;
  const defects = critique.issues.length
    ? critique.issues.map((issue, index) => `${index + 1}. [${issue.severity}] ${issue.issue}\n   Fix: ${issue.fix}`).join('\n')
    : 'No blocking defects were found. Tighten the weakest section and remove any remaining vagueness.';

  try {
    const result = await streamChat({
      settings,
      route,
      tier: step.gate ? 'reviewer' : 'specialist',
      system: [
        'You are revising your own deliverable after review. Output the COMPLETE revised deliverable, not a diff or commentary.',
        'Fix every listed defect. Keep everything that was already correct.',
        'Do not invent evidence, metrics or test results. Label assumptions.',
        'Use the same Markdown structure. If you emitted files before, re-emit every corrected file in full.',
        step.gate ? 'End with GATE: GO or GATE: NO-GO.' : 'End with a handoff note for the next specialist.',
      ].join('\n'),
      user: [
        `MISSION:\n${String(mission?.text || '').slice(0, 3000)}`,
        `ASSIGNMENT:\n**${step.title}**\n${step.task || ''}`.slice(0, 2000),
        `REVIEW DEFECTS TO RESOLVE:\n${defects}`,
        `CURRENT DELIVERABLE:\n${String(content).slice(0, 14000)}`,
        'Rewrite it now. Output only the deliverable.',
      ].join('\n\n'),
      maxTokens: maxTokens || 3200,
      temperature: 0.35,
      signal: AbortSignal.timeout(120000),
    });
    const text = (result.text || '').trim();
    return text.length > 200 ? text : null;
  } catch {
    return null;
  }
}
