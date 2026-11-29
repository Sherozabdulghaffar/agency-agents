// Context gathering. Before a live specialist starts writing, it may inspect the
// real project: list files, read the ones that matter, and search for symbols.
// This is the difference between "describes a file" and "edits the file it read".

import fs from 'node:fs';
import path from 'node:path';
import { listProjectFiles, readProjectFile } from './tools.js';
import { liveCapable, resolveRoute, streamChat } from './ai.js';

const MAX_FILES = 4;
const PER_FILE_CHARS = 6000;
const TOTAL_CHARS = 18000;
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|woff2?|ttf|otf|pdf|zip|mp4|mp3|exe|dll)$/i;

function extractJson(text) {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('No JSON');
  return JSON.parse(candidate.slice(start, end + 1));
}

function searchProject(root, query) {
  const needle = String(query || '').toLowerCase().trim();
  if (needle.length < 2) return [];
  const hits = [];
  for (const entry of listProjectFiles(root, { max: 400 })) {
    if (entry.type !== 'file' || BINARY_EXT.test(entry.path) || entry.size > 300 * 1024) continue;
    try {
      const text = fs.readFileSync(path.join(root, entry.path), 'utf8');
      const lines = text.split(/\r?\n/);
      for (let index = 0; index < lines.length; index += 1) {
        if (lines[index].toLowerCase().includes(needle)) {
          hits.push(`${entry.path}:${index + 1}: ${lines[index].trim().slice(0, 160)}`);
          if (hits.length >= 16) return hits;
        }
      }
    } catch {
      /* skip unreadable */
    }
  }
  return hits;
}

/**
 * Ask the model what it needs to see, then actually read it from disk.
 * Returns { files, notes, activity } — empty when unavailable.
 */
export async function gatherContext({ settings, route, projectPath, step, mission, signal }) {
  if (!projectPath || !liveCapable(settings) || settings.mode === 'simulation') {
    return { files: [], notes: '', activity: [] };
  }
  const listing = listProjectFiles(projectPath, { max: 160 })
    .filter((entry) => entry.type === 'file')
    .map((entry) => `${entry.path} (${entry.size}b)`);
  if (!listing.length) return { files: [], notes: '', activity: [{ kind: 'note', text: 'Workspace is empty — creating the first files.' }] };

  try {
    const result = await streamChat({
      settings,
      route,
      tier: 'fast',
      system: [
        'You are deciding what context a specialist needs from a real project folder before writing.',
        'Return ONLY JSON: {"read":["relative/path"],"search":"symbol or phrase or empty","why":"one sentence"}',
        `Pick at most ${MAX_FILES} files. Prefer files you will modify or that define the contract.`,
        'Only use paths from the listing. Never invent a path. If nothing is needed, return empty arrays.',
      ].join('\n'),
      user: [
        `PROJECT FILES:\n${listing.slice(0, 120).join('\n')}`,
        `MISSION: ${String(mission?.text || '').slice(0, 1200)}`,
        `ASSIGNMENT: ${step.title}\n${String(step.task || '').slice(0, 900)}`,
      ].join('\n\n'),
      maxTokens: 300,
      temperature: 0.1,
      signal: signal || AbortSignal.timeout(25000),
    });
    const parsed = extractJson(result.text);
    const activity = [];
    const files = [];
    let budget = TOTAL_CHARS;
    const wanted = Array.isArray(parsed.read) ? parsed.read.slice(0, MAX_FILES) : [];
    for (const relative of wanted) {
      if (budget <= 0) break;
      const clean = String(relative || '').replace(/^[.\/\\]+/, '');
      if (!clean || !listing.some((line) => line.startsWith(`${clean} (`))) continue;
      try {
        const file = readProjectFile(projectPath, clean);
        const excerpt = file.content.slice(0, Math.min(PER_FILE_CHARS, budget));
        budget -= excerpt.length;
        files.push({ path: clean, content: excerpt, truncated: file.content.length > excerpt.length || file.truncated });
        activity.push({ kind: 'read', text: `Read ${clean}${excerpt.length < file.content.length ? ' (excerpt)' : ''}` });
      } catch {
        /* ignore */
      }
    }
    let matches = [];
    if (parsed.search && budget > 1000) {
      matches = searchProject(projectPath, parsed.search);
      if (matches.length) activity.push({ kind: 'search', text: `Searched “${parsed.search}” — ${matches.length} match(es)` });
    }
    const notes = [
      parsed.why ? `Context strategy: ${String(parsed.why).slice(0, 200)}` : '',
      matches.length ? `Search matches:\n${matches.join('\n')}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    return { files, notes, activity };
  } catch {
    return { files: [], notes: '', activity: [] };
  }
}

export function renderContext({ files = [], notes = '' }) {
  if (!files.length && !notes) return '';
  const parts = ['# FILES READ FROM THE PROJECT (source of truth)'];
  for (const file of files) {
    parts.push(`## ${file.path}\n\`\`\`\n${file.content}\n\`\`\`${file.truncated ? '\n(excerpt)' : ''}`);
  }
  if (notes) parts.push(`# CONTEXT NOTES\n${notes}`);
  parts.push(
    'Work with these files: preserve existing behavior and conventions unless the assignment requires a change. Emit complete replacement files.'
  );
  return parts.join('\n\n');
}
