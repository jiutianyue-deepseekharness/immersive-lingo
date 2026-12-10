/*
 * 沉浸译 · ImmersiveLingo — content script
 *
 * Finds readable blocks, inserts a translation after each one, and asks the
 * background worker to translate batches. The page never receives the API key.
 */
(function () {
  'use strict';

  const Core = globalThis.ITCore;
  if (!Core) {
    console.warn('[ImmersiveLingo] shared/core.js was not loaded');
    return;
  }
  if (globalThis.__IMMERSIVE_LINGO_CONTENT__) return;
  globalThis.__IMMERSIVE_LINGO_CONTENT__ = true;

  const BLOCK_SELECTOR = [
    'p', 'li', 'blockquote', 'dd', 'dt', 'figcaption',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'div', 'section', 'article',
    'main', 'summary',
    '[role="paragraph"]', '[role="article"]'
  ].join(',');

  const SKIP_SELECTOR = [
    'script', 'style', 'noscript', 'template', 'svg', 'canvas', 'iframe',
    'video', 'audio', 'object', 'embed', 'code', 'pre', 'kbd', 'samp',
    'textarea', 'select', 'option', 'button', 'input',
    'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption',
    '[contenteditable]:not([contenteditable="false"])',
    '[translate="no"]', '.it-popover', '.it-toast', '.it-translation',
    '.it-translation *'
  ].join(',');

  const UI_SELECTOR = [
    'nav', 'aside', '[role="navigation"]', '[role="menu"]', '[role="menubar"]',
    '[role="toolbar"]', '[role="tablist"]', '[role="button"]',
    '[role="menuitem"]', '[role="tab"]', '[role="option"]',
    '[role="switch"]', '[role="checkbox"]', '[role="textbox"]',
    '[role="table"]', '[role="grid"]', '[role="row"]', '[role="cell"]',
    '[role="columnheader"]', '[role="rowheader"]',
    '[role="banner"]', '[role="contentinfo"]', '[role="complementary"]',
    '[role="search"]'
  ].join(',');

  const SIDEBAR_SELECTOR = [
    'nav', 'aside', '[role="navigation"]', '[role="complementary"]'
  ].join(',');

  const GLOBAL_CHROME_SELECTOR = [
    'header', 'footer', '[role="banner"]', '[role="contentinfo"]'
  ].join(',');

  const BLOCK_CONTAINER_SELECTOR = BLOCK_SELECTOR + ',ul,ol,dl,table,figure,form,header,footer,details';

  const NON_TEXT_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'IFRAME',
    'VIDEO', 'AUDIO', 'OBJECT', 'EMBED', 'TEXTAREA', 'SELECT', 'OPTION',
    'BUTTON', 'INPUT', 'HEAD', 'META', 'LINK', 'TITLE'
  ]);

  const state = {
    config: null,
    connectionId: '',
    connectionName: '',
    options: null,
    targetLang: 'zh-CN',
    status: 'idle',
    trigger: '',
    sessionId: '',
    blocks: new Map(),
    candidates: new Map(),
    titleBlock: null,
    originalTitle: null,
    queue: [],
    active: 0,
    done: 0,
    failed: 0,
    generation: 0,
    halted: false,
    lastError: '',
    limits: { concurrency: 2, chars: 3000, items: 12 },
    starting: false,
    retrying: false,
    startToken: 0,
    observer: null,
    viewportObserver: null,
    pumpTimer: null,
    scanTimer: null,
    pendingRoots: new Set(),
    contentRoots: [],
    statusTimer: null,
    lastReport: 0,
    popover: null,
    popoverCleanup: null,
    selectionConnectionId: '',
    selectionModel: '',
    seq: 0,
    lastToast: { text: '', at: 0 }
  };

  /* ------------------------------------------------------------------ */
  /* Messaging                                                          */
  /* ------------------------------------------------------------------ */

  function sendBg(message, timeoutMs) {
    return new Promise(function (resolve, reject) {
      if (!chrome || !chrome.runtime || !chrome.runtime.id) {
        reject(new Error('扩展上下文已失效，请刷新页面后重试。'));
        return;
      }
      let settled = false;
      const timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        reject(new Error('扩展响应超时，请稍后重试。'));
      }, timeoutMs || 30000);

      function finish(callback, value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        callback(value);
      }

      try {
        chrome.runtime.sendMessage(message, function (response) {
          const lastError = chrome.runtime.lastError;
          if (lastError) {
            finish(reject, new Error(lastError.message || '扩展通信失败。'));
            return;
          }
          finish(resolve, response);
        });
      } catch (error) {
        finish(reject, error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async function loadConfig(force) {
    if (state.config && !force) return state.config;
    const response = await sendBg({ type: 'IT_CONFIG_GET' }, 15000);
    if (!response || !response.ok || !response.settings) {
      throw new Error(response && response.error || '无法读取扩展设置。');
    }
    state.config = response.settings;
    return state.config;
  }

  function activeConnection() {
    return state.config ? Core.activeConnection(state.config) : null;
  }

  function isConnectionReady(connection) {
    if (!connection) return false;
    if (connection.configured === false) return false;
    if (!String(connection.model || '').trim()) return false;
    if (connection.requiresKey !== false && !connection.hasKey) return false;
    return true;
  }

  function optionsFromConfig() {
    const t = state.config && state.config.translation ? state.config.translation : {};
    return {
      targetLang: String(t.targetLang || 'zh-CN'),
      sourceLang: String(t.sourceLang || 'auto'),
      glossary: String(t.glossary || ''),
      customPrompt: String(t.customPrompt || '')
    };
  }

  function pageLanguage() {
    return String(
      (document.documentElement && document.documentElement.getAttribute('lang')) ||
      (document.body && document.body.getAttribute('lang')) ||
      ''
    ).trim();
  }

  function pageExcluded() {
    if (!state.config || !state.config.sites) return false;
    return Core.isHostExcluded(location.hostname, state.config.sites.excludedHosts);
  }

  /* ------------------------------------------------------------------ */
  /* Toast                                                              */
  /* ------------------------------------------------------------------ */

  function showToast(message, duration) {
    if (!message) return;
    const host = document.body || document.documentElement;
    if (!host) return;
    const old = document.querySelector('.it-toast');
    if (old) old.remove();
    const toast = document.createElement('div');
    toast.className = 'it-toast';
    toast.setAttribute('role', 'status');
    toast.style.pointerEvents = 'none';
    toast.textContent = Core.truncate(String(message), 180);
    host.appendChild(toast);
    const ms = duration || 4200;
    setTimeout(function () {
      toast.classList.add('it-toast-out');
      setTimeout(function () { toast.remove(); }, 260);
    }, ms);
  }

  function toastOnce(message, duration) {
    const now = Date.now();
    if (state.lastToast.text === message && now - state.lastToast.at < 5000) return;
    state.lastToast = { text: message, at: now };
    showToast(message, duration);
  }

  /* ------------------------------------------------------------------ */
  /* Status                                                             */
  /* ------------------------------------------------------------------ */

  function statusPayload() {
    return {
      state: state.status,
      total: state.blocks.size,
      done: state.done,
      failed: state.failed,
      error: state.lastError || ''
    };
  }

  function reportStatus(force) {
    const payload = statusPayload();
    const now = Date.now();
    if (!force && now - state.lastReport < 650) {
      if (!state.statusTimer) {
        state.statusTimer = setTimeout(function () {
          state.statusTimer = null;
          reportStatus(true);
        }, 700);
      }
      return;
    }
    if (state.statusTimer) {
      clearTimeout(state.statusTimer);
      state.statusTimer = null;
    }
    state.lastReport = now;
    sendBg({ type: 'IT_STATUS_UPDATE', status: payload }, 8000).catch(function () {});
  }

  function setStatus(status, error) {
    state.status = status;
    if (error !== undefined) state.lastError = error || '';
    reportStatus(true);
  }

  /* ------------------------------------------------------------------ */
  /* Writing translations                                               */
  /* ------------------------------------------------------------------ */

  function applyVisualStyle() {
    const html = document.documentElement;
    if (!html) return;
    html.classList.add('it-active');
    html.classList.remove('it-translations-hidden');
    Core.STYLES.forEach(function (item) { html.classList.remove('it-style-' + item.id); });
    const wanted = state.config && state.config.translation ? state.config.translation.style : 'plain';
    const valid = Core.STYLES.some(function (item) { return item.id === wanted; });
    html.classList.add('it-style-' + (valid ? wanted : 'plain'));
  }

  function cleanupVisualStyle() {
    const html = document.documentElement;
    if (!html) return;
    html.classList.remove('it-active');
    html.classList.remove('it-translations-hidden');
    Core.STYLES.forEach(function (item) { html.classList.remove('it-style-' + item.id); });
  }

  function normalizeSourceText(text) {
    return String(text || '')
      .replace(/\u00a0/g, ' ')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function extractText(el) {
    if (!el) return '';
    let clone;
    try { clone = el.cloneNode(true); } catch (_) { return ''; }
    clone.querySelectorAll([
      'script', 'style', 'noscript', 'template', 'svg', 'canvas', 'iframe',
      'video', 'audio', 'object', 'embed', 'code', 'pre', 'kbd', 'samp',
      'button', 'select', 'textarea', 'input', 'table',
      '.it-translation',
      '.it-popover', '.it-toast', '[data-it-block]',
      '[aria-hidden="true"]', '[hidden]'
    ].join(',')).forEach(function (node) { node.remove(); });
    clone.querySelectorAll('[style]').forEach(function (node) {
      const style = node.getAttribute('style') || '';
      if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test(style)) node.remove();
    });
    return normalizeSourceText(clone.textContent || '');
  }

  // Mixed blocks such as <div>Intro <a>link</a><p>Body</p></div> would be
  // skipped by the normal "leaf block" rule. Keep the inline copy and drop
  // nested block descendants so that it is not translated twice.
  function extractInlineText(el) {
    if (!el) return '';
    let clone;
    try { clone = el.cloneNode(true); } catch (_) { return ''; }
    clone.querySelectorAll(BLOCK_CONTAINER_SELECTOR).forEach(function (node) {
      if (node !== clone) node.remove();
    });
    clone.querySelectorAll([
      'script', 'style', 'noscript', 'template', 'svg', 'canvas', 'iframe',
      'video', 'audio', 'object', 'embed', 'code', 'pre', 'kbd', 'samp',
      'button', 'select', 'textarea', 'input', 'table',
      '.it-translation', '.it-popover', '.it-toast', '[data-it-block]',
      '[aria-hidden="true"]', '[hidden]'
    ].join(',')).forEach(function (node) { node.remove(); });
    return normalizeSourceText(clone.textContent || '');
  }

  function isBlockNode(el) {
    return !!(el && el.nodeType === 1 && el.matches && el.matches(BLOCK_CONTAINER_SELECTOR));
  }

  function insertInlineTranslation(el, translationEl) {
    let anchor = null;
    for (let i = 0; i < el.childNodes.length; i += 1) {
      const child = el.childNodes[i];
      if (child.nodeType === 3) {
        if (child.nodeValue && child.nodeValue.trim()) anchor = child;
        continue;
      }
      if (child.nodeType !== 1) continue;
      if (child === translationEl) continue;
      if (isBlockNode(child)) {
        if (anchor) break;
        continue;
      }
      anchor = child;
    }
    if (anchor && anchor.parentNode === el) el.insertBefore(translationEl, anchor.nextSibling);
    else el.appendChild(translationEl);
  }

  function hasLetters(text) {
    try { return /[\p{L}]/u.test(text); } catch (_) { return /[A-Za-z\u00c0-\uffff]/.test(text); }
  }

  function looksLikeTargetLanguage(text, targetLang) {
    const sample = String(text || '').slice(0, 800);
    if (!sample) return false;
    const han = (sample.match(/[\u3400-\u9fff]/g) || []).length;
    const kana = (sample.match(/[\u3040-\u30ff]/g) || []).length;
    const hangul = (sample.match(/[\uac00-\ud7af]/g) || []).length;
    const latin = (sample.match(/[A-Za-z]/g) || []).length;
    const base = String(targetLang || '').split('-')[0].toLowerCase();
    if (base === 'zh') return han >= 4 && kana < 2 && latin <= han * 1.5;
    if (base === 'ja') return kana >= 2 || (han >= 4 && latin < 10);
    if (base === 'ko') return hangul >= 2;
    return false;
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    // Chromium can still report a non-zero box for content inside a closed
    // <details>. Do not spend a request on text the reader cannot see yet;
    // the observer will revisit it when the element opens.
    if (el.closest('details:not([open])')) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
    if (!el.getClientRects().length) return false;
    return true;
  }

  function isSkippableText(text) {
    if (!text || text.length < 2 || text.length > 6000) return true;
    if (!hasLetters(text)) return true;
    if (/^(https?:\/\/|www\.)\S+$/i.test(text)) return true;
    if (/^[\w.+-]+@[\w.-]+\.\w+$/.test(text)) return true;
    if (/^[\d\s.,:;!?%()\-–—/\\|]+$/.test(text)) return true;
    if (/^[\w.$#/\\{}[\]()<>=+*|&^%~`-]{1,40}$/.test(text) &&
        !/\s/.test(text) &&
        /[_${}<>=\\]/.test(text)) return true;
    return false;
  }

  function languageFiltered(el, text) {
    if (!state.config || !state.config.translation || !state.config.translation.skipSameLanguage) return false;
    const inheritedLang = el.getAttribute('lang') ||
      (el.closest('[lang]') && el.closest('[lang]').getAttribute('lang')) ||
      pageLanguage();
    if (inheritedLang && Core.isSameLanguage(inheritedLang, state.targetLang)) return true;
    return looksLikeTargetLanguage(text, state.targetLang);
  }

  function knownCount() {
    return state.blocks.size + state.candidates.size;
  }

  function blockInsertionAnchor(el) {
    // GitHub wraps headings in <div class="markdown-heading"> with a flex
    // layout for the anchor icon. Inserting after the h2 alone puts the
    // translation on the same line, so place it after that wrapper instead.
    if (!/^H[1-6]$/.test(el.tagName) || !el.parentElement) return el;
    const parent = el.parentElement;
    if (parent.children.length > 4) return el;
    if (normalizeSourceText(parent.textContent) !== normalizeSourceText(el.textContent)) return el;
    const style = getComputedStyle(parent);
    if (parent.classList.contains('markdown-heading') ||
        style.display.indexOf('flex') !== -1 ||
        style.display.indexOf('grid') !== -1) {
      return parent;
    }
    return el;
  }

  // A compact link may be a flex row: icon, then a flexible label column.
  // Appending to the link would create a third, min-content-wide flex item,
  // which is why GitHub's settings labels rendered one character per line.
  // Put the translation inside the label's column instead, where it can use
  // the full width of the menu row.
  function compactTranslationPlacement(link) {
    const full = normalizeSourceText(extractText(link));
    const candidates = [link].concat(Array.from(link.querySelectorAll('span, div, p')));
    let stackHost = null;
    candidates.forEach(function (node) {
      if (node !== link &&
          node.closest('[aria-hidden="true"], svg, script, style, noscript')) return;
      if (normalizeSourceText(extractText(node)) !== full) return;
      const style = getComputedStyle(node);
      if (style.display.indexOf('flex') !== -1 && style.flexDirection === 'column') {
        stackHost = node;
      }
    });
    if (stackHost) return { host: stackHost, stacked: true };

    let host = null;
    let longest = 0;
    const walker = document.createTreeWalker(link, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!parent || parent.closest('[aria-hidden="true"], svg, script, style, noscript')) continue;
      const length = normalizeSourceText(node.nodeValue).length;
      if (length > longest) {
        longest = length;
        host = parent;
      }
    }
    return { host: host || link, stacked: false };
  }

  function registerBlock(el, text, mode) {
    if (!el || knownCount() >= 3000) return null;
    if (el.hasAttribute('data-it-block')) return null;
    const key = 'b' + (++state.seq);
    const translationEl = document.createElement('span');
    translationEl.className = 'it-translation';
    translationEl.setAttribute('data-state', 'loading');
    translationEl.setAttribute('aria-busy', 'true');
    translationEl.setAttribute('lang', state.targetLang);
    translationEl.setAttribute('dir', 'auto');
    translationEl.setAttribute('data-it-for', key);
    el.setAttribute('data-it-block', key);
    // For paragraph-like blocks, keep the translation as a sibling so the
    // original heading/list semantics are not polluted by a nested span.
    if (mode === 'compact') {
      const placement = compactTranslationPlacement(el);
      translationEl.setAttribute('data-layout', 'compact');
      if (placement.stacked) translationEl.setAttribute('data-fit', 'stack');
      placement.host.appendChild(translationEl);
    } else if (mode === 'inline') {
      insertInlineTranslation(el, translationEl);
    } else if (mode === 'after') {
      el.insertAdjacentElement('afterend', translationEl);
    } else if (/^(P|H[1-6]|BLOCKQUOTE|FIGCAPTION)$/.test(el.tagName)) {
      blockInsertionAnchor(el).insertAdjacentElement('afterend', translationEl);
    } else {
      el.appendChild(translationEl);
    }

    const block = {
      key: key,
      el: el,
      text: text,
      mode: mode || 'block',
      translationEl: translationEl,
      status: 'queued',
      attempts: 0,
      revisions: 0,
      lastRefresh: 0,
      error: '',
      isTitle: false
    };
    state.blocks.set(key, block);
    state.queue.push(block);
    if (!state.halted && state.status !== 'translating') {
      state.status = 'translating';
      reportStatus();
    }
    return block;
  }

  /* Keep off-screen paragraphs as candidates and only mount a translation
     when they approach the viewport. This mirrors immersive readers: the
     page is translated as it is explored, never in one large burst. */
  function addCandidate(el, text, mode) {
    if (!el || !el.isConnected || state.candidates.has(el)) return;
    if (knownCount() >= 3000) return;
    if (el.hasAttribute('data-it-block')) return;
    state.candidates.set(el, { text: text, mode: mode || 'block' });
    if (state.viewportObserver) {
      try { state.viewportObserver.observe(el); } catch (_) { /* ignore */ }
    }
  }

  function isNearViewport(el) {
    if (!el || !el.isConnected) return false;
    const rect = el.getBoundingClientRect();
    const height = window.innerHeight || document.documentElement.clientHeight || 800;
    return rect.bottom >= -700 && rect.top <= height + 1000;
  }

  function activateCandidate(el) {
    const candidate = el && state.candidates.get(el);
    if (!candidate) return false;
    state.candidates.delete(el);
    if (state.viewportObserver) {
      try { state.viewportObserver.unobserve(el); } catch (_) { /* ignore */ }
    }
    if (!el.isConnected || state.halted) return false;
    if (el.hasAttribute('data-it-block')) return false;
    if (state.blocks.size + state.candidates.size >= 3000) return false;
    const mode = candidate.mode || 'block';
    const text = mode === 'inline' ? extractInlineText(el) : extractText(el);
    if (isSkippableText(text)) return false;
    registerBlock(el, text, mode);
    return true;
  }

  function activateVisibleCandidates() {
    const list = [];
    state.candidates.forEach(function (_candidate, el) {
      if (isNearViewport(el)) list.push(el);
    });
    list.forEach(activateCandidate);
  }

  function ensureViewportObserver() {
    if (state.viewportObserver) {
      state.candidates.forEach(function (_candidate, el) {
        try { state.viewportObserver.observe(el); } catch (_) { /* ignore */ }
      });
      return;
    }
    if (typeof IntersectionObserver !== 'function') {
      // Very old browser: fall back to translating only what is visible now.
      activateVisibleCandidates();
      return;
    }
    state.viewportObserver = new IntersectionObserver(function (entries) {
      let changed = false;
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return;
        if (activateCandidate(entry.target)) changed = true;
      });
      if (changed) {
        state.status = 'translating';
        reportStatus();
        schedulePump(120);
      }
    }, {
      root: null,
      rootMargin: '900px 0px 1000px 0px',
      threshold: 0
    });
    state.candidates.forEach(function (_candidate, el) {
      try { state.viewportObserver.observe(el); } catch (_) { /* ignore */ }
    });
  }

  function stopViewportObserver() {
    if (state.viewportObserver) {
      try { state.viewportObserver.disconnect(); } catch (_) { /* ignore */ }
      state.viewportObserver = null;
    }
  }

  function registerTitleBlock() {
    const title = normalizeSourceText(document.title);
    if (!title || title.length > 300 || isSkippableText(title)) return;
    if (state.config.translation.skipSameLanguage && looksLikeTargetLanguage(title, state.targetLang)) return;
    const block = {
      key: 'title',
      el: null,
      text: title,
      translationEl: null,
      status: 'queued',
      attempts: 0,
      revisions: 0,
      lastRefresh: 0,
      error: '',
      isTitle: true
    };
    state.titleBlock = block;
    state.originalTitle = document.title;
    state.blocks.set(block.key, block);
    state.queue.push(block);
  }

  function setBlockLoading(block) {
    if (!block) return;
    if (block.status === 'done') state.done = Math.max(0, state.done - 1);
    if (block.status === 'error') state.failed = Math.max(0, state.failed - 1);
    block.status = 'loading';
    block.error = '';
    const target = block.translationEl;
    if (target) {
      target.setAttribute('data-state', 'loading');
      target.setAttribute('aria-busy', 'true');
      target.setAttribute('lang', state.targetLang);
      target.removeAttribute('title');
      target.removeAttribute('role');
      target.removeAttribute('tabindex');
      target.textContent = '';
    }
  }

  function completeBlock(block, text) {
    if (!block) return;
    const value = String(text || '').trim();
    if (!value) return;
    if (block.status === 'error') state.failed = Math.max(0, state.failed - 1);
    if (block.status !== 'done') state.done += 1;
    block.status = 'done';
    block.error = '';

    if (block.isTitle) {
      document.title = value;
      return;
    }
    const target = block.translationEl;
    if (!target) return;
    target.setAttribute('data-state', 'done');
    target.setAttribute('aria-busy', 'false');
    target.setAttribute('lang', state.targetLang);
    target.removeAttribute('title');
    target.removeAttribute('role');
    target.removeAttribute('tabindex');
    target.textContent = value;
  }

  function failBlock(block, message) {
    if (!block || block.status === 'error') return;
    if (block.status === 'done') state.done = Math.max(0, state.done - 1);
    if (block.status !== 'error') state.failed += 1;
    block.status = 'error';
    block.error = String(message || '翻译失败');
    if (block.isTitle) return;
    const target = block.translationEl;
    if (!target) return;
    target.setAttribute('data-state', 'error');
    target.setAttribute('aria-busy', 'false');
    target.setAttribute('title', Core.truncate(block.error, 220));
    target.setAttribute('role', 'button');
    target.setAttribute('tabindex', '0');
    target.textContent = '翻译失败 · 点击重试';
  }

  function dropBlock(block) {
    if (!block || !state.blocks.has(block.key)) return;
    state.blocks.delete(block.key);
    if (block.status === 'done') state.done = Math.max(0, state.done - 1);
    if (block.status === 'error') state.failed = Math.max(0, state.failed - 1);
    if (block.translationEl && block.translationEl.parentNode) block.translationEl.remove();
    if (block.el && block.el.getAttribute('data-it-block') === block.key) {
      block.el.removeAttribute('data-it-block');
    }
    if (state.titleBlock === block) state.titleBlock = null;
  }

  /* ------------------------------------------------------------------ */
  /* Discovery                                                          */
  /* ------------------------------------------------------------------ */

  function contentTextLength(el) {
    try {
      return String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().length;
    } catch (_) {
      return 0;
    }
  }

  // Page-local navigation/sidebars (GitHub settings, docs outlines) are
  // useful reading content. Global site chrome is still skipped: the sidebar
  // must live inside main/article, or carry an explicit settings/toc label.
  function pageSidebar(el) {
    if (!el || !el.closest) return null;
    if (!state.config || !state.config.translation ||
        state.config.translation.translateSidebar === false) return null;
    const sidebar = el.closest(SIDEBAR_SELECTOR);
    if (!sidebar || !sidebar.isConnected) return null;
    if (sidebar.closest(GLOBAL_CHROME_SELECTOR)) return null;
    if (sidebar.closest('.it-popover, .it-toast, .it-translation')) return null;
    if (sidebar.querySelectorAll('a[href]').length < 3) return null;
    if (contentTextLength(sidebar) < 24) return null;
    if (sidebar.closest('main, [role="main"], article')) return sidebar;
    const label = String(
      sidebar.getAttribute('aria-label') ||
      sidebar.getAttribute('aria-labelledby') ||
      sidebar.getAttribute('data-testid') ||
      ''
    ).toLowerCase();
    if (/(settings|sidebar|side-bar|navigation|documentation|docs|contents|table of contents|toc|outline|on this page)/.test(label)) {
      return sidebar;
    }
    return null;
  }

  // A short sidebar/TOC entry reads best inline: "How it works 工作原理".
  // Return the anchor itself so the translation can live inside the link
  // without breaking the row's flex layout or adding a second line.
  function compactSidebarTarget(el) {
    if (!el || !pageSidebar(el)) return null;
    let link = null;
    if (el.tagName === 'A' && el.getAttribute('href')) link = el;
    else if (el.tagName === 'LI') link = el.querySelector(':scope > a[href]');
    if (!link || !link.isConnected || link.hasAttribute('data-it-block')) return null;
    if (el !== link) {
      if (el.querySelector('ul, ol')) return null;
      if (el.querySelectorAll('a[href]').length !== 1) return null;
      if (normalizeSourceText(extractText(el)) !== normalizeSourceText(extractText(link))) return null;
    }
    const text = extractText(link);
    if (text.length < 2 || text.length > 80) return null;
    if (isSkippableText(text)) return null;
    return link;
  }

  function findSidebarRoots() {
    if (!state.config || !state.config.translation ||
        state.config.translation.translateSidebar === false) return [];
    const roots = [];
    const nodes = document.querySelectorAll(SIDEBAR_SELECTOR);
    for (let i = 0; i < nodes.length; i += 1) {
      const sidebar = pageSidebar(nodes[i]);
      if (sidebar !== nodes[i]) continue;
      if (roots.some(function (root) { return root.contains(sidebar); })) continue;
      roots.push(sidebar);
    }
    return roots;
  }

  function addSidebarRoots(roots) {
    findSidebarRoots().forEach(function (sidebar) {
      if (roots.some(function (root) { return root === sidebar || root.contains(sidebar); })) return;
      roots.push(sidebar);
    });
    return roots;
  }

  function findContentRoots() {
    const articles = [];
    const nodes = document.querySelectorAll('article');
    for (let i = 0; i < nodes.length; i += 1) {
      const el = nodes[i];
      if (!el.isConnected || el.closest('.it-translation') || !isVisible(el)) continue;
      const proseCount = el.querySelectorAll('p, li, h1, h2, h3, blockquote').length;
      const size = contentTextLength(el);
      if (size >= 180 && proseCount >= 2) articles.push({ el: el, size: size });
    }

    if (articles.length) {
      articles.sort(function (a, b) { return b.size - a.size; });
      const top = articles[0].size;
      const minimum = Math.max(180, Math.floor(top * 0.35));
      const roots = articles.filter(function (item) {
        return item.size >= minimum;
      }).map(function (item) { return item.el; });
      return addSidebarRoots(roots);
    }

    const main = document.querySelector('main, [role="main"]');
    if (main && contentTextLength(main) >= 80) return addSidebarRoots([main]);

    const body = document.body || document.documentElement;
    return body ? addSidebarRoots([body]) : [];
  }

  function insideContentRoot(el) {
    if (!state.contentRoots.length) return true;
    for (let i = 0; i < state.contentRoots.length; i += 1) {
      const root = state.contentRoots[i];
      if (root === el || (root.contains && root.contains(el))) return true;
    }
    return false;
  }

  function considerElement(el) {
    if (!el || el.nodeType !== 1 || !el.isConnected) return;
    if (!insideContentRoot(el)) return;
    if (knownCount() >= 3000) return;
    if (el.hasAttribute('data-it-block') || state.candidates.has(el)) return;
    if (NON_TEXT_TAGS.has(el.tagName)) return;
    if (el.closest('.it-translation, .it-popover, .it-toast')) return;
    if (el.closest(SKIP_SELECTOR)) return;
    const uiAncestor = el.closest(UI_SELECTOR);
    if (uiAncestor && uiAncestor !== pageSidebar(el)) return;
    if (el.closest('[inert]')) return;
    if (el.hidden || el.getAttribute('aria-hidden') === 'true') return;

    const style = getComputedStyle(el);
    const display = style.display;
    if (display === 'none' || display === 'inline' || display === 'contents') return;
    if (!isVisible(el)) return;

    const compactLink = compactSidebarTarget(el);
    if (compactLink) {
      const compactText = extractText(compactLink);
      if (!languageFiltered(compactLink, compactText)) {
        addCandidate(compactLink, compactText, 'compact');
      }
      return;
    }

    if (el.querySelector('[data-it-block]')) return;

    // A flex/grid text row (common in modern sites) cannot host an inline
    // translation without disturbing its layout. Translate the row as a whole
    // and place the translation right after it instead.
    if (display.indexOf('flex') !== -1 || display.indexOf('grid') !== -1) {
      if (el.querySelector(BLOCK_CONTAINER_SELECTOR)) return;
      const rowText = extractText(el);
      if (rowText.length < 12 || isSkippableText(rowText)) return;
      if (languageFiltered(el, rowText)) return;
      addCandidate(el, rowText, 'after');
      return;
    }

    const hasNestedBlock = !!el.querySelector(BLOCK_CONTAINER_SELECTOR);
    const mode = hasNestedBlock ? 'inline' : 'block';
    const text = mode === 'inline' ? extractInlineText(el) : extractText(el);
    if (isSkippableText(text)) return;
    if (el.children.length > 0 && text.length < 3) return;
    if (languageFiltered(el, text)) return;

    addCandidate(el, text, mode);
  }

  function scanRoot(root) {
    if (!root || !root.isConnected) return;
    if (root.nodeType === 3) root = root.parentElement;
    if (!root || root.nodeType !== 1) return;
    if (root.closest && root.closest('.it-translation, .it-popover, .it-toast')) return;

    if (root.matches && root.matches(BLOCK_SELECTOR)) considerElement(root);
    if (!root.querySelectorAll) return;
    const nodes = root.querySelectorAll(BLOCK_SELECTOR);
    for (let i = 0; i < nodes.length; i += 1) {
      if (state.halted || knownCount() >= 3000) break;
      considerElement(nodes[i]);
    }
  }

  function scheduleScan(roots) {
    if (state.halted) return;
    roots.forEach(function (root) {
      if (root && root.isConnected) state.pendingRoots.add(root);
    });
    if (state.scanTimer) return;
    state.scanTimer = setTimeout(function () {
      state.scanTimer = null;
      const list = Array.from(state.pendingRoots);
      state.pendingRoots.clear();
      list.forEach(scanRoot);
      pump();
    }, 380);
  }

  function startObserver() {
    if (state.observer) return;
    if (!state.config || !state.config.translation || !state.config.translation.translateDynamic) return;
    const root = document.body || document.documentElement;
    if (!root) return;
    state.observer = new MutationObserver(function (records) {
      if (state.status === 'idle' || state.halted) return;
      const roots = new Set();
      const stale = new Set();
      records.forEach(function (record) {
        if (record.type === 'attributes') {
          const target = record.target;
          if (!target || target.nodeType !== 1) return;
          if (target === document.body || target === document.documentElement) return;
          if (target.closest('.it-translation, .it-popover, .it-toast')) return;
          const name = record.attributeName;
          if (name === 'aria-expanded' && target.getAttribute('aria-expanded') !== 'true') return;
          if (name === 'open' && target.tagName === 'DETAILS' && !target.open) return;
          if (name === 'hidden' && target.hidden) return;
          let scope = target;
          const controls = target.getAttribute('aria-controls');
          if (controls) {
            const panel = document.getElementById(controls);
            if (panel) scope = panel;
          }
          if (target.tagName === 'SUMMARY') {
            const details = target.closest('details');
            if (details) scope = details;
          }
          roots.add(scope);
          return;
        }
        if (record.type !== 'childList') return;
        const target = record.target;
        if (target && target.nodeType === 1 && target.closest('.it-translation, .it-popover, .it-toast')) return;
        for (let i = 0; i < record.addedNodes.length; i += 1) {
          const node = record.addedNodes[i];
          if (node.nodeType === 1) {
            if (node.matches('.it-translation, .it-popover, .it-toast')) continue;
            roots.add(node);
            const host = node.parentElement && node.parentElement.closest('[data-it-block]');
            if (host) stale.add(host);
          } else if (node.nodeType === 3) {
            const parent = node.parentElement;
            if (!parent || parent.closest('.it-translation, .it-popover, .it-toast')) continue;
            const host = parent.closest('[data-it-block]');
            if (host) stale.add(host);
            else roots.add(parent);
          }
        }
      });
      if (roots.size) scheduleScan(roots);
      if (stale.size) {
        stale.forEach(function (host) {
          const key = host.getAttribute('data-it-block');
          const block = key && state.blocks.get(key);
          if (block) refreshBlock(block);
        });
      }
    });
    state.observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['open', 'hidden', 'aria-expanded', 'class', 'style']
    });
  }

  function stopObserver() {
    stopViewportObserver();
    if (state.pumpTimer) {
      clearTimeout(state.pumpTimer);
      state.pumpTimer = null;
    }
    if (!state.observer) return;
    state.observer.disconnect();
    state.observer = null;
    if (state.scanTimer) {
      clearTimeout(state.scanTimer);
      state.scanTimer = null;
    }
    state.pendingRoots.clear();
  }

  function refreshBlock(block) {
    if (!block || block.isTitle || block.status === 'loading' || block.status === 'queued') return;
    if (state.halted || !block.el || !block.el.isConnected) return;
    if (block.revisions >= 2) return;
    if (Date.now() - block.lastRefresh < 1800) return;
    const text = block.mode === 'inline' ? extractInlineText(block.el) : extractText(block.el);
    if (!text || text === block.text || isSkippableText(text)) return;
    block.text = text;
    block.revisions += 1;
    block.lastRefresh = Date.now();
    if (block.status === 'done') state.done = Math.max(0, state.done - 1);
    if (block.status === 'error') state.failed = Math.max(0, state.failed - 1);
    block.status = 'queued';
    block.error = '';
    if (block.translationEl) {
      block.translationEl.setAttribute('data-state', 'loading');
      block.translationEl.setAttribute('aria-busy', 'true');
      block.translationEl.textContent = '';
    }
    state.queue.push(block);
    if (!state.halted) {
      state.status = 'translating';
      reportStatus();
      pump();
    }
  }

  /* ------------------------------------------------------------------ */
  /* Translation queue                                                  */
  /* ------------------------------------------------------------------ */

  function isFatalCode(code) {
    return [
      'not_configured', 'unauthorized', 'forbidden', 'not_found',
      'invalid_url', 'invalid_profile', 'rate_limited', 'server_error',
      'timeout', 'network_error', 'invalid_response', 'empty_response',
      'too_large', 'api_error'
    ].indexOf(String(code || '')) !== -1;
  }

  function haltTranslation(message) {
    state.halted = true;
    state.lastError = String(message || '翻译请求失败');
    state.status = state.done > 0 ? 'paused' : 'error';
    stopObserver();
    reportStatus(true);
    if (state.trigger !== 'auto') {
      toastOnce('翻译已暂停：' + Core.truncate(state.lastError, 110), 6500);
    }
  }

  function takeBatch() {
    const jobs = [];
    let chars = 0;
    while (state.queue.length && jobs.length < state.limits.items) {
      const block = state.queue.shift();
      if (!block || !state.blocks.has(block.key) || block.status !== 'queued') continue;
      if (block.el && !block.el.isConnected) {
        dropBlock(block);
        continue;
      }
      if (jobs.length && chars + block.text.length > state.limits.chars) {
        state.queue.unshift(block);
        break;
      }
      jobs.push(block);
      chars += block.text.length;
    }
    return jobs;
  }

  async function runBatch(jobs, generation) {
    jobs.forEach(setBlockLoading);
    let response;
    try {
      response = await sendBg({
        type: 'IT_TRANSLATE_BATCH',
        connectionId: state.connectionId,
        sessionId: state.sessionId,
        options: state.options,
        items: jobs.map(function (block) { return { id: block.key, text: block.text }; })
      }, 290000);
    } catch (error) {
      if (generation !== state.generation) return;
      jobs.forEach(function (block) { failBlock(block, error.message); });
      haltTranslation(error.message);
      return;
    }
    if (generation !== state.generation) return;

    if (!response || response.ok !== true) {
      const message = response && response.error || '翻译请求失败。';
      jobs.forEach(function (block) { failBlock(block, message); });
      haltTranslation(message);
      return;
    }

    const byId = new Map();
    (response.translations || []).forEach(function (entry) {
      if (entry && entry.id !== undefined && typeof entry.text === 'string' && entry.text.trim()) {
        byId.set(String(entry.id), entry.text.trim());
      }
    });

    let missing = 0;
    jobs.forEach(function (block) {
      const text = byId.get(block.key);
      if (text) completeBlock(block, text);
      else {
        missing += 1;
        failBlock(block, '模型未返回该段译文');
      }
    });

    if (!state.halted) {
      state.status = 'translating';
      reportStatus();
      if (missing) toastOnce('部分段落未返回译文，可点击红色提示重试。', 5200);
    }
  }

  function maybeFinish() {
    if (state.halted || state.status === 'idle') return;
    if (state.active > 0) return;
    state.queue = state.queue.filter(function (block) {
      return block && state.blocks.has(block.key) && block.status === 'queued';
    });
    if (state.queue.length) return;
    if (!state.blocks.size) {
      state.status = 'idle';
      reportStatus(true);
      return;
    }
    if (state.failed > 0) {
      state.status = state.done > 0 ? 'paused' : 'error';
      if (!state.lastError) state.lastError = '部分段落翻译失败';
    } else {
      state.status = 'done';
      state.lastError = '';
    }
    reportStatus(true);
  }

  function schedulePump(delay) {
    if (state.pumpTimer || state.halted) return;
    state.pumpTimer = setTimeout(function () {
      state.pumpTimer = null;
      pump();
    }, delay || 140);
  }

  function pump() {
    if (state.halted || state.status === 'idle') return;
    while (state.active < state.limits.concurrency) {
      const jobs = takeBatch();
      if (!jobs.length) break;
      const generation = state.generation;
      state.active += 1;
      runBatch(jobs, generation).catch(function () {}).finally(function () {
        if (generation !== state.generation) return;
        state.active = Math.max(0, state.active - 1);
        pump();
        maybeFinish();
      });
    }
    maybeFinish();
  }

  /* ------------------------------------------------------------------ */
  /* Start / restore                                                    */
  /* ------------------------------------------------------------------ */

  function updateLimits() {
    const t = state.config.translation;
    state.limits = {
      concurrency: Math.max(1, Math.min(3, Number(t.concurrency) || 2)),
      chars: Math.max(500, Math.min(12000, Number(t.batchChars) || 3000)),
      items: 12
    };
  }

  function shouldSkipAuto(targetLang) {
    if (!state.config.translation.skipSameLanguage) return false;
    const lang = pageLanguage();
    if (lang && Core.isSameLanguage(lang, targetLang)) return true;
    if (!lang) {
      const sample = document.body ? document.body.innerText.slice(0, 900) : '';
      if (looksLikeTargetLanguage(sample, targetLang)) return true;
    }
    return false;
  }

  async function startTranslationInner(trigger) {
    if (state.status === 'translating') return;
    if (state.blocks.size) {
      if (state.failed > 0 || state.halted) retryFailed();
      return;
    }
    const token = ++state.startToken;
    state.trigger = trigger || 'manual';
    try {
      await loadConfig(true);
    } catch (error) {
      if (!state.config) {
        if (state.trigger !== 'auto') showToast(error.message);
        return;
      }
    }
    if (token !== state.startToken) return;
    if (!state.config) return;

    const connection = activeConnection();
    if (!isConnectionReady(connection)) {
      if (state.trigger !== 'auto') {
        showToast('尚未完成模型配置：请点击扩展图标，在设置中填写 API Key 并选择模型。', 6500);
      }
      return;
    }
    if (pageExcluded()) {
      if (state.trigger !== 'auto') showToast('当前站点在排除列表中，可到扩展设置中移除。', 5200);
      return;
    }
    if (state.trigger === 'auto' && shouldSkipAuto(state.config.translation.targetLang)) {
      return;
    }

    await waitForBody();
    if (token !== state.startToken) return;
    if (!document.body) return;

    state.generation += 1;
    state.sessionId = 'it_' + Core.hashString(location.href) + '_' + Date.now().toString(36) + '_' + Core.uid('s');
    state.connectionId = connection.id;
    state.connectionName = connection.name + (connection.model ? ' · ' + connection.model : '');
    state.options = optionsFromConfig();
    state.targetLang = state.options.targetLang;
    state.status = 'translating';
    state.halted = false;
    state.done = 0;
    state.failed = 0;
    state.lastError = '';
    state.blocks.clear();
    state.candidates.clear();
    stopViewportObserver();
    state.titleBlock = null;
    state.queue = [];
    state.active = 0;
    state.originalTitle = null;
    updateLimits();
    applyVisualStyle();

    if (state.config.translation.translateTitle) registerTitleBlock();
    state.contentRoots = findContentRoots();
    state.contentRoots.forEach(scanRoot);
    ensureViewportObserver();
    activateVisibleCandidates();
    startObserver();

    if (!state.blocks.size && !state.candidates.size) {
      state.status = 'idle';
      cleanupVisualStyle();
      reportStatus(true);
      if (state.trigger !== 'auto') showToast('没有找到适合翻译的正文内容。');
      return;
    }
    if (!state.blocks.size) {
      state.status = 'idle';
      reportStatus(true);
      if (state.trigger !== 'auto') showToast('已就绪，滚动页面会继续翻译可见正文。', 4200);
      return;
    }
    reportStatus(true);
    pump();
  }

  async function startTranslation(trigger) {
    if (state.starting) return;
    state.starting = true;
    try {
      await startTranslationInner(trigger);
    } finally {
      state.starting = false;
    }
  }

  function restorePage(notify) {
    state.startToken += 1;
    state.generation += 1;
    state.halted = false;
    state.status = 'idle';
    state.lastError = '';
    state.active = 0;
    state.done = 0;
    state.failed = 0;
    state.queue = [];
    stopObserver();
    state.candidates.clear();
    closePopover();
    if (state.titleBlock && state.originalTitle !== null) {
      document.title = state.originalTitle;
    }
    document.querySelectorAll('.it-translation').forEach(function (node) { node.remove(); });
    document.querySelectorAll('[data-it-block]').forEach(function (node) {
      node.removeAttribute('data-it-block');
    });
    state.blocks.clear();
    state.titleBlock = null;
    state.originalTitle = null;
    cleanupVisualStyle();
    reportStatus(true);
    if (notify !== false) showToast('已还原为原文。');
  }

  async function retryFailedInner() {
    const failed = Array.from(state.blocks.values()).filter(function (block) { return block.status === 'error'; });
    if (!failed.length && !state.halted && !state.queue.length) return;
    const token = state.startToken;
    try {
      await loadConfig(true);
    } catch (error) {
      showToast(error.message);
      return;
    }
    if (token !== state.startToken) return;
    const connection = activeConnection();
    if (!isConnectionReady(connection)) {
      showToast('配置仍不完整，请先在扩展设置中填写 Key 并选择模型。', 6000);
      return;
    }
    state.connectionId = connection.id;
    state.connectionName = connection.name + (connection.model ? ' · ' + connection.model : '');
    state.options = optionsFromConfig();
    state.targetLang = state.options.targetLang;
    state.halted = false;
    state.lastError = '';
    failed.forEach(function (block) {
      if (state.failed > 0) state.failed -= 1;
      block.status = 'queued';
      block.attempts += 1;
      if (block.translationEl) {
        block.translationEl.setAttribute('data-state', 'loading');
        block.translationEl.setAttribute('aria-busy', 'true');
        block.translationEl.removeAttribute('title');
        block.translationEl.removeAttribute('role');
        block.translationEl.removeAttribute('tabindex');
        block.translationEl.textContent = '';
      }
      state.queue.push(block);
    });
    state.status = 'translating';
    startObserver();
    if (state.contentRoots.length) state.contentRoots.forEach(scanRoot);
    else if (document.body) scanRoot(document.body);
    ensureViewportObserver();
    activateVisibleCandidates();
    reportStatus(true);
    pump();
    showToast(failed.length ? '正在重试失败段落…' : '正在继续翻译…', 2600);
  }

  async function retryFailed() {
    if (state.retrying) return;
    state.retrying = true;
    try {
      await retryFailedInner();
    } finally {
      state.retrying = false;
    }
  }

  function retryBlock(block) {
    if (!block || block.status !== 'error') return;
    if (state.halted) {
      retryFailed();
      return;
    }
    state.failed = Math.max(0, state.failed - 1);
    block.status = 'queued';
    block.attempts += 1;
    if (block.translationEl) {
      block.translationEl.setAttribute('data-state', 'loading');
      block.translationEl.setAttribute('aria-busy', 'true');
      block.translationEl.textContent = '';
      block.translationEl.removeAttribute('title');
      block.translationEl.removeAttribute('role');
      block.translationEl.removeAttribute('tabindex');
    }
    state.queue.push(block);
    state.status = 'translating';
    reportStatus();
    pump();
  }

  function waitForBody() {
    if (document.body) return Promise.resolve();
    return new Promise(function (resolve) {
      let settled = false;
      function done() {
        if (settled) return;
        settled = true;
        resolve();
      }
      document.addEventListener('DOMContentLoaded', done, { once: true });
      setTimeout(done, 3000);
    });
  }

  /* ------------------------------------------------------------------ */
  /* Selection popover                                                  */
  /* ------------------------------------------------------------------ */

  function closePopover() {
    if (state.popoverCleanup) {
      state.popoverCleanup();
      state.popoverCleanup = null;
    }
    if (state.popover && state.popover.parentNode) state.popover.remove();
    state.popover = null;
  }

  function selectionRect() {
    try {
      const selection = window.getSelection();
      if (selection && selection.rangeCount) {
        const rect = selection.getRangeAt(0).getBoundingClientRect();
        if (rect && (rect.width || rect.height)) return rect;
      }
    } catch (_) { /* ignore */ }
    return null;
  }

  function positionPopover(popover, rect) {
    const margin = 12;
    const width = Math.min(500, window.innerWidth - margin * 2);
    popover.style.width = width + 'px';
    const height = popover.offsetHeight || 160;
    let left = rect ? rect.left : (window.innerWidth - width) / 2;
    left = Math.max(margin, Math.min(left, window.innerWidth - width - margin));
    let top = rect ? rect.bottom + 10 : 72;
    if (top + height > window.innerHeight - margin) {
      top = rect ? Math.max(margin, rect.top - height - 10) : Math.max(margin, window.innerHeight - height - margin);
    }
    popover.style.left = Math.round(left) + 'px';
    popover.style.top = Math.round(top) + 'px';
  }

  function selectionModels(connection) {
    const models = Array.isArray(connection && connection.models) ? connection.models.slice() : [];
    const current = String(connection && connection.model || '').trim();
    if (current && models.indexOf(current) === -1) models.unshift(current);
    return models.filter(function (model, index) {
      return typeof model === 'string' && model.trim() && models.indexOf(model) === index;
    });
  }

  function preferredSelection(config) {
    const connections = config && Array.isArray(config.connections) ? config.connections : [];
    let connection = connections.find(function (entry) {
      return entry.id === state.selectionConnectionId;
    });
    if (!connection) connection = Core.activeConnection(config);
    if (!connection) return null;
    const models = selectionModels(connection);
    let model = String(state.selectionModel || '').trim();
    if (!model || models.indexOf(model) === -1) {
      model = String(connection.model || '').trim() || models[0] || '';
    }
    state.selectionConnectionId = connection.id;
    state.selectionModel = model;
    return { connection: connection, models: models, model: model };
  }

  // Keep the line/paragraph skeleton of a multi-line selection. Bullet and
  // numbered-list markers are peeled off before translation and put back
  // afterwards, so the translated card mirrors the source layout.
  function splitSelection(text) {
    const normalized = String(text || '').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ');
    const items = [];
    const lines = [];
    normalized.split('\n').forEach(function (line) {
      if (!line.trim()) {
        lines.push(null);
        return;
      }
      const indent = (line.match(/^[ \t]*/) || [''])[0].replace(/\t/g, '    ');
      let rest = line.slice((line.match(/^[ \t]*/) || [''])[0].length);
      let marker = '';
      const markerMatch = rest.match(/^((?:[-*+]|\d+[.)])\s+)/);
      if (markerMatch) {
        marker = markerMatch[1];
        rest = rest.slice(marker.length);
      }
      rest = rest.trim();
      if (!rest) {
        lines.push(null);
        return;
      }
      const id = 's' + items.length;
      items.push({ id: id, text: rest });
      lines.push({ id: id, indent: indent, marker: marker });
    });
    return { items: items, lines: lines };
  }

  function oneLineTranslation(value) {
    return String(value || '').replace(/\s*\n+\s*/g, ' ').trim();
  }

  function selectionOptions(config) {
    const translation = config && config.translation ? config.translation : {};
    return {
      targetLang: String(translation.targetLang || 'zh-CN'),
      sourceLang: String(translation.sourceLang || 'auto'),
      glossary: String(translation.glossary || ''),
      customPrompt: String(translation.customPrompt || '')
    };
  }

  async function translateSelectionText(source, connection, model, config) {
    const layout = splitSelection(source);
    if (!layout.items.length) throw new Error('选中内容为空。');
    const options = selectionOptions(config);

    if (layout.items.length === 1) {
      const response = await sendBg({
        type: 'IT_TRANSLATE_TEXT',
        connectionId: connection.id,
        model: model || '',
        text: layout.items[0].text,
        options: options
      }, 200000);
      if (!response || !response.ok) {
        throw new Error((response && response.error) || '翻译失败，请稍后重试。');
      }
      const translated = String(response.text || '').trim();
      if (!translated) throw new Error('翻译服务没有返回译文，请重试。');
      const line = layout.lines.find(Boolean);
      return (line ? line.indent + line.marker : '') + translated;
    }

    const byId = {};
    for (let start = 0; start < layout.items.length; start += 20) {
      const chunk = layout.items.slice(start, start + 20);
      const response = await sendBg({
        type: 'IT_TRANSLATE_BATCH',
        connectionId: connection.id,
        model: model || '',
        options: options,
        items: chunk
      }, 200000);
      if (!response || !response.ok) {
        throw new Error((response && response.error) || '翻译失败，请稍后重试。');
      }
      (response.translations || []).forEach(function (entry) {
        if (!entry || entry.id === undefined) return;
        const value = typeof entry.text === 'string' ? entry.text.trim() : '';
        if (value) byId[String(entry.id)] = value;
      });
    }
    if (layout.items.some(function (item) { return !byId[item.id]; })) {
      throw new Error('部分行没有返回译文，请重试或换一个模型。');
    }

    const output = layout.lines.map(function (line) {
      if (!line) return '';
      return line.indent + line.marker + oneLineTranslation(byId[line.id]);
    });
    while (output.length && !output[0]) output.shift();
    while (output.length && !output[output.length - 1]) output.pop();
    return output.join('\n');
  }

  function setPopoverLoading(body) {
    body.className = 'it-popover-body it-popover-loading';
    body.removeAttribute('lang');
    body.setAttribute('aria-busy', 'true');
    body.textContent = '';
    const spinner = document.createElement('span');
    spinner.className = 'it-spinner';
    body.appendChild(spinner);
    body.appendChild(document.createTextNode('正在翻译…'));
  }

  function setPopoverError(body, message) {
    body.className = 'it-popover-body it-popover-error';
    body.removeAttribute('lang');
    body.removeAttribute('aria-busy');
    body.textContent = String(message || '翻译失败，请稍后重试。');
  }

  function renderSelectionTranslation(body, text, targetLang) {
    body.className = 'it-popover-body';
    body.removeAttribute('aria-busy');
    body.setAttribute('lang', targetLang || 'zh-CN');
    body.textContent = '';
    const normalized = String(text || '').replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '');
    normalized.split(/\n{2,}/).forEach(function (block) {
      const paragraph = document.createElement('p');
      block.split('\n').forEach(function (line, index) {
        if (index) paragraph.appendChild(document.createElement('br'));
        paragraph.appendChild(document.createTextNode(line));
      });
      body.appendChild(paragraph);
    });
  }

  async function showSelectionPopover(text) {
    closePopover();
    if (!document.body) return;
    const source = String(text || '').trim();
    if (!source) return;

    const popover = document.createElement('div');
    popover.className = 'it-popover';
    popover.setAttribute('role', 'dialog');
    popover.setAttribute('aria-label', '沉浸译选中文本翻译');
    popover.setAttribute('tabindex', '-1');

    const head = document.createElement('div');
    head.className = 'it-popover-head';
    const brand = document.createElement('span');
    brand.className = 'it-popover-brand';
    const dot = document.createElement('span');
    dot.className = 'it-popover-dot';
    const label = document.createElement('span');
    label.textContent = '沉浸译';
    brand.appendChild(dot);
    brand.appendChild(label);
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'it-popover-close';
    close.setAttribute('aria-label', '关闭');
    close.textContent = '×';
    head.appendChild(brand);
    head.appendChild(close);

    const sourceBlock = document.createElement('div');
    sourceBlock.className = 'it-popover-source-block';
    const sourceKicker = document.createElement('span');
    sourceKicker.className = 'it-popover-kicker';
    sourceKicker.textContent = '原文';
    const sourceEl = document.createElement('div');
    sourceEl.className = 'it-popover-source';
    sourceEl.textContent = Core.truncate(source, 360);
    sourceBlock.appendChild(sourceKicker);
    sourceBlock.appendChild(sourceEl);

    const body = document.createElement('div');
    body.className = 'it-popover-body';
    body.setAttribute('aria-live', 'polite');
    setPopoverLoading(body);

    const resultHead = document.createElement('div');
    resultHead.className = 'it-popover-result-head';
    const resultKicker = document.createElement('span');
    resultKicker.className = 'it-popover-kicker';
    resultKicker.textContent = '译文';
    resultHead.appendChild(resultKicker);

    const foot = document.createElement('div');
    foot.className = 'it-popover-foot';
    foot.textContent = '选中文本 · 可切换连接与模型';

    popover.appendChild(head);
    popover.appendChild(sourceBlock);
    popover.appendChild(resultHead);
    popover.appendChild(body);
    popover.appendChild(foot);
    document.body.appendChild(popover);
    state.popover = popover;

    const onCloseClick = function (event) {
      event.preventDefault();
      event.stopPropagation();
      closePopover();
    };
    const onKeyDown = function (event) {
      if (event.key === 'Escape') closePopover();
    };
    const onOutside = function (event) {
      if (state.popover && !state.popover.contains(event.target)) closePopover();
    };
    const onViewport = function () {
      if (state.popover === popover) positionPopover(popover, selectionRect());
    };
    close.addEventListener('click', onCloseClick);
    document.addEventListener('keydown', onKeyDown, true);
    const outsideTimer = setTimeout(function () {
      document.addEventListener('mousedown', onOutside, true);
    }, 0);
    window.addEventListener('resize', onViewport);
    window.addEventListener('scroll', onViewport, true);

    state.popoverCleanup = function () {
      clearTimeout(outsideTimer);
      close.removeEventListener('click', onCloseClick);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('mousedown', onOutside, true);
      window.removeEventListener('resize', onViewport);
      window.removeEventListener('scroll', onViewport, true);
    };

    positionPopover(popover, selectionRect());
    try { popover.focus({ preventScroll: true }); } catch (_) { /* ignore */ }

    let config = state.config;
    if (!config) {
      try { config = await loadConfig(); } catch (error) {
        if (state.popover !== popover) return;
        setPopoverError(body, error.message);
        return;
      }
    }
    const preferred = preferredSelection(config);
    if (!preferred) {
      setPopoverError(body, '尚未配置翻译连接。请点击扩展图标，在设置中添加一个连接。');
      return;
    }

    const controls = document.createElement('div');
    controls.className = 'it-popover-controls';
    const connectionField = document.createElement('label');
    connectionField.className = 'it-popover-field';
    const connectionLabel = document.createElement('span');
    connectionLabel.className = 'it-popover-field-label';
    connectionLabel.textContent = '连接';
    const connectionSelect = document.createElement('select');
    connectionSelect.className = 'it-popover-select';
    connectionSelect.setAttribute('aria-label', '选择翻译连接');
    connectionField.appendChild(connectionLabel);
    connectionField.appendChild(connectionSelect);

    const modelField = document.createElement('label');
    modelField.className = 'it-popover-field';
    const modelLabel = document.createElement('span');
    modelLabel.className = 'it-popover-field-label';
    modelLabel.textContent = '模型';
    const modelSelect = document.createElement('select');
    modelSelect.className = 'it-popover-select';
    modelSelect.setAttribute('aria-label', '选择翻译模型');
    modelField.appendChild(modelLabel);
    modelField.appendChild(modelSelect);
    controls.appendChild(connectionField);
    controls.appendChild(modelField);
    popover.insertBefore(controls, sourceBlock);

    config.connections.forEach(function (connection) {
      const option = document.createElement('option');
      option.value = connection.id;
      option.textContent = connection.name + (connection.configured === false ? '（未配置）' : '');
      connectionSelect.appendChild(option);
    });
    connectionSelect.value = preferred.connection.id;

    function currentSelectionConnection() {
      return config.connections.find(function (connection) {
        return connection.id === state.selectionConnectionId;
      }) || null;
    }

    function fillModels(connection) {
      modelSelect.textContent = '';
      if (!connection || Core.isFreeProtocol(connection.protocol) || connection.requiresKey === false) {
        modelField.hidden = true;
        const option = document.createElement('option');
        option.value = '';
        option.textContent = '无需模型';
        modelSelect.appendChild(option);
        modelSelect.disabled = true;
        return;
      }
      modelField.hidden = false;
      modelSelect.disabled = false;
      const models = selectionModels(connection);
      if (!models.length) {
        const option = document.createElement('option');
        option.value = '';
        option.textContent = '请选择模型';
        modelSelect.appendChild(option);
        modelSelect.disabled = true;
        return;
      }
      models.forEach(function (model) {
        const option = document.createElement('option');
        option.value = model;
        option.textContent = model;
        modelSelect.appendChild(option);
      });
      if (state.selectionModel && models.indexOf(state.selectionModel) === -1) {
        const option = document.createElement('option');
        option.value = state.selectionModel;
        option.textContent = state.selectionModel + '（手动）';
        modelSelect.appendChild(option);
      }
      modelSelect.value = state.selectionModel || models[0];
      state.selectionModel = modelSelect.value;
    }

    function updateFoot(connection) {
      if (!connection) {
        foot.textContent = '选中文本 · 可切换连接与模型';
        return;
      }
      const model = Core.isFreeProtocol(connection.protocol) ? '' : state.selectionModel;
      foot.textContent = [connection.name, model, '选中文本'].filter(Boolean).join(' · ');
    }

    let requestToken = 0;
    async function runSelectionTranslation() {
      const connection = currentSelectionConnection();
      if (!connection) {
        setPopoverError(body, '连接不存在，请重新选择。');
        return;
      }
      if (!isConnectionReady(connection)) {
        setPopoverError(body, '这个连接还没有配置完整。请在扩展设置中填写 API Key，并选择模型后再试。');
        updateFoot(connection);
        return;
      }
      const token = ++requestToken;
      setPopoverLoading(body);
      try {
        const translated = await translateSelectionText(source, connection, state.selectionModel, config);
        if (state.popover !== popover || token !== requestToken) return;
        renderSelectionTranslation(body, translated, config.translation.targetLang);
        updateFoot(connection);
        positionPopover(popover, selectionRect());
      } catch (error) {
        if (state.popover !== popover || token !== requestToken) return;
        setPopoverError(body, error.message);
        updateFoot(connection);
        positionPopover(popover, selectionRect());
      }
    }

    connectionSelect.addEventListener('change', function () {
      const connection = config.connections.find(function (entry) {
        return entry.id === connectionSelect.value;
      });
      if (!connection) return;
      state.selectionConnectionId = connection.id;
      state.selectionModel = String(connection.model || '').trim() || selectionModels(connection)[0] || '';
      fillModels(connection);
      updateFoot(connection);
      runSelectionTranslation();
    });

    modelSelect.addEventListener('change', function () {
      state.selectionModel = modelSelect.value;
      updateFoot(currentSelectionConnection());
      runSelectionTranslation();
    });

    fillModels(preferred.connection);
    updateFoot(preferred.connection);
    positionPopover(popover, selectionRect());
    await runSelectionTranslation();
  }

  /* ------------------------------------------------------------------ */
  /* Runtime messages                                                   */
  /* ------------------------------------------------------------------ */

  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message || typeof message.type !== 'string') return;
    try {
      switch (message.type) {
        case 'IT_PING':
          sendResponse({ ok: true });
          return;

        case 'IT_TRANSLATE_PAGE':
          sendResponse({ ok: true, starting: true });
          startTranslation('context');
          return;

        case 'IT_TOGGLE_PAGE':
          sendResponse({ ok: true });
          if (state.blocks.size || state.status === 'translating') restorePage();
          else startTranslation('manual');
          return;

        case 'IT_TRANSLATE_SELECTION':
          sendResponse({ ok: true });
          showSelectionPopover(message.text || (window.getSelection() && window.getSelection().toString()) || '');
          return;

        case 'IT_RETRY_FAILED':
          sendResponse({ ok: true });
          retryFailed();
          return;

        case 'IT_GET_STATE': {
          sendResponse({
            ok: true,
            translated: state.blocks.size > 0,
            connectionName: state.connectionName,
            pageState: statusPayload()
          });
          return;
        }

        case 'IT_SETTINGS_CHANGED':
          sendResponse({ ok: true });
          loadConfig(true).then(function () {
            if (state.status === 'idle') return;
            if (state.halted) {
              toastOnce('设置已更新。请在弹窗中点击“重试失败段落”。', 5200);
            }
          }).catch(function () {});
          return;

        default:
          return;
      }
    } catch (error) {
      try { sendResponse({ ok: false, error: error && error.message || '内容脚本错误' }); } catch (_) { /* ignore */ }
    }
  });

  // Clicking a failed translation retries that block.
  document.addEventListener('click', function (event) {
    const failed = event.target && event.target.closest && event.target.closest('.it-translation[data-state="error"]');
    if (!failed) return;
    event.preventDefault();
    event.stopPropagation();
    const key = failed.getAttribute('data-it-for') || (failed.parentElement && failed.parentElement.getAttribute('data-it-block'));
    if (!key) return;
    const block = state.blocks.get(key);
    if (block) retryBlock(block);
  }, true);

  document.addEventListener('keydown', function (event) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const failed = event.target && event.target.closest && event.target.closest('.it-translation[data-state="error"]');
    if (!failed) return;
    event.preventDefault();
    event.stopPropagation();
    const key = failed.getAttribute('data-it-for') || (failed.parentElement && failed.parentElement.getAttribute('data-it-block'));
    const block = key && state.blocks.get(key);
    if (block) retryBlock(block);
  }, true);

  /* ------------------------------------------------------------------ */
  /* Boot                                                               */
  /* ------------------------------------------------------------------ */

  async function boot() {
    let config;
    try { config = await loadConfig(); } catch (_) { return; }
    if (!config || !config.translation || !config.translation.autoTranslate) return;
    const connection = Core.activeConnection(config);
    if (!isConnectionReady(connection)) return;
    if (pageExcluded()) return;
    if (shouldSkipAuto(config.translation.targetLang)) return;
    await waitForBody();
    setTimeout(function () {
      if (state.status === 'idle' && !state.blocks.size) startTranslation('auto');
    }, 700);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
