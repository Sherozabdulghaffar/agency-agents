// Real verification. Instead of taking an agent's word for it, every deliverable
// is checked for structure, grounding in the brief, unsupported numbers, and —
// when files were emitted — whether the code actually parses. These checks are
// what the quality gate reasons over and what the UI shows as evidence.

import vm from 'node:vm';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { coverage, unsupportedNumbers } from './mission.js';

const PLACEHOLDER_PATTERNS = [
  /\bTODO\b/,
  /\bTBD\b/,
  /\bFIXME\b/,
  /lorem ipsum/i,
  /add your (code|content) here/i,
  /\[insert[^\]]*\]/i,
  // "placeholder" is a legitimate HTML attribute; only flag placeholder *text*.
  /\bplaceholder text\b/i,
  /<[a-z]+>placeholder<\//i,
  /your-(api-key|token) here/i,
  /<!--\s*\.\.\.\s*-->/i,
];

const REQUIRED_SECTIONS = [
  { id: 'decision', label: 'States a decision or recommendation', test: /##[^\n]*\b(decision|recommendation|summary|executive summary|verdict|findings|design|specification|plan|strategy)\b/i },
  { id: 'risks', label: 'Names risks or trade-offs', test: /##\s*(risk|trade-?offs?|failure|assumption|open questions?)/i },
  { id: 'handoff', label: 'Ends with a usable handoff', test: /(handoff|hand-?off|next specialist|next step|downstream|owner)/i },
];

function cleanTagBalance(html) {
  const voids = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
  const stack = [];
  const issues = [];
  const tagPattern = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g;
  let match;
  while ((match = tagPattern.exec(html)) !== null) {
    const closing = match[1] === '/';
    const name = match[2].toLowerCase();
    if (voids.has(name) || match[3].trim().endsWith('/')) continue;
    if (name === 'script' || name === 'style') {
      // raw text elements: skip their bodies during balance checking
      const endIndex = html.toLowerCase().indexOf(`</${name}>`, tagPattern.lastIndex);
      if (endIndex === -1) issues.push(`<${name}> is never closed`);
      else tagPattern.lastIndex = endIndex + name.length + 3;
      continue;
    }
    if (closing) {
      const last = stack.pop();
      if (last !== name) issues.push(`</${name}> closes <${last || 'nothing'}>`);
    } else {
      stack.push(name);
    }
  }
  if (stack.length) issues.push(`unclosed tags: ${stack.slice(-3).join(', ')}`);
  return issues;
}

function checkMarkup(content) {
  const issues = cleanTagBalance(content);
  if (!/<html[\s>]/i.test(content)) issues.push('missing <html> element');
  if (!/<title>[^<]+<\/title>/i.test(content)) issues.push('missing non-empty <title>');
  if (!/<meta[^>]+name=["']viewport["']/i.test(content)) issues.push('missing viewport meta tag');
  if (/<img\b(?![^>]*\balt=)/i.test(content)) issues.push('<img> without alt attribute');
  if (!/<html[^>]+lang=/i.test(content)) issues.push('<html> without lang attribute');
  return issues;
}

function checkCss(content) {
  const issues = [];
  const opens = (content.match(/{/g) || []).length;
  const closes = (content.match(/}/g) || []).length;
  if (opens !== closes) issues.push(`unbalanced braces (${opens} open / ${closes} close)`);
  if (/:root/.test(content) === false && content.length > 400) issues.push('no design tokens declared');
  if (!/@media/.test(content) && content.length > 1200) issues.push('no responsive breakpoints');
  return issues;
}

/** `new vm.Script` parses CommonJS only, so it rejects every `export` and
 * `import`. Modules get a real parse by `node --check` on a temp file; without
 * this, every ESM deliverable was failed as “Unexpected token 'export'”. */
function moduleSyntaxError(content, filename) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agency-check-'));
  const ext = /\.[cm]?js$/i.test(filename || '') ? path.extname(filename) : '.mjs';
  const file = path.join(dir, `check${ext}`);
  try {
    fs.writeFileSync(file, content, 'utf8');
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8', timeout: 15000 });
    if (result.status === 0) return null;
    const text = String(result.stderr || '');
    const line =
      text.split('\n').find((entry) => /SyntaxError/.test(entry)) ||
      text.split('\n').find(Boolean) ||
      'invalid module syntax';
    return line.trim().replace(/^.*SyntaxError:\s*/, '');
  } catch (error) {
    return error.message;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function checkJs(content, filename) {
  const issues = [];
  const looksLikeModule = /(^|\n)\s*(?:import|export)\s/.test(content);
  if (looksLikeModule) {
    const error = moduleSyntaxError(content, filename);
    if (error) issues.push(`syntax error: ${error}`);
  } else {
    try {
      // Compile (not run) the script: catches syntax errors without side effects.
      new vm.Script(content, { filename });
    } catch (error) {
      issues.push(`syntax error: ${error.message}`);
    }
  }
  // A runnable entry point legitimately prints; a library that logs is debris.
  if (/\bconsole\.log\(/.test(content) && !/process\.argv|import\.meta\.url/.test(content)) {
    issues.push('contains console.log debugging output');
  }
  // `file://${process.argv[1]}` never matches on Windows, so the direct-run
  // demo silently never runs. This exact idiom cost a real verification run.
  if (/file:\/\/\$\{\s*process\.argv\[1\]\s*\}/.test(content)) {
    issues.push('direct-run guard is wrong on Windows: compare against pathToFileURL(process.argv[1]).href');
  }
  return issues;
}

/** Verify every ```file:path block a deliverable would write. */
export function verifyFiles(content) {
  const results = [];
  const fence = /```[^\n`]*?file:([^\n`]+)\n([\s\S]*?)```/gi;
  let match;
  while ((match = fence.exec(content || '')) !== null) {
    const filePath = match[1].trim().replace(/^["'<[(]+/, '').replace(/["'>\])]+$/, '');
    const body = match[2];
    const ext = (filePath.split('.').pop() || '').toLowerCase();
    let issues = [];
    if (ext === 'html' || ext === 'htm') issues = checkMarkup(body);
    else if (ext === 'css') issues = checkCss(body);
    else if (ext === 'js' || ext === 'mjs' || ext === 'cjs') issues = checkJs(body, filePath);
    else if (ext === 'json') {
      try {
        JSON.parse(body);
      } catch (error) {
        issues = [`invalid JSON: ${error.message}`];
      }
    }
    const stubs = PLACEHOLDER_PATTERNS.filter((pattern) => pattern.test(body));
    if (stubs.length) issues.push('contains placeholder markers');
    results.push({
      path: filePath,
      bytes: Buffer.byteLength(body, 'utf8'),
      status: issues.length ? 'fail' : 'pass',
      issues,
    });
  }
  return results;
}

function words(content) {
  return String(content || '').trim().split(/\s+/).filter(Boolean).length;
}

/**
 * The verification report for one deliverable.
 * `score` is 0–100 and `blocking` means a gate must not certify it.
 */
export function verifyDeliverable({ step, content, mission, skipShape = false, minWords = 320 }) {
  const body = String(content || '');
  const checks = [];
  const add = (id, label, status, detail) => checks.push({ id, label, status, detail: detail || '' });

  const wordCount = words(body);
  if (step?.gate) {
    add('verdict', 'Ends with an explicit gate verdict', /GATE:\s*(GO|NO[- ]?GO)/i.test(body) ? 'pass' : 'fail', 'The final line must be GATE: GO or GATE: NO-GO.');
    add('evidence', 'Cites upstream evidence', /(artifact|evidence|upstream|deliverable|section|```|file:)/i.test(body) ? 'pass' : 'warn');
  } else {
    if (!skipShape) {
      add(
        'length',
        'Substantial deliverable',
        wordCount >= minWords ? 'pass' : wordCount >= Math.round(minWords / 2) ? 'warn' : 'fail',
        `${wordCount} words`
      );
      add(
        'structure',
        'Structured with headings',
        (body.match(/^#{1,3}\s/gm) || []).length >= (minWords >= 320 ? 2 : 1) ? 'pass' : 'fail'
      );
    }
    for (const section of REQUIRED_SECTIONS) {
      add(section.id, section.label, section.test.test(body) ? 'pass' : 'warn');
    }
  }

  // A gate quotes the defects it finds, so the placeholder rules apply to work
  // artifacts only — not to the review that names them.
  if (!step?.gate) {
    const placeholders = PLACEHOLDER_PATTERNS.filter((pattern) => pattern.test(body));
    add(
      'placeholders',
      'No placeholders or stub text',
      placeholders.length ? 'fail' : 'pass',
      placeholders.length ? `${placeholders.length} marker pattern(s) found` : ''
    );
  }

  const cover = step?.gate ? { total: 0 } : coverage(mission, body);
  if (cover.total) {
    add(
      'grounding',
      'Addresses the brief’s requirements',
      cover.ratio >= 0.6 ? 'pass' : cover.ratio >= 0.35 ? 'warn' : 'fail',
      `${cover.covered}/${cover.total} requirement(s) referenced${
        cover.missing.length ? ` — missing: ${cover.missing.slice(0, 4).map((req) => req.id).join(', ')}` : ''
      }`
    );
  }

  if (!step?.gate) {
    const stray = unsupportedNumbers(mission, body);
    add(
      'numbers',
      'Numbers are traceable to the brief',
      stray.length === 0 ? 'pass' : stray.length <= 2 ? 'warn' : 'fail',
      stray.length ? `unattributed: ${stray.slice(0, 5).join(', ')}` : ''
    );
  }

  const files = verifyFiles(body);
  if (files.length) {
    const failing = files.filter((file) => file.status === 'fail');
    add(
      'files',
      'Emitted files parse cleanly',
      failing.length === 0 ? 'pass' : 'fail',
      failing.length ? failing.map((file) => `${file.path}: ${file.issues[0]}`).join('; ') : `${files.length} file(s)`
    );
  }

  const passed = checks.filter((check) => check.status === 'pass').length;
  const failed = checks.filter((check) => check.status === 'fail').length;
  const warned = checks.filter((check) => check.status === 'warn').length;
  const score = Math.max(
    0,
    Math.min(100, Math.round((passed + warned * 0.5) / Math.max(1, checks.length) * 100))
  );

  return {
    score,
    checks,
    files,
    blocking: failed > 0,
    passed,
    failed,
    warned,
    words: wordCount,
  };
}

/** Compact, human-readable evidence for a gate prompt. */
export function renderReport(report, label = 'Deliverable') {
  if (!report) return '';
  const lines = [`${label}: score ${report.score}/100 (${report.passed} pass / ${report.warned} warn / ${report.failed} fail)`];
  for (const check of report.checks) {
    if (check.status === 'pass') continue;
    lines.push(`- [${check.status.toUpperCase()}] ${check.label}${check.detail ? ` — ${check.detail}` : ''}`);
  }
  for (const file of report.files || []) {
    lines.push(`- file ${file.path}: ${file.status}${file.issues.length ? ` (${file.issues.join('; ')})` : ''}`);
  }
  return lines.join('\n');
}
