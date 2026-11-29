// Agents do not guess. Before a mission spends model calls, the orchestrator
// asks the operator for the facts that actually change the answer, and a live
// specialist can stop mid-delivery with one blocking question instead of
// inventing a name, a target or a constraint. Answers become authoritative
// context for the mission model and for every later prompt in the run.

const MAX_QUESTION = 260;

function clean(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

/**
 * Which facts are missing badly enough that the plan would otherwise invent
 * them? Only questions whose absence changes the deliverable are asked.
 */
export function preflightQuestions(model, { limit = 3 } = {}) {
  const questions = [];
  const text = model?.text || '';
  const asksForMarket = /launch|campaign|market|growth|ads|paid|brand|audience|newsletter|signups/i.test(text);

  if (!model?.audience || /^unspecified/i.test(model.audience)) {
    questions.push({
      id: 'audience',
      field: 'audience',
      question: 'Who exactly is this for — the person and the situation they are in?',
      why: 'Audience decides scope, copy, channels and what counts as success.',
      placeholder: 'e.g. home brewers who already own a grinder, 25–45, UK/EU',
    });
  }
  if (!model?.metrics?.length) {
    questions.push({
      id: 'success',
      field: 'metric',
      question: 'What number proves this worked, and by when?',
      why: 'Without a target, “done” is an opinion and the gate cannot certify the result.',
      placeholder: 'e.g. 300 newsletter signups in 30 days',
    });
  }
  if (!model?.timeline) {
    questions.push({
      id: 'deadline',
      field: 'timeline',
      question: 'What is the real deadline?',
      why: 'The deadline sets the scope; without it the plan invents a four-week window.',
      placeholder: 'e.g. one week, four weeks, end of Q1',
    });
  }
  if (!model?.budget && asksForMarket) {
    questions.push({
      id: 'budget',
      field: 'budget',
      question: 'What budget is available? Say “none” if it must be earned only.',
      why: 'Paid and earned plans are different plans; guessing either one wastes the run.',
      placeholder: 'e.g. $0, $2,000 one-off, $500/month',
    });
  }
  if (model?.stack?.length === 0 && model?.shape && ['app', 'dashboard', 'store'].includes(model.shape)) {
    questions.push({
      id: 'stack',
      field: 'stack',
      question: 'Is there a stack or platform constraint I must build on?',
      why: 'An existing platform decides what is realistic to ship in the time available.',
      placeholder: 'e.g. must run on WordPress, or no constraint — pick the simplest',
    });
  }

  return questions.slice(0, Math.max(0, Number(limit) || 0));
}

/** A specialist escalates one blocking question instead of fabricating an answer. */
export function parseAgentQuestion(output) {
  const match = /(?:^|\n)[\s>*_-]*(?:ASK_USER|QUESTION_FOR_OPERATOR|NEEDS_INPUT)\s*:\s*(.+)/i.exec(
    String(output || '')
  );
  if (!match) return null;
  const question = clean(match[1]).replace(/^["'“]|["'”]$/g, '');
  if (question.length < 8) return null;
  return question.slice(0, MAX_QUESTION);
}

/** Answers are appended to the mission so the mission model re-reads them as facts. */
export function mergeClarifications(baseMission, answers = []) {
  if (!answers.length) return baseMission;
  const lines = ['', '', '## Confirmed facts from the operator', ''];
  for (const entry of answers) {
    lines.push(`- Q: ${entry.question}`);
    lines.push(`  A: ${entry.answer}`);
  }
  return `${baseMission}${lines.join('\n')}`;
}

/** Human-readable one-liners kept on the run for the UI and for handoffs. */
export function clarificationLines(answers = []) {
  return answers.map((entry) => `${entry.question} → ${entry.answer}`);
}

/** Validate submitted answers against the questions the run is actually asking. */
export function matchAnswers(questions = [], submitted = []) {
  const list = Array.isArray(submitted) ? submitted : [];
  const matched = [];
  for (const question of questions) {
    const raw = list.find(
      (entry) => entry && (entry.questionId === question.id || entry.id === question.id)
    );
    const answer = clean(raw?.answer).slice(0, 2000);
    if (!answer) continue;
    matched.push({ questionId: question.id, question: question.question, answer });
  }
  return matched;
}
