import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Core = require('../src/shared/core.js');
const Providers = require('../src/shared/providers.js');

const custom = Providers.get('custom');

function connection(overrides = {}) {
  return Core.normalizeConnection({
    name: '测试连接',
    presetId: 'custom',
    protocol: 'openai',
    baseUrl: 'https://example.com/v1',
    model: 'test-model',
    models: ['test-model'],
    apiKey: 'sk-test-secret',
    ...overrides
  }, custom, 0);
}

test('normalizes settings and keeps one active connection', () => {
  const conn = connection();
  const settings = Core.normalizeSettings({
    connections: [conn],
    activeConnectionId: 'missing',
    translation: { targetLang: 'ja', batchChars: 99999, concurrency: 9, style: 'nope' },
    sites: { excludedHosts: ['Example.com', '*.internal.test', 'https://bad.example/path', 'https://ok.example/path'] }
  }, Providers.PRESETS);

  assert.equal(settings.connections.length, 1);
  assert.equal(settings.activeConnectionId, settings.connections[0].id);
  assert.equal(settings.translation.targetLang, 'ja');
  assert.equal(settings.translation.batchChars, 8000);
  assert.equal(settings.translation.concurrency, 4);
  assert.equal(settings.translation.style, 'plain');
  assert.deepEqual(settings.sites.excludedHosts, ['example.com', '*.internal.test', 'bad.example', 'ok.example']);
});

test('redacts keys and custom headers from public settings', () => {
  const settings = Core.normalizeSettings({
    connections: [connection({ customHeaders: '{"X-Secret":"value"}' })],
    activeConnectionId: 'x'
  }, Providers.PRESETS);
  const publicSettings = Core.publicSettings(settings);
  const conn = publicSettings.connections[0];

  assert.equal(conn.apiKey, undefined);
  assert.equal(conn.customHeaders, undefined);
  assert.equal(conn.hasKey, true);
  assert.equal(conn.configured, true);
  assert.equal(JSON.stringify(publicSettings).includes('sk-test-secret'), false);
  assert.equal(JSON.stringify(publicSettings).includes('X-Secret'), false);
});

test('detects same language without confusing regional variants', () => {
  assert.equal(Core.isSameLanguage('en', 'en-US'), true);
  assert.equal(Core.isSameLanguage('en-US', 'en-GB'), false);
  assert.equal(Core.isSameLanguage('zh-CN', 'zh-TW'), false);
  assert.equal(Core.isSameLanguage('ja', 'zh-CN'), false);
  assert.equal(Core.isSameLanguage('', 'zh-CN'), false);
});

test('normalizes and matches host exclusion rules', () => {
  assert.deepEqual(
    Core.normalizeHostRules(['https://www.Example.com/path', '*.internal.test', 'localhost:3000', 'bad host']),
    ['www.example.com', '*.internal.test', 'localhost']
  );
  assert.equal(Core.isHostExcluded('www.example.com', ['example.com']), true);
  assert.equal(Core.isHostExcluded('a.internal.test', ['*.internal.test']), true);
  assert.equal(Core.isHostExcluded('internal.test', ['*.internal.test']), true);
  assert.equal(Core.isHostExcluded('notexample.com', ['example.com']), false);
});

test('batches by character and item limits without dropping content', () => {
  const items = Array.from({ length: 9 }, (_, i) => ({ id: 'b' + i, text: 'x'.repeat(40) }));
  const batches = Core.makeBatches(items, 500, 4);
  assert.equal(batches.every(batch => batch.items.length <= 4), true);
  assert.equal(batches.every(batch => batch.chars <= 500), true);
  assert.equal(batches.flatMap(batch => batch.items).length, items.length);
  assert.deepEqual(batches.flatMap(batch => batch.items.map(item => item.id)), items.map(item => item.id));
});

test('parses fenced, noisy, and string-wrapped translations', () => {
  const fenced = Core.parseTranslations('```json\n{"translations":["你好","世界"]}\n```', 2);
  assert.deepEqual(fenced.translations, ['你好', '世界']);
  assert.equal(fenced.complete, true);

  const noisy = Core.parseTranslations('Here you go:\n{"translations":["一","二"]}\nDone.', 2);
  assert.deepEqual(noisy.translations, ['一', '二']);

  const single = Core.parseTranslations('{"translation":"只有一个"}', 1);
  assert.deepEqual(single.translations, ['只有一个']);

  const missing = Core.parseTranslations('{"translations":["一"]}', 2);
  assert.deepEqual(missing.translations, ['一', null]);
  assert.equal(missing.complete, false);
});

test('normalizes free provider and model translation entries', () => {
  assert.deepEqual(Core.translationTexts([
    { id: 'b1', text: ' 你好 ' },
    '世界',
    { id: 'b3', translation: '再见' },
    { id: 'b4', content: '内容' },
    null,
    { id: 'b6', text: 42 }
  ]), ['你好', '世界', '再见', '内容', '', '']);
});

test('builds OpenAI and Anthropic requests with safe headers', () => {
  const openai = connection({ sessionHeader: true });
  const headers = Core.buildHeaders(openai, 'session-1');
  assert.equal(headers.Authorization, 'Bearer sk-test-secret');
  assert.equal(headers['x-opencode-session'], 'session-1');
  assert.equal(Core.chatEndpoint(openai), 'https://example.com/v1/chat/completions');

  const anthropic = connection({
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    apiKey: 'sk-ant-test'
  });
  const anthropicHeaders = Core.buildHeaders(anthropic);
  assert.equal(anthropicHeaders['x-api-key'], 'sk-ant-test');
  assert.equal(anthropicHeaders.Authorization, undefined);
  assert.equal(anthropicHeaders['anthropic-version'], '2023-06-01');

  const body = Core.buildOpenAIRequestBody(openai, [{ role: 'user', content: 'hi' }]);
  assert.equal(body.model, 'test-model');
  assert.equal(body.stream, false);
});

test('rejects invalid connection data', () => {
  assert.equal(Core.validateConnection(connection({ baseUrl: 'ftp://bad' }), Providers.PRESETS).length, 1);
  assert.equal(Core.validateConnection(connection({ customHeaders: '{bad' }), Providers.PRESETS).length, 1);
  assert.equal(Core.validateConnection({ name: '', baseUrl: 'https://example.com/v1', protocol: 'openai' }, Providers.PRESETS).length, 1);
  assert.deepEqual(Core.validateConnection(connection(), Providers.PRESETS), []);
  assert.equal(Core.validateConnection(connection({ apiKey: '' }), Providers.PRESETS, { forTest: true }).length, 1);
});

test('normalizes model objects from provider /models responses', () => {
  const conn = connection({
    model: { id: 'models/anthropic/claude-sonnet-4-5' },
    models: [
      { id: 'models/anthropic/claude-sonnet-4-5' },
      { slug: 'openai/gpt-5.2' },
      'models/google/gemini-3-pro',
      '[object Object]',
      { name: 'deepseek-v4' },
      ''
    ]
  });

  assert.equal(conn.model, 'anthropic/claude-sonnet-4-5');
  assert.deepEqual(conn.models, [
    'anthropic/claude-sonnet-4-5',
    'openai/gpt-5.2',
    'google/gemini-3-pro',
    'deepseek-v4'
  ]);
  assert.equal(Core.normalizeModelList([{ id: 'a' }, { id: 'a' }]).length, 1);
});

test('clears a previously corrupted [object Object] model id', () => {
  const conn = connection({ model: '[object Object]', models: ['valid-model'] });
  assert.equal(conn.model, '');
  assert.deepEqual(conn.models, ['valid-model']);
});

test('keeps page sidebars enabled by default with an opt-out', () => {
  const defaults = Core.normalizeSettings({}, Providers.PRESETS);
  assert.equal(defaults.translation.translateSidebar, true);
  const disabled = Core.normalizeSettings({ translation: { translateSidebar: false } }, Providers.PRESETS);
  assert.equal(disabled.translation.translateSidebar, false);
});

test('presets include the headline Token Plans and valid endpoints', () => {
  const ids = Providers.PRESETS.map(preset => preset.id);
  for (const id of ['opencode-go', 'opencode-payg', 'kimi-coding', 'glm-coding', 'custom', 'google-free', 'microsoft-free']) {
    assert.equal(ids.includes(id), true, id);
  }
  for (const preset of Providers.PRESETS) {
    if (preset.baseUrl) assert.match(preset.baseUrl, /^https?:\/\//, preset.id);
  }
  assert.equal(Providers.get('opencode-go').sessionHeader, true);
  assert.equal(Providers.get('ollama').requiresKey, false);
  assert.equal(Providers.get('google-free').protocol, 'google');
  assert.equal(Providers.get('google-free').requiresKey, false);
  assert.equal(Providers.get('microsoft-free').protocol, 'microsoft');
  assert.equal(Providers.get('microsoft-free').requiresKey, false);

  const free = connection({
    protocol: 'google', model: '', apiKey: '', baseUrl: 'https://translate.googleapis.com',
    requiresKey: false, supportsModels: false
  });
  assert.deepEqual(Core.validateConnection(free, Providers.PRESETS, { forTest: true }), []);
  assert.equal(Core.buildHeaders(free, false, '')['Content-Type'], 'application/json');
  assert.equal(Core.buildHeaders(free, false, '')['x-api-key'], undefined);
  assert.equal(Core.isFreeProtocol('google'), true);
  assert.equal(Core.isFreeProtocol('openai'), false);
});
