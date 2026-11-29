// Project memory. An agency that forgets every run is a text generator. Each
// completed run appends durable decisions, constraints and open questions to
// docs/agency/MEMORY.md, and the next run reads them back before planning.

import fs from 'node:fs';
import path from 'node:path';

const MEMORY_RELATIVE = path.join('docs', 'agency', 'MEMORY.md');
const MAX_BYTES = 120 * 1024;

function memoryPath(projectPath) {
  return path.join(projectPath, MEMORY_RELATIVE);
}

export function readProjectMemory(projectPath) {
  if (!projectPath) return { text: '', entries: 0, path: null };
  const file = memoryPath(projectPath);
  try {
    if (!fs.existsSync(file)) return { text: '', entries: 0, path: file };
    const raw = fs.readFileSync(file, 'utf8');
    const sections = raw.split(/\n(?=## Run · )/).filter((part) => part.trim());
    return { text: raw.slice(-14000), entries: Math.max(0, sections.length), path: file };
  } catch {
    return { text: '', entries: 0, path: file };
  }
}

function bullets(items, limit = 6) {
  return items
    .filter(Boolean)
    .slice(0, limit)
    .map((item) => `- ${String(item).replace(/\s+/g, ' ').trim().slice(0, 240)}`)
    .join('\n');
}

/** Pull the decisions an artifact actually committed to. */
function decisionsFrom(run) {
  const decisions = [];
  for (const artifact of run.artifacts || []) {
    const body = String(artifact.content || '');
    const section = /##\s*(?:Decision|Recommendation|Recommendation summary|The decision)\s*\n([\s\S]{20,600}?)(?:\n##|\n$)/i.exec(body);
    if (section) {
      decisions.push(`${artifact.agentName}: ${section[1].replace(/[#>*\n]+/g, ' ').trim().slice(0, 220)}`);
      continue;
    }
    const bold = /^\*\*(?:Decision|Recommendation)\*\*:?\s*(.+)$/im.exec(body);
    if (bold) decisions.push(`${artifact.agentName}: ${bold[1].trim().slice(0, 220)}`);
  }
  return decisions.slice(0, 5);
}

export function recordRunMemory({ projectPath, run, mission, critiqueSummary }) {
  if (!projectPath) return null;
  const file = memoryPath(projectPath);
  const decisions = decisionsFrom(run);
  const gateArtifact = [...(run.artifacts || [])].reverse().find((artifact) => artifact.gate);
  const files = (run.files || []).map((item) => item.path).slice(0, 12);
  const open = (run.blockers || []).slice(0, 5);
  const score = run.stats?.avgScore;

  const section = [
    `## Run · ${new Date(run.finishedAt || Date.now()).toISOString().slice(0, 10)} · ${run.title}`,
    '',
    `- Mission: ${String(run.mission || mission?.text || '').replace(/\s+/g, ' ').slice(0, 300)}`,
    `- Outcome: ${run.status}${gateArtifact?.verdict ? ` · gate ${gateArtifact.verdict}` : ''}${
      Number.isFinite(score) ? ` · average quality ${score}/100` : ''
    }`,
    mission?.constraints?.length ? `- Standing constraints:\n${bullets(mission.constraints, 4).replace(/^- /gm, '  - ')}` : '',
    decisions.length ? `- Decisions:\n${bullets(decisions, 4).replace(/^- /gm, '  - ')}` : '',
    files.length ? `- Files produced: ${files.join(', ')}` : '',
    open.length ? `- Open blockers:\n${bullets(open, 4).replace(/^- /gm, '  - ')}` : '',
    critiqueSummary ? `- Reviewer note: ${critiqueSummary}` : '',
    '',
  ]
    .filter(Boolean)
    .join('\n');

  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const header = fs.existsSync(file) ? '' : '# Agency memory\n\nDurable decisions and constraints from previous missions in this project. Every new run reads this before planning.\n\n';
    let existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    // Keep the newest runs; trim the oldest sections when the file gets large.
    if (Buffer.byteLength(existing) > MAX_BYTES) {
      const parts = existing.split(/\n(?=## Run · )/);
      const head = parts.shift() || '';
      const kept = [];
      let size = Buffer.byteLength(head);
      for (const part of parts.slice().reverse()) {
        size += Buffer.byteLength(part);
        if (size > MAX_BYTES * 0.7) break;
        kept.unshift(part);
      }
      existing = head + kept.join('\n');
    }
    fs.writeFileSync(file, `${existing.replace(/\s*$/, '')}\n\n${existing ? '' : header}${section}`, 'utf8');
    return { path: file, bytes: Buffer.byteLength(section) };
  } catch {
    return null;
  }
}
