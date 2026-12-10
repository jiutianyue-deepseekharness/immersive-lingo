(function () {
  'use strict';

  const Core = window.ITCore;
  const Providers = window.ITProviders;
  const $ = function (id) { return document.getElementById(id); };

  const VIEW_META = {
    connections: {
      eyebrow: '配置',
      title: '连接与模型',
      desc: '添加你的 Token Plan，选择要使用的模型。所有 Key 只保存在本机。'
    },
    translation: {
      eyebrow: '阅读体验',
      title: '翻译设置',
      desc: '控制什么时候翻译、译文如何呈现，以及请求的批次大小。'
    },
    sites: {
      eyebrow: '范围',
      title: '网站排除',
      desc: '这些网站不会自动翻译，手动触发也会被拒绝。'
    },
    about: {
      eyebrow: '关于',
      title: '本地、直接、可回溯',
      desc: '没有中转服务器，没有账号体系，网页文本只会发送到你选择的模型服务。'
    }
  };

  const state = {
    settings: null,
    selectedId: '',
    draft: null,
    editorDirty: false,
    globalDirty: false,
    globalTimer: 0,
    saveQueue: Promise.resolve(),
    toastTimer: 0,
    version: '0.2.2'
  };

  function send(message) {
    return new Promise(function (resolve, reject) {
      try {
        chrome.runtime.sendMessage(message, function (response) {
          const error = chrome.runtime.lastError;
          if (error) {
            reject(new Error(error.message || '扩展后台没有响应'));
            return;
          }
          if (!response) {
            reject(new Error('扩展后台没有响应，请重新打开设置页'));
            return;
          }
          if (!response.ok) {
            reject(new Error(response.error || '操作失败'));
            return;
          }
          resolve(response);
        });
      } catch (error) {
        reject(error);
      }
    });
  }

  function clone(value) {
    return Core.clone(value);
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function showToast(text, kind) {
    const toast = $('toast');
    if (!toast) return;
    clearTimeout(state.toastTimer);
    toast.hidden = false;
    toast.className = 'toast' + (kind ? ' is-' + kind : '');
    toast.textContent = text;
    state.toastTimer = window.setTimeout(function () {
      toast.hidden = true;
    }, 3400);
  }

  function setSaveState(kind, text) {
    const badge = $('saveState');
    if (!badge) return;
    badge.dataset.state = kind;
    $('saveText').textContent = text;
  }

  function refreshSaveState() {
    if (state.editorDirty) {
      setSaveState('dirty', '连接未保存');
    } else if (state.globalDirty) {
      setSaveState('dirty', '未保存');
    } else {
      setSaveState('saved', '已保存');
    }
  }

  function activeConnection() {
    if (!state.settings) return null;
    return state.settings.connections.find(function (conn) {
      return conn.id === state.settings.activeConnectionId;
    }) || state.settings.connections[0] || null;
  }

  function connectionReady(conn) {
    if (!conn) return false;
    const free = Core.isFreeProtocol(conn.protocol) || conn.requiresKey === false;
    return (free || !!String(conn.model || '').trim()) &&
      (conn.requiresKey === false || !!String(conn.apiKey || '').trim());
  }

  function selectedConnection() {
    if (!state.settings) return null;
    return state.settings.connections.find(function (conn) {
      return conn.id === state.selectedId;
    }) || null;
  }

  function formatDuration(ms) {
    const value = Number(ms) || 0;
    return value >= 1000 ? (value / 1000).toFixed(1) + ' 秒' : value + ' 毫秒';
  }

  function initials(name) {
    const text = String(name || '?').trim();
    if (!text) return '?';
    if (/^[\x00-\x7F]/.test(text)) return text.slice(0, 2).toUpperCase();
    return text.slice(0, 1);
  }

  function uniqueName(base) {
    const names = new Set(state.settings.connections.map(function (conn) { return conn.name; }));
    if (!names.has(base)) return base;
    let index = 2;
    while (names.has(base + ' ' + index)) index += 1;
    return base + ' ' + index;
  }

  function presetOptionsHtml(selectedId) {
    const groups = [];
    const map = new Map();
    Providers.PRESETS.forEach(function (preset) {
      const group = preset.group || '其他';
      if (!map.has(group)) {
        map.set(group, []);
        groups.push(group);
      }
      map.get(group).push(preset);
    });
    return groups.map(function (group) {
      const options = map.get(group).map(function (preset) {
        return '<option value="' + escapeHtml(preset.id) + '"' +
          (preset.id === selectedId ? ' selected' : '') + '>' +
          escapeHtml(preset.name) + '</option>';
      }).join('');
      return '<optgroup label="' + escapeHtml(group) + '">' + options + '</optgroup>';
    }).join('');
  }

  function fillSelect(select, items, value, allowUnknown) {
    select.replaceChildren();
    const seen = new Set();
    items.forEach(function (item) {
      if (seen.has(item.code)) return;
      seen.add(item.code);
      const option = document.createElement('option');
      option.value = item.code;
      option.textContent = item.name;
      select.append(option);
    });
    if (allowUnknown && value && !seen.has(value)) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = value;
      select.append(option);
    }
    select.value = value;
  }

  function fillLanguageOptions() {
    const translation = state.settings.translation;
    fillSelect($('setTargetLang'), Core.TARGET_LANGUAGES, translation.targetLang, true);
    fillSelect(
      $('setSourceLang'),
      [{ code: 'auto', name: '自动检测' }].concat(Core.TARGET_LANGUAGES),
      translation.sourceLang,
      true
    );
  }

  /* ---------- Navigation ---------- */

  function showView(name, updateHash) {
    const view = VIEW_META[name] ? name : 'connections';
    const meta = VIEW_META[view];
    document.querySelectorAll('.view').forEach(function (section) {
      section.hidden = section.id !== 'view-' + view;
    });
    document.querySelectorAll('.nav-item').forEach(function (button) {
      const active = button.dataset.view === view;
      button.classList.toggle('is-active', active);
      if (active) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });
    $('viewEyebrow').textContent = meta.eyebrow;
    $('viewTitle').textContent = meta.title;
    $('viewDesc').textContent = meta.desc;
    document.title = '沉浸译设置 · ' + meta.title;
    if (updateHash) {
      try { history.replaceState(null, '', '#' + view); } catch (_) { /* ignore */ }
    }
  }

  /* ---------- Sidebar ---------- */

  function renderSidebar() {
    const conn = activeConnection();
    $('sidePlanName').textContent = conn ? conn.name : '未配置';
    $('sidePlanModel').textContent = conn
      ? (conn.model || '未选择模型')
      : '添加连接后开始';
    const version = state.version;
    if ($('sideVersion')) $('sideVersion').textContent = version;
    if ($('aboutVersion')) $('aboutVersion').textContent = version;
  }

  /* ---------- Connections list ---------- */

  function renderConnections() {
    const list = $('connectionList');
    list.replaceChildren();
    const connections = state.settings.connections;
    connections.forEach(function (conn) {
      const preset = Providers.get(conn.presetId) || { mark: initials(conn.name) };
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'connection-item' + (conn.id === state.selectedId ? ' is-active' : '');
      button.dataset.connectionId = conn.id;

      const mark = document.createElement('span');
      mark.className = 'mark';
      mark.textContent = preset.mark || initials(conn.name);
      mark.setAttribute('aria-hidden', 'true');

      const main = document.createElement('span');
      main.className = 'conn-main';
      const name = document.createElement('span');
      name.className = 'conn-name';
      name.textContent = conn.name;
      const meta = document.createElement('span');
      meta.className = 'conn-meta';
      meta.textContent = conn.model || '未选择模型';
      main.append(name, meta);

      const dot = document.createElement('span');
      dot.className = 'conn-state ' +
        (connectionReady(conn) ? 'is-ready' : 'is-warn');
      dot.title = connectionReady(conn) ? '已就绪' : '待完成配置';
      dot.setAttribute('aria-label', dot.title);

      button.append(mark, main, dot);
      button.addEventListener('click', function () { selectConnection(conn.id); });
      list.append(button);
    });
    $('connectionCount').textContent = String(connections.length);
  }

  function selectConnection(id) {
    if (id === state.selectedId) return;
    if (state.editorDirty && !window.confirm('当前连接有未保存的更改，切换后将丢失。继续？')) {
      return;
    }
    const conn = state.settings.connections.find(function (entry) { return entry.id === id; });
    if (!conn) return;
    state.selectedId = id;
    state.draft = clone(conn);
    state.editorDirty = false;
    renderConnections();
    renderEditor();
    refreshSaveState();
  }

  /* ---------- Editor ---------- */

  function editorStatus(conn) {
    if (state.editorDirty) return { className: 'is-dirty', text: '有未保存的更改' };
    if (!conn) return { className: 'is-warn', text: '未选择连接' };
    if (connectionReady(conn)) return { className: 'is-ready', text: '已就绪 · 可以开始翻译' };
    if (!String(conn.apiKey || '').trim() && conn.requiresKey !== false) {
      return { className: 'is-warn', text: '尚未填写 API Key' };
    }
    if (!Core.isFreeProtocol(conn.protocol) && !String(conn.model || '').trim()) {
      return { className: 'is-warn', text: '尚未选择模型' };
    }
    return { className: 'is-warn', text: '等待完成配置' };
  }

  function refreshEditorStatus() {
    const line = $('connStatus');
    if (!line) return;
    const status = editorStatus(state.draft);
    line.className = 'status-line ' + status.className;
    line.innerHTML = '<span class="dot"></span>' + escapeHtml(status.text);
  }

  function renderEditor() {
    const root = $('editorRoot');
    if (!state.draft) {
      root.innerHTML = '<div class="empty-state"><div class="empty-icon">＋</div>' +
        '<h2>还没有可编辑的连接</h2><p>添加一个 Token Plan 或自定义 OpenAI 兼容服务，然后选择模型。</p></div>';
      return;
    }

    const draft = state.draft;
    const preset = Providers.get(draft.presetId) || {
      name: draft.presetName || '自定义服务',
      group: '自定义',
      mark: initials(draft.name),
      note: '',
      keyHint: '',
      requiresKey: true
    };
    const isActive = draft.id === state.settings.activeConnectionId;
    const status = editorStatus(draft);
    const modelList = Array.from(new Set((draft.models || []).concat(draft.model ? [draft.model] : [])))
      .filter(Boolean).slice(0, 80);
    const protocolLabels = {
      openai: 'OpenAI Chat Completions',
      anthropic: 'Anthropic Messages',
      google: 'Google 免费翻译',
      microsoft: 'Microsoft 免费翻译'
    };
    const protocolLabel = protocolLabels[draft.protocol] || protocolLabels.openai;
    const isFree = Core.isFreeProtocol(draft.protocol) || draft.requiresKey === false;
    const keyHint = draft.requiresKey === false
      ? '该端点不需要 Key，可留空。'
      : (preset.keyHint || 'Key 只保存在本机，不会同步到云端。');
    const note = preset.note || '';
    const tokenPlan = (preset.group || '').indexOf('套餐') >= 0 || preset.id === 'opencode-go';

    const chips = modelList.map(function (model) {
      return '<button type="button" class="chip' + (model === draft.model ? ' is-active' : '') +
        '" data-model="' + escapeHtml(model) + '" title="使用 ' + escapeHtml(model) + '">' +
        escapeHtml(model) + '</button>';
    }).join('');

    root.innerHTML =
      '<article class="panel editor-card">' +
        '<header class="editor-head">' +
          '<div class="editor-ident">' +
            '<span class="mark" aria-hidden="true">' + escapeHtml(preset.mark || initials(draft.name)) + '</span>' +
            '<div>' +
              '<div class="editor-title"><h2>' + escapeHtml(draft.name || '未命名连接') + '</h2>' +
                (isActive ? '<span class="badge">当前方案</span>' : '') +
              '</div>' +
              '<p class="editor-sub">' + escapeHtml(preset.name || '自定义服务') + ' · ' + escapeHtml(protocolLabel) + '</p>' +
            '</div>' +
          '</div>' +
          '<div class="head-actions">' +
            (isActive ? '' : '<button type="button" class="btn subtle" data-action="set-active">设为当前</button>') +
            '<button type="button" class="icon-btn danger" data-action="delete" title="删除连接" aria-label="删除连接">' +
              '<svg viewBox="0 0 24 24" width="15" height="15"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" d="M5 7h14M9.5 7V5.5h5V7M8 10v7M12 10v7M16 10v7M6.5 7l.8 12h9.4l.8-12"/></svg>' +
            '</button>' +
          '</div>' +
        '</header>' +

        '<div class="status-line ' + status.className + '" id="connStatus"><span class="dot"></span>' + escapeHtml(status.text) + '</div>' +

        (note ? '<div class="preset-note' + (tokenPlan ? ' is-warn' : '') + '">' +
          '<strong>' + (tokenPlan ? 'Token Plan 提示' : '说明') + '</strong>' +
          '<span>' + escapeHtml(note) + '</span></div>' : '') +

        '<form id="connForm" autocomplete="off">' +
          '<div class="form-grid">' +
            '<label class="field"><span class="field-label">显示名称</span>' +
              '<input id="connName" data-field="name" maxlength="60" value="' + escapeHtml(draft.name) + '" placeholder="例如：OpenCode Go">' +
            '</label>' +
            '<label class="field"><span class="field-label">服务预设</span>' +
              '<select id="connPreset" data-action="preset">' + presetOptionsHtml(draft.presetId) + '</select>' +
            '</label>' +

            '<label class="field"><span class="field-label">接口协议</span>' +
              '<select id="connProtocol" data-field="protocol">' +
                '<option value="openai"' + (draft.protocol === 'openai' ? ' selected' : '') + '>OpenAI 兼容</option>' +
                '<option value="anthropic"' + (draft.protocol === 'anthropic' ? ' selected' : '') + '>Anthropic Messages</option>' +
                '<option value="google"' + (draft.protocol === 'google' ? ' selected' : '') + '>Google 免费翻译</option>' +
                '<option value="microsoft"' + (draft.protocol === 'microsoft' ? ' selected' : '') + '>Microsoft 免费翻译</option>' +
              '</select>' +
            '</label>' +
            '<label class="field"><span class="field-label">Base URL</span>' +
              '<input id="connBaseUrl" data-field="baseUrl" value="' + escapeHtml(draft.baseUrl) + '" placeholder="https://api.example.com/v1" spellcheck="false">' +
            '</label>' +

            (isFree ? '<div class="field span2"><span class="field-label">翻译方式</span>' +
              '<span class="hint">免费翻译由 Google / Microsoft 提供，不需要 API Key 和模型，选中即可使用。</span></div>' : '') +
            '<label class="field span2"' + (isFree ? ' hidden' : '') + '><span class="field-label">API Key</span>' +
              '<span class="secret-row">' +
                '<input id="connKey" data-field="apiKey" type="password" value="" autocomplete="new-password" spellcheck="false" placeholder="' +
                  (draft.apiKey ? '已保存，可替换或清除' : (draft.requiresKey === false ? '本地服务通常不需要 Key' : '粘贴你的 API Key')) + '">' +
                '<button type="button" class="mini-btn" data-action="toggle-key">显示</button>' +
                '<button type="button" class="mini-btn" data-action="clear-key">清除</button>' +
              '</span>' +
              '<span class="hint" id="keyHint">' + escapeHtml(keyHint) + '</span>' +
            '</label>' +

            '<div class="field span2"' + (isFree ? ' hidden' : '') + '><span class="field-label">模型 ID</span>' +
              '<span class="model-row">' +
                '<input id="connModel" data-field="model" list="modelOptions" value="' + escapeHtml(draft.model) + '" placeholder="例如：kimi-k3" spellcheck="false">' +
                '<button type="button" class="mini-btn" data-action="fetch-models"' + (draft.supportsModels === false ? ' disabled title="该预设未提供模型列表，可手动填写"' : '') + '>拉取模型</button>' +
              '</span>' +
              '<datalist id="modelOptions">' + modelList.map(function (model) {
                return '<option value="' + escapeHtml(model) + '"></option>';
              }).join('') + '</datalist>' +
              '<div class="chips" id="modelChips">' + (chips || '<span class="hint">还没有可选模型，填写 ID 或点击“拉取模型”。</span>') + '</div>' +
              '<span class="hint">' + (draft.supportsModels === false
                ? '该套餐通常不提供模型列表接口，手动填写模型 ID 即可。'
                : '可以从服务商的 /models 接口拉取，也可以直接填写。') + '</span>' +
            '</div>' +
          '</div>' +

          '<details class="advanced">' +
            '<summary>高级选项</summary>' +
            '<div class="form-grid">' +
              '<label class="field"><span class="field-label">模型列表地址</span>' +
                '<input id="connModelsUrl" data-field="modelsUrl" value="' + escapeHtml(draft.modelsUrl) + '" placeholder="留空则使用 Base URL/models" spellcheck="false">' +
              '</label>' +
              '<label class="field"><span class="field-label">温度（0–2，留空用服务默认）</span>' +
                '<input id="connTemperature" data-field="temperature" type="number" min="0" max="2" step="0.1" value="' + escapeHtml(draft.temperature === '' ? '' : draft.temperature) + '" placeholder="例如：0.3">' +
              '</label>' +
              '<label class="field"><span class="field-label">单次最大输出 tokens</span>' +
                '<input id="connMaxTokens" data-field="maxTokens" type="number" min="1" max="65536" step="1" value="' + escapeHtml(draft.maxTokens === '' ? '' : draft.maxTokens) + '" placeholder="留空自动">' +
              '</label>' +
              '<label class="field"><span class="field-label">自定义请求头（JSON）</span>' +
                '<textarea id="connHeaders" data-field="customHeaders" rows="3" spellcheck="false" placeholder=\'{"X-Custom": "value"}\'>' + escapeHtml(draft.customHeaders) + '</textarea>' +
              '</label>' +
              '<label class="check-row"><input id="connSession" data-field="sessionHeader" type="checkbox"' + (draft.sessionHeader ? ' checked' : '') + '>' +
                '<span>发送 x-opencode-session 会话头<small>OpenCode Go 端点需要；其他服务请保持关闭。</small></span>' +
              '</label>' +
              '<label class="check-row"><input id="connRequiresKey" data-field="requiresKey" type="checkbox"' + (draft.requiresKey !== false ? ' checked' : '') + '>' +
                '<span>需要 API Key<small>本地 Ollama 等服务可关闭；关闭后不会因为 Key 为空而拦截翻译。</small></span>' +
              '</label>' +
            '</div>' +
          '</details>' +

          '<div class="editor-actions">' +
            '<button type="button" class="btn" data-action="test">测试连接</button>' +
            '<span class="spacer"></span>' +
            '<button type="submit" class="btn primary">保存更改</button>' +
          '</div>' +
          '<div class="test-result" id="testResult" hidden></div>' +
        '</form>' +
      '</article>';

    const keyInput = $('connKey');
    if (keyInput) keyInput.value = draft.apiKey || '';
  }

  function syncEditorField(event) {
    const target = event.target;
    if (!target || !target.dataset || !target.dataset.field) return;
    if (!state.draft) return;
    const previousProtocol = state.draft.protocol;
    state.draft[target.dataset.field] = target.type === 'checkbox' ? target.checked : target.value;
    if (target.dataset.field === 'protocol') {
      const free = Core.isFreeProtocol(state.draft.protocol);
      state.draft.requiresKey = !free;
      state.draft.supportsModels = !free;
      if (free) {
        if (!state.draft.model) state.draft.model = state.draft.protocol + '-free';
      } else if (Core.isFreeProtocol(previousProtocol)) {
        state.draft.model = '';
      }
      state.editorDirty = true;
      refreshSaveState();
      renderEditor();
      return;
    }
    if (target.dataset.field === 'name') {
      const title = document.querySelector('.editor-title h2');
      if (title) title.textContent = target.value || '未命名连接';
    }
    if (target.dataset.field === 'model') {
      document.querySelectorAll('#modelChips .chip').forEach(function (chip) {
        chip.classList.toggle('is-active', chip.dataset.model === target.value);
      });
    }
    if (target.dataset.field === 'requiresKey') {
      const hint = $('keyHint');
      if (hint) hint.textContent = target.checked ? 'Key 只保存在本机，不会同步到云端。' : '该端点不需要 Key，可留空。';
    }
    state.editorDirty = true;
    refreshEditorStatus();
    refreshSaveState();
  }

  function applyPreset(id) {
    const preset = Providers.get(id);
    if (!preset || !state.draft) return;
    const previous = Providers.get(state.draft.presetId);
    state.draft.presetId = preset.id;
    state.draft.presetName = preset.name;
    state.draft.protocol = preset.protocol;
    state.draft.baseUrl = preset.baseUrl;
    state.draft.modelsUrl = preset.modelsUrl || '';
    state.draft.models = (preset.suggestedModels || []).slice(0, 12);
    state.draft.sessionHeader = !!preset.sessionHeader;
    state.draft.requiresKey = preset.requiresKey !== false;
    state.draft.supportsModels = preset.supportsModels !== false;
    if (!state.draft.name || state.draft.name === (previous ? previous.name : '')) {
      state.draft.name = preset.name;
    }
    if (state.draft.models.indexOf(state.draft.model) < 0) state.draft.model = '';
    state.editorDirty = true;
    refreshSaveState();
    renderEditor();
    showToast(Core.isFreeProtocol(preset.protocol)
      ? '已套用「' + preset.name + '」，无需 Key 和模型'
      : '已套用「' + preset.name + '」的端点与模型，Key 请确认。');
  }

  function showTestResult(message, kind) {
    const box = $('testResult');
    if (!box) return;
    box.hidden = false;
    box.className = 'test-result' + (kind ? ' is-' + kind : '');
    box.textContent = message;
  }

  async function fetchModels() {
    if (!state.draft) return;
    const errors = Core.validateConnection(state.draft, Providers.PRESETS, { forTest: false });
    if (errors.length) {
      showTestResult(errors.join('；'), 'error');
      return;
    }
    const button = document.querySelector('[data-action="fetch-models"]');
    if (button) {
      button.disabled = true;
      button.textContent = '拉取中…';
    }
    showTestResult('正在请求模型列表…', 'info');
    try {
      const profile = clone(state.draft);
      const response = await send({ type: 'IT_MODELS_FETCH', profile: profile });
      const models = Core.normalizeModelList(response.models);
      if (!models.length) {
        throw new Error('接口没有返回模型，请手动填写模型 ID');
      }
      state.draft.models = models.slice(0, 80);
      if (!state.draft.model || models.indexOf(state.draft.model) === -1) {
        state.draft.model = state.draft.models[0];
      }
      state.editorDirty = true;
      refreshSaveState();
      renderEditor();
      showTestResult('已获取 ' + models.length + ' 个模型，已加入候选列表。请选择后保存。', 'ok');
      showToast('已拉取 ' + models.length + ' 个模型', 'success');
    } catch (error) {
      showTestResult('拉取模型失败：' + error.message, 'error');
    }
  }

  async function testConnection() {
    if (!state.draft) return;
    const errors = Core.validateConnection(state.draft, Providers.PRESETS, { forTest: true });
    if (errors.length) {
      showTestResult(errors.join('；'), 'error');
      return;
    }
    const button = document.querySelector('[data-action="test"]');
    if (button) {
      button.disabled = true;
      button.textContent = '测试中…';
    }
    showTestResult('正在向模型发送一条短测试消息…', 'info');
    try {
      const response = await send({
        type: 'IT_CONNECTION_TEST',
        profile: clone(state.draft),
        targetLang: state.settings.translation.targetLang
      });
      const sample = String(response.sample || '').slice(0, 180);
      const model = response.model || state.draft.model || '';
      showTestResult(
        '连接成功 · ' + formatDuration(response.latency) + ' · ' + model +
        (sample ? '\n示例译文：' + sample : ''),
        'ok'
      );
      showToast('连接正常，可以开始翻译了', 'success');
    } catch (error) {
      showTestResult('连接失败：' + error.message, 'error');
    } finally {
      if (button) {
        button.disabled = false;
        button.textContent = '测试连接';
      }
    }
  }

  function numberOrBlank(value) {
    const text = String(value == null ? '' : value).trim();
    if (!text) return '';
    const number = Number(text);
    return Number.isFinite(number) ? number : text;
  }

  async function saveConnection(event) {
    if (event) event.preventDefault();
    if (!state.draft) return;
    const errors = Core.validateConnection(state.draft, Providers.PRESETS, { forTest: false });
    if (!Core.isFreeProtocol(state.draft.protocol) && !String(state.draft.model || '').trim()) {
      errors.push('请选择或填写模型 ID');
    }
    if (errors.length) {
      showTestResult(errors.join('；'), 'error');
      showToast(errors[0], 'error');
      return;
    }

    const draft = state.draft;
    const preset = Providers.get(draft.presetId);
    draft.name = String(draft.name || '').trim();
    draft.presetName = preset ? preset.name : (draft.presetName || '自定义服务');
    draft.baseUrl = Core.normalizeBaseUrl(draft.baseUrl);
    draft.model = String(draft.model || '').trim();
    if (Core.isFreeProtocol(draft.protocol) && !draft.model) draft.model = draft.protocol + '-free';
    draft.models = Array.from(new Set((draft.models || []).concat(draft.model ? [draft.model] : [])))
      .filter(Boolean).slice(0, 80);
    draft.temperature = numberOrBlank(draft.temperature);
    draft.maxTokens = numberOrBlank(draft.maxTokens);
    draft.customHeaders = String(draft.customHeaders || '').trim();
    draft.updatedAt = Date.now();

    const existing = state.settings.connections.some(function (conn) { return conn.id === draft.id; });
    if (existing) {
      state.settings.connections = state.settings.connections.map(function (conn) {
        return conn.id === draft.id ? draft : conn;
      });
    } else {
      state.settings.connections.push(draft);
    }
    const previousActive = state.settings.connections.find(function (conn) {
      return conn.id === state.settings.activeConnectionId;
    });
    if (!previousActive || !connectionReady(previousActive)) state.settings.activeConnectionId = draft.id;
    else if (!existing) state.settings.activeConnectionId = draft.id;

    try {
      await persistSettings();
      const saved = state.settings.connections.find(function (conn) { return conn.id === draft.id; });
      state.draft = saved ? clone(saved) : draft;
      state.editorDirty = false;
      refreshSaveState();
      renderConnections();
      renderEditor();
      renderSidebar();
      showToast('连接已保存', 'success');
    } catch (error) {
      showTestResult('保存失败：' + error.message, 'error');
      showToast('保存失败：' + error.message, 'error');
    }
  }

  async function deleteConnection() {
    if (!state.draft) return;
    if (state.settings.connections.length <= 1) {
      showToast('至少保留一个连接', 'error');
      return;
    }
    if (!window.confirm('删除连接「' + state.draft.name + '」？已保存的 Key 也会一起删除。')) return;

    const removedId = state.draft.id;
    const before = clone(state.settings);
    state.settings.connections = state.settings.connections.filter(function (conn) {
      return conn.id !== removedId;
    });
    if (state.settings.activeConnectionId === removedId) {
      state.settings.activeConnectionId = state.settings.connections[0].id;
    }
    state.editorDirty = false;
    try {
      await persistSettings();
      const next = state.settings.connections.find(function (conn) {
        return conn.id === state.settings.activeConnectionId;
      }) || state.settings.connections[0];
      state.selectedId = next.id;
      state.draft = clone(next);
      state.editorDirty = false;
      refreshSaveState();
      renderConnections();
      renderEditor();
      renderSidebar();
      showToast('连接已删除');
    } catch (error) {
      state.settings = before;
      state.selectedId = removedId;
      state.draft = clone(before.connections.find(function (conn) { return conn.id === removedId; }));
      renderConnections();
      renderEditor();
      renderSidebar();
      showToast('删除失败：' + error.message, 'error');
    }
  }

  async function setActiveConnection() {
    if (!state.draft) return;
    try {
      const response = await send({ type: 'IT_SETTINGS_SELECT', connectionId: state.draft.id });
      if (response.settings && response.settings.activeConnectionId) {
        state.settings.activeConnectionId = response.settings.activeConnectionId;
      } else {
        state.settings.activeConnectionId = state.draft.id;
      }
      renderConnections();
      renderEditor();
      renderSidebar();
      showToast('已切换到「' + state.draft.name + '」', 'success');
    } catch (error) {
      showToast('切换失败：' + error.message, 'error');
    }
  }

  /* ---------- Persist ---------- */

  async function persistSettings() {
    if (state.globalTimer) {
      clearTimeout(state.globalTimer);
      state.globalTimer = 0;
    }
    const payload = Core.normalizeSettings(state.settings, Providers.PRESETS);
    state.settings = payload;
    setSaveState('saving', '保存中…');

    const run = state.saveQueue.then(function () {
      return send({ type: 'IT_SETTINGS_SAVE', settings: payload });
    });
    state.saveQueue = run.catch(function () { /* keep the queue alive */ });

    try {
      await run;
      state.globalDirty = false;
      refreshSaveState();
      renderSidebar();
      return payload;
    } catch (error) {
      setSaveState('error', '保存失败');
      throw error;
    }
  }

  function scheduleGlobalSave() {
    state.globalDirty = true;
    refreshSaveState();
    if (state.globalTimer) clearTimeout(state.globalTimer);
    state.globalTimer = window.setTimeout(async function () {
      state.globalTimer = 0;
      try {
        await persistSettings();
      } catch (error) {
        showToast('自动保存失败：' + error.message, 'error');
      }
    }, 480);
  }

  /* ---------- Translation settings ---------- */

  function fillTranslationForm() {
    const translation = state.settings.translation;
    fillLanguageOptions();
    $('setAutoTranslate').checked = translation.autoTranslate;
    $('setSkipSameLanguage').checked = translation.skipSameLanguage;
    $('setTranslateTitle').checked = translation.translateTitle;
    $('setTranslateDynamic').checked = translation.translateDynamic;
    $('setTranslateSidebar').checked = translation.translateSidebar;
    $('setGlossary').value = translation.glossary;
    $('setCustomPrompt').value = translation.customPrompt;
    $('setConcurrency').value = String(translation.concurrency);
    $('setBatchChars').value = String(translation.batchChars);
    $('concurrencyValue').textContent = String(translation.concurrency);
    $('batchCharsValue').textContent = String(translation.batchChars);
    document.querySelectorAll('input[name="translationStyle"]').forEach(function (radio) {
      radio.checked = radio.value === translation.style;
    });
  }

  function onTranslationChange(event) {
    const translation = state.settings.translation;
    const target = event.target;
    if (target.id === 'setTargetLang') translation.targetLang = target.value;
    else if (target.id === 'setSourceLang') translation.sourceLang = target.value;
    else if (target.id === 'setAutoTranslate') translation.autoTranslate = target.checked;
    else if (target.id === 'setSkipSameLanguage') translation.skipSameLanguage = target.checked;
    else if (target.id === 'setTranslateTitle') translation.translateTitle = target.checked;
    else if (target.id === 'setTranslateDynamic') translation.translateDynamic = target.checked;
    else if (target.id === 'setTranslateSidebar') translation.translateSidebar = target.checked;
    else if (target.id === 'setGlossary') translation.glossary = target.value;
    else if (target.id === 'setCustomPrompt') translation.customPrompt = target.value;
    else if (target.id === 'setConcurrency') {
      translation.concurrency = Number(target.value);
      $('concurrencyValue').textContent = target.value;
    } else if (target.id === 'setBatchChars') {
      translation.batchChars = Number(target.value);
      $('batchCharsValue').textContent = target.value;
    } else if (target.name === 'translationStyle') {
      translation.style = target.value;
    } else {
      return;
    }
    scheduleGlobalSave();
  }

  /* ---------- Sites ---------- */

  function fillSites() {
    const rules = state.settings.sites.excludedHosts || [];
    $('excludedHosts').value = rules.join('\n');
    updateSiteCount();
    $('siteStatus').textContent = '';
  }

  function updateSiteCount() {
    const rules = Core.normalizeHostRules($('excludedHosts').value);
    $('siteCount').textContent = rules.length + ' 个';
  }

  function markSitesDirty() {
    state.globalDirty = true;
    refreshSaveState();
    $('siteStatus').textContent = '有未保存的修改';
  }

  async function saveSites() {
    const textarea = $('excludedHosts');
    const rules = Core.normalizeHostRules(textarea.value);
    if (textarea.value.trim() && !rules.length) {
      $('siteStatus').textContent = '没有识别到有效域名，请检查格式。';
      showToast('没有识别到有效域名', 'error');
      return;
    }
    state.settings.sites.excludedHosts = rules;
    textarea.value = rules.join('\n');
    updateSiteCount();
    const button = $('saveSites');
    button.disabled = true;
    try {
      await persistSettings();
      $('siteStatus').textContent = '已保存 · ' + rules.length + ' 个网站';
      showToast('排除列表已保存', 'success');
    } catch (error) {
      $('siteStatus').textContent = '保存失败：' + error.message;
      showToast('保存失败：' + error.message, 'error');
    } finally {
      button.disabled = false;
    }
  }

  function queryTabs(queryInfo) {
    return new Promise(function (resolve, reject) {
      try {
        chrome.tabs.query(queryInfo, function (tabs) {
          const error = chrome.runtime.lastError;
          if (error) reject(new Error(error.message));
          else resolve(tabs || []);
        });
      } catch (error) {
        reject(error);
      }
    });
  }

  async function addCurrentSite() {
    try {
      const tabs = await queryTabs({});
      const candidates = tabs.filter(function (tab) {
        return /^https?:\/\//i.test(tab.url || '');
      }).sort(function (a, b) {
        return (b.lastAccessed || 0) - (a.lastAccessed || 0);
      });
      if (!candidates.length) {
        showToast('没有找到可添加的网页', 'error');
        return;
      }
      const url = new URL(candidates[0].url);
      const host = url.hostname.toLowerCase() + (url.port ? ':' + url.port : '');
      const rules = Core.normalizeHostRules($('excludedHosts').value);
      if (rules.indexOf(host) < 0) rules.push(host);
      $('excludedHosts').value = rules.join('\n');
      updateSiteCount();
      markSitesDirty();
      $('excludedHosts').focus();
      showToast('已加入 ' + host + '，记得保存', 'success');
    } catch (error) {
      showToast('无法读取当前网站：' + error.message, 'error');
    }
  }

  /* ---------- Presets ---------- */

  function renderPresetDialog() {
    const grid = $('presetGrid');
    grid.replaceChildren();
    const groups = [];
    const map = new Map();
    Providers.PRESETS.forEach(function (preset) {
      const group = preset.group || '其他';
      if (!map.has(group)) {
        map.set(group, []);
        groups.push(group);
      }
      map.get(group).push(preset);
    });

    groups.forEach(function (group) {
      const section = document.createElement('div');
      section.className = 'preset-group';
      const title = document.createElement('h3');
      title.className = 'preset-group-title';
      title.textContent = group;
      section.append(title);
      const list = document.createElement('div');
      list.className = 'preset-grid';
      map.get(group).forEach(function (preset) {
        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'preset-card';
        card.dataset.presetId = preset.id;
        card.title = preset.note || preset.name;

        const mark = document.createElement('span');
        mark.className = 'preset-mark';
        mark.textContent = preset.mark || initials(preset.name);
        const copy = document.createElement('span');
        copy.className = 'preset-copy';
        const strong = document.createElement('strong');
        strong.textContent = preset.name;
        const small = document.createElement('small');
        small.textContent = preset.note || preset.group;
        copy.append(strong, small);
        card.append(mark, copy);

        if (preset.group === 'Token Plan') {
          const tag = document.createElement('span');
          tag.className = 'preset-tag';
          tag.textContent = 'Token Plan';
          card.append(tag);
        } else if (preset.id === 'ollama') {
          const tag = document.createElement('span');
          tag.className = 'preset-tag neutral';
          tag.textContent = '本地';
          card.append(tag);
        }
        card.addEventListener('click', function () { addPresetConnection(preset.id); });
        list.append(card);
      });
      section.append(list);
      grid.append(section);
    });
  }

  async function addPresetConnection(presetId) {
    const preset = Providers.get(presetId);
    if (!preset) return;
    const before = clone(state.settings);
    const connection = Core.createConnectionForPreset(preset);
    connection.name = uniqueName(preset.name);
    connection.presetName = preset.name;
    state.settings.connections.push(connection);
    const current = state.settings.connections.find(function (conn) {
      return conn.id === state.settings.activeConnectionId;
    });
    if (!current || !connectionReady(current)) state.settings.activeConnectionId = connection.id;

    try {
      await persistSettings();
      state.selectedId = connection.id;
      state.draft = clone(state.settings.connections.find(function (conn) {
        return conn.id === connection.id;
      }) || connection);
      state.editorDirty = false;
      refreshSaveState();
      renderConnections();
      renderEditor();
      renderSidebar();
      closePresetDialog();
      showToast(Core.isFreeProtocol(connection.protocol)
        ? '已添加 ' + preset.name + '，可以直接使用'
        : '已添加 ' + preset.name + '，请填写 Key 和模型', 'success');
    } catch (error) {
      state.settings = before;
      renderConnections();
      renderEditor();
      renderSidebar();
      showToast('添加失败：' + error.message, 'error');
    }
  }

  function openPresetDialog() {
    if (state.editorDirty && !window.confirm('当前连接有未保存的更改，添加新连接后将丢失。继续？')) {
      return;
    }
    const dialog = $('presetDialog');
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
  }

  function closePresetDialog() {
    const dialog = $('presetDialog');
    if (typeof dialog.close === 'function') dialog.close();
    else dialog.removeAttribute('open');
  }

  function renderPresetChips() {
    const box = $('presetChips');
    box.replaceChildren();
    Providers.PRESETS.slice(0, 12).forEach(function (preset) {
      const chip = document.createElement('span');
      chip.className = 'preset-chip';
      const dot = document.createElement('span');
      dot.className = 'dot';
      chip.append(dot, document.createTextNode(preset.name));
      box.append(chip);
    });
  }

  /* ---------- Diagnostics ---------- */

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.append(textarea);
      textarea.select();
      try {
        document.execCommand('copy') ? resolve() : reject(new Error('复制失败'));
      } catch (error) {
        reject(error);
      } finally {
        textarea.remove();
      }
    });
  }

  async function copyDiagnostics() {
    if (!state.settings) return;
    const conn = activeConnection();
    const translation = state.settings.translation;
    const lines = [
      '沉浸译 v' + state.version,
      '浏览器的 User-Agent: ' + navigator.userAgent,
      '连接数: ' + state.settings.connections.length,
      '当前连接: ' + (conn ? conn.name : '无'),
      '预设: ' + (conn ? conn.presetId : '无'),
      '协议: ' + (conn ? conn.protocol : '无'),
      'Base URL: ' + (conn ? conn.baseUrl : '无'),
      '模型: ' + (conn ? (conn.model || '未选择') : '无'),
      'Key: ' + (conn && conn.apiKey ? '已配置' : '未配置'),
      '目标语言: ' + translation.targetLang,
      '源语言: ' + translation.sourceLang,
      '自动翻译: ' + (translation.autoTranslate ? '开' : '关'),
      '并发: ' + translation.concurrency,
      '单批字符: ' + translation.batchChars,
      '排除网站: ' + (state.settings.sites.excludedHosts || []).join(', ')
    ];
    try {
      await copyText(lines.join('\n'));
      showToast('诊断信息已复制（不含 Key）', 'success');
    } catch (error) {
      showToast('复制失败：' + error.message, 'error');
    }
  }

  /* ---------- Events ---------- */

  function bindStaticEvents() {
    document.querySelectorAll('.nav-item').forEach(function (button) {
      button.addEventListener('click', function () {
        showView(button.dataset.view, true);
      });
    });
    window.addEventListener('hashchange', function () {
      showView(location.hash.slice(1), false);
    });

    $('addConnection').addEventListener('click', openPresetDialog);
    $('closePresetDialog').addEventListener('click', closePresetDialog);
    $('presetDialog').addEventListener('click', function (event) {
      if (event.target === $('presetDialog')) closePresetDialog();
    });

    const editor = $('editorRoot');
    editor.addEventListener('input', syncEditorField);
    editor.addEventListener('change', function (event) {
      if (event.target && event.target.id === 'connPreset') {
        applyPreset(event.target.value);
        return;
      }
      syncEditorField(event);
    });
    editor.addEventListener('click', function (event) {
      const action = event.target.closest('[data-action]');
      if (action) {
        const name = action.dataset.action;
        if (name === 'toggle-key') {
          const input = $('connKey');
          if (input) {
            input.type = input.type === 'password' ? 'text' : 'password';
            action.textContent = input.type === 'password' ? '显示' : '隐藏';
          }
        } else if (name === 'clear-key') {
          state.draft.apiKey = '';
          const input = $('connKey');
          if (input) { input.value = ''; input.focus(); }
          state.editorDirty = true;
          refreshEditorStatus();
          refreshSaveState();
        } else if (name === 'fetch-models') {
          fetchModels();
        } else if (name === 'test') {
          testConnection();
        } else if (name === 'set-active') {
          setActiveConnection();
        } else if (name === 'delete') {
          deleteConnection();
        }
        return;
      }
      const chip = event.target.closest('[data-model]');
      if (chip) {
        const input = $('connModel');
        if (input) {
          input.value = chip.dataset.model;
          input.dispatchEvent(new Event('input', { bubbles: true }));
        }
      }
    });
    editor.addEventListener('submit', saveConnection);

    ['setTargetLang', 'setSourceLang', 'setAutoTranslate', 'setSkipSameLanguage',
      'setTranslateTitle', 'setTranslateDynamic', 'setTranslateSidebar', 'setGlossary', 'setCustomPrompt',
      'setConcurrency', 'setBatchChars'].forEach(function (id) {
      $(id).addEventListener('input', onTranslationChange);
      $(id).addEventListener('change', onTranslationChange);
    });
    document.querySelectorAll('input[name="translationStyle"]').forEach(function (radio) {
      radio.addEventListener('change', onTranslationChange);
    });

    $('excludedHosts').addEventListener('input', function () {
      updateSiteCount();
      markSitesDirty();
    });
    $('saveSites').addEventListener('click', saveSites);
    $('addCurrentSite').addEventListener('click', addCurrentSite);
    $('clearSites').addEventListener('click', function () {
      $('excludedHosts').value = '';
      updateSiteCount();
      markSitesDirty();
      $('excludedHosts').focus();
    });

    $('copyDiagnostics').addEventListener('click', copyDiagnostics);
    window.addEventListener('beforeunload', function () {
      if (state.globalDirty) {
        try { chrome.runtime.sendMessage({ type: 'IT_SETTINGS_SAVE', settings: state.settings }); } catch (_) { /* ignore */ }
      }
    });
  }

  /* ---------- Init ---------- */

  async function init() {
    try {
      state.version = chrome.runtime.getManifest().version || '0.2.2';
    } catch (_) { /* ignore */ }

    bindStaticEvents();
    showView(location.hash.slice(1) || 'connections', false);

    try {
      const response = await send({ type: 'IT_SETTINGS_GET' });
      state.settings = response.settings;
      if (!state.settings || !Array.isArray(state.settings.connections) || !state.settings.connections.length) {
        throw new Error('设置数据为空，请重新加载扩展');
      }
      state.selectedId = state.settings.activeConnectionId || state.settings.connections[0].id;
      state.draft = clone(selectedConnection() || state.settings.connections[0]);
      renderSidebar();
      fillTranslationForm();
      fillSites();
      renderPresetChips();
      renderPresetDialog();
      renderConnections();
      renderEditor();
      refreshSaveState();
      $('saveState').dataset.state = 'saved';
      $('saveText').textContent = '已保存';
    } catch (error) {
      const root = $('editorRoot');
      root.innerHTML = '<div class="empty-state"><div class="empty-icon">!</div>' +
        '<h2>无法读取设置</h2><p>' + escapeHtml(error.message) +
        '</p><p>请关闭本页，在 chrome://extensions 重新加载扩展后再试。</p></div>';
      setSaveState('error', '加载失败');
      showToast('无法读取设置：' + error.message, 'error');
    }
  }

  init();
})();
