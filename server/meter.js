// Token meter: every outbound model call is estimated, reserved against a
// rolling minute/day window, and recorded. Agents wait for capacity instead of
// failing on 429s; a daily budget is a hard stop with a readable message.

const DEFAULTS = {
  enabled: true,
  requestsPerMinute: 60,
  tokensPerMinute: 90000,
  tokensPerDay: 4000000,
  maxWaitMs: 60000,
};

const MINUTE = 60_000;
const DAY = 86_400_000;

/** @type {{ at: number, tokens: number, provider: string, model: string, calls: number }[]} */
let events = [];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function clamp(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

export function meterLimits(settings) {
  const raw = settings?.meter || {};
  return {
    enabled: raw.enabled !== false,
    requestsPerMinute: Math.round(clamp(raw.requestsPerMinute, DEFAULTS.requestsPerMinute, 1, 100000)),
    tokensPerMinute: Math.round(clamp(raw.tokensPerMinute, DEFAULTS.tokensPerMinute, 100, 100000000)),
    tokensPerDay: Math.round(clamp(raw.tokensPerDay, DEFAULTS.tokensPerDay, 100, 10000000000)),
    maxWaitMs: Math.round(clamp(raw.maxWaitMs, DEFAULTS.maxWaitMs, 0, 600000)),
  };
}

export function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text || '').length / 3.6));
}

function prune() {
  const cutoff = Date.now() - DAY;
  if (events.length && events[0].at < cutoff) {
    events = events.filter((event) => event.at >= cutoff);
  }
  if (events.length > 20000) events = events.slice(-20000);
}

function usageSince(windowMs) {
  const cutoff = Date.now() - windowMs;
  let tokens = 0;
  let requests = 0;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index].at < cutoff) break;
    tokens += events[index].tokens;
    requests += events[index].calls;
  }
  return { tokens, requests };
}

export function resetMeter() {
  events = [];
}

/**
 * Wait until `estimate` tokens fit in the current window, then return.
 * Throws only when the daily budget is exhausted or the wait would exceed the
 * configured ceiling — never silently exceeds a limit.
 */
export async function reserveCall({ settings, estimate = 0, label = '' }) {
  const limits = meterLimits(settings);
  if (!limits.enabled) return { waitedMs: 0, limits };

  const need = Math.max(1, Math.round(estimate));
  const started = Date.now();
  prune();

  for (;;) {
    const minute = usageSince(MINUTE);
    const day = usageSince(DAY);

    if (day.tokens + need > limits.tokensPerDay) {
      throw new Error(
        `Token meter: today's budget of ${limits.tokensPerDay.toLocaleString()} tokens is exhausted${
          label ? ` (${label})` : ''
        }. Raise it in Settings → Execution, or switch to Simulation.`
      );
    }

    if (minute.tokens + need <= limits.tokensPerMinute && minute.requests + 1 <= limits.requestsPerMinute) {
      return { waitedMs: Date.now() - started, limits };
    }

    const oldest = events.find((event) => event.at > Date.now() - MINUTE);
    const waitMs = oldest ? Math.max(250, MINUTE - (Date.now() - oldest.at) + 60) : 500;
    const elapsed = Date.now() - started;
    if (elapsed + waitMs > limits.maxWaitMs) {
      throw new Error(
        `Token meter: ${label || 'this call'} needs ${need.toLocaleString()} tokens but the window is at ${
          minute.tokens.toLocaleString()
        }/${limits.tokensPerMinute.toLocaleString()} per minute. Waited ${Math.round(
          elapsed / 1000
        )}s — raise the limits in Settings → Execution.`
      );
    }
    await sleep(Math.min(waitMs, 5000));
  }
}

/** Record what a call actually used (falls back to an estimate). */
export function recordUsage({ settings, usage = null, estimate = 0, provider = '', model = '', label = '' }) {
  const tokens = usage
    ? Math.max(0, (Number(usage.input) || 0) + (Number(usage.output) || 0))
    : Math.max(0, Math.round(estimate));
  events.push({
    at: Date.now(),
    tokens,
    calls: 1,
    provider: provider || 'unknown',
    model: model || '',
    label,
  });
  prune();
  return tokens;
}

/** Meters safe to send to the UI. */
export function meterSnapshot(settings) {
  const limits = meterLimits(settings);
  prune();
  const minute = usageSince(MINUTE);
  const hour = usageSince(60 * MINUTE);
  const day = usageSince(DAY);

  const byProvider = new Map();
  const cutoff = Date.now() - DAY;
  for (const event of events) {
    if (event.at < cutoff) continue;
    const entry = byProvider.get(event.provider) || { provider: event.provider, tokens: 0, calls: 0 };
    entry.tokens += event.tokens;
    entry.calls += event.calls;
    byProvider.set(event.provider, entry);
  }

  const pct = (used, limit) => (limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0);

  return {
    limits,
    minute: {
      tokens: minute.tokens,
      requests: minute.requests,
      tokenPct: pct(minute.tokens, limits.tokensPerMinute),
      requestPct: pct(minute.requests, limits.requestsPerMinute),
    },
    hour: { tokens: hour.tokens, requests: hour.requests },
    day: {
      tokens: day.tokens,
      requests: day.requests,
      tokenPct: pct(day.tokens, limits.tokensPerDay),
    },
    providers: [...byProvider.values()].sort((a, b) => b.tokens - a.tokens).slice(0, 6),
  };
}
