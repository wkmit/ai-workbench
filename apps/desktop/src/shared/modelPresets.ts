import type { ModelOption, ModelProvider } from './types'

export interface ModelProviderPreset {
  label: string
  baseUrl: string
  requiresApiKey: boolean
  models: ModelOption[]
}

export const MODEL_PROVIDER_PRESETS: Record<ModelProvider, ModelProviderPreset> = {
  demo: {
    label: '演示模式（不请求真实模型）',
    baseUrl: '',
    requiresApiKey: false,
    models: [
      { id: 'demo', model: 'demo', label: '演示模型', description: '本地演示回复，不调用真实模型' }
    ]
  },
  deepseek: {
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com',
    requiresApiKey: true,
    models: [
      { id: 'deepseek-flash', model: 'deepseek-flash', label: 'DeepSeek-V4.1-Flash', description: '快速响应与日常任务' },
      { id: 'deepseek-v4-pro', model: 'deepseek-v4-pro', label: 'DeepSeek-V4-Pro', description: '复杂推理与长任务' }
    ]
  },
  openai: {
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    requiresApiKey: true,
    models: [
      { id: 'gpt-5.3', model: 'gpt-5.3', label: 'GPT-5.3', description: '通用旗舰模型' },
      { id: 'gpt-6.3', model: 'gpt-6.3', label: 'GPT-6.3', description: '新一代通用模型' },
      { id: 'gpt-4.1', model: 'gpt-4.1', label: 'GPT-4.1', description: '稳定通用模型' }
    ]
  },
  anthropic: {
    label: 'Anthropic Claude',
    baseUrl: 'https://api.anthropic.com/v1',
    requiresApiKey: true,
    models: [
      { id: 'claude-sonnet-4-5', model: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5', description: '综合能力与速度均衡' },
      { id: 'claude-opus-4-1', model: 'claude-opus-4-1', label: 'Claude Opus 4.1', description: '复杂推理与编码' },
      { id: 'claude-haiku-4-5', model: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', description: '轻量快速' }
    ]
  },
  gemini: {
    label: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    requiresApiKey: true,
    models: [
      { id: 'gemini-2.5-pro', model: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', description: '复杂推理与长上下文' },
      { id: 'gemini-2.5-flash', model: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', description: '快速通用' }
    ]
  },
  qwen: {
    label: '阿里通义千问（DashScope）',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    requiresApiKey: true,
    models: [
      { id: 'qwen-max', model: 'qwen-max', label: '通义千问 Max', description: '旗舰通用模型' },
      { id: 'qwen-plus', model: 'qwen-plus', label: '通义千问 Plus', description: '能力与成本均衡' },
      { id: 'qwen-turbo', model: 'qwen-turbo', label: '通义千问 Turbo', description: '轻量快速' }
    ]
  },
  moonshot: {
    label: '月之暗面 Kimi',
    baseUrl: 'https://api.moonshot.cn/v1',
    requiresApiKey: true,
    models: [
      { id: 'kimi-latest', model: 'kimi-latest', label: 'Kimi Latest', description: '长上下文通用模型' },
      { id: 'moonshot-v1-32k', model: 'moonshot-v1-32k', label: 'Moonshot v1 32K', description: '长文本处理' },
      { id: 'moonshot-v1-8k', model: 'moonshot-v1-8k', label: 'Moonshot v1 8K', description: '日常对话' }
    ]
  },
  zhipu: {
    label: '智谱 GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    requiresApiKey: true,
    models: [
      { id: 'glm-4.5', model: 'glm-4.5', label: 'GLM-4.5', description: '通用推理与工具调用' },
      { id: 'glm-4.5-air', model: 'glm-4.5-air', label: 'GLM-4.5 Air', description: '轻量高性价比' },
      { id: 'glm-4-plus', model: 'glm-4-plus', label: 'GLM-4 Plus', description: '稳定通用模型' }
    ]
  },
  doubao: {
    label: '字节豆包（火山方舟）',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    requiresApiKey: true,
    models: []
  },
  hunyuan: {
    label: '腾讯混元',
    baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1',
    requiresApiKey: true,
    models: [
      { id: 'hunyuan-turbos-latest', model: 'hunyuan-turbos-latest', label: '混元 Turbo S', description: '通用快速模型' },
      { id: 'hunyuan-t1-latest', model: 'hunyuan-t1-latest', label: '混元 T1', description: '深度推理' }
    ]
  },
  wenxin: {
    label: '百度文心（千帆）',
    baseUrl: 'https://qianfan.baidubce.com/v2',
    requiresApiKey: true,
    models: [
      { id: 'ernie-4.5-turbo-128k', model: 'ernie-4.5-turbo-128k', label: '文心 4.5 Turbo 128K', description: '长上下文通用模型' },
      { id: 'ernie-x1-turbo-32k', model: 'ernie-x1-turbo-32k', label: '文心 X1 Turbo', description: '深度推理' }
    ]
  },
  minimax: {
    label: 'MiniMax',
    baseUrl: 'https://api.minimaxi.com/v1',
    requiresApiKey: true,
    models: [
      { id: 'MiniMax-M2', model: 'MiniMax-M2', label: 'MiniMax M2', description: '通用与编码' },
      { id: 'MiniMax-M1', model: 'MiniMax-M1', label: 'MiniMax M1', description: '长上下文推理' }
    ]
  },
  xai: {
    label: 'xAI Grok',
    baseUrl: 'https://api.x.ai/v1',
    requiresApiKey: true,
    models: [
      { id: 'grok-4', model: 'grok-4', label: 'Grok 4', description: '复杂推理' },
      { id: 'grok-3', model: 'grok-3', label: 'Grok 3', description: '通用模型' }
    ]
  },
  mistral: {
    label: 'Mistral AI',
    baseUrl: 'https://api.mistral.ai/v1',
    requiresApiKey: true,
    models: [
      { id: 'mistral-large-latest', model: 'mistral-large-latest', label: 'Mistral Large', description: '旗舰通用模型' },
      { id: 'mistral-medium-latest', model: 'mistral-medium-latest', label: 'Mistral Medium', description: '均衡模型' },
      { id: 'codestral-latest', model: 'codestral-latest', label: 'Codestral', description: '代码生成' }
    ]
  },
  groq: {
    label: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    requiresApiKey: true,
    models: [
      { id: 'llama-3.3-70b-versatile', model: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B', description: '超快推理' },
      { id: 'openai/gpt-oss-120b', model: 'openai/gpt-oss-120b', label: 'GPT-OSS 120B', description: '开放权重推理模型' }
    ]
  },
  siliconflow: {
    label: '硅基流动 SiliconFlow',
    baseUrl: 'https://api.siliconflow.cn/v1',
    requiresApiKey: true,
    models: [
      { id: 'deepseek-ai/DeepSeek-V3.1', model: 'deepseek-ai/DeepSeek-V3.1', label: 'DeepSeek V3.1', description: '托管开源模型' },
      { id: 'Qwen/Qwen3-235B-A22B-Instruct-2507', model: 'Qwen/Qwen3-235B-A22B-Instruct-2507', label: 'Qwen3 235B', description: '托管 Qwen 模型' }
    ]
  },
  openrouter: {
    label: 'OpenRouter（多厂商聚合）',
    baseUrl: 'https://openrouter.ai/api/v1',
    requiresApiKey: true,
    models: []
  },
  ollama: {
    label: 'Ollama 本地模型',
    baseUrl: 'http://localhost:11434',
    requiresApiKey: false,
    models: []
  },
  custom: {
    label: '自定义 / 其它 OpenAI-compatible',
    baseUrl: 'https://api.openai.com/v1',
    requiresApiKey: true,
    models: [
      { id: 'gpt-5.3', model: 'gpt-5.3', label: 'GPT-5.3', description: '可编辑的自定义模型' },
      { id: 'gpt-6.3', model: 'gpt-6.3', label: 'GPT-6.3', description: '可编辑的自定义模型' }
    ]
  }
}

export function providerNeedsApiKey(provider: ModelProvider): boolean {
  return MODEL_PROVIDER_PRESETS[provider].requiresApiKey
}
