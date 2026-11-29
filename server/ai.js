import { PROVIDER_CATALOG, TIERS } from './config.js';
import { estimateTokens, recordUsage, reserveCall } from './meter.js';

export function providerSettings(settings, id) {
  const meta = PROVIDER_CATALOG[id];
  if (!meta) return null;
  const config = settings.providers?.[id] || {};
  return {
    ...meta,
    baseUrl: (config.baseUrl || meta.baseUrl).replace(/\/+$/, ''),
    apiKey: config.apiKey || process.env[meta.env] || '',
    defaultModel: config.model || meta.models[0],
  };
}

export function providerReady(settings, id) {
  const cfg = providerSettings(settings, id);
  if (!cfg) return false;
  if (id === 'ollama') return Boolean(cfg.apiKey) || settings.mode === 'live';
  return Boolean(cfg.apiKey);
}

export function resolveRoute(settings, tier = 'specialist') {
  const route = settings.routing?.[tier] || TIERS[tier]?.fallback || TIERS.specialist.fallback;
  let cfg = providerSettings(settings, route.provider);
  let provider = cfg ? cfg.id : route.provider;
  let model = route.model || cfg?.defaultModel || 'unknown';
  let ready = cfg ? providerReady(settings, provider) : false;
  let fallback = false;

  // In auto mode, route to the first provider that actually has credentials
  // instead of failing every agent because the configured vendor has no key.
  if (!ready && settings.mode !== 'live') {
    const fallbackId = Object.keys(PROVIDER_CATALOG).find((id) => providerReady(settings, id));
    if (fallbackId) {
      cfg = providerSettings(settings, fallbackId);
      provider = fallbackId;
      model = cfg.defaultModel;
      ready = true;
      fallback = true;
    }
  }

  return {
    tier,
    provider,
    providerLabel: cfg?.label || provider,
    adapter: cfg?.adapter || 'openai',
    model,
    ready,
    fallback,
    label: `${cfg?.label || provider} · ${model}`,
  };
}

export function describeRoutes(settings) {
  return Object.keys(TIERS).map((tier) => ({ ...TIERS[tier], tier, route: resolveRoute(settings, tier) }));
}

export function liveCapable(settings) {
  if (settings.mode === 'simulation') return false;
  if (settings.mode === 'live') return true;
  return Object.keys(PROVIDER_CATALOG).some((id) => providerReady(settings, id));
}

function combineSignals(signal) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('AI request timed out after 120s')), 120000);
  const onAbort = () => controller.abort(new Error('cancelled'));
  if (signal) {
    if (signal.aborted) controller.abort(new Error('cancelled'));
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timeout);
      if (signal) signal.removeEventListener('abort', onAbort);
    },
  };
}

async function readError(response) {
  let body = '';
  try {
    body = (await response.text()).slice(0, 600);
  } catch {
    /* ignore */
  }
  const error = new Error(`AI provider returned ${response.status}${body ? `: ${body}` : ''}`);
  error.status = response.status;
  // Rate-limited providers state when capacity returns. Waiting that long beats
  // retrying on a fixed guess that lands inside the same exhausted window.
  const retryAfter =
    Number(response.headers.get('retry-after')) ||
    Number(String(response.headers.get('x-ratelimit-reset-tokens') || '').replace(/s$/, ''));
  if (Number.isFinite(retryAfter) && retryAfter > 0) error.retryAfterMs = retryAfter * 1000;
  return error;
}

/** Providers retire model ids without warning. When one 404s, try the next
 * model the same provider serves, then any other configured provider. */
function alternateRoute(settings, selected, cfg) {
  const current = selected.model || cfg.defaultModel;
  const known = (cfg.models || []).filter((model) => model !== 'your-model');
  const nextModel = known.includes(current) ? known.find((model) => model !== current) : cfg.id === 'custom' ? null : known[0];
  if (nextModel) {
    return { ...selected, model: nextModel, label: `${cfg.label} · ${nextModel}` };
  }
  if (settings.mode === 'live') return null;
  for (const id of Object.keys(PROVIDER_CATALOG)) {
    if (id === selected.provider || !providerReady(settings, id)) continue;
    const alt = providerSettings(settings, id);
    return {
      tier: selected.tier,
      provider: id,
      providerLabel: alt.label,
      adapter: alt.adapter,
      model: alt.defaultModel,
      ready: true,
      fallback: true,
      label: `${alt.label} · ${alt.defaultModel}`,
    };
  }
  return null;
}

// Providers that rejected the tools field once will reject it again. Remember
// it per provider+model so every mission is not paying for the same 400.
const TOOL_REJECTED = new Set();
const toolKey = (provider, model) => `${provider}:${model}`;

export function providerToolSupport(provider, model) {
  return !TOOL_REJECTED.has(toolKey(provider, model));
}

function safeJson(text) {
  if (!text) return {};
  if (typeof text === 'object') return text;
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

/** Provider tool schemas differ only in wrapping, so callers pass one shape:
 * [{ name, description, parameters }]. */
function openaiTools(tools) {
  return tools.map((tool) => ({
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  }));
}

function anthropicTools(tools) {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.parameters,
  }));
}

function googleTools(tools) {
  return [
    {
      functionDeclarations: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      })),
    },
  ];
}

/** Streamed tool arguments arrive as fragments keyed by call index. */
function accumulateToolDelta(state, deltas) {
  for (const delta of deltas || []) {
    const index = Number.isFinite(delta.index) ? delta.index : state.length;
    const entry = state[index] || (state[index] = { id: '', name: '', argsText: '' });
    if (delta.id) entry.id = delta.id;
    if (delta.function?.name) entry.name += delta.function.name;
    if (delta.function?.arguments) entry.argsText += delta.function.arguments;
  }
}

function finishToolCalls(state) {
  return state
    .filter(Boolean)
    .map((entry, index) => ({
      id: entry.id || `call_${index}`,
      name: String(entry.name || '').trim(),
      args: safeJson(entry.argsText),
    }))
    .filter((call) => call.name);
}

function isMissingModel(error) {
  const message = String(error?.message || '');
  return (
    /model_not_found|does not exist|do not have access to|unsupported model|unknown model/i.test(message) ||
    (/\b404\b/.test(message) && /model/i.test(message))
  );
}

async function* sseLines(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split(/\r?\n/);
    buffer = parts.pop() || '';
    for (const line of parts) {
      if (line.startsWith('data:')) yield line.slice(5).trim();
    }
  }
  if (buffer.startsWith('data:')) yield buffer.slice(5).trim();
}

/**
 * Stream a completion from any supported provider.
 * Returns { text, usage, provider, model }.
 */
export async function streamChat({
  settings,
  tier = 'specialist',
  route,
  system,
  user,
  onDelta,
  signal,
  temperature = 0.55,
  maxTokens = 2600,
  tools = null,
  toolChoice = 'auto',
  retried = false,
}) {
  const toolDefs = Array.isArray(tools) && tools.length ? tools : null;
  const selected = route || resolveRoute(settings, tier);
  const cfg = providerSettings(settings, selected.provider);
  if (!cfg) throw new Error(`Unknown provider "${selected.provider}"`);
  if (!providerReady(settings, selected.provider)) {
    throw new Error(`${cfg.label} is not configured. Add an API key in Settings.`);
  }

  const model = selected.model || cfg.defaultModel;
  // Skip the tools field entirely for a model we already know refuses it.
  if (toolDefs && !providerToolSupport(selected.provider, model)) {
    return streamChat({
      settings,
      route: selected,
      tier,
      system,
      user,
      onDelta,
      signal,
      temperature,
      maxTokens,
      tools: null,
      toolChoice: null,
      retried,
    });
  }
  // Pace this call against the token meter before spending anything: agents
  // wait for window capacity instead of failing on provider 429s.
  const inputEstimate = estimateTokens(system) + estimateTokens(user);
  await reserveCall({
    settings,
    estimate: inputEstimate + maxTokens,
    label: `${cfg.label} · ${model} (${tier})`,
  });
  const { signal: combined, cleanup } = combineSignals(signal);
  let text = '';
  let usage = null;

  try {
    if (cfg.adapter === 'anthropic') {
      const response = await fetch(`${cfg.baseUrl}/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': cfg.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          max_tokens: maxTokens,
          temperature,
          system,
          stream: true,
          messages: [{ role: 'user', content: user }],
          ...(toolDefs
            ? { tools: anthropicTools(toolDefs), tool_choice: { type: toolChoice === 'required' ? 'any' : 'auto' } }
            : {}),
        }),
        signal: combined,
      });
      if (!response.ok) throw await readError(response);
      const toolState = [];
      let finishReason = null;
      for await (const data of sseLines(response)) {
        if (data === '[DONE]') break;
        let event;
        try {
          event = JSON.parse(data);
        } catch {
          continue;
        }
        if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
          toolState[event.index ?? toolState.length] = {
            id: event.content_block.id,
            name: event.content_block.name || '',
            argsText: '',
          };
        }
        if (event.type === 'content_block_delta' && event.delta?.text) {
          text += event.delta.text;
          onDelta?.(event.delta.text);
        }
        if (event.type === 'content_block_delta' && event.delta?.type === 'input_json_delta') {
          const index = event.index ?? 0;
          const entry = toolState[index] || (toolState[index] = { id: '', name: '', argsText: '' });
          entry.argsText += event.delta.partial_json || '';
        }
        if (event.type === 'message_delta' && event.delta?.stop_reason) finishReason = event.delta.stop_reason;
        if (event.usage) usage = { input: event.usage.input_tokens, output: event.usage.output_tokens };
        if (event.type === 'message_start' && event.message?.usage) {
          usage = { input: event.message.usage.input_tokens, output: event.message.usage.output_tokens };
        }
      }
      return { text, toolCalls: finishToolCalls(toolState), finishReason, usage, provider: cfg.label, model };
    }

    if (cfg.adapter === 'google') {
      const url = `${cfg.baseUrl}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(cfg.apiKey)}`;
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: 'user', parts: [{ text: user }] }],
          generationConfig: { temperature, maxOutputTokens: maxTokens },
          ...(toolDefs ? { tools: googleTools(toolDefs) } : {}),
        }),
        signal: combined,
      });
      if (!response.ok) throw await readError(response);
      const toolCalls = [];
      let finishReason = null;
      for await (const data of sseLines(response)) {
        if (data === '[DONE]') break;
        let event;
        try {
          event = JSON.parse(data);
        } catch {
          continue;
        }
        const candidate = event.candidates?.[0];
        for (const part of candidate?.content?.parts || []) {
          if (part.text) {
            text += part.text;
            onDelta?.(part.text);
          }
          if (part.functionCall) {
            toolCalls.push({
              id: part.functionCall.id || `call_${toolCalls.length}`,
              name: part.functionCall.name,
              args: part.functionCall.args || {},
            });
          }
        }
        if (candidate?.finishReason) finishReason = candidate.finishReason;
        if (event.usageMetadata) {
          usage = {
            input: event.usageMetadata.promptTokenCount,
            output: event.usageMetadata.candidatesTokenCount,
          };
        }
      }
      return { text, toolCalls, finishReason, usage, provider: cfg.label, model };
    }

    // OpenAI-compatible (OpenAI, OpenRouter, Groq, DeepSeek, Ollama, custom)
    const response = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${cfg.apiKey || 'not-needed'}`,
        ...(cfg.id === 'openrouter'
          ? { 'HTTP-Referer': 'http://localhost:4321', 'X-Title': 'Agency OS' }
          : {}),
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        temperature,
        max_tokens: maxTokens,
        stream: true,
        ...(toolDefs
          ? {
              tools: openaiTools(toolDefs),
              ...(toolChoice === 'required' ? { tool_choice: 'required' } : {}),
            }
          : {}),
      }),
      signal: combined,
    });
    if (!response.ok) throw await readError(response);

    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('event-stream')) {
      const payload = await response.json();
      const message = payload.choices?.[0]?.message || {};
      text = message.content || payload.choices?.[0]?.text || '';
      const toolCalls = (message.tool_calls || [])
        .map((call) => ({
          id: call.id,
          name: call.function?.name,
          args: safeJson(call.function?.arguments),
        }))
        .filter((call) => call.name);
      usage = payload.usage
        ? { input: payload.usage.prompt_tokens, output: payload.usage.completion_tokens }
        : null;
      if (text) onDelta?.(text);
      return {
        text,
        toolCalls,
        finishReason: payload.choices?.[0]?.finish_reason || null,
        usage,
        provider: cfg.label,
        model,
      };
    }

    const toolState = [];
    let finishReason = null;
    for await (const data of sseLines(response)) {
      if (data === '[DONE]') break;
      let event;
      try {
        event = JSON.parse(data);
      } catch {
        continue;
      }
      const choice = event.choices?.[0];
      const delta = choice?.delta?.content;
      if (delta) {
        text += delta;
        onDelta?.(delta);
      }
      if (choice?.delta?.tool_calls) accumulateToolDelta(toolState, choice.delta.tool_calls);
      if (choice?.finish_reason) finishReason = choice.finish_reason;
      if (event.usage) {
        usage = { input: event.usage.prompt_tokens, output: event.usage.completion_tokens };
      }
    }
    return { text, toolCalls: finishToolCalls(toolState), finishReason, usage, provider: cfg.label, model };
  } catch (error) {
    if (signal?.aborted) throw new Error('cancelled');
    // Plenty of OpenAI-compatible endpoints reject the tools field outright.
    // Fall back to the text action protocol for that provider instead of
    // failing the whole mission.
    if (!retried && toolDefs && error.status === 400 && /tool/i.test(String(error.message))) {
      TOOL_REJECTED.add(toolKey(selected.provider, model));
      return streamChat({
        settings,
        route: selected,
        tier,
        system,
        user,
        onDelta,
        signal,
        temperature,
        maxTokens,
        tools: null,
        toolChoice: null,
        retried: true,
      });
    }
    if (!retried && isMissingModel(error)) {
      const alternative = alternateRoute(settings, selected, cfg);
      if (alternative) {
        return streamChat({
          settings,
          route: alternative,
          tier,
          system,
          user,
          onDelta,
          signal,
          temperature,
          maxTokens,
          tools: toolDefs,
          toolChoice,
          retried: true,
        });
      }
    }
    throw error;
  } finally {
    recordUsage({
      settings,
      usage,
      estimate: inputEstimate + estimateTokens(text),
      provider: selected.provider,
      model,
      label: tier,
    });
    cleanup();
  }
}

export async function testProvider(settings, providerId) {
  const cfg = providerSettings(settings, providerId);
  if (!cfg) throw new Error('Unknown provider');
  if (!providerReady(settings, providerId)) throw new Error('No API key configured');
  const result = await streamChat({
    settings,
    route: {
      provider: providerId,
      model: cfg.defaultModel,
      ready: true,
      adapter: cfg.adapter,
    },
    system: 'You are a connectivity test. Reply with exactly: OK',
    user: 'Reply with exactly: OK',
    maxTokens: 12,
    temperature: 0,
  });
  return { ok: true, provider: cfg.label, model: cfg.defaultModel, reply: result.text.trim().slice(0, 80) };
}
