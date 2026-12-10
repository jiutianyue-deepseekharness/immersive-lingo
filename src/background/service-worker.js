/*
 * 沉浸译 · ImmersiveLingo — background service worker
 *
 * The service worker is the only place that reads API keys and talks to model
 * providers. Content scripts receive a redacted public settings object and ask
 * this worker to translate batches.
 */
importScripts('../shared/providers.js', '../shared/core.js');

const Core = self.ITCore;
const Providers = self.ITProviders;
const STORAGE_KEY = Core.STORAGE_KEY;

let settingsCache = null;
let settingsLoading = null;
const lastBadge = new Map();

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

async function restrictStorageAccess() {
  try {
    await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  } catch (_) {
    // Older Chromium versions may not support setAccessLevel.
  }
}

async function loadSettings(force) {
  if (!force && settingsCache) return Core.clone(settingsCache);
  if (!force && settingsLoading) return settingsLoading;
  settingsLoading = (async function () {
    const stored = await chrome.storage.local.get(STORAGE_KEY);
    let raw = stored[STORAGE_KEY];
    const normalized = Core.normalizeSettings(raw, Providers.PRESETS);
    if (!raw) {
      await chrome.storage.local.set({ [STORAGE_KEY]: normalized });
    } else if (JSON.stringify(raw) !== JSON.stringify(normalized)) {
      await chrome.storage.local.set({ [STORAGE_KEY]: normalized });
    }
    settingsCache = normalized;
    return Core.clone(normalized);
  })();
  try {
    return await settingsLoading;
  } finally {
    settingsLoading = null;
  }
}

async function persistSettings(raw) {
  const normalized = Core.normalizeSettings(raw, Providers.PRESETS);
  await chrome.storage.local.set({ [STORAGE_KEY]: normalized });
  settingsCache = normalized;
  broadcastSettingsChanged();
  return normalized;
}

async function broadcastSettingsChanged() {
  let tabs = [];
  try { tabs = await chrome.tabs.query({}); } catch (_) { return; }
  const targets = tabs.filter(function (tab) {
    return tab && tab.id && /^https?:|^file:/i.test(tab.url || '');
  });
  await Promise.allSettled(targets.map(function (tab) {
    return chrome.tabs.sendMessage(tab.id, { type: 'IT_SETTINGS_CHANGED' }).catch(function () {});
  }));
}

/* ------------------------------------------------------------------ */
/* HTTP / provider API                                                 */
/* ------------------------------------------------------------------ */

class ApiError extends Error {
  constructor(message, options) {
    super(message);
    this.name = 'ApiError';
    const opts = options || {};
    this.code = opts.code || 'api_error';
    this.status = opts.status || 0;
    this.retryable = !!opts.retryable;
    this.retryAfter = opts.retryAfter || 0;
  }
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function validateProfileForRequest(profile) {
  if (!profile) {
    throw new ApiError('尚未配置模型连接。请打开设置，添加 Key 并选择模型。', { code: 'not_configured' });
  }
  if (!Core.normalizeBaseUrl(profile.baseUrl)) {
    throw new ApiError('连接缺少有效的 Base URL，请打开设置检查。', { code: 'not_configured' });
  }
  if (!Core.isFreeProtocol(profile.protocol) && !String(profile.model || '').trim()) {
    throw new ApiError('当前连接尚未选择模型，请打开设置选择模型。', { code: 'not_configured' });
  }
  if (!Core.isFreeProtocol(profile.protocol) && profile.requiresKey !== false && !String(profile.apiKey || '').trim()) {
    throw new ApiError('当前连接尚未填写 API Key，请打开设置完成配置。', { code: 'not_configured' });
  }
}

function sanitizeError(error, profile) {
  let message = String(error && error.message || '请求失败');
  const key = profile && String(profile.apiKey || '').trim();
  if (key && key.length >= 6) message = message.split(key).join('[已隐藏的 Key]');
  return {
    error: message,
    code: (error && error.code) || 'api_error',
    status: (error && error.status) || 0,
    retryable: !!(error && error.retryable)
  };
}

/**
 * Fetch JSON with a timeout and bounded retries for transient failures.
 */
async function apiFetch(profile, url, init, options) {
  const opts = options || {};
  const timeout = opts.timeout || 90000;
  const retries = opts.retries === undefined ? 2 : opts.retries;
  if (!url) throw new ApiError('接口地址无效，请检查 Base URL。', { code: 'invalid_url' });

  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(function () { controller.abort(); }, timeout);
    let response;
    let bodyText = '';
    try {
      response = await fetch(url, Object.assign({}, init, {
        signal: controller.signal,
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'follow',
        referrerPolicy: 'no-referrer'
      }));
      bodyText = await response.text();
    } catch (error) {
      clearTimeout(timer);
      const isAbort = error && error.name === 'AbortError';
      lastError = new ApiError(
        isAbort ? '请求超时（' + Math.round(timeout / 1000) + ' 秒）。可以调小每批字符数后重试。' : Core.networkErrorMessage(error),
        { code: isAbort ? 'timeout' : 'network_error', retryable: true }
      );
      if (attempt < retries) {
        await sleep(700 * Math.pow(2, attempt));
        continue;
      }
      throw lastError;
    }
    clearTimeout(timer);

    if (!response.ok) {
      const info = Core.describeHttpError(response.status, bodyText);
      lastError = new ApiError(info.message, {
        code: info.code,
        status: response.status,
        retryable: info.retryable,
        retryAfter: Core.retryAfterMs(response.headers.get('retry-after'))
      });
      if (info.retryable && attempt < retries) {
        const delay = lastError.retryAfter || Math.min(8000, 700 * Math.pow(2, attempt));
        await sleep(delay);
        continue;
      }
      throw lastError;
    }

    if (!bodyText || !bodyText.trim()) {
      throw new ApiError('模型服务返回了空响应，请重试。', { code: 'empty_response', retryable: true });
    }
    let payload;
    try {
      payload = JSON.parse(bodyText);
    } catch (_) {
      throw new ApiError('模型服务返回了非 JSON 数据，请检查 Base URL 是否指向正确的接口。', {
        code: 'invalid_response',
        status: response.status
      });
    }
    return { payload: payload, status: response.status, headers: response.headers };
  }
  throw lastError || new ApiError('请求失败。', { code: 'api_error' });
}

function messagesForRequest(profile, messages) {
  const protocol = profile.protocol === 'anthropic' ? 'anthropic' : 'openai';
  const system = messages.find(function (message) { return message.role === 'system'; });
  const rest = messages.filter(function (message) { return message.role !== 'system'; });
  return {
    protocol: protocol,
    url: Core.chatEndpoint(profile),
    headers: Core.buildHeaders(profile),
    body: protocol === 'anthropic'
      ? Core.buildAnthropicRequestBody(profile, system ? system.content : '', rest)
      : Core.buildOpenAIRequestBody(profile, messages)
  };
}

async function callModel(profile, messages, sessionId) {
  validateProfileForRequest(profile);
  const request = messagesForRequest(Core.clone(profile), messages);
  if (request.headers['x-opencode-session'] === undefined && profile.sessionHeader) {
    request.headers['x-opencode-session'] = sessionId || ('it_' + Core.uid('s'));
  }
  const response = await apiFetch(profile, request.url, {
    method: 'POST',
    headers: request.headers,
    body: JSON.stringify(request.body)
  }, { timeout: 90000, retries: 2 });
  const parsed = request.protocol === 'anthropic'
    ? Core.getAnthropicText(response.payload)
    : Core.getOpenAIText(response.payload);
  if (!parsed.text || !parsed.text.trim()) {
    const payload = response.payload || {};
    const reason = payload.error && payload.error.message ? '：' + payload.error.message : '';
    throw new ApiError('模型没有返回文本内容' + reason, { code: 'empty_response' });
  }
  return {
    text: parsed.text,
    finishReason: parsed.finishReason || '',
    usage: response.payload && response.payload.usage ? response.payload.usage : null
  };
}

function freeTargetLang(protocol, code) {
  const tag = String(code || 'zh-CN').trim();
  if (protocol === 'microsoft') {
    const lower = tag.toLowerCase();
    if (lower === 'zh-cn') return 'zh-Hans';
    if (lower === 'zh-tw') return 'zh-Hant';
  }
  return tag;
}

function freeEndpoint(profile, suffix) {
  const base = Core.normalizeBaseUrl(profile && profile.baseUrl);
  if (!base) throw new ApiError('免费翻译接口地址无效，请重新选择预设。', { code: 'invalid_url' });
  try {
    const path = new URL(base).pathname.replace(/\/+$/, '');
    if (path === suffix || path.endsWith(suffix)) return base;
  } catch (_) { /* fall through */ }
  return Core.joinUrl(base, suffix);
}

async function googleTranslateText(profile, text, options) {
  const query = new URLSearchParams({
    client: 'gtx',
    sl: options.sourceLang && options.sourceLang !== 'auto' ? options.sourceLang : 'auto',
    tl: freeTargetLang('google', options.targetLang),
    dt: 't',
    q: text
  });
  const response = await apiFetch(profile, freeEndpoint(profile, '/translate_a/single') + '?' + query.toString(), {
    method: 'GET',
    headers: { Accept: 'application/json' }
  }, { timeout: 30000, retries: 1 });
  let translated = '';
  if (Array.isArray(response.payload) && Array.isArray(response.payload[0])) {
    response.payload[0].forEach(function (part) {
      if (Array.isArray(part) && typeof part[0] === 'string') translated += part[0];
    });
  }
  translated = translated.trim();
  if (!translated) {
    throw new ApiError('Google 翻译没有返回译文，免费接口可能被限流，请稍后重试。', {
      code: 'empty_response',
      retryable: true
    });
  }
  return translated;
}

async function requestGoogleTranslations(profile, items, options) {
  const results = new Array(items.length).fill('');
  let cursor = 0;
  const workers = Math.min(4, items.length);
  async function run() {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await googleTranslateText(profile, items[index].text, options);
    }
  }
  await Promise.all(Array.from({ length: workers }, run));
  return {
    translations: items.map(function (item, index) {
      return { id: item.id, text: results[index] || null };
    }),
    complete: results.every(Boolean),
    finishReason: 'stop',
    usage: null
  };
}

async function requestMicrosoftTranslations(profile, items, options) {
  const params = new URLSearchParams({
    to: freeTargetLang('microsoft', options.targetLang),
    isEnterpriseClient: 'false'
  });
  if (options.sourceLang && options.sourceLang !== 'auto') {
    params.set('from', freeTargetLang('microsoft', options.sourceLang));
  }
  const response = await apiFetch(profile, freeEndpoint(profile, '/translate/translatetext') + '?' + params.toString(), {
    method: 'POST',
    headers: Core.buildHeaders(profile),
    body: JSON.stringify(items.map(function (item) { return item.text; }))
  }, { timeout: 45000, retries: 2 });
  const payload = response.payload;
  if (!Array.isArray(payload) || payload.length !== items.length) {
    throw new ApiError('Microsoft 翻译返回的数据不完整，请稍后重试。', {
      code: 'invalid_response',
      retryable: true
    });
  }
  const texts = payload.map(function (entry) {
    const translation = entry && Array.isArray(entry.translations) ? entry.translations[0] : null;
    return translation && typeof translation.text === 'string' ? translation.text.trim() : '';
  });
  if (texts.some(function (text) { return !text; })) {
    throw new ApiError('Microsoft 翻译没有返回完整译文，免费接口可能被限流，请稍后重试。', {
      code: 'empty_response',
      retryable: true
    });
  }
  return {
    translations: items.map(function (item, index) {
      return { id: item.id, text: texts[index] };
    }),
    complete: true,
    finishReason: 'stop',
    usage: null
  };
}

async function requestTranslations(profile, items, options, sessionId) {
  if (profile.protocol === 'google') return requestGoogleTranslations(profile, items, options);
  if (profile.protocol === 'microsoft') return requestMicrosoftTranslations(profile, items, options);
  const messages = Core.buildBatchMessages(items, options);
  const completion = await callModel(profile, messages, sessionId);
  const parsed = Core.parseTranslations(completion.text, items.length);
  return {
    translations: parsed.translations,
    complete: parsed.complete,
    finishReason: completion.finishReason,
    usage: completion.usage
  };
}

/**
 * Translate a group of segments. If a provider returns a malformed batch or
 * hits the output limit, recursively split the group (max depth 2) so one bad
 * answer cannot lose the whole page.
 */
async function translateSegments(profile, items, options, sessionId) {
  const results = new Array(items.length).fill(null);
  const errors = [];
  let usage = null;

  async function runChunk(chunk, indices, depth) {
    if (!chunk.length) return;
    let outcome;
    try {
      outcome = await requestTranslations(profile, chunk, options, sessionId);
    } catch (error) {
      if (chunk.length > 1 && depth < 2) {
        const mid = Math.ceil(chunk.length / 2);
        await runChunk(chunk.slice(0, mid), indices.slice(0, mid), depth + 1);
        await runChunk(chunk.slice(mid), indices.slice(mid), depth + 1);
        return;
      }
      throw error;
    }
    if (outcome.usage) usage = outcome.usage;
    const texts = Core.translationTexts(outcome.translations);
    texts.forEach(function (text, index) {
      if (text) results[indices[index]] = text;
    });
    const missing = [];
    chunk.forEach(function (item, index) {
      if (!results[indices[index]]) missing.push({ item: item, index: index });
    });
    if (!missing.length) return;

    if (chunk.length > 1 && depth < 2) {
      const mid = Math.ceil(chunk.length / 2);
      await runChunk(chunk.slice(0, mid), indices.slice(0, mid), depth + 1);
      await runChunk(chunk.slice(mid), indices.slice(mid), depth + 1);
      return;
    }
    missing.forEach(function (entry) {
      errors.push({ id: entry.item.id, error: '模型未返回该段译文' });
    });
  }

  await runChunk(items, items.map(function (_, index) { return index; }), 0);
  return {
    translations: items.map(function (item, index) {
      return { id: item.id, text: results[index] };
    }),
    partial: results.some(function (text) { return !text; }),
    errors: errors,
    usage: usage
  };
}

async function translatePlainText(profile, text, options, sessionId) {
  if (profile.protocol === 'google') {
    return { text: await googleTranslateText(profile, text, options) };
  }
  if (profile.protocol === 'microsoft') {
    const result = await requestMicrosoftTranslations(profile, [{ id: 'single', text: text }], options);
    return { text: result.translations[0].text };
  }
  const messages = Core.buildSingleMessages(text, options);
  const completion = await callModel(profile, messages, sessionId);
  return { text: Core.parseTranslations(completion.text, 1).translations[0] || completion.text.trim() };
}

async function testProfile(profile, targetLang) {
  const errors = Core.validateConnection(profile, Providers.PRESETS, { forTest: true });
  if (errors.length) throw new ApiError(errors.join('；'), { code: 'invalid_profile' });
  const started = Date.now();
  const result = await translatePlainText(profile, 'Hello, world!', {
    targetLang: targetLang || 'zh-CN',
    sourceLang: 'auto',
    glossary: '',
    customPrompt: ''
  }, 'it_test_' + Core.uid('s'));
  return {
    latency: Date.now() - started,
    sample: Core.truncate(result.text, 120),
    model: profile.model
  };
}

async function fetchModels(profile) {
  if (!profile) throw new ApiError('连接不存在。', { code: 'not_configured' });
  if (Core.isFreeProtocol(profile.protocol)) {
    throw new ApiError('免费翻译接口不需要选择模型，直接用当前预设即可。', { code: 'not_supported' });
  }
  const url = Core.modelsEndpoint(profile);
  if (!url) throw new ApiError('无法推导模型列表地址，请填写 Base URL 或模型列表地址。', { code: 'invalid_url' });
  if (profile.requiresKey !== false && !String(profile.apiKey || '').trim()) {
    throw new ApiError('请先填写 API Key。', { code: 'not_configured' });
  }
  const response = await apiFetch(profile, url, {
    method: 'GET',
    headers: Core.buildHeaders(profile)
  }, { timeout: 30000, retries: 1 });
  const models = Core.parseModelsResponse(response.payload);
  if (!models.length) {
    throw new ApiError('接口没有返回任何模型。请在设置中手动填写模型 ID，或检查模型列表地址。', {
      code: 'empty_models'
    });
  }
  return { models: models, count: models.length, url: url };
}

function resolveConnection(settings, requestedId) {
  if (requestedId) {
    const requested = settings.connections.find(function (conn) { return conn.id === requestedId; });
    if (requested) return requested;
  }
  return Core.activeConnection(settings);
}

// Let the selection popover use a different model for one request without
// changing the user's saved active connection.
function withRequestedModel(profile, requestedModel) {
  if (!profile || Core.isFreeProtocol(profile.protocol)) return profile;
  const model = String(requestedModel || '').trim().slice(0, 200);
  if (!model) return profile;
  const copy = Core.clone(profile);
  copy.model = model;
  return copy;
}

/* ------------------------------------------------------------------ */
/* Badge                                                               */
/* ------------------------------------------------------------------ */

async function updateBadge(tabId, status) {
  if (!tabId) return;
  const state = status && status.state || 'idle';
  let text = '';
  let color = '#5b5bd6';
  let title = '沉浸译';

  if (state === 'translating') {
    const total = Number(status.total) || 0;
    const done = Number(status.done) || 0;
    text = total > 0 ? Math.min(100, Math.round(done / total * 100)) + '%' : '…';
    title = total > 0 ? '沉浸译：正在翻译 ' + done + '/' + total + ' 段' : '沉浸译：正在准备翻译';
  } else if (state === 'done') {
    text = '✓';
    color = '#0f9d58';
    title = '沉浸译：已翻译 ' + (Number(status.total) || 0) + ' 段';
  } else if (state === 'error') {
    text = '!';
    color = '#d93025';
    title = '沉浸译：翻译遇到问题' + (status.error ? '（' + String(status.error).slice(0, 80) + '）' : '');
  } else if (state === 'paused') {
    text = 'Ⅱ';
    color = '#f59e0b';
    title = '沉浸译：部分段落未翻译';
  }

  const signature = text + '|' + color + '|' + title;
  if (lastBadge.get(tabId) === signature) return;
  lastBadge.set(tabId, signature);
  try {
    await chrome.action.setBadgeText({ tabId: tabId, text: text });
    if (text) await chrome.action.setBadgeBackgroundColor({ tabId: tabId, color: color });
    await chrome.action.setTitle({ tabId: tabId, title: title });
  } catch (_) { /* tab may have gone away */ }
}

/* ------------------------------------------------------------------ */
/* Content-script injection                                            */
/* ------------------------------------------------------------------ */

async function ensureContentScript(tabId) {
  if (!tabId) throw new ApiError('找不到当前标签页。', { code: 'no_tab' });
  try {
    const pong = await chrome.tabs.sendMessage(tabId, { type: 'IT_PING' }, { frameId: 0 });
    if (pong && pong.ok) return true;
  } catch (_) { /* not injected yet */ }

  let tab;
  try { tab = await chrome.tabs.get(tabId); } catch (_) { tab = null; }
  if (!tab || !/^https?:|^file:/i.test(tab.url || '')) {
    throw new ApiError('当前页面不支持注入翻译脚本。请在普通网页上使用。', { code: 'unsupported_page' });
  }
  try {
    await chrome.scripting.insertCSS({ target: { tabId: tabId }, files: ['content/content.css'] });
    await chrome.scripting.executeScript({
      target: { tabId: tabId },
      files: ['shared/core.js', 'content/content.js']
    });
  } catch (error) {
    throw new ApiError('无法在此页面运行翻译脚本：' + (error && error.message || '未知错误'), { code: 'inject_failed' });
  }
  await sleep(120);
  return true;
}

async function sendToTab(tabId, message) {
  await ensureContentScript(tabId);
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (error) {
    throw new ApiError('页面脚本未响应，请刷新页面后重试。', { code: 'content_unreachable' });
  }
}

/* ------------------------------------------------------------------ */
/* Message handling                                                    */
/* ------------------------------------------------------------------ */

function isExtensionPage(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  const base = chrome.runtime.getURL('');
  return typeof sender.url === 'string' && sender.url.indexOf(base) === 0;
}

function sanitizeItems(items) {
  if (!Array.isArray(items) || !items.length) {
    throw new ApiError('没有可翻译的文本。', { code: 'empty_items' });
  }
  if (items.length > 24) throw new ApiError('单批段落过多。', { code: 'too_many_items' });
  let total = 0;
  const out = items.map(function (entry, index) {
    const text = String(entry && entry.text !== undefined ? entry.text : entry || '');
    total += text.length;
    if (!text.trim() || text.length > 8000) {
      throw new ApiError('存在空白或过长的段落。', { code: 'invalid_item' });
    }
    return {
      id: String(entry && entry.id !== undefined ? entry.id : index).slice(0, 100),
      text: text
    };
  });
  if (total > 16000) throw new ApiError('单批文本过长，请调小批次。', { code: 'too_large' });
  return out;
}

function normalizeTranslateOptions(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    targetLang: String(source.targetLang || 'zh-CN').slice(0, 35),
    sourceLang: String(source.sourceLang || 'auto').slice(0, 35),
    glossary: String(source.glossary || '').slice(0, 4000),
    customPrompt: String(source.customPrompt || '').slice(0, 2000)
  };
}

async function handleMessage(message, sender) {
  const type = message && message.type;
  if (!type || typeof type !== 'string') throw new ApiError('未知消息。', { code: 'bad_message' });
  const trusted = isExtensionPage(sender);

  switch (type) {
    case 'IT_PING':
      return { pong: true };

    case 'IT_CONFIG_GET': {
      const settings = await loadSettings();
      return { settings: Core.publicSettings(settings) };
    }

    case 'IT_SETTINGS_GET': {
      if (!trusted) throw new ApiError('无权读取设置。', { code: 'forbidden' });
      return { settings: await loadSettings() };
    }

    case 'IT_PREFS_UPDATE': {
      if (!trusted) throw new ApiError('无权修改设置。', { code: 'forbidden' });
      const settings = await loadSettings();
      const patch = message.patch && typeof message.patch === 'object' ? message.patch : {};
      if (patch.targetLang !== undefined) {
        const lang = String(patch.targetLang || '').trim();
        if (!Core.languageInfo(lang)) throw new ApiError('不支持的目标语言。', { code: 'bad_language' });
        settings.translation.targetLang = lang;
      }
      if (patch.autoTranslate !== undefined) settings.translation.autoTranslate = !!patch.autoTranslate;
      if (patch.translateTitle !== undefined) settings.translation.translateTitle = !!patch.translateTitle;
      if (patch.skipSameLanguage !== undefined) settings.translation.skipSameLanguage = !!patch.skipSameLanguage;
      if (patch.style !== undefined) {
        if (!Core.STYLES.some(function (item) { return item.id === patch.style; })) {
          throw new ApiError('未知的译文样式。', { code: 'bad_style' });
        }
        settings.translation.style = patch.style;
      }
      const normalized = await persistSettings(settings);
      return { settings: Core.publicSettings(normalized) };
    }

    case 'IT_SETTINGS_SAVE': {
      if (!trusted) throw new ApiError('无权修改设置。', { code: 'forbidden' });
      if (!message.settings || typeof message.settings !== 'object') {
        throw new ApiError('设置数据无效。', { code: 'bad_settings' });
      }
      const normalized = await persistSettings(message.settings);
      return { settings: normalized };
    }

    case 'IT_SETTINGS_RESET': {
      if (!trusted) throw new ApiError('无权修改设置。', { code: 'forbidden' });
      const fresh = Core.createDefaultSettings(Providers.PRESETS);
      const normalized = await persistSettings(fresh);
      return { settings: normalized };
    }

    case 'IT_SETTINGS_SELECT': {
      if (!trusted) throw new ApiError('无权修改设置。', { code: 'forbidden' });
      const settings = await loadSettings();
      const connection = settings.connections.find(function (conn) { return conn.id === message.connectionId; });
      if (!connection) throw new ApiError('连接不存在。', { code: 'not_found' });
      settings.activeConnectionId = connection.id;
      if (message.model !== undefined) {
        const model = String(message.model || '').trim().slice(0, 200);
        connection.model = model;
        if (model && connection.models.indexOf(model) === -1) connection.models.push(model);
      }
      const normalized = await persistSettings(settings);
      return { settings: Core.publicSettings(normalized) };
    }

    case 'IT_MODELS_FETCH': {
      if (!trusted) throw new ApiError('无权获取模型列表。', { code: 'forbidden' });
      let profile = message.profile;
      if (!profile && message.connectionId) {
        const settings = await loadSettings();
        profile = resolveConnection(settings, message.connectionId);
      }
      return await fetchModels(profile);
    }

    case 'IT_CONNECTION_TEST': {
      if (!trusted) throw new ApiError('无权测试连接。', { code: 'forbidden' });
      let profile = message.profile;
      if (!profile && message.connectionId) {
        const settings = await loadSettings();
        profile = resolveConnection(settings, message.connectionId);
      }
      const settings = await loadSettings();
      return await testProfile(profile, message.targetLang || settings.translation.targetLang);
    }

    case 'IT_TRANSLATE_BATCH': {
      const settings = await loadSettings();
      const profile = withRequestedModel(resolveConnection(settings, message.connectionId), message.model);
      const items = sanitizeItems(message.items);
      const options = normalizeTranslateOptions(message.options);
      const sessionId = String(message.sessionId || ('it_' + (sender.tab ? sender.tab.id : 'x')))
        .replace(/[^\w.:-]/g, '')
        .slice(0, 120);
      try {
        validateProfileForRequest(profile);
        const result = await translateSegments(profile, items, options, sessionId);
        return result;
      } catch (error) {
        throw new ApiError(error.message, sanitizeError(error, profile));
      }
    }

    case 'IT_TRANSLATE_TEXT': {
      const settings = await loadSettings();
      const profile = withRequestedModel(resolveConnection(settings, message.connectionId), message.model);
      const text = String(message.text || '').trim();
      if (!text || text.length > 6000) throw new ApiError('请选择 1–6000 字符的文本。', { code: 'invalid_text' });
      const options = normalizeTranslateOptions(message.options);
      const sessionId = String(message.sessionId || 'it_selection').replace(/[^\w.:-]/g, '').slice(0, 120);
      try {
        validateProfileForRequest(profile);
        return await translatePlainText(profile, text, options, sessionId);
      } catch (error) {
        throw new ApiError(error.message, sanitizeError(error, profile));
      }
    }

    case 'IT_STATUS_UPDATE': {
      if (!sender.tab || !sender.tab.id) return { updated: false };
      await updateBadge(sender.tab.id, message.status || {});
      return { updated: true };
    }

    case 'IT_TAB_ENSURE': {
      if (!trusted) throw new ApiError('无权操作标签页。', { code: 'forbidden' });
      await ensureContentScript(Number(message.tabId));
      return { ready: true };
    }

    case 'IT_OPEN_OPTIONS': {
      if (!trusted) throw new ApiError('无权打开设置。', { code: 'forbidden' });
      await chrome.runtime.openOptionsPage();
      return { opened: true };
    }

    default:
      throw new ApiError('不支持的消息类型：' + type.slice(0, 40), { code: 'unknown_message' });
  }
}

chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  handleMessage(message, sender)
    .then(function (result) {
      sendResponse(Object.assign({ ok: true }, result || {}));
    })
    .catch(function (error) {
      const payload = {
        ok: false,
        error: String(error && error.message || '未知错误'),
        code: (error && error.code) || 'error',
        status: (error && error.status) || 0,
        retryable: !!(error && error.retryable)
      };
      if (payload.code !== 'not_configured') {
        console.warn('[ImmersiveLingo]', message && message.type, payload.code, payload.error);
      }
      sendResponse(payload);
    });
  return true;
});

/* ------------------------------------------------------------------ */
/* Menus, commands, lifecycle                                          */
/* ------------------------------------------------------------------ */

async function createMenus() {
  try {
    await chrome.contextMenus.removeAll();
    chrome.contextMenus.create({
      id: 'it-translate-page',
      title: '沉浸译：翻译此页',
      contexts: ['page']
    });
    chrome.contextMenus.create({
      id: 'it-translate-selection',
      title: '沉浸译：翻译选中文本',
      contexts: ['selection']
    });
    chrome.contextMenus.create({
      id: 'it-toggle-page',
      title: '沉浸译：显示 / 还原译文',
      contexts: ['page']
    });
  } catch (_) { /* ignore */ }
}

chrome.contextMenus.onClicked.addListener(function (info, tab) {
  if (!tab || !tab.id) return;
  if (info.menuItemId === 'it-translate-selection') {
    const text = String(info.selectionText || '').trim();
    if (!text) return;
    sendToTab(tab.id, { type: 'IT_TRANSLATE_SELECTION', text: text }).catch(function () {});
    return;
  }
  if (info.menuItemId === 'it-translate-page') {
    sendToTab(tab.id, { type: 'IT_TRANSLATE_PAGE' }).catch(function () {});
    return;
  }
  if (info.menuItemId === 'it-toggle-page') {
    sendToTab(tab.id, { type: 'IT_TOGGLE_PAGE' }).catch(function () {});
  }
});

chrome.commands.onCommand.addListener(function (command) {
  if (command !== 'toggle-translation') return;
  chrome.tabs.query({ active: true, currentWindow: true }).then(function (tabs) {
    const tab = tabs && tabs[0];
    if (!tab || !tab.id) return;
    sendToTab(tab.id, { type: 'IT_TOGGLE_PAGE' }).catch(function () {});
  }).catch(function () {});
});

chrome.tabs.onUpdated.addListener(function (tabId, changeInfo) {
  if (changeInfo.status === 'loading') {
    lastBadge.delete(tabId);
    chrome.action.setBadgeText({ tabId: tabId, text: '' }).catch(function () {});
  }
});

chrome.tabs.onRemoved.addListener(function (tabId) {
  lastBadge.delete(tabId);
});

chrome.runtime.onInstalled.addListener(function (details) {
  restrictStorageAccess();
  createMenus();
  chrome.action.setBadgeBackgroundColor({ color: '#5b5bd6' }).catch(function () {});
  loadSettings().then(function () {
    if (details.reason === 'install') {
      setTimeout(function () {
        chrome.runtime.openOptionsPage().catch(function () {});
      }, 500);
    }
  }).catch(function () {});
});

chrome.runtime.onStartup.addListener(function () {
  restrictStorageAccess();
  loadSettings(true).catch(function () {});
});

restrictStorageAccess();
loadSettings().catch(function () {});
