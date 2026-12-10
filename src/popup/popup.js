/*
 * 沉浸译 · Immersive Lingo
 * Popup controller: reads the public configuration, shows the active token
 * plan, drives page translation and exposes a compact language preference.
 */
(function () {
  'use strict';

  const Core = globalThis.ITCore;
  const $ = function (id) { return document.getElementById(id); };

  const refs = {
    targetLang: $('targetLang'),
    autoTranslate: $('autoTranslate'),
    planDot: $('planDot'),
    planName: $('planName'),
    planModel: $('planModel'),
    planCard: $('planCard'),
    planToggle: $('planToggle'),
    planSwitcher: $('planSwitcher'),
    connectionList: $('connectionList'),
    modelSelect: $('modelSelect'),
    planHint: $('planHint'),
    keyState: $('keyState'),
    providerState: $('providerState'),
    pageState: $('pageState'),
    pageHint: $('pageHint'),
    progress: $('progress'),
    progressBar: $('progressBar'),
    primaryBtn: $('primaryBtn'),
    restoreBtn: $('restoreBtn'),
    message: $('message'),
    openOptions: $('openOptions'),
    manageBtn: $('manageBtn')
  };

  let tab = null;
  let config = null;
  let page = { state: 'idle', total: 0, done: 0, failed: 0, error: '' };
  let supported = true;
  let busy = false;
  let planOpen = false;
  let pollTimer = null;
  let messageTimer = null;

  /* ------------------------------------------------------------------ */
  /* Messaging helpers                                                   */
  /* ------------------------------------------------------------------ */

  function sendRuntime(message) {
    return new Promise(function (resolve, reject) {
      try {
        chrome.runtime.sendMessage(message, function (response) {
          const error = chrome.runtime.lastError;
          if (error) {
            reject(new Error(error.message || '扩展后台未响应'));
            return;
          }
          resolve(response);
        });
      } catch (error) {
        reject(error);
      }
    });
  }

  function sendTab(message, timeout) {
    return new Promise(function (resolve, reject) {
      if (!tab || !tab.id) {
        reject(new Error('没有可操作的标签页'));
        return;
      }
      let settled = false;
      const timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        reject(new Error('页面响应超时，请刷新后重试'));
      }, timeout || 2600);
      try {
        chrome.tabs.sendMessage(tab.id, message, function (response) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const error = chrome.runtime.lastError;
          if (error) {
            reject(new Error(error.message || '当前页面未加载内容脚本'));
            return;
          }
          resolve(response);
        });
      } catch (error) {
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  async function callRuntime(message) {
    const response = await sendRuntime(message);
    if (!response || response.ok === false) {
      throw new Error((response && response.error) || '扩展后台返回了空响应');
    }
    return response;
  }

  async function callTab(message, timeout) {
    const response = await sendTab(message, timeout);
    if (!response || response.ok === false) {
      throw new Error((response && response.error) || '当前页面未响应');
    }
    return response;
  }

  async function ensureContent() {
    await callRuntime({ type: 'IT_TAB_ENSURE', tabId: tab.id });
  }

  function queryActiveTab() {
    return new Promise(function (resolve) {
      chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
        resolve((tabs && tabs[0]) || null);
      });
    });
  }

  /* ------------------------------------------------------------------ */
  /* Configuration rendering                                             */
  /* ------------------------------------------------------------------ */

  function activeConnection() {
    if (!config || !config.settings) return null;
    const connections = config.settings.connections || [];
    const id = config.settings.activeConnectionId;
    return connections.find(function (item) { return item.id === id; }) ||
      connections.find(function (item) { return item.configured; }) ||
      connections[0] ||
      null;
  }

  function connectionReady(conn) {
    if (!conn) return false;
    if (!conn.model) return false;
    if (conn.requiresKey === false) return true;
    return !!conn.hasKey;
  }

  function hostOf(value) {
    try {
      return new URL(value).hostname.replace(/^www\./, '');
    } catch (_) {
      return '';
    }
  }

  function providerLabel(conn) {
    if (!conn) return '未配置服务';
    const host = hostOf(conn.baseUrl);
    const protocol = conn.protocol === 'anthropic' ? 'Anthropic' : 'OpenAI';
    return host ? host + ' · ' + protocol : protocol + ' 兼容';
  }

  function fillLanguages() {
    const current = config && config.settings
      ? config.settings.translation.targetLang
      : 'zh-CN';
    refs.targetLang.textContent = '';
    Core.TARGET_LANGUAGES.forEach(function (item) {
      const option = document.createElement('option');
      option.value = item.code;
      option.textContent = item.name;
      refs.targetLang.appendChild(option);
    });
    refs.targetLang.value = Core.languageInfo(current) ? current : 'zh-CN';
  }

  function planDotClass(conn) {
    if (!conn) return 'bad';
    if (connectionReady(conn)) return 'ok';
    return conn.model ? 'warn' : 'bad';
  }

  function renderPlan() {
    const conn = activeConnection();
    if (!conn) {
      refs.planDot.className = 'status-dot bad';
      refs.planName.textContent = '尚未配置 Token Plan';
      refs.planModel.textContent = '添加一个服务并选择模型';
      refs.keyState.textContent = '没有可用连接';
      refs.providerState.textContent = '点击“管理”开始配置';
      return;
    }
    refs.planDot.className = 'status-dot ' + planDotClass(conn);
    refs.planName.textContent = conn.name || '自定义服务';
    refs.planModel.textContent = conn.model || '尚未选择模型';
    if (conn.requiresKey === false) {
      refs.keyState.textContent = '无需 API Key';
    } else {
      refs.keyState.textContent = conn.hasKey ? 'Key 已保存' : '未填写 API Key';
    }
    refs.providerState.textContent = providerLabel(conn);
  }

  function switcherHint(conn, locked) {
    if (locked) return '翻译进行中，停止并还原后才能切换连接或模型。';
    if (!conn) return '还没有连接，点击“管理”添加。';
    const models = Array.isArray(conn.models) ? conn.models.filter(Boolean) : [];
    if (!models.length) return '这个连接还没有可选模型，请在“管理”里拉取或填写模型。';
    return '切换后从下一段开始生效；已翻译页面请先还原再重新翻译。';
  }

  function setPlanOpen(open) {
    planOpen = !!open;
    refs.planCard.classList.toggle('is-open', planOpen);
    refs.planSwitcher.hidden = !planOpen;
    refs.planToggle.setAttribute('aria-expanded', String(planOpen));
    if (planOpen) renderPlanSwitcher();
  }

  function renderPlanSwitcher() {
    if (!config || !config.settings) return;
    const connections = config.settings.connections || [];
    const conn = activeConnection();
    const locked = busy || page.state === 'translating';
    refs.connectionList.textContent = '';

    if (!connections.length) {
      const empty = document.createElement('p');
      empty.className = 'connection-empty';
      empty.textContent = '还没有保存的连接，点击“管理”添加。';
      refs.connectionList.appendChild(empty);
    } else {
      connections.forEach(function (item) {
        const isActive = !!conn && item.id === conn.id;
        const option = document.createElement('button');
        option.type = 'button';
        option.className = 'connection-option' + (isActive ? ' is-active' : '');
        option.dataset.connectionId = item.id;
        option.setAttribute('role', 'option');
        option.setAttribute('aria-selected', isActive ? 'true' : 'false');
        option.disabled = locked;
        option.title = (item.name || '连接') + ' · ' + (item.model || '尚未选择模型');

        const dot = document.createElement('span');
        dot.className = 'status-dot ' + planDotClass(item);

        const copy = document.createElement('span');
        copy.className = 'connection-copy';
        const name = document.createElement('span');
        name.className = 'connection-name';
        name.textContent = item.name || '自定义服务';
        const model = document.createElement('span');
        model.className = 'connection-model';
        model.textContent = item.model || '尚未选择模型';
        copy.appendChild(name);
        copy.appendChild(model);

        option.appendChild(dot);
        option.appendChild(copy);
        if (isActive) {
          const badge = document.createElement('span');
          badge.className = 'connection-badge';
          badge.textContent = '当前';
          option.appendChild(badge);
        }
        option.addEventListener('click', onConnectionSelect);
        refs.connectionList.appendChild(option);
      });
    }

    refs.modelSelect.textContent = '';
    refs.modelSelect.dataset.empty = 'false';
    let models = [];
    if (conn) {
      models = Array.from(new Set((conn.models || []).map(String).filter(Boolean)));
      if (conn.model && models.indexOf(conn.model) === -1) models.unshift(conn.model);
    }
    if (!conn || !models.length) {
      const option = document.createElement('option');
      option.value = '';
      option.textContent = conn ? '没有可选模型' : '尚未选择连接';
      option.disabled = true;
      option.selected = true;
      refs.modelSelect.appendChild(option);
      refs.modelSelect.dataset.empty = 'true';
    } else {
      if (!conn.model) {
        const placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.textContent = '请选择模型';
        placeholder.disabled = true;
        placeholder.selected = true;
        refs.modelSelect.appendChild(placeholder);
      }
      models.forEach(function (model) {
        const option = document.createElement('option');
        option.value = model;
        option.textContent = model;
        option.selected = model === conn.model;
        refs.modelSelect.appendChild(option);
      });
    }
    refs.modelSelect.disabled = locked || refs.modelSelect.dataset.empty === 'true';
    refs.planHint.textContent = switcherHint(conn, locked);
  }

  function updateSwitcherLocks() {
    if (!refs.connectionList || !refs.modelSelect) return;
    const locked = busy || page.state === 'translating';
    refs.planCard.classList.toggle('is-locked', locked);
    Array.prototype.forEach.call(refs.connectionList.querySelectorAll('button'), function (button) {
      button.disabled = locked;
    });
    refs.modelSelect.disabled = locked || refs.modelSelect.dataset.empty === 'true';
    refs.planHint.textContent = switcherHint(activeConnection(), locked);
  }

  function renderPage() {
    updateSwitcherLocks();
    const state = page.state || 'idle';
    const total = Number(page.total) || 0;
    const done = Number(page.done) || 0;
    const failed = Number(page.failed) || 0;
    const translated = total > 0;
    const ready = connectionReady(activeConnection());

    if (!supported) {
      refs.pageState.textContent = '不可用';
      refs.pageState.setAttribute('data-state', 'error');
      refs.pageHint.textContent = page.error || '此页面不允许扩展运行。';
      refs.progress.hidden = true;
      refs.primaryBtn.textContent = '此页不可用';
      refs.primaryBtn.disabled = true;
      refs.primaryBtn.dataset.action = '';
      refs.primaryBtn.classList.remove('is-danger');
      refs.restoreBtn.hidden = true;
      refs.targetLang.disabled = busy;
      return;
    }

    const stateLabels = {
      idle: '未翻译',
      translating: '翻译中',
      done: '已翻译',
      paused: '已暂停',
      error: '出错'
    };
    refs.pageState.textContent = stateLabels[state] || '未翻译';
    refs.pageState.setAttribute('data-state', state);

    if (state === 'translating') {
      refs.pageHint.textContent = total > 0
        ? '正在翻译 ' + done + '/' + total + ' 段，请保持页面打开。'
        : '正在扫描正文并准备翻译…';
    } else if (state === 'done') {
      refs.pageHint.textContent = '已翻译 ' + total + ' 段' +
        (failed > 0 ? '，' + failed + ' 段未完成' : '') + '。';
    } else if (state === 'paused' || state === 'error') {
      refs.pageHint.textContent = page.error ||
        ('部分段落未完成（' + done + '/' + total + '），可重试失败段落。');
    } else {
      const langName = Core.languageName(
        config && config.settings ? config.settings.translation.targetLang : 'zh-CN'
      );
      refs.pageHint.textContent = ready
        ? '将正文翻译为' + langName + '，原文可随时还原。'
        : '先配置服务与模型，再开始翻译。';
    }

    const showProgress = state === 'translating' && total > 0;
    refs.progress.hidden = !showProgress;
    if (showProgress) {
      const pct = Math.max(4, Math.min(100, Math.round((done / total) * 100)));
      refs.progressBar.style.width = pct + '%';
    } else {
      refs.progressBar.style.width = '0%';
    }

    refs.targetLang.disabled = busy || state === 'translating';
    refs.autoTranslate.disabled = busy;
    refs.restoreBtn.hidden = !(state === 'paused' || state === 'error');
    refs.restoreBtn.disabled = busy;

    refs.primaryBtn.classList.remove('is-danger');
    refs.primaryBtn.disabled = busy;

    if (!ready) {
      refs.primaryBtn.textContent = '配置模型';
      refs.primaryBtn.dataset.action = 'options';
      refs.restoreBtn.hidden = !translated;
      return;
    }
    if (busy) {
      refs.primaryBtn.textContent = '处理中…';
      refs.primaryBtn.dataset.action = '';
      return;
    }

    if (state === 'translating') {
      refs.primaryBtn.textContent = '停止并还原';
      refs.primaryBtn.dataset.action = 'toggle';
      refs.primaryBtn.classList.add('is-danger');
    } else if (state === 'done') {
      refs.primaryBtn.textContent = '还原原文';
      refs.primaryBtn.dataset.action = 'toggle';
      refs.primaryBtn.classList.add('is-danger');
    } else if (state === 'paused' || state === 'error') {
      refs.primaryBtn.textContent = failed > 0 ? '重试失败段落' : '继续翻译';
      refs.primaryBtn.dataset.action = 'retry';
    } else {
      refs.primaryBtn.textContent = '翻译此页';
      refs.primaryBtn.dataset.action = 'translate';
    }
  }

  function renderAll() {
    renderPlan();
    renderPage();
    renderPlanSwitcher();
  }

  function setMessage(text, kind) {
    refs.message.textContent = text || '';
    refs.message.className = 'message' + (kind ? ' ' + kind : '');
    if (messageTimer) clearTimeout(messageTimer);
    if (text) {
      messageTimer = setTimeout(function () {
        refs.message.textContent = '';
        refs.message.className = 'message';
      }, kind === 'error' ? 9000 : 5200);
    }
  }

  function setBusy(value) {
    busy = value;
    renderPage();
  }

  function setUnsupported(reason) {
    supported = false;
    page = { state: 'idle', total: 0, done: 0, failed: 0, error: reason };
    renderPage();
  }

  /* ------------------------------------------------------------------ */
  /* Data loading                                                        */
  /* ------------------------------------------------------------------ */

  async function loadConfig() {
    const response = await callRuntime({ type: 'IT_CONFIG_GET' });
    config = response;
    fillLanguages();
    refs.autoTranslate.checked = !!(config.settings.translation && config.settings.translation.autoTranslate);
    renderAll();
  }

  async function refreshPageState() {
    if (!supported || !tab) return;
    try {
      const response = await callTab({ type: 'IT_GET_STATE' });
      if (response.pageState) {
        page = {
          state: response.pageState.state || 'idle',
          total: Number(response.pageState.total) || 0,
          done: Number(response.pageState.done) || 0,
          failed: Number(response.pageState.failed) || 0,
          error: response.pageState.error || ''
        };
      }
      renderPage();
    } catch (error) {
      // A navigation may briefly invalidate the injected content script.
      // Re-inject once, and only surface the problem if that also fails.
      try {
        await ensureContent();
        const retry = await callTab({ type: 'IT_GET_STATE' });
        if (retry.pageState) {
          page = {
            state: retry.pageState.state || 'idle',
            total: Number(retry.pageState.total) || 0,
            done: Number(retry.pageState.done) || 0,
            failed: Number(retry.pageState.failed) || 0,
            error: retry.pageState.error || ''
          };
        }
        renderPage();
      } catch (secondError) {
        if (!page.total) setUnsupported(secondError.message || error.message);
      }
    }
  }

  function schedulePoll(delay) {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = setTimeout(async function () {
      if (!document.hidden) await refreshPageState();
      schedulePoll(1400);
    }, delay || 1400);
  }

  /* ------------------------------------------------------------------ */
  /* Actions                                                             */
  /* ------------------------------------------------------------------ */

  function openOptions() {
    try {
      chrome.runtime.openOptionsPage();
      window.close();
    } catch (_) {
      setMessage('无法打开设置页，请在扩展管理页点击“扩展选项”。', 'error');
    }
  }

  async function startTranslation() {
    setBusy(true);
    setMessage('正在准备翻译…');
    try {
      await ensureContent();
      await callTab({ type: 'IT_TRANSLATE_PAGE' });
      page = { state: 'translating', total: 0, done: 0, failed: 0, error: '' };
      setMessage('已开始翻译，可在页面中查看进度。');
      await new Promise(function (resolve) { setTimeout(resolve, 260); });
      await refreshPageState();
    } catch (error) {
      setMessage(error.message, 'error');
    } finally {
      setBusy(false);
      renderPage();
    }
  }

  async function togglePage() {
    setBusy(true);
    try {
      await callTab({ type: 'IT_TOGGLE_PAGE' });
      page = { state: 'idle', total: 0, done: 0, failed: 0, error: '' };
      setMessage('已还原为原文。', 'success');
    } catch (error) {
      setMessage(error.message, 'error');
    } finally {
      setBusy(false);
      renderPage();
    }
  }

  async function retryFailed() {
    setBusy(true);
    try {
      await callTab({ type: 'IT_RETRY_FAILED' });
      page.state = 'translating';
      page.error = '';
      setMessage('正在继续翻译…');
      await new Promise(function (resolve) { setTimeout(resolve, 260); });
      await refreshPageState();
    } catch (error) {
      setMessage(error.message, 'error');
    } finally {
      setBusy(false);
      renderPage();
    }
  }

  async function updatePrefs(patch, successMessage) {
    const response = await callRuntime({ type: 'IT_PREFS_UPDATE', patch: patch });
    config = response.settings;
    renderAll();
    if (successMessage) setMessage(successMessage, 'success');
  }

  async function onLanguageChange() {
    if (!config) return;
    const previous = config.settings.translation.targetLang;
    const next = refs.targetLang.value;
    if (!next || next === previous) return;
    const wasTranslated = page.total > 0 && page.state !== 'translating';
    setBusy(true);
    try {
      await updatePrefs({ targetLang: next });
      if (wasTranslated && supported) {
        await callTab({ type: 'IT_TOGGLE_PAGE' }).catch(function () {});
        page = { state: 'idle', total: 0, done: 0, failed: 0, error: '' };
        setMessage('目标语言已切换，当前页面已还原，请重新翻译。', 'success');
      } else {
        setMessage('目标语言已切换为 ' + Core.languageName(next) + '。', 'success');
      }
      renderPage();
    } catch (error) {
      refs.targetLang.value = previous;
      setMessage(error.message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function onAutoChange() {
    if (!config) return;
    const next = refs.autoTranslate.checked;
    try {
      await updatePrefs({ autoTranslate: next },
        next ? '已开启自动翻译，刷新外文页面后生效。' : '已关闭自动翻译。');
    } catch (error) {
      refs.autoTranslate.checked = !next;
      setMessage(error.message, 'error');
    }
  }

  async function onConnectionSelect(event) {
    const id = event.currentTarget.dataset.connectionId;
    const current = activeConnection();
    if (!id || busy || page.state === 'translating' || (current && current.id === id)) return;
    setBusy(true);
    setMessage('正在切换连接…');
    try {
      config = await callRuntime({ type: 'IT_SETTINGS_SELECT', connectionId: id });
      renderAll();
      const conn = activeConnection();
      setMessage('已切换为 ' + (conn && conn.name ? conn.name : '新连接') +
        (conn && conn.model ? ' · ' + conn.model : '，请选择模型') + '。', 'success');
    } catch (error) {
      setMessage(error.message, 'error');
    } finally {
      setBusy(false);
      if (planOpen) renderPlanSwitcher();
    }
  }

  async function onModelChange() {
    const conn = activeConnection();
    const model = refs.modelSelect.value;
    if (!conn || !model || model === conn.model || busy || page.state === 'translating') return;
    setBusy(true);
    setMessage('正在切换模型…');
    try {
      config = await callRuntime({
        type: 'IT_SETTINGS_SELECT',
        connectionId: conn.id,
        model: model
      });
      renderAll();
      setMessage('模型已切换为 ' + model + '。', 'success');
    } catch (error) {
      setMessage(error.message, 'error');
      renderPlanSwitcher();
    } finally {
      setBusy(false);
      if (planOpen) renderPlanSwitcher();
    }
  }

  async function onPrimaryClick() {
    const action = refs.primaryBtn.dataset.action;
    if (!action || busy) return;
    if (action === 'options') {
      openOptions();
      return;
    }
    if (action === 'translate') {
      await startTranslation();
      return;
    }
    if (action === 'toggle') {
      await togglePage();
      return;
    }
    if (action === 'retry') {
      await retryFailed();
    }
  }

  function isSupportedUrl(url) {
    if (!url) return false;
    if (/^(chrome|edge|brave|opera|vivaldi|about|devtools|view-source):/i.test(url)) return false;
    if (/^https:\/\/chromewebstore\.google\.com\//i.test(url)) return false;
    if (/^https:\/\/chrome\.google\.com\/webstore/i.test(url)) return false;
    return /^(https?|file):/i.test(url);
  }

  /* ------------------------------------------------------------------ */
  /* Boot                                                                */
  /* ------------------------------------------------------------------ */

  function bindEvents() {
    refs.openOptions.addEventListener('click', openOptions);
    refs.manageBtn.addEventListener('click', openOptions);
    refs.planToggle.addEventListener('click', function () { setPlanOpen(!planOpen); });
    refs.modelSelect.addEventListener('change', onModelChange);
    refs.primaryBtn.addEventListener('click', onPrimaryClick);
    refs.restoreBtn.addEventListener('click', togglePage);
    refs.targetLang.addEventListener('change', onLanguageChange);
    refs.autoTranslate.addEventListener('change', onAutoChange);
    document.addEventListener('click', function (event) {
      if (planOpen && !refs.planCard.contains(event.target)) setPlanOpen(false);
    });
    document.addEventListener('keydown', function (event) {
      if (event.key !== 'Escape') return;
      if (planOpen) {
        setPlanOpen(false);
        event.preventDefault();
        return;
      }
      window.close();
    });
    chrome.storage.onChanged.addListener(function (changes, area) {
      if (area === 'local' && changes[Core.STORAGE_KEY] && !busy) {
        loadConfig().catch(function () {});
      }
    });
    window.addEventListener('unload', function () {
      if (pollTimer) clearTimeout(pollTimer);
      if (messageTimer) clearTimeout(messageTimer);
    });
  }

  async function init() {
    bindEvents();
    try {
      await loadConfig();
    } catch (error) {
      setMessage('读取配置失败：' + error.message, 'error');
    }

    tab = await queryActiveTab();
    if (!tab) {
      setUnsupported('没有找到当前标签页。');
      return;
    }
    if (!isSupportedUrl(tab.url)) {
      setUnsupported('浏览器内部页面、应用商店和扩展页面不支持注入翻译脚本。');
      return;
    }

    try {
      await ensureContent();
      await refreshPageState();
    } catch (error) {
      setUnsupported(error.message +
        '（若是本地文件，请在扩展详情中开启“允许访问文件网址”。）');
      return;
    }
    schedulePoll(900);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
