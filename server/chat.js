// Chats are the conversational front door to a project. Every request is first
// rewritten by the Prompt Engineer into a mission brief; nothing is planned or
// dispatched until the user approves that brief.

import crypto from 'node:crypto';
import {
  getChat,
  getProject,
  appendChatMessage,
  updateChat,
  getSettings,
} from './store.js';
import { startMission } from './conductor.js';
import { startRun } from './engine.js';
import { liveCapable, resolveRoute, streamChat } from './ai.js';
import { draftPrompt } from './promptsmith.js';

const now = () => new Date().toISOString();

function titleFrom(text) {
  const line = String(text).replace(/\s+/g, ' ').trim();
  if (!line) return 'New chat';
  return line.length > 64 ? `${line.slice(0, 61)}…` : line;
}

function simulateAnswer(content) {
  const trimmed = String(content).trim();
  return [
    `**Working on it.** No live model is connected, so this is the local operator answering.`,
    '',
    `Your request: _${trimmed.slice(0, 240)}_`,
    '',
    'Here is how I would move:',
    '1. Switch the composer to **Build** and send it again — the planner will assemble a specialist team and write the deliverables and files into this project folder.',
    '2. Keep the mission explicit about the outcome, the audience and any constraint that matters (stack, deadline, tone, compliance).',
    '3. If you want a real conversation with a model, add a provider key in **Settings → Providers**.',
  ].join('\n');
}

async function askReply({ content, project, settings }) {
  if (liveCapable(settings) && settings.mode !== 'simulation') {
    try {
      const route = resolveRoute(settings, 'fast');
      const result = await streamChat({
        settings,
        route,
        tier: 'fast',
        system:
          'You are the Agency OS operator inside a local desktop workspace. Be direct and useful. Answer in at most 180 words. When the user describes work to do, suggest the concrete mission they could run, but do not claim you already did it.',
        user: `Project: ${project?.name || 'unassigned'} (${project?.path || 'no folder'})\n\nUser: ${content}`,
        maxTokens: 700,
        temperature: 0.4,
        signal: AbortSignal.timeout(45000),
      });
      const text = result.text?.trim();
      if (text) return text;
    } catch {
      /* fall through to the local answer */
    }
  }
  return simulateAnswer(content);
}

function proposalIntro(draft) {
  return [
    '**Prompt Engineer** rewrote your request into a mission brief.',
    '',
    `> ${draft.rationale}`,
    '',
    `Approve it to dispatch the team${draft.source === 'ai' ? ' — the brief was drafted by a live model' : ''}. Edit it first if the scope is off.`,
  ].join('\n');
}

function dispatchMessage(mission, project) {
  return [
    `**Mission taken — the Agency Lead is working.**`,
    '',
    `It is reading ${project ? `\`${project.path}\`` : 'the brief'}, editing files itself, and directing specialists on the board below. You can watch every tool call, steer a specialist, or pause and roll back at any time.`,
  ].join('\n');
}

function teamMessage(run, project) {
  return [
    '**Classic pipeline engaged — the team is deploying.**',
    '',
    `${run.steps.length} specialist${run.steps.length === 1 ? '' : 's'} are working the approved plan on ${
      project ? `\`${project.path}\`` : 'this brief'
    }. Open the run to watch each step, answer a question, or roll back files.`,
  ].join('\n');
}

/** The pre-Lead pipeline: plan, then run every step through the engine. */
async function startTeamRun({ chatId, brief, project, title }) {
  const run = await startRun({
    mission: brief,
    projectId: project?.id || null,
    title: title || undefined,
  });
  if (!run) throw new Error('The pipeline did not start');
  appendChatMessage(chatId, {
    id: crypto.randomUUID(),
    role: 'assistant',
    content: teamMessage(run, project),
    at: now(),
    mode: 'build',
    dispatch: 'team',
    runId: run.id,
  });
  return run;
}

/** Prompt Engineer switched off: the request is dispatched exactly as written. */
async function dispatchWithoutPromptEngineer({ chatId, text, mode, project, settings, dispatch = 'lead' }) {
  if (mode === 'ask') {
    const answer = await askReply({ content: text, project, settings });
    appendChatMessage(chatId, {
      id: crypto.randomUUID(),
      role: 'assistant',
      content: answer,
      at: now(),
      mode: 'ask',
      promptSkipped: true,
    });
    return getChat(chatId);
  }

  try {
    if (dispatch === 'team') {
      await startTeamRun({ chatId, brief: text, project, title: titleFrom(text) });
      return getChat(chatId);
    }
    const mission = startMission({
      chatId,
      goal: text,
      brief: text,
      projectId: project?.id || null,
      title: titleFrom(text),
    });
    appendChatMessage(chatId, {
      id: crypto.randomUUID(),
      role: 'assistant',
      content: dispatchMessage(mission, project),
      at: now(),
      mode: 'build',
      missionId: mission.id,
      promptSkipped: true,
      parts: [{ type: 'mission', missionId: mission.id }],
    });
  } catch (error) {
    appendChatMessage(chatId, {
      id: crypto.randomUUID(),
      role: 'assistant',
      content: `I could not assemble that mission. **${error.message}**\n\nAdd the outcome and any hard constraint to the message, or switch the Prompt Engineer back on and I will draft a fuller brief.`,
      at: now(),
      mode: 'build',
      error: true,
    });
  }
  return getChat(chatId);
}

/** Step 1: record the request and return the Prompt Engineer's proposal. */
export async function sendChatMessage(
  chatId,
  { content, mode = 'build', promptEngineer = true, dispatch = null } = {}
) {
  const chat = getChat(chatId);
  if (!chat) throw new Error('Chat not found');
  const text = String(content || '').trim();
  if (!text) throw new Error('A message is required');
  const project = getProject(chat.projectId) || null;
  const settings = getSettings();
  // Which engine this chat uses: the Lead agent, or the classic Deploy-team
  // pipeline. Stored on the chat so the choice survives a reload.
  const engine = dispatch === 'team' || dispatch === 'lead' ? dispatch : chat.dispatch || 'lead';
  if (chat.dispatch !== engine) updateChat(chatId, { dispatch: engine });

  appendChatMessage(chatId, {
    id: crypto.randomUUID(),
    role: 'user',
    content: text,
    at: now(),
    mode,
    dispatch: engine,
  });
  if (!chat.title || chat.title === 'New chat') {
    updateChat(chatId, { title: titleFrom(text) });
  }

  if (promptEngineer === false) {
    return dispatchWithoutPromptEngineer({ chatId, text, mode, project, settings, dispatch: engine });
  }

  const draft = await draftPrompt({ text, mode, project, settings });
  const proposalId = crypto.randomUUID();
  appendChatMessage(chatId, {
    id: proposalId,
    role: 'assistant',
    kind: 'prompt-proposal',
    content: proposalIntro(draft),
    at: now(),
    mode,
    dispatch: engine,
    proposal: {
      id: crypto.randomUUID(),
      title: draft.title,
      prompt: draft.prompt,
      rationale: draft.rationale,
      source: draft.source,
      model: draft.model || null,
      status: 'pending',
      createdAt: now(),
    },
  });

  // Operators who disabled approval still get the brief, it is just accepted
  // for them instead of waiting in the conversation.
  if (settings.planner?.requirePromptApproval === false) {
    return approvePrompt(chatId, proposalId);
  }

  return getChat(chatId);
}

function pendingProposal(chatId, messageId) {
  const chat = getChat(chatId);
  if (!chat) throw new Error('Chat not found');
  const message = chat.messages.find((entry) => entry.id === messageId && entry.proposal);
  if (!message) throw new Error('Prompt proposal not found');
  if (message.proposal.status !== 'pending') {
    throw new Error(`That brief was already ${message.proposal.status}`);
  }
  return { chat, message };
}

/** Step 2: the user approved (possibly edited) the brief — now work starts. */
export async function approvePrompt(chatId, messageId, { prompt } = {}) {
  const { chat, message } = pendingProposal(chatId, messageId);
  const approved = String(prompt || message.proposal.prompt || '').trim();
  if (approved.length < 20) throw new Error('The brief is too short to approve');

  message.proposal.status = 'approved';
  message.proposal.approvedPrompt = approved;
  message.proposal.approvedAt = now();
  updateChat(chatId, {});

  const project = getProject(chat.projectId) || null;
  const settings = getSettings();
  const mode = message.mode === 'ask' ? 'ask' : 'build';

  if (mode === 'ask') {
    const answer = await askReply({ content: approved, project, settings });
    appendChatMessage(chatId, {
      id: crypto.randomUUID(),
      role: 'assistant',
      content: answer,
      at: now(),
      mode: 'ask',
      promptApproved: true,
    });
    return getChat(chatId);
  }

  try {
    if ((message.dispatch || chat.dispatch) === 'team') {
      await startTeamRun({ chatId, brief: approved, project, title: message.proposal.title });
      return getChat(chatId);
    }
    const mission = startMission({
      chatId,
      goal: approved,
      brief: approved,
      projectId: project?.id || null,
      title: message.proposal.title,
    });
    appendChatMessage(chatId, {
      id: crypto.randomUUID(),
      role: 'assistant',
      content: dispatchMessage(mission, project),
      at: now(),
      mode: 'build',
      missionId: mission.id,
      promptApproved: true,
      parts: [{ type: 'mission', missionId: mission.id }],
    });
  } catch (error) {
    appendChatMessage(chatId, {
      id: crypto.randomUUID(),
      role: 'assistant',
      content: `I could not assemble that mission. **${error.message}**\n\nEdit the brief so the outcome and any hard constraint are explicit, or discard it and send a new request.`,
      at: now(),
      mode: 'build',
      error: true,
    });
  }

  return getChat(chatId);
}

/** Step 2 (alternate): the user discarded the brief. */
export function rejectPrompt(chatId, messageId, { reason } = {}) {
  const { chat, message } = pendingProposal(chatId, messageId);
  message.proposal.status = 'rejected';
  message.proposal.rejectedAt = now();
  if (reason) message.proposal.reason = String(reason).slice(0, 300);
  updateChat(chatId, {});
  appendChatMessage(chatId, {
    id: crypto.randomUUID(),
    role: 'assistant',
    content:
      '**Brief discarded.** Nothing was dispatched. Send a new request, or approve an edited brief when it reflects what you want.',
    at: now(),
    mode: message.mode || 'build',
  });
  return getChat(chatId);
}
