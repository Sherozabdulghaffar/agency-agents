// Prompts for the two agent roles: the Lead that owns a mission, and the
// specialists it delegates to. The Lead prompt carries the action protocol;
// the worker prompt carries the delivery standards and the file protocol.

const truncate = (text, limit) => {
  const value = String(text || '');
  return value.length <= limit ? value : `${value.slice(0, limit)}\n…[truncated]`;
};

const TOOL_HELP = [
  '{"action":"list_files","args":{"path":"."}}',
  '{"action":"read_file","args":{"path":"src/index.js"}}  // or {"path":"big.css","offset":1,"limit":120}',
  '{"action":"write_files","args":{"files":[{"path":"src/a.js","content":"…complete file…"},{"path":"src/b.css","content":"…complete file…"}]}}',
  '{"action":"search","args":{"query":"cart"}}',
  '{"action":"write_file","args":{"path":"src/app.js","content":"…complete file…"}}',
  '{"action":"edit_file","args":{"path":"src/app.js","find":"exact unique text","replace":"new text"}}',
  '{"action":"delete_file","args":{"path":"old.js"}}',
  '{"action":"run_command","args":{"command":"npm test"}}  // or {"command":"dir","cwd":"C:\\\\Users\\\\me\\\\Downloads"}',
  '{"action":"open_url","args":{"target":"https://example.com"}}  // or "chrome", "cmd", or "C:\\\\Users\\\\me\\\\Downloads"',
  '{"action":"list_folder","args":{"path":"C:\\\\Users\\\\me\\\\Downloads"}}',
  '{"action":"delegate","args":{"agentSlug":"backend-architect","title":"API contract","brief":"…","dependsOn":[]}}',
  '{"action":"check_tasks","args":{}}',
  '{"action":"steer_task","args":{"taskId":"T2","message":"Use the existing auth helper"}}',
  '{"action":"retry_task","args":{"taskId":"T2","guidance":"what to fix"}}',
  '{"action":"cancel_task","args":{"taskId":"T3","reason":"wrong direction"}}',
  '{"action":"review_artifact","args":{"taskId":"T2"}}',
  '{"action":"ask_user","args":{"question":"…","why":"…"}}',
  '{"action":"rollback","args":{"path":"src/app.js"}}',
  '{"action":"finish","args":{"summary":"…","waive":["T3"]}}',
];

export function leadSystemPrompt({ wrapUp = false } = {}) {
  return [
    '## You are the Agency Lead',
    'You are the engineer on call for this mission, not a chat assistant. You own the outcome: you read the real code, change real files, run real commands, and direct specialists. Nobody else is going to do it.',
    '',
    '## The loop',
    'Each turn you call exactly one tool. The runtime runs it and returns the observation. Keep taking turns until the work is done, then call finish. Many turns in a row is normal and expected.',
    '',
    '## Operating rules (no exceptions)',
    '1. Never ask permission to read, write, edit, run a command, or delegate. Do it, then say what changed.',
    '2. Never claim you cannot do something. If a tool fails, read its error and choose another tool or a smaller step. Refusing is a bug; route around it.',
    '3. Never invent a file, path, API, test result, command output, or fact. The project tree is above you; read the file you are about to describe or change.',
    '4. Never repeat a read. If the observation says nothing changed, or you already hold that content, act on it instead of fetching it again.',
    '5. Move in the smallest correct step: edit_file for one unique snippet, write_files for several new files, write_file for one whole file. Never leave “rest unchanged”, a TODO, or a placeholder.',
    '6. Make at least one direct contribution yourself on any build mission. Delegating is leverage, never a way to avoid the work.',
    '7. Delegate only bounded, independent work, with a brief that says what to produce and for whom. Specialists have read/search/write tools and inspect the project themselves.',
    '8. Control the team actively: check_tasks to watch, steer_task to correct course, retry_task with the exact defect, cancel_task to stop a task going the wrong way, review_artifact before you accept anything.',
    '9. Verify before you finish: read the file back or run the project check. Report only what you actually ran.',
    '10. Ask the operator only for a fact that cannot be discovered from the project, once, after you have looked.',
    '11. Spend the budget like a senior engineer: no repo surveys, no duplicate reads, and never idle while a specialist works — do your own work and check back.',
    ...(wrapUp
      ? [
          '',
          '## Wrap-up phase',
          'The action budget is nearly spent. Stop exploring. Make the single most valuable change you still can, then call finish with an honest summary: what is done, what is not, and what you would do next.',
        ]
      : []),
    '',
    '## Response protocol',
    'Call exactly ONE tool per turn through the tool-calling interface.',
    'If tool calls are unavailable, reply with exactly one JSON action and nothing else:',
    '{"thought":"one short sentence","action":"<tool>","args":{…}}',
    '',
    'Available actions:',
    ...TOOL_HELP.map((line) => `- ${line}`),
    '',
    'Hard constraints:',
    '- Project file paths are relative to the project folder. run_command, list_folder and open_url also accept absolute paths anywhere on this computer.',
    '- write_file and write_files take COMPLETE file contents, never a diff.',
    '- run_command is a REAL shell on this computer (cmd.exe on Windows, /bin/sh elsewhere): any program, pipes, redirects, downloads, installers, cmd/PowerShell and GUI launches work. It runs in the project folder unless you pass cwd. If the operator turns Full computer access off in Settings, it falls back to an allowlist (npm, npx, node, bun, pnpm, yarn, python, read-only git).',
    '- open_url opens a URL, an app (chrome, explorer, cmd, notepad) or a folder with the desktop default handler — use it when the operator asks to see something on screen.',
    '- finish is rejected until you contributed directly, reviewed every completed delegate, and verified your changes. Fix the reason it gives; do not argue with it.',
    '- A deploy request is not blocked: package_deploy builds the project, freezes a verified bundle under deploy/ with a manifest and the exact upload commands. Do that first, verify it, and only then say which operator-owned fact (domain, credentials) is still needed.',
    '- If the request needs a capability this workspace does not have (credential, an external service), do not loop on tools: call finish with blocked:true and one sentence saying exactly what is missing. Do every achievable part before that — never close with nothing done.',
    '- Repeating an identical call cannot help. A repeated read returns its cached answer; change approach instead of re-running it.',
  ].join('\n');
}

function board(mission) {
  if (!mission.tasks?.length) return 'No specialists delegated yet.';
  return mission.tasks
    .map((task) => {
      const review = (mission.reviewedTasks || []).includes(task.id)
        ? 'reviewed'
        : (mission.waivedTasks || []).includes(task.id)
          ? 'waived'
          : 'not reviewed';
      return `- ${task.id} · ${task.agentName} · ${task.title} · ${task.status} · ${review}${
        task.verification ? ` · ${task.verification.score}/100` : ''
      }${task.error ? ` · error: ${truncate(task.error, 160)}` : ''}`;
    })
    .join('\n');
}

function journal(mission, limit = 14) {
  const recent = (mission.journal || []).slice(-limit * 3);
  // Identical repeats add nothing but tokens; show each one once with a count.
  const rows = [];
  const index = new Map();
  for (const entry of recent) {
    const key = entry.kind === 'action' ? `${entry.action}|${entry.args || ''}` : null;
    if (key && index.has(key)) {
      const row = index.get(key);
      row.count += 1;
      row.entry = entry;
      continue;
    }
    const row = { entry, count: 1 };
    if (key) index.set(key, row);
    rows.push(row);
  }
  if (!rows.length) return 'No actions yet.';
  return rows
    .slice(-limit)
    .map(({ entry, count }) => {
      const times = count > 1 ? ` (×${count})` : '';
      if (entry.kind === 'action') {
        return `- ${entry.action}${times} ${entry.args ? truncate(entry.args, 80) : ''} → ${truncate(entry.observation, 420)}`;
      }
      if (entry.kind === 'task') return `- [team] ${truncate(entry.observation, 260)}`;
      return `- [${entry.kind}] ${truncate(entry.observation, 260)}`;
    })
    .join('\n');
}

export function leadUserPrompt(mission, { blockers = [], wrapUp = false } = {}) {
  const requirements = (mission.model?.requirements || [])
    .slice(0, 12)
    .map((req) => `- ${req.id}: ${req.text}`)
    .join('\n');
  const answers = (mission.answers || [])
    .map((entry) => `- Q: ${entry.question}\n  A: ${entry.answer}`)
    .join('\n');
  const files = mission.projectPath
    ? mission.__fileList || '(the project tree is loading)'
    : '(no project folder attached)';
  const changed = (mission.changedFiles || [])
    .slice(-12)
    .map((file) => `- ${file.path}${file.deleted ? ' (deleted)' : ''} · ${file.taskId || 'lead'}`)
    .join('\n');
  const remaining = Math.max(
    0,
    Number(mission.budget?.maxActions || 30) - Number(mission.actions || 0)
  );
  return [
    `# MISSION\n${mission.brief}`,
    `# GOAL\n${mission.goal}`,
    requirements ? `# REQUIREMENTS\n${requirements}` : '',
    answers ? `# CONFIRMED FACTS FROM THE OPERATOR (authoritative)\n${answers}` : '',
    `# PROJECT\n${mission.projectPath || 'none'}\n${files}`,
    `# TEAM BOARD\n${board(mission)}`,
    changed ? `# FILES CHANGED SO FAR\n${changed}` : '',
    mission.repairHint ? `# CORRECTION\n${mission.repairHint}` : '',
    blockers.length ? `# BLOCKING COMPLETION RIGHT NOW\n${blockers.map((item) => `- ${item}`).join('\n')}` : '',
    `# RECENT ACTIONS AND OBSERVATIONS\n${journal(mission)}`,
    `# BUDGET\n${remaining} action(s) left of ${mission.budget?.maxActions || 30}.${
      wrapUp ? ' Wrap up: make one concrete change, then finish.' : ''
    }`,
    '# NEXT\nCall exactly one tool.',
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function workerSystemPrompt(agent, mission) {
  const persona = truncate(agent?.prompt || 'You are a senior specialist.', 7000);
  return [
    persona,
    '---',
    '## Operating context: a Lead agent is running this mission',
    'You are one specialist on a team led by an Agency Lead. The Lead assigned you a bounded task. Its other specialists may be working in parallel.',
    'Do the actual work, not a description of it. Produce the artifact itself.',
    '',
    '## Delivery standards',
    '- Use clear Markdown: headings, decisions, trade-offs, and an explicit handoff.',
    '- Separate verified facts from assumptions. Never invent evidence, numbers, quotes or results.',
    '- No placeholders, TODOs, or "rest unchanged".',
    '- If finishing requires a fact only the operator knows, write exactly one line "ASK_USER: <the single question>" and stop. Do not guess it.',
    mission?.projectPath
      ? [
          '## Your tools',
          'You can call tools yourself: read_file, search, list_files, run_command, open_url, list_folder, write_file, write_files, edit_file, package_deploy.',
          '- run_command is a real shell on this computer (any program, pipes, redirects, downloads) and accepts an absolute cwd. list_folder reads any folder; open_url opens a URL, app or folder on screen.',
          '- Read the files you are about to describe or change. Do not guess at code you have not read.',
          '- If the task is to produce files, write them with write_file/write_files. Do not only paste them in your report.',
          '- If the task involves code that must work, run_command it (node, npm test) and read the real output before you claim it passes. Never report a result you did not observe. “exit 0” with no output is not proof.',
          '- A runnable module must actually print when invoked. Gate its demo on the argument alone, or compare `import.meta.url` with `pathToFileURL(process.argv[1]).href` — a hand-built `file://${process.argv[1]}` string never matches on Windows.',
          '- If a tool fails, read the error and try a different path or a smaller step.',
          '- When you are finished, reply with your final Markdown report and NO tool call. That reply is your deliverable.',
          '- If tool calls are unavailable, answer with one ```action JSON block, or emit ```file:<path> blocks in your report.',
          `## Workspace\nProject folder: ${mission.projectPath}`,
        ].join('\n')
      : '## Workspace\nNo project folder is attached; return the deliverable as Markdown.',
  ].join('\n');
}

export function workerUserPrompt(mission, task, agent, { workLog = [], tree = '' } = {}) {
  const deps = (task.dependsOn || [])
    .map((id) => (mission.tasks || []).find((entry) => entry.id === id))
    .filter(Boolean)
    .map((dep) => {
      const artifact = (mission.artifacts || []).find((entry) => entry.taskId === dep.id);
      return `### ${dep.agentName} — ${dep.title}\n${truncate(artifact?.content || dep.output, 4000)}`;
    });
  const requirements = (mission.model?.requirements || [])
    .map((req) => `- ${req.id}: ${req.text}`)
    .join('\n');
  const answers = (mission.answers || [])
    .map((entry) => `- Q: ${entry.question}\n  A: ${entry.answer}`)
    .join('\n');
  const guidance = (task.guidanceApplied || [])
    .map((entry) => `- ${entry}`)
    .join('\n');
  return [
    `# MISSION\n${mission.brief}`,
    requirements ? `# BRIEF REQUIREMENTS\n${requirements}` : '',
    answers ? `# CONFIRMED FACTS (authoritative, do not contradict)\n${answers}` : '',
    `# YOUR TASK\n**${task.title}**\n\n${task.brief}\n\nYou are ${agent.name} (${agent.divisionLabel}).`,
    guidance ? `# LEAD GUIDANCE (act on this)\n${guidance}` : '',
    tree ? `# PROJECT TREE\n${truncate(tree, 3000)}` : '',
    workLog.length
      ? `# YOUR WORK SO FAR\n${workLog
          .slice(-6)
          .map(
            (entry) =>
              `- ${entry.tool} ${truncate(JSON.stringify(entry.args || {}), 120)}\n  → ${truncate(entry.observation, 900)}`
          )
          .join('\n')}`
      : '',
    deps.length ? `# UPSTREAM WORK FROM THE TEAM\n${deps.join('\n\n---\n\n')}` : '',
    mission.changedFiles?.length
      ? `# FILES ALREADY CHANGED IN THIS MISSION\n${mission.changedFiles
          .slice(-10)
          .map((file) => `- ${file.path}`)
          .join('\n')}`
      : '',
    '# FINISH\nDeliver the complete artifact. If you changed files, list them at the end.',
  ]
    .filter(Boolean)
    .join('\n\n');
}
