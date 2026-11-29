// Single entry point for model calls made by the conductor and workers. Tests
// replace the runner with a scripted one so the whole agent loop can be proven
// without network access or credits.

import { liveCapable, resolveRoute, streamChat } from './ai.js';
import { getSettings } from './store.js';

let override = null;

export function setModelRunner(runner) {
  override = typeof runner === 'function' ? runner : null;
}

export function clearModelRunner() {
  override = null;
}

export function liveMode(settings = getSettings()) {
  return settings.mode !== 'simulation' && liveCapable(settings);
}

export async function runModel({
  tier = 'specialist',
  system,
  user,
  onDelta,
  signal,
  temperature,
  maxTokens,
  tools,
  toolChoice,
}) {
  if (override) {
    return override({ tier, system, user, onDelta, signal, temperature, maxTokens, tools, toolChoice });
  }
  const settings = getSettings();
  const route = resolveRoute(settings, tier);
  return streamChat({
    settings,
    route,
    tier,
    system,
    user,
    onDelta,
    signal,
    temperature,
    maxTokens,
    tools,
    toolChoice,
  });
}
