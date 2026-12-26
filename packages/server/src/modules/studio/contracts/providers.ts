/**
 * Provider registry — single source of truth for both frontend and backend.
 * Synced from hermes-agent hermes_cli/models.py _PROVIDER_MODELS.
 */

import { APIKEY_ORIGIN } from './api-relay'

export const RETIRED_PROVIDER_MESSAGE = 'OpenCode Free is no longer supported. Use OpenCode Zen or OpenCode Go with an API key.'

export function isRetiredProvider(provider: string): boolean {
  return provider.trim() === 'opencode-free'
}

export function assertProviderAvailable(provider: string): void {
  if (isRetiredProvider(provider)) {
    throw Object.assign(new Error(RETIRED_PROVIDER_MESSAGE), { status: 400 })
  }
}

/** Curate discovered built-in catalogs only; configured/custom IDs are added by callers. */
export function currentMiniMaxCatalogModels(provider: string, baseUrl: string, models: string[]): string[] {
  provider = provider.replace(/^custom:/, '')
  const preset = PROVIDER_PRESETS.find(candidate => candidate.value === provider)
  const normalizeUrl = (url: string) => url.replace(/\/+$/, '').replace(/\/v1$/, '')
  const directMiniMax = ['minimax', 'minimax-cn', 'minimax-oauth'].includes(provider) &&
    /^https:\/\/api\.(?:minimax\.io|minimaxi\.com)\/(?:anthropic(?:\/v1)?|v1)\/?$/.test(baseUrl)
  if (!preset || (!directMiniMax && normalizeUrl(preset.base_url) !== normalizeUrl(baseUrl))) return [...models]
  const current = models.filter(model =>
    !/^(?:(?:minimax|minimaxai)\/)?minimax-m\d/i.test(model) ||
    /^(?:(?:minimax|minimaxai)\/)?minimax-(?:m3|m3\.1-flash(?::free|-free)?)$/i.test(model))
  if (provider === 'minimax' || provider === 'minimax-cn') {
    return [...new Set([...preset.models, ...current])]
  }
  // Keep unrelated model positions stable while recommending Flash before M3.
  const isMiniMax = (model: string) => /^(?:(?:minimax|minimaxai)\/)?minimax-m\d/i.test(model)
  const miniMaxModels = current.filter(isMiniMax)
    .sort((left, right) => Number(/m3\.1-flash/i.test(right)) - Number(/m3\.1-flash/i.test(left)))
  return current.map(model => isMiniMax(model) ? miniMaxModels.shift()! : model)
}

export type ProviderApiMode = 'chat_completions' | 'codex_responses' | 'anthropic_messages' | 'bedrock_converse' | 'codex_app_server'

export interface ProviderPreset {
  label: string
  value: string
  base_url: string
  models: string[]
  builtin: boolean
  api_mode?: ProviderApiMode
  // Catalog metadata only; existing Hermes configuration writers use api_mode.
  catalog_api_mode: ProviderApiMode | 'per_model'
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    label: 'Codex-apikey.fan',
    value: 'fun-codex',
    builtin: true,
    base_url: `${APIKEY_ORIGIN}/v1`,
    api_mode: 'codex_responses',
    catalog_api_mode: 'codex_responses',
    models: [
      'gpt-5.5',
      'gpt-5.4',
      'gpt-5.4-mini',
      'gpt-5.3-codex',
      'gpt-5.3-codex-spark',
    ],
  },
  {
    label: 'Claude-apikey.fan',
    value: 'fun-claude',
    builtin: true,
    base_url: APIKEY_ORIGIN,
    api_mode: "anthropic_messages",
    catalog_api_mode: "anthropic_messages",
    models: [
      'claude-opus-4-8',
      'claude-opus-4-7',
      'claude-opus-4-6',
      'claude-sonnet-4-6',
      'claude-haiku-4-5'
    ],
  },
  {
    label: 'LM Studio',
    value: 'lmstudio',
    builtin: true,
    base_url: 'http://127.0.0.1:1234/v1',
    api_mode: 'chat_completions',
    catalog_api_mode: 'chat_completions',
    models: [],
  },
  {
    label: 'Anthropic',
    value: 'anthropic',
    builtin: true,
    base_url: 'https://api.anthropic.com',
    api_mode: 'anthropic_messages',
    catalog_api_mode: 'anthropic_messages',
    models: [
      'claude-fable-5',
      'claude-opus-4-8',
      'claude-opus-4-7',
      'claude-opus-4-6',
      'claude-sonnet-4-6',
      'claude-opus-4-5-20251101',
      'claude-sonnet-4-5-20250929',
      'claude-opus-4-20250514',
      'claude-sonnet-4-20250514',
      'claude-haiku-4-5-20251001',
    ],
  },
  {
    label: 'Claude OAuth',
    value: 'claude-oauth',
    builtin: true,
    base_url: 'https://api.anthropic.com',
    api_mode: 'anthropic_messages',
    catalog_api_mode: 'anthropic_messages',
    models: [
      'claude-fable-5',
      'claude-opus-4-8',
      'claude-opus-4-7',
      'claude-opus-4-6',
      'claude-sonnet-4-6',
      'claude-haiku-4-5',
    ],
  },
  {
    label: 'Google AI Studio',
    value: 'gemini',
    builtin: true,
    base_url: 'https://generativelanguage.googleapis.com/v1beta/openai',
    catalog_api_mode: 'chat_completions',
    models: [
      'gemini-3.1-pro-preview',
      'gemini-3-pro-preview',
      'gemini-3.5-flash',
      'gemini-3.1-flash-lite-preview',
    ],
  },
  {
    label: 'DeepSeek',
    value: 'deepseek',
    builtin: true,
    base_url: 'https://api.deepseek.com',
    catalog_api_mode: 'chat_completions',
    models: ['deepseek-v4-pro', 'deepseek-v4-flash', 'deepseek-chat', 'deepseek-reasoner'],
  },
  {
    label: 'Z.AI / GLM',
    value: 'zai',
    builtin: true,
    base_url: 'https://api.z.ai/api/paas/v4',
    catalog_api_mode: 'chat_completions',
    models: [
      'glm-5.2',
      'glm-5.1',
      'glm-5',
      'glm-5v-turbo',
      'glm-5-turbo',
      'glm-4.7',
      'glm-4.5',
      'glm-4.5-flash',
    ],
  },
  {
    label: 'GLM-Coding-Plan',
    value: 'glm',
    builtin: true,
    base_url: 'https://open.bigmodel.cn/api/coding/paas/v4',
    catalog_api_mode: 'chat_completions',
    models: [
      'glm-5.2',
      'glm-5.1',
      'glm-5v-turbo',
      'glm-4.7',
    ],
  },
  {
    label: 'Kimi for Coding',
    value: 'kimi-coding',
    builtin: true,
    base_url: 'https://api.kimi.com/coding/v1',
    catalog_api_mode: 'chat_completions',
    models: [
      'kimi-k2.7-code',
      'kimi-k2.6',
      'kimi-k2.5',
      'kimi-for-coding',
      'kimi-k2-thinking',
      'kimi-k2-thinking-turbo',
      'kimi-k2-turbo-preview',
      'kimi-k2-0905-preview',
    ],
  },
  {
    label: 'Kimi for Coding China',
    value: 'kimi-coding-cn',
    builtin: true,
    base_url: 'https://api.kimi.cn/coding/v1',
    catalog_api_mode: 'chat_completions',
    models: [
      'kimi-k2.6',
      'kimi-k2.5',
      'kimi-k2-thinking',
      'kimi-k2-turbo-preview',
      'kimi-k2-0905-preview',
    ],
  },
  {
    label: 'xAI',
    value: 'xai',
    builtin: true,
    base_url: 'https://api.x.ai/v1',
    catalog_api_mode: 'codex_responses',
    models: [
      'grok-build-0.1',
      'grok-composer-2.5-fast',
      'grok-4.5',
      'grok-4.3',
      'grok-4.20-0309-reasoning',
      'grok-4.20-0309-non-reasoning',
      'grok-4.20-multi-agent-0309',
    ],
  },
  {
    label: 'xAI Grok OAuth (SuperGrok Subscription)',
    value: 'xai-oauth',
    builtin: true,
    base_url: 'https://api.x.ai/v1',
    catalog_api_mode: 'codex_responses',
    models: [
      'grok-build-0.1',
      'grok-composer-2.5-fast',
      'grok-4.5',
      'grok-4.3',
      'grok-4.20-0309-reasoning',
      'grok-4.20-0309-non-reasoning',
      'grok-4.20-multi-agent-0309',
    ],
  },
  {
    label: 'Qwen OAuth (Portal)',
    value: 'qwen-oauth',
    builtin: true,
    base_url: 'https://portal.qwen.ai/v1',
    api_mode: 'chat_completions',
    catalog_api_mode: 'chat_completions',
    models: [
      'qwen3.5-plus',
      'qwen3-coder-plus',
      'qwen3-coder-next',
    ],
  },
  {
    label: 'MiniMax',
    value: 'minimax',
    builtin: true,
    base_url: 'https://api.minimax.io/anthropic/v1',
    api_mode: 'anthropic_messages',
    catalog_api_mode: 'anthropic_messages',
    models: ['MiniMax-M3.1-Flash', 'MiniMax-M4', 'MiniMax-M3'],
  },
  {
    label: 'MiniMax Coding Plan (OAuth)',
    value: 'minimax-oauth',
    builtin: true,
    base_url: 'https://api.minimax.io/anthropic',
    api_mode: 'anthropic_messages',
    catalog_api_mode: 'anthropic_messages',
    models: ['MiniMax-M3'],
  },
  {
    label: 'MiniMax (China)',
    value: 'minimax-cn',
    builtin: true,
    base_url: 'https://api.minimaxi.com/anthropic/v1',
    api_mode: 'anthropic_messages',
    catalog_api_mode: 'anthropic_messages',
    models: ['MiniMax-M3.1-Flash', 'MiniMax-M4', 'MiniMax-M3'],
  },
  {
    label: 'Alibaba Cloud',
    value: 'alibaba',
    builtin: true,
    base_url: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    catalog_api_mode: 'chat_completions',
    models: [
      'qwen3.7-max',
      'qwen3.6-plus',
      'kimi-k2.5',
      'qwen3.5-plus',
      'qwen3-coder-plus',
      'qwen3-coder-next',
      'glm-5',
      'glm-4.7',
    ],
  },
  {
    label: 'Alibaba Cloud (Coding Plan)',
    value: 'alibaba-coding-plan',
    builtin: true,
    // NOTE: This is the international (intl) DashScope endpoint, matching upstream
    // hermes-agent (auth.py:255). Mainland China DashScope accounts (sk-sp-* keys
    // issued by dashscope.aliyun.com) must override via ALIBABA_CODING_PLAN_BASE_URL=
    // https://coding.dashscope.aliyuncs.com/v1 (no -intl), since the -intl endpoint
    // returns HTTP 401 for those keys.
    base_url: 'https://coding-intl.dashscope.aliyuncs.com/v1',
    catalog_api_mode: 'chat_completions',
    models: [
      'qwen3.7-max',
      'qwen3.7-plus',
      'qwen3.6-plus',
      'qwen3.5-plus',
      'qwen3-coder-plus',
      'qwen3-coder-next',
      'kimi-k2.5',
      'glm-5',
      'glm-4.7',
    ],
  },
  {
    label: 'Hugging Face',
    value: 'huggingface',
    builtin: true,
    base_url: 'https://router.huggingface.co/v1',
    catalog_api_mode: 'chat_completions',
    models: [
      'moonshotai/Kimi-K2.5',
      'Qwen/Qwen3.5-397B-A17B',
      'Qwen/Qwen3.5-35B-A3B',
      'deepseek-ai/DeepSeek-V3.2',
      'zai-org/GLM-5',
      'XiaomiMiMo/MiMo-V2-Flash',
      'moonshotai/Kimi-K2-Thinking',
      'moonshotai/Kimi-K2.6',
    ],
  },
  {
    label: 'NVIDIA',
    value: 'nvidia',
    builtin: true,
    base_url: 'https://integrate.api.nvidia.com/v1',
    catalog_api_mode: 'chat_completions',
    models: [
      'nvidia/nemotron-3-ultra-550b-a55b',
      'nvidia/nemotron-3-super-120b-a12b',
      'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
      'z-ai/glm-5.2',
      'moonshotai/kimi-k2.6',
      'minimaxai/minimax-m3',
    ],
  },
  {
    label: 'NovitaAI',
    value: 'novita',
    builtin: true,
    base_url: 'https://api.novita.ai/openai',
    catalog_api_mode: 'chat_completions',
    models: [
      'moonshotai/kimi-k2.5',
      'zai-org/glm-5',
      'deepseek/deepseek-v3-0324',
      'deepseek/deepseek-r1-0528',
      'qwen/qwen3-235b-a22b-fp8',
    ],
  },
  {
    label: 'GMI Cloud',
    value: 'gmi',
    builtin: true,
    base_url: 'https://api.gmi-serving.com/v1',
    catalog_api_mode: 'chat_completions',
    models: [
      'zai-org/GLM-5.1-FP8',
      'deepseek-ai/DeepSeek-V3.2',
      'moonshotai/Kimi-K2.5',
      'google/gemini-3.1-flash-lite-preview',
      'anthropic/claude-sonnet-4.6',
      'openai/gpt-5.4',
    ],
  },
  {
    label: 'Xiaomi Token Plan',
    value: 'xiaomi-token-plan',
    builtin: true,
    base_url: 'https://token-plan-sgp.xiaomimimo.com/v1',
    catalog_api_mode: 'chat_completions',
    models: [
      'mimo-v2-omni',
      'mimo-v2-pro',
      'mimo-v2-tts',
      'mimo-v2.5',
      'mimo-v2.5-pro',
      'mimo-v2.5-tts',
      'mimo-v2.5-tts-voiceclone',
      'mimo-v2.5-tts-voicedesign',
    ],
  },
  {
    label: 'Xiaomi MiMo',
    value: 'xiaomi',
    builtin: true,
    base_url: 'https://api.xiaomimimo.com/v1',
    catalog_api_mode: 'chat_completions',
    models: [
      'mimo-v2.5-pro',
      'mimo-v2.5',
      'mimo-v2-pro',
      'mimo-v2-omni',
      'mimo-v2-flash',
    ],
  },
  {
    label: 'Kilo Code',
    value: 'kilocode',
    builtin: true,
    base_url: 'https://api.kilo.ai/api/gateway',
    catalog_api_mode: 'chat_completions',
    models: [
      'anthropic/claude-opus-4.6',
      'anthropic/claude-sonnet-4.6',
      'openai/gpt-5.4',
      'google/gemini-3-pro-preview',
      'google/gemini-3-flash-preview',
    ],
  },
  {
    label: 'Tencent TokenHub',
    value: 'tencent-tokenhub',
    builtin: true,
    base_url: 'https://tokenhub.tencentmaas.com/v1',
    catalog_api_mode: 'chat_completions',
    models: ['hy3-preview'],
  },
  {
    label: 'Vercel AI Gateway',
    value: 'ai-gateway',
    builtin: true,
    base_url: 'https://ai-gateway.vercel.sh/v1',
    catalog_api_mode: 'chat_completions',
    models: [
      'moonshotai/kimi-k2.6',
      'alibaba/qwen3.6-plus',
      'zai/glm-5.1',
      'anthropic/claude-sonnet-4.6',
      'anthropic/claude-opus-4.7',
      'anthropic/claude-opus-4.6',
      'anthropic/claude-haiku-4.5',
      'openai/gpt-5.4',
      'openai/gpt-5.4-mini',
      'openai/gpt-5.3-codex',
      'google/gemini-3.1-pro-preview',
      'google/gemini-3-flash',
      'google/gemini-3.1-flash-lite-preview',
      'xai/grok-4.20-reasoning',
    ],
  },
  {
    label: 'CLIProxyAPI',
    value: 'cliproxyapi',
    builtin: true,
    base_url: 'http://127.0.0.1:8317/v1',
    catalog_api_mode: 'chat_completions',
    models: [
      'gpt-5.5',
      'gpt-5-codex',
      'claude-sonnet-4-6',
      'claude-sonnet-4-5-20250929',
      'gemini-3.1-pro-preview',
      'gemini-2.5-pro',
    ],
  },
  {
    label: 'OpenCode Zen',
    value: 'opencode-zen',
    builtin: true,
    base_url: 'https://opencode.ai/zen/v1',
    catalog_api_mode: 'per_model',
    models: [
      'kimi-k2.5',
      'kimi-k2.6',
      'gpt-5.5',
      'gpt-5.5-pro',
      'gpt-5.4-pro',
      'gpt-5.4',
      'gpt-5.4-mini',
      'gpt-5.4-nano',
      'gpt-5.3-codex',
      'gpt-5.3-codex-spark',
      'gpt-5.2',
      'gpt-5.2-codex',
      'gpt-5.1',
      'gpt-5.1-codex',
      'gpt-5.1-codex-max',
      'gpt-5.1-codex-mini',
      'gpt-5',
      'gpt-5-codex',
      'gpt-5-nano',
      'claude-fable-5',
      'claude-opus-4-8',
      'claude-opus-4-7',
      'claude-opus-4-6',
      'claude-opus-4-5',
      'claude-opus-4-1',
      'claude-sonnet-4-6',
      'claude-sonnet-4-5',
      'claude-sonnet-4',
      'claude-haiku-4-5',
      'gemini-3.5-flash',
      'gemini-3.1-pro',
      'gemini-3-flash',
      'minimax-m3.1-flash-free',
      'minimax-m3',
      'glm-5.2',
      'glm-5.1',
      'glm-5',
      'kimi-k2.7-code',
      'deepseek-v4-pro',
      'deepseek-v4-flash',
      'deepseek-v4-flash-free',
      'qwen3.7-plus',
      'qwen3.6-plus',
      'qwen3.5-plus',
      'grok-build-0.1',
      'big-pickle',
      'mimo-v2.5-free',
      'north-mini-code-free',
      'nemotron-3-ultra-free',
    ],
  },
  {
    label: 'OpenCode Go',
    value: 'opencode-go',
    builtin: true,
    base_url: 'https://opencode.ai/zen/go/v1',
    catalog_api_mode: 'per_model',
    models: [
      'kimi-k2.7-code',
      'kimi-k2.6',
      'kimi-k2.5',
      'glm-5.2',
      'glm-5.1',
      'glm-5',
      'mimo-v2.5-pro',
      'mimo-v2.5',
      'mimo-v2-pro',
      'mimo-v2-omni',
      'minimax-m3',
      'deepseek-v4-pro',
      'deepseek-v4-flash',
      'qwen3.7-max',
      'qwen3.7-plus',
      'qwen3.6-plus',
      'qwen3.5-plus',
    ],
  },
  {
    label: 'LongCat',
    value: 'longcat',
    builtin: true,
    base_url: 'https://api.longcat.chat/openai',
    api_mode: 'codex_responses',
    catalog_api_mode: 'codex_responses',
    models: ['LongCat-Flash-Lite', 'LongCat-2.0-Preview'],
  },
  {
    label: 'OpenAI Codex',
    value: 'openai-codex',
    builtin: true,
    base_url: 'https://chatgpt.com/backend-api/codex',
    catalog_api_mode: 'codex_responses',
    models: [
      'gpt-5.6-sol',
      'gpt-5.6-sol-pro',
      'gpt-5.6-terra',
      'gpt-5.6-terra-pro',
      'gpt-5.6-luna',
      'gpt-5.6-luna-pro',
      'gpt-5.5',
      'gpt-5.4-mini',
      'gpt-5.4',
      'gpt-5.3-codex',
      'gpt-5.3-codex-spark',
    ],
  },
  {
    label: 'OpenAI API',
    value: 'openai-api',
    builtin: true,
    base_url: 'https://api.openai.com/v1',
    api_mode: 'codex_responses',
    catalog_api_mode: 'codex_responses',
    models: [
      'gpt-5.6-sol',
      'gpt-5.6-sol-pro',
      'gpt-5.6-terra',
      'gpt-5.6-terra-pro',
      'gpt-5.6-luna',
      'gpt-5.6-luna-pro',
      'gpt-5.5',
      'gpt-5.5-pro',
      'gpt-5.4',
      'gpt-5.4-mini',
      'gpt-5.4-nano',
      'gpt-5-mini',
      'gpt-5.3-codex',
      'gpt-4.1',
      'gpt-4o',
      'gpt-4o-mini',
    ],
  },
  {
    label: 'Arcee AI',
    value: 'arcee',
    builtin: true,
    base_url: 'https://api.arcee.ai/api/v1',
    catalog_api_mode: 'chat_completions',
    models: ['trinity-large-thinking', 'trinity-large-preview', 'trinity-mini'],
  },
  {
    label: 'Nous Portal',
    value: 'nous',
    builtin: true,
    base_url: 'https://inference-api.nousresearch.com/v1',
    catalog_api_mode: 'chat_completions',
    // Ordered fallback catalog pinned from hermes_cli/models.py at
    // 4281151ae859241351ba14d8c7682dc67ff4c126 and mirrored by the docs
    // model catalog (SHA256 bab0d42038f84f44e0673e347f18f1c347daab599ce78128ed237763638b038e).
    // The portal recommendation endpoint is live input, not this manifest's SOT.
    models: [
      'anthropic/claude-fable-5',
      'anthropic/claude-opus-4.8',
      'anthropic/claude-sonnet-5',
      'anthropic/claude-haiku-4.5',
      'openai/gpt-5.6-sol',
      'openai/gpt-5.6-sol-pro',
      'openai/gpt-5.6-terra',
      'openai/gpt-5.6-terra-pro',
      'openai/gpt-5.6-luna',
      'openai/gpt-5.6-luna-pro',
      'openai/gpt-5.5',
      'openai/gpt-5.5-pro',
      'openai/gpt-5.4-mini',
      'google/gemini-3-pro-preview',
      'google/gemini-3.1-pro-preview',
      'google/gemini-3.5-flash',
      'x-ai/grok-4.5',
      'deepseek/deepseek-v4-pro',
      'deepseek/deepseek-v4-flash',
      'qwen/qwen3.7-max',
      'qwen/qwen3.7-plus',
      'qwen/qwen3.6-35b-a3b',
      'moonshotai/kimi-k2.6',
      'moonshotai/kimi-k2.7-code',
      'minimax/minimax-m3',
      'z-ai/glm-5.2',
      'z-ai/glm-5.1',
      'xiaomi/mimo-v2.5-pro',
      'tencent/hy3',
      'stepfun/step-3.7-flash',
      'nvidia/nemotron-3-super-120b-a12b',
      'sakana/fugu-ultra',
    ],
  },
  {
    label: 'StepFun',
    value: 'stepfun',
    builtin: true,
    base_url: 'https://api.stepfun.ai/step_plan/v1',
    catalog_api_mode: 'chat_completions',
    models: ['step-3.7-flash', 'step-3.5-flash', 'step-3.5-flash-2603'],
  },
  {
    label: 'Ollama Cloud',
    value: 'ollama-cloud',
    builtin: true,
    base_url: 'https://ollama.com/v1',
    catalog_api_mode: 'chat_completions',
    models: [],
  },
  {
    label: 'OpenRouter',
    value: 'openrouter',
    builtin: true,
    base_url: 'https://openrouter.ai/api/v1',
    catalog_api_mode: 'chat_completions',
    models: [],
  },
  {
    label: 'TrustedRouter',
    value: 'trustedrouter',
    builtin: true,
    base_url: 'https://api.trustedrouter.com/v1',
    api_mode: 'chat_completions',
    catalog_api_mode: 'chat_completions',
    // Shown until "Fetch models" reads the live list.
    models: [
      'deepseek/deepseek-v4-flash',
      'deepseek/deepseek-v4-pro',
      'deepseek/deepseek-v4.1-flash',
      'anthropic/claude-fable-5.2',
      'anthropic/claude-opus-5.6',
      'anthropic/claude-sonnet-5.6',
      'anthropic/claude-haiku-5.5',
      'openai/gpt-6.3-astra',
      'openai/gpt-6.2-sol',
      'openai/gpt-6.1-terra',
      'openai/gpt-6-luna',
      'openai/gpt-oss-120b',
      'google/gemini-3.8-flash',
      'google/gemini-3.5-flash-lite',
      'google/gemini-3.1-pro-preview',
      'x-ai/grok-4.7',
      'meta/muse-spark-1.3',
      'mistralai/mistral-large-4',
      'mistralai/mistral-5-flash',
      'qwen/qwen4-max',
      'qwen/qwen3.8-flash',
      'qwen/qwen3-coder-next',
      'moonshotai/kimi-k3.1-pro',
      'moonshotai/kimi-k2.7-code',
      'minimax/minimax-m4',
      'minimax/minimax-m3.1-flash',
      'z-ai/glm-5.4',
      'z-ai/glm-5.3-flash',
      'xiaomi/mimo-v2.6-pro',
      'tencent/hy4',
      'stepfun/step-5',
    ],
  },
  {
    label: 'GitHub Copilot',
    value: 'copilot',
    builtin: true,
    base_url: 'https://api.githubcopilot.com',
    catalog_api_mode: 'per_model',
    models: [
      'gpt-5.5',
      'gpt-5.4',
      'gpt-5.4-mini',
      'gpt-5.4-nano',
      'gpt-5-mini',
      'gpt-5.3-codex',
      'claude-opus-4.8',
      'claude-opus-4.7',
      'claude-opus-4.6',
      'claude-opus-4.6-fast',
      'claude-opus-4.5',
      'claude-haiku-4.5',
      'claude-sonnet-4.6',
      'claude-sonnet-4.5',
      'gemini-2.5-pro',
      'gemini-3-flash',
      'gemini-3.1-pro',
      'gemini-3.5-flash',
      'raptor-mini',
    ],
  },
]

/** Build a Record<providerKey, models[]> for backend lookup */
export function buildProviderModelMap(): Record<string, string[]> {
  const map: Record<string, string[]> = {}
  for (const p of PROVIDER_PRESETS) {
    if (p.models.length > 0) {
      map[p.value] = p.models
    }
  }
  return map
}

/** Provider-specific protocol rules; callers retain the original model ID for requests. */
export function resolveProviderCatalogApiMode(provider: string, model = ''): ProviderApiMode | undefined {
  const preset = PROVIDER_PRESETS.find(item => item.value === provider)
  if (!preset) return undefined
  const mode = preset.catalog_api_mode
  if (mode !== 'per_model') return mode
  // Relays may prepend one or more namespaces, e.g. channel/openai/gpt-6.1-sol.
  const id = model.slice(model.lastIndexOf('/') + 1).trim().toLowerCase()
  if (!id) return undefined
  if (provider === 'copilot') {
    const major = /^gpt-(\d+)/.exec(id)?.[1]
    return major && Number(major) >= 5 && !id.startsWith('gpt-5-mini') ? 'codex_responses' : 'chat_completions'
  }
  if (provider === 'opencode-zen' || provider === 'opencode-go') {
    if (['gpt-', 'grok-', 'muse-spark'].some(prefix => id.startsWith(prefix))) return 'codex_responses'
    if (['claude-', 'qwen', 'union-alpha'].some(prefix => id.startsWith(prefix))
      || (provider === 'opencode-go' && id.startsWith('minimax-'))) return 'anthropic_messages'
    return 'chat_completions'
  }
  return undefined
}

function normalizedProviderEndpoint(baseUrl: string): string | undefined {
  try {
    const url = new URL(baseUrl)
    if (!['http:', 'https:'].includes(url.protocol) || url.search) return undefined
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
  } catch {
    return undefined
  }
}

const PROVIDER_ENDPOINTS = PROVIDER_PRESETS.map(preset => ({
  provider: preset.value,
  endpoint: normalizedProviderEndpoint(preset.base_url),
})).filter(candidate => candidate.endpoint)

/** Conservative defaults for automatic custom relays, never a claim of endpoint support. */
function resolveConversationModelApiMode(model: string, outputModalities?: string[]): ProviderApiMode | undefined {
  const id = model.slice(model.lastIndexOf('/') + 1).trim().toLowerCase()
  if (outputModalities?.length && !outputModalities.includes('text')) return undefined
  // Numeric GPT families include conversation aliases, but also dedicated media APIs.
  if (/(?:^|[-_.])(image|audio|realtime|transcribe|transcription|tts|embedding|search)(?:[-_.]|$)/.test(id)) return undefined
  if (/^gpt-(?:[4-9]|\d{2,})(?:\.\d+)*o?(?:-|$)/.test(id)) return 'codex_responses'
  if (/^claude-(?:(?:\d+-)*)(?:opus|sonnet|haiku)(?:-|$)/.test(id)) return 'anthropic_messages'
  return undefined
}

/** Known connection rules take priority over automatic custom-relay model defaults. */
export function resolveProviderConnectionApiMode(
  provider: string,
  baseUrl: string,
  model = '',
  outputModalities?: string[],
): ProviderApiMode | undefined {
  if (PROVIDER_PRESETS.some(preset => preset.value === provider)) {
    return resolveProviderCatalogApiMode(provider, model)
  }
  const endpoint = normalizedProviderEndpoint(baseUrl)
  if (!endpoint) return undefined
  const exact = PROVIDER_ENDPOINTS.filter(candidate => candidate.endpoint === endpoint)
  // Prefer the exact path: some relays expose different protocols at / and /v1.
  const matches = exact.length ? exact : PROVIDER_ENDPOINTS.filter(candidate => (
    candidate.endpoint!.replace(/\/v1$/, '') === endpoint.replace(/\/v1$/, '')
  ))
  const modes = new Set(matches.map(candidate => resolveProviderCatalogApiMode(candidate.provider, model)))
  if (matches.length) return modes.size === 1 ? modes.values().next().value : undefined
  return provider.startsWith('custom:') ? resolveConversationModelApiMode(model, outputModalities) : undefined
}
