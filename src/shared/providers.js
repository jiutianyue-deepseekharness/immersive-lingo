/*
 * 沉浸译 · ImmersiveLingo
 * Provider presets. All endpoints are OpenAI Chat Completions compatible
 * unless `protocol` is "anthropic".
 *
 * These are starting points, not a guarantee: providers change model IDs and
 * endpoints. Use "刷新模型" / the custom fields when yours differs.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.ITProviders = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const PRESETS = [
    {
      id: 'google-free',
      name: 'Google 免费翻译',
      group: '免费',
      mark: 'G',
      protocol: 'google',
      baseUrl: 'https://translate.googleapis.com',
      modelsUrl: '',
      defaultModel: 'google-free',
      keyHint: '无需 Key',
      docs: 'https://translate.google.com/',
      note: '使用 Google 翻译的公共网页接口，无需 Key 和模型。免费接口可能限流或调整，Google 服务在部分地区需要代理。',
      suggestedModels: [],
      supportsModels: false,
      requiresKey: false
    },
    {
      id: 'microsoft-free',
      name: 'Microsoft 免费翻译',
      group: '免费',
      mark: 'M',
      protocol: 'microsoft',
      baseUrl: 'https://edge.microsoft.com',
      modelsUrl: '',
      defaultModel: 'microsoft-free',
      keyHint: '无需 Key',
      docs: 'https://www.microsoft.com/edge',
      note: '使用 Microsoft Edge 翻译的公共接口，无需 Key 和模型。免费接口可能限流或调整，请遵守服务商条款。',
      suggestedModels: [],
      supportsModels: false,
      requiresKey: false
    },
    {
      id: 'opencode-go',
      name: 'OpenCode Go',
      group: '推荐',
      mark: 'GO',
      protocol: 'openai',
      baseUrl: 'https://opencode.ai/inference/go/openai/v1',
      modelsUrl: 'https://opencode.ai/inference/go/v1/models',
      keyHint: 'oc_sk_…',
      sessionHeader: true,
      docs: 'https://opencode.ai/docs/console/go/',
      note: 'OpenCode Go 订阅专用网关。请求会自动附带稳定的 x-opencode-session。官方将该套餐定位为编程智能体流量，用于网页翻译前请自行确认套餐条款。',
      suggestedModels: [],
      supportsModels: true
    },
    {
      id: 'opencode-payg',
      name: 'OpenCode Console（按量）',
      group: '推荐',
      mark: 'OC',
      protocol: 'openai',
      baseUrl: 'https://opencode.ai/inference/openai/v1',
      modelsUrl: 'https://opencode.ai/inference/v1/models',
      keyHint: 'oc_sk_…',
      sessionHeader: true,
      docs: 'https://opencode.ai/docs/console/api/',
      note: 'OpenCode Console 按量付费网关，一个 Key 可调用多个模型。',
      suggestedModels: [],
      supportsModels: true
    },
    {
      id: 'deepseek',
      name: 'DeepSeek',
      group: '常用',
      mark: 'DS',
      protocol: 'openai',
      baseUrl: 'https://api.deepseek.com/v1',
      keyHint: 'sk-…',
      docs: 'https://platform.deepseek.com/api_keys',
      note: 'DeepSeek 官方 API，OpenAI 兼容。',
      suggestedModels: ['deepseek-chat', 'deepseek-reasoner'],
      supportsModels: true
    },
    {
      id: 'openai',
      name: 'OpenAI',
      group: '常用',
      mark: 'AI',
      protocol: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      keyHint: 'sk-…',
      docs: 'https://platform.openai.com/api-keys',
      note: 'OpenAI 官方 API。',
      suggestedModels: [],
      supportsModels: true
    },
    {
      id: 'anthropic',
      name: 'Anthropic Claude',
      group: '常用',
      mark: 'CL',
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      keyHint: 'sk-ant-…',
      docs: 'https://console.anthropic.com/settings/keys',
      note: '使用 Anthropic 原生 Messages 协议。',
      suggestedModels: [],
      supportsModels: true
    },
    {
      id: 'gemini',
      name: 'Google Gemini',
      group: '常用',
      mark: 'GM',
      protocol: 'openai',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      keyHint: 'AIza…',
      docs: 'https://aistudio.google.com/apikey',
      note: '通过 Gemini 的 OpenAI 兼容接口调用。',
      suggestedModels: ['gemini-2.5-flash', 'gemini-2.5-pro'],
      supportsModels: true
    },
    {
      id: 'openrouter',
      name: 'OpenRouter',
      group: '常用',
      mark: 'OR',
      protocol: 'openai',
      baseUrl: 'https://openrouter.ai/api/v1',
      keyHint: 'sk-or-…',
      docs: 'https://openrouter.ai/keys',
      note: '一个 Key 聚合大量模型；模型 ID 通常带厂商前缀。',
      suggestedModels: [],
      supportsModels: true
    },
    {
      id: 'kimi-coding',
      name: 'Kimi Code 会员套餐',
      group: 'Token Plan',
      mark: 'KM',
      protocol: 'openai',
      baseUrl: 'https://api.kimi.com/coding/v1',
      keyHint: '会员 Key',
      docs: 'https://www.kimi.com/code/docs/',
      note: 'Kimi Code 会员专用端点。官方限定用于编程工具并要求保持真实客户端身份；浏览器扩展可能不符合套餐条款，请先确认风险。',
      suggestedModels: ['k3.1-pro', 'k3.1-pro-highspeed', 'k3', 'k3-256k', 'kimi-for-coding'],
      supportsModels: false
    },
    {
      id: 'moonshot',
      name: 'Moonshot / Kimi 开放平台',
      group: '常用',
      mark: 'MS',
      protocol: 'openai',
      baseUrl: 'https://api.moonshot.cn/v1',
      keyHint: 'sk-…',
      docs: 'https://platform.moonshot.cn/console/api-keys',
      note: 'Kimi 开放平台按量 API，与 Kimi Code 会员账号及 Key 不通用。',
      suggestedModels: [],
      supportsModels: true
    },
    {
      id: 'glm-coding',
      name: 'GLM Coding Plan',
      group: 'Token Plan',
      mark: 'GL',
      protocol: 'openai',
      baseUrl: 'https://api.z.ai/api/coding/paas/v4',
      keyHint: 'Z.ai Key',
      docs: 'https://z.ai/subscribe',
      note: 'GLM 编程套餐专用端点。官方将其限定在支持的编程工具中使用，用于浏览器翻译可能不符合条款，请先确认风险。',
      suggestedModels: ['glm-5.4', 'glm-5.3', 'glm-5.3-flash'],
      supportsModels: false
    },
    {
      id: 'zhipu',
      name: '智谱 GLM 开放平台',
      group: '国内',
      mark: 'ZP',
      protocol: 'openai',
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      keyHint: 'API Key',
      docs: 'https://bigmodel.cn/usercenter/apikeys',
      note: '智谱开放平台按量 API。',
      suggestedModels: ['glm-4.5-flash', 'glm-4.5'],
      supportsModels: true
    },
    {
      id: 'dashscope',
      name: '阿里云百炼 / Qwen',
      group: '国内',
      mark: 'QW',
      protocol: 'openai',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      keyHint: 'sk-…',
      docs: 'https://bailian.console.aliyun.com/',
      note: '百炼 OpenAI 兼容接口；Token Plan 用户请选择对应套餐的 Key。',
      suggestedModels: ['qwen-plus', 'qwen-turbo', 'qwen-max'],
      supportsModels: true
    },
    {
      id: 'siliconflow',
      name: '硅基流动 SiliconFlow',
      group: '国内',
      mark: 'SF',
      protocol: 'openai',
      baseUrl: 'https://api.siliconflow.cn/v1',
      keyHint: 'sk-…',
      docs: 'https://cloud.siliconflow.cn/account/ak',
      note: '聚合多家开源模型。',
      suggestedModels: [],
      supportsModels: true
    },
    {
      id: 'groq',
      name: 'Groq',
      group: '常用',
      mark: 'GQ',
      protocol: 'openai',
      baseUrl: 'https://api.groq.com/openai/v1',
      keyHint: 'gsk_…',
      docs: 'https://console.groq.com/keys',
      note: '低延迟推理服务，模型列表请在控制台查看。',
      suggestedModels: [],
      supportsModels: true
    },
    {
      id: 'ollama',
      name: 'Ollama（本地）',
      group: '本地',
      mark: 'OL',
      protocol: 'openai',
      baseUrl: 'http://localhost:11434/v1',
      keyHint: '无需填写',
      docs: 'https://ollama.com/',
      note: '本机 Ollama 的 OpenAI 兼容接口。请先在终端执行 ollama serve 并拉取模型。',
      suggestedModels: ['qwen2.5:7b', 'llama3.1:8b'],
      supportsModels: true,
      requiresKey: false
    },
    {
      id: 'custom',
      name: '自定义 OpenAI 兼容服务',
      group: '自定义',
      mark: '＋',
      protocol: 'openai',
      baseUrl: '',
      keyHint: '填入你的 Key',
      docs: '',
      note: '适用于任何 OpenAI Chat Completions 兼容网关、One-API / New API、公司内网代理或未列出的 Token Plan。',
      suggestedModels: [],
      supportsModels: true
    }
  ];

  const BY_ID = Object.fromEntries(PRESETS.map(function (p) { return [p.id, p]; }));

  function get(id) {
    return BY_ID[id] || BY_ID.custom;
  }

  return {
    PRESETS: PRESETS,
    BY_ID: BY_ID,
    get: get,
    DEFAULT_PRESET_ID: 'opencode-go'
  };
});
