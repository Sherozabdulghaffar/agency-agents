// Central configuration: AI providers, model tiers, default settings.
// Keys are never sent to the browser; they live in studio/data/state.json
// or in the environment of the server process.

export const PROVIDER_CATALOG = {
  openai: {
    id: 'openai',
    label: 'OpenAI',
    adapter: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    env: 'OPENAI_API_KEY',
    models: ['gpt-4o-mini', 'gpt-4o', 'o4-mini'],
    hint: 'GPT models via the standard Chat Completions API.',
  },
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic',
    adapter: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    env: 'ANTHROPIC_API_KEY',
    models: ['claude-sonnet-4-5', 'claude-3-7-sonnet-latest', 'claude-3-5-haiku-latest'],
    hint: 'Claude models via the Messages API.',
  },
  google: {
    id: 'google',
    label: 'Google Gemini',
    adapter: 'google',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    env: 'GEMINI_API_KEY',
    models: ['gemini-2.0-flash', 'gemini-2.5-pro', 'gemini-2.5-flash'],
    hint: 'Gemini via the Generative Language API.',
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    adapter: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    env: 'OPENROUTER_API_KEY',
    models: ['openai/gpt-4o-mini', 'anthropic/claude-sonnet-4.5', 'meta-llama/llama-3.3-70b-instruct'],
    hint: 'One key, hundreds of models. Great for routing agents across vendors.',
  },
  groq: {
    id: 'groq',
    label: 'Groq',
    adapter: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
    env: 'GROQ_API_KEY',
    // Groq shut down llama-3.3-70b-versatile and llama-3.1-8b-instant for
    // free/developer tiers on 2026-08-16; naming them returns 404 model_not_found.
    models: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'],
    hint: 'Very fast open-model inference for high-volume specialist steps.',
  },
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    adapter: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    env: 'DEEPSEEK_API_KEY',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    hint: 'Low-cost reasoning and chat models.',
  },
  ollama: {
    id: 'ollama',
    label: 'Ollama (local)',
    adapter: 'openai',
    baseUrl: 'http://localhost:11434/v1',
    env: 'OLLAMA_API_KEY',
    models: ['llama3.2', 'qwen2.5:14b', 'mistral'],
    hint: 'Runs on your machine. No key required.',
  },
  custom: {
    id: 'custom',
    label: 'Custom endpoint',
    adapter: 'openai',
    baseUrl: 'https://your-host/v1',
    env: 'CUSTOM_AI_API_KEY',
    models: ['your-model'],
    hint: 'Any OpenAI-compatible endpoint (vLLM, LM Studio, a gateway…).',
  },
};

export const TIERS = {
  lead: {
    label: 'Lead',
    description: 'Orchestration, product, architecture and strategy steps.',
    fallback: { provider: 'openai', model: 'gpt-4o' },
  },
  specialist: {
    label: 'Specialist',
    description: 'Domain execution — engineering, design, marketing, GIS, finance.',
    fallback: { provider: 'openai', model: 'gpt-4o-mini' },
  },
  reviewer: {
    label: 'Reviewer',
    description: 'Quality gates and evidence-based certification.',
    fallback: { provider: 'openai', model: 'gpt-4o' },
  },
  fast: {
    label: 'Fast',
    description: 'Planner and lightweight classification calls.',
    fallback: { provider: 'openai', model: 'gpt-4o-mini' },
  },
};

function defaultProviders() {
  return Object.fromEntries(
    Object.values(PROVIDER_CATALOG).map((p) => [
      p.id,
      { apiKey: '', baseUrl: p.baseUrl, model: p.models[0] },
    ])
  );
}

export const DEFAULT_SETTINGS = {
  mode: 'auto', // auto | live | simulation
  providers: defaultProviders(),
  routing: {
    lead: { ...TIERS.lead.fallback },
    specialist: { ...TIERS.specialist.fallback },
    reviewer: { ...TIERS.reviewer.fallback },
    fast: { ...TIERS.fast.fallback },
  },
  planner: { autoTeam: true, includeGate: true, requirePromptApproval: true },
  meter: {
    enabled: true,
    requestsPerMinute: 60,
    tokensPerMinute: 90000,
    tokensPerDay: 4000000,
    maxWaitMs: 60000,
  },
  app: {
    name: 'AGENCY OS',
    tagline: 'multi-agent control',
    owner: 'SHAHROZ',
    credit: 'Made with ❤️ by SHAHROZ',
    accent: 'lime',
    theme: 'light',
    density: 'comfortable',
    reduceMotion: false,
    showGrid: true,
  },
  execution: {
    concurrency: 4,
    maxAttempts: 2,
    temperature: 0.55,
    gateTemperature: 0.25,
    maxTokens: 3200,
    gateMaxTokens: 2400,
    autoRemediate: true,
    maxRemediations: 1,
    // Cognitive layer: agents read the real workspace and repair their own work.
    toolUse: true,
    selfCritique: true,
    maxRevisions: 1,
    // No guesswork: ask the operator for missing facts before dispatch, and let
    // a specialist escalate one blocking question mid-delivery.
    clarify: true,
    maxQuestions: 3,
    maxAgentQuestions: 2,
    // The Lead agent's own loop. Limits pause the mission instead of truncating.
    conductor: {
      maxActions: 30,
      maxTokens: 120000,
      wallClockMs: 45 * 60000,
      concurrency: 3,
      autoReview: true,
      // The agent runs on this computer with a real shell by default: any
      // program, downloads, cmd/PowerShell, Chrome and the rest of the desktop.
      fullComputer: true,
      commandAllowlist: [],
    },
  },
};
