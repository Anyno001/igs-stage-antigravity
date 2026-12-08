(function () {
  'use strict';

  const boot = window.__IGS_BRIDGE_BOOT__ || {};
  const origin = boot.origin || window.location.origin;

  // 1. Minimal toastr shim so IGS notices render nicely.
  function ensureToastHost() {
    let host = document.getElementById('igs-bridge-toasts');
    if (!host) {
      host = document.createElement('div');
      host.id = 'igs-bridge-toasts';
      document.body.appendChild(host);
    }
    return host;
  }

  function showToast(type, message, title) {
    try {
      const host = ensureToastHost();
      const card = document.createElement('div');
      card.className = `igs-btoast igs-btoast-${type || 'info'}`;
      card.innerHTML = `${title ? `<div class="igs-btoast-title"></div>` : ''}<div class="igs-btoast-msg"></div>`;
      if (title) card.querySelector('.igs-btoast-title').textContent = String(title);
      card.querySelector('.igs-btoast-msg').textContent = String(message || '');
      host.appendChild(card);
      setTimeout(() => {
        card.classList.add('fade-out');
        setTimeout(() => card.remove(), 260);
      }, type === 'error' ? 4500 : 2800);
    } catch {
      // Non-fatal
    }
  }

  window.toastr = {
    info: (m, t) => showToast('info', m, t),
    success: (m, t) => showToast('success', m, t),
    warning: (m, t) => showToast('warning', m, t),
    error: (m, t) => showToast('error', m, t),
    clear: () => {
      const host = document.getElementById('igs-bridge-toasts');
      if (host) host.innerHTML = '';
    },
  };

  // 2. SillyTavern-compatible EventEmitter.
  class TavernEventEmitter {
    constructor() {
      this._listeners = new Map();
    }
    on(event, fn) {
      if (!event || typeof fn !== 'function') return this;
      if (!this._listeners.has(event)) this._listeners.set(event, []);
      this._listeners.get(event).push(fn);
      return this;
    }
    once(event, fn) {
      if (!event || typeof fn !== 'function') return this;
      const wrapper = (...args) => {
        this.removeListener(event, wrapper);
        return fn(...args);
      };
      return this.on(event, wrapper);
    }
    makeFirst(event, fn) {
      if (!event || typeof fn !== 'function') return this;
      if (!this._listeners.has(event)) this._listeners.set(event, []);
      this._listeners.get(event).unshift(fn);
      return this;
    }
    makeLast(event, fn) {
      return this.on(event, fn);
    }
    removeListener(event, fn) {
      const list = this._listeners.get(event);
      if (!list) return this;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
      return this;
    }
    off(event, fn) {
      return this.removeListener(event, fn);
    }
    emit(event, ...args) {
      const list = this._listeners.get(event);
      if (!list || !list.length) return;
      for (const fn of [...list]) {
        try {
          fn(...args);
        } catch (err) {
          console.warn(`[TavernShim] listener error for ${event}:`, err);
        }
      }
    }
  }

  const eventSource = new TavernEventEmitter();
  const event_types = Object.freeze({
    APP_READY: 'app_ready',
    CHAT_CHANGED: 'chat_changed',
    MESSAGE_RECEIVED: 'message_received',
    MESSAGE_SENT: 'message_sent',
    MESSAGE_UPDATED: 'message_updated',
    MESSAGE_EDITED: 'message_edited',
    MESSAGE_DELETED: 'message_deleted',
    MESSAGE_SWIPED: 'message_swiped',
    GENERATION_STARTED: 'generation_started',
    GENERATION_ENDED: 'generation_ended',
    GENERATION_STOPPED: 'generation_stopped',
    GENERATION_FAILED: 'generation_failed',
    WORLDINFO_ENTRIES_LOADED: 'worldinfo_entries_loaded',
  });

  // 3. Mutable host state synced with local bridge server.
  const state = {
    activeSave: boot.activeSave || '默认舞台',
    chatId: boot.chatId || 'antigravity-save:默认舞台',
    protagonistName: boot.protagonistName || '主角',
    narratorName: boot.narratorName || '反重力跑团',
    saves: Array.isArray(boot.saves) ? boot.saves : ['默认舞台'],
    chat: [],
    chatMetadata: {},
    extensionPrompts: {},
    generating: false,
    sseConnected: false,
    saveTimer: null,
    promptTimers: new Map(),
  };

  function getChatDom() {
    return document.getElementById('chat');
  }

  function createMesElement(msg, index) {
    const el = document.createElement('div');
    el.className = 'mes';
    el.setAttribute('mesid', String(index));
    el.setAttribute('is_user', msg.is_user ? 'true' : 'false');
    el.setAttribute('is_system', msg.is_system ? 'true' : 'false');
    if (msg.is_hidden) el.setAttribute('is_hidden', 'true');
    el.setAttribute('ch_name', String(msg.name || ''));

    const block = document.createElement('div');
    block.className = 'mes_block';

    const nameEl = document.createElement('div');
    nameEl.className = 'ch_name';
    nameEl.textContent = String(msg.name || (msg.is_user ? state.protagonistName : state.narratorName));

    const textEl = document.createElement('div');
    textEl.className = 'mes_text';
    textEl.textContent = String(msg.mes || '');

    block.appendChild(nameEl);
    block.appendChild(textEl);
    el.appendChild(block);
    return el;
  }

  function rebuildChatDom() {
    const chatEl = getChatDom();
    if (!chatEl) return;
    chatEl.innerHTML = '';
    for (let i = 0; i < state.chat.length; i++) {
      chatEl.appendChild(createMesElement(state.chat[i], i));
    }
    updateHostShellUi();
  }

  function upsertMesDom(index, msg) {
    const chatEl = getChatDom();
    if (!chatEl) return;
    const existing = chatEl.querySelector(`.mes[mesid="${index}"]`);
    const nextEl = createMesElement(msg, index);
    if (existing) {
      existing.replaceWith(nextEl);
    } else {
      chatEl.appendChild(nextEl);
    }
    updateHostShellUi();
  }

  function setStopButtonVisible(visible) {
    state.generating = Boolean(visible);
    const stopBtn = document.getElementById('mes_stop');
    if (stopBtn) {
      stopBtn.hidden = !visible;
      stopBtn.style.display = visible ? 'inline-block' : 'none';
    }
    updateHostShellUi();
  }

  function persistChatDebounced() {
    if (state.saveTimer) clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(() => {
      state.saveTimer = null;
      fetch(`${origin}/bridge/save-chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chatId: state.chatId,
          saveName: state.activeSave,
          messages: state.chat,
          chatMetadata: state.chatMetadata,
        }),
      }).catch((err) => console.warn('[TavernShim] save-chat failed:', err));
    }, 250);
  }

  function syncExtensionPromptToServer(key, value, position, depth) {
    const prev = state.promptTimers.get(key);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      state.promptTimers.delete(key);
      fetch(`${origin}/bridge/extension-prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, value, position, depth }),
      }).catch((err) => console.warn('[TavernShim] extension-prompt sync failed:', err));
    }, 200);
    state.promptTimers.set(key, timer);
  }

  // 4. Build SillyTavern Context object.
  const context = {
    get chat() {
      return state.chat;
    },
    set chat(next) {
      state.chat = Array.isArray(next) ? next : [];
      rebuildChatDom();
    },
    get chatId() {
      return state.chatId;
    },
    getCurrentChatId() {
      return state.chatId;
    },
    get name1() {
      return state.protagonistName;
    },
    get name2() {
      return state.narratorName;
    },
    characterId: 0,
    get characters() {
      return [
        {
          name: state.narratorName,
          avatar: 'antigravity-gm.png',
          description: '',
          personality: '',
          scenario: '',
          first_mes: '',
          data: {
            name: state.narratorName,
            extensions: {},
          },
        },
      ];
    },
    groupId: null,
    groups: [],
    get chatMetadata() {
      return state.chatMetadata;
    },
    set chatMetadata(v) {
      state.chatMetadata = v && typeof v === 'object' ? v : {};
    },
    get chat_metadata() {
      return state.chatMetadata;
    },
    set chat_metadata(v) {
      state.chatMetadata = v && typeof v === 'object' ? v : {};
    },
    extensionPrompts: state.extensionPrompts,
    setExtensionPrompt(key, value, position = 1, depth = 0, scan = false, role = 0) {
      const k = String(key || '').trim();
      if (!k) return;
      const text = String(value ?? '');
      if (!text) {
        delete state.extensionPrompts[k];
      } else {
        state.extensionPrompts[k] = {
          identifier: k,
          value: text,
          position: Number(position) || 0,
          depth: Number(depth) || 0,
          scan: Boolean(scan),
          role: Number(role) || 0,
        };
      }
      syncExtensionPromptToServer(k, text, position, depth);
      updateHostShellUi();
    },
    getRequestHeaders() {
      return {
        'Content-Type': 'application/json',
        'X-CSRF-Token': 'igs-local-bridge',
      };
    },
    async saveChat() {
      persistChatDebounced();
      return true;
    },
    async saveChatConditional() {
      persistChatDebounced();
      return true;
    },
    async saveMetadata() {
      persistChatDebounced();
      return true;
    },
    saveMetadataDebounced() {
      persistChatDebounced();
    },
    eventSource,
    event_types,
    eventTypes: event_types,
    powerUserSettings: {
      persona_description: '',
    },
    extensionSettings: {},
    async generate() {
      window.toastr.info('请通过 Antigravity 对话或点击下方选项推进下一轮', 'IGS 联机桥');
      return '';
    },
    async executeSlashCommandsWithOptions(cmd) {
      return handleSlashCommand(cmd);
    },
    async executeSlashCommands(cmd) {
      return handleSlashCommand(cmd);
    },
  };

  window.SillyTavern = {
    getContext: () => context,
  };
  window.eventSource = eventSource;
  window.event_types = event_types;

  // 5. Minimal TavernHelper compatibility layer.
  function parseMessageRange(range) {
    const total = state.chat.length;
    if (!total) return [];
    if (typeof range === 'number') {
      const idx = range < 0 ? total + range : range;
      return idx >= 0 && idx < total ? [idx] : [];
    }
    const raw = String(range ?? '').trim();
    if (!raw || raw === 'all') return Array.from({ length: total }, (_, i) => i);
    const normalized = raw.replace(/\{\{lastMessageId\}\}/gi, String(total - 1));
    if (/^-?\d+$/.test(normalized)) {
      const n = Number(normalized);
      const idx = n < 0 ? total + n : n;
      return idx >= 0 && idx < total ? [idx] : [];
    }
    const m = /^(\d+)\s*-\s*(\d+)$/.exec(normalized);
    if (m) {
      const start = Math.max(0, Number(m[1]));
      const end = Math.min(total - 1, Number(m[2]));
      const res = [];
      for (let i = start; i <= end; i++) res.push(i);
      return res;
    }
    return Array.from({ length: total }, (_, i) => i);
  }

  function toHelperMessage(msg, idx) {
    return {
      message_id: idx,
      name: msg.name,
      role: msg.is_user ? 'user' : msg.is_system ? 'system' : 'assistant',
      is_user: Boolean(msg.is_user),
      is_system: Boolean(msg.is_system),
      is_hidden: Boolean(msg.is_hidden),
      message: msg.mes,
      mes: msg.mes,
      swipe_id: msg.swipe_id || 0,
      swipes: Array.isArray(msg.swipes) ? msg.swipes : [msg.mes],
      data: msg.extra || {},
      extra: msg.extra || {},
    };
  }

  async function handleSlashCommand(cmd) {
    const raw = String(cmd || '').trim();
    if (!raw) return { ok: true };
    const jumpMatch = /^\/chat-jump\s+(\d+)/i.exec(raw);
    if (jumpMatch) {
      const id = Number(jumpMatch[1]);
      const el = document.querySelector(`#chat .mes[mesid="${id}"]`);
      if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ behavior: 'smooth' });
      return { ok: true, id };
    }
    const sendMatch = /^\/send\s+([\s\S]+)/i.exec(raw);
    if (sendMatch) {
      await dispatchUserInputToBridge(sendMatch[1].trim());
      return { ok: true };
    }
    return { ok: true };
  }

  window.TavernHelper = {
    getLastMessageId() {
      return state.chat.length - 1;
    },
    getChatMessages(range = '0-{{lastMessageId}}') {
      const indices = parseMessageRange(range);
      return indices.map((i) => toHelperMessage(state.chat[i], i));
    },
    async setChatMessages(updates = []) {
      for (const item of Array.isArray(updates) ? updates : []) {
        const id = Number(item?.message_id ?? item?.id);
        if (!Number.isInteger(id) || id < 0 || id >= state.chat.length) continue;
        const target = state.chat[id];
        if (typeof item.message === 'string') target.mes = item.message;
        else if (typeof item.mes === 'string') target.mes = item.mes;
        if (item.data && typeof item.data === 'object') target.extra = { ...target.extra, ...item.data };
        if (item.extra && typeof item.extra === 'object') target.extra = { ...target.extra, ...item.extra };
        upsertMesDom(id, target);
        eventSource.emit(event_types.MESSAGE_UPDATED, id);
      }
      persistChatDebounced();
      return true;
    },
    triggerSlash(cmd) {
      return handleSlashCommand(cmd);
    },
    eventOn(ev, fn) {
      eventSource.on(ev, fn);
      return () => eventSource.removeListener(ev, fn);
    },
    eventEmit(ev, ...args) {
      eventSource.emit(ev, ...args);
    },
    eventRemoveListener(ev, fn) {
      eventSource.removeListener(ev, fn);
    },
    injectPrompts(prompts = []) {
      const ids = [];
      for (const p of Array.isArray(prompts) ? prompts : []) {
        if (!p || !p.id) continue;
        context.setExtensionPrompt(p.id, p.content || '', p.position === 'in_prompt' ? 0 : 1, Number(p.depth) || 0);
        ids.push(p.id);
      }
      return ids;
    },
    uninjectPrompts(ids = []) {
      for (const id of Array.isArray(ids) ? ids : []) {
        context.setExtensionPrompt(id, '');
      }
    },
    getVariables() {
      return {};
    },
  };

  // 6. Intercept user sending from IGS (via #send_textarea + #send_but).
  let sendingLock = false;

  async function dispatchUserInputToBridge(rawText) {
    const text = String(rawText || '').trim();
    if (!text || sendingLock) return;
    sendingLock = true;
    try {
      const stamp = new Date().toISOString().replace('T', ' ').slice(0, 19);
      const localMsg = {
        name: state.protagonistName || '主角',
        is_user: true,
        is_system: false,
        is_hidden: false,
        send_date: stamp,
        mes: text,
        swipe_id: 0,
        swipes: [text],
        swipe_info: [{ send_date: stamp, extra: {} }],
        extra: {},
      };
      state.chat.push(localMsg);
      const localId = state.chat.length - 1;
      upsertMesDom(localId, localMsg);
      eventSource.emit(event_types.MESSAGE_SENT, localId);

      // Arm waiting state immediately so IGS transitions smoothly into wait stage.
      setStopButtonVisible(true);
      eventSource.emit(event_types.GENERATION_STARTED, 'normal', {}, false);

      const res = await fetch(`${origin}/bridge/user-send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, saveName: state.activeSave }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      window.toastr.success('已传送到 Antigravity 联机桥', '已发送');
    } catch (err) {
      setStopButtonVisible(false);
      eventSource.emit(event_types.GENERATION_STOPPED);
      window.toastr.error(`发送失败：${err?.message || err}`, 'IGS 联机桥');
    } finally {
      sendingLock = false;
    }
  }

  function wireHostSendDom() {
    const sendBtn = document.getElementById('send_but');
    const textarea = document.getElementById('send_textarea');
    if (sendBtn && textarea) {
      sendBtn.addEventListener('click', (ev) => {
        ev.preventDefault();
        const text = textarea.value;
        if (!String(text || '').trim()) return;
        textarea.value = '';
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        dispatchUserInputToBridge(text);
      });
    }
  }

  // 7. Helper to open / refresh IGS stage cleanly.
  // Default to IGS native 'web' (网页全屏) mode so it fills 100vw x 100vh cleanly
  // instead of floating in a half-height 'pc' card.
  function resolvePreferredMode() {
    try {
      const saved = window.localStorage.getItem('igs-display-mode');
      if (saved && saved !== 'pc') return saved;
    } catch { /* ignore */ }
    return 'web';
  }

  function isIgsReaderOpen() {
    return Boolean(document.querySelector('#igs-overlay, [data-igs-reader="1"], .igs-reader-overlay, #igs-reader-root, .igs-stage-overlay'));
  }

  async function openIgsStage(preferLatest = true, explicitMessageId = null, { showTitleScreen = false } = {}) {
    if (!window.IGS) {
      window.toastr.warning('IGS 引擎仍在初始化，请稍候…');
      return;
    }
    if (!state.chat.length) {
      window.toastr.info('当前周目还没有演出楼层，可以先在 Antigravity 推进一轮，或点「推示例演出」预览效果');
      return;
    }
    const mode = resolvePreferredMode();
    try {
      let targetId;
      if (showTitleScreen) {
        targetId = 0;
      } else if (explicitMessageId != null && Number.isInteger(Number(explicitMessageId))) {
        targetId = Number(explicitMessageId);
      } else {
        targetId = findLastReadableAiMessageId();
      }
      if (targetId != null && typeof window.IGS.openViewerFromMessage === 'function') {
        await window.IGS.openViewerFromMessage(targetId, mode, {
          replaceActive: isIgsReaderOpen(),
          skipTitle: !showTitleScreen,
        });
        return;
      }
      if (typeof window.IGS.openLatestAvailable === 'function') {
        await window.IGS.openLatestAvailable(mode);
      }
    } catch (err) {
      console.warn('[TavernShim] openIgsStage error:', err);
      window.toastr.error(`打开舞台失败：${err?.message || err}`);
    }
  }

  function findLastReadableAiMessageId() {
    for (let i = state.chat.length - 1; i >= 0; i--) {
      const m = state.chat[i];
      if (m && !m.is_user && !m.is_system && String(m.mes || '').trim()) {
        return i;
      }
    }
    return state.chat.length ? state.chat.length - 1 : null;
  }

  // 8. Sync state from server & connect SSE.
  function applySnapshot(snap, { emitChatChanged = false } = {}) {
    state.activeSave = snap.activeSave || state.activeSave;
    state.chatId = snap.chatId || state.chatId;
    state.protagonistName = snap.protagonistName || state.protagonistName;
    state.narratorName = snap.narratorName || state.narratorName;
    if (Array.isArray(snap.saves)) state.saves = snap.saves;
    state.chat = Array.isArray(snap.messages) ? snap.messages : [];
    state.chatMetadata = snap.chatMetadata && typeof snap.chatMetadata === 'object' ? snap.chatMetadata : {};
    rebuildChatDom();
    setStopButtonVisible(Boolean(snap.generating));
    if (emitChatChanged) {
      eventSource.emit(event_types.CHAT_CHANGED, state.chatId);
    }
  }

  let sse = null;
  let sseRetryTimer = null;

  function connectSse() {
    if (sse) {
      try { sse.close(); } catch { /* ignore */ }
      sse = null;
    }
    sse = new EventSource(`${origin}/bridge/events`);
    sse.onopen = () => {
      state.sseConnected = true;
      updateHostShellUi();
    };
    sse.onerror = () => {
      state.sseConnected = false;
      updateHostShellUi();
      if (sse) {
        try { sse.close(); } catch { /* ignore */ }
        sse = null;
      }
      if (!sseRetryTimer) {
        sseRetryTimer = setTimeout(() => {
          sseRetryTimer = null;
          connectSse();
        }, 2500);
      }
    };

    sse.addEventListener('snapshot', (ev) => {
      try {
        const snap = JSON.parse(ev.data);
        const changed = snap.chatId !== state.chatId;
        applySnapshot(snap, { emitChatChanged: changed });
      } catch (err) {
        console.warn('[TavernShim] snapshot parse failed:', err);
      }
    });

    sse.addEventListener('generation_started', () => {
      setStopButtonVisible(true);
      eventSource.emit(event_types.GENERATION_STARTED, 'normal', {}, false);
    });

    sse.addEventListener('user_message', (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (data.chatId && data.chatId !== state.chatId) return;
        const msg = data.message;
        const id = Number(data.messageId);
        // Avoid duplicating the user message we just pushed locally.
        const existing = state.chat[id];
        if (existing && existing.is_user && String(existing.mes || '').trim() === String(msg?.mes || '').trim()) {
          return;
        }
        if (id >= 0 && id < state.chat.length) {
          state.chat[id] = msg;
        } else {
          state.chat.push(msg);
        }
        upsertMesDom(state.chat.length - 1, msg);
        eventSource.emit(event_types.MESSAGE_SENT, state.chat.length - 1);
      } catch (err) {
        console.warn('[TavernShim] user_message error:', err);
      }
    });

    sse.addEventListener('floor_pushed', (ev) => {
      try {
        const data = JSON.parse(ev.data);
        const msg = data.message;
        const id = Number(data.messageId);
        if (!state.generating) {
          setStopButtonVisible(true);
          eventSource.emit(event_types.GENERATION_STARTED, 'normal', {}, false);
        }
        if (data.replaced && id >= 0 && id < state.chat.length) {
          state.chat[id] = msg;
          upsertMesDom(id, msg);
          eventSource.emit(event_types.MESSAGE_SWIPED, id);
        } else if (id >= 0 && id < state.chat.length) {
          state.chat[id] = msg;
          upsertMesDom(id, msg);
        } else {
          state.chat.push(msg);
          upsertMesDom(state.chat.length - 1, msg);
        }
        const finalId = Number.isInteger(id) && id >= 0 && id < state.chat.length ? id : state.chat.length - 1;
        setStopButtonVisible(false);
        eventSource.emit(event_types.MESSAGE_RECEIVED, finalId);
        eventSource.emit(event_types.GENERATION_ENDED, state.chat.length);

        // Ensure stage immediately displays the newly pushed floor (whether closed or already open on an older floor).
        if (window.IGS) {
          setTimeout(() => openIgsStage(true, finalId), 260);
        }
      } catch (err) {
        console.warn('[TavernShim] floor_pushed error:', err);
      }
    });

    sse.addEventListener('chat_changed', (ev) => {
      try {
        const snap = JSON.parse(ev.data);
        applySnapshot(snap, { emitChatChanged: true });
        if (window.IGS && state.chat.length && isIgsReaderOpen()) {
          setTimeout(() => openIgsStage(true), 250);
        }
      } catch (err) {
        console.warn('[TavernShim] chat_changed error:', err);
      }
    });
  }

  // 9. Update minimal host landing UI (shown when IGS overlay is closed).
  function updateHostShellUi() {
    const connBadge = document.getElementById('host-conn-badge');
    if (connBadge) {
      connBadge.textContent = state.sseConnected ? '联机桥已连接' : '重连中…';
      connBadge.className = `host-badge ${state.sseConnected ? 'ok' : 'warn'}`;
    }
    const saveSelect = document.getElementById('host-save-select');
    if (saveSelect) {
      const currentVal = state.activeSave;
      saveSelect.innerHTML = '';
      for (const name of state.saves) {
        const opt = document.createElement('option');
        opt.value = name;
        opt.textContent = name;
        if (name === currentVal) opt.selected = true;
        saveSelect.appendChild(opt);
      }
    }
    const metaEl = document.getElementById('host-meta');
    if (metaEl) {
      const parts = [state.activeSave || '默认舞台'];
      if (state.protagonistName && state.protagonistName !== '主角' && state.protagonistName !== '-') {
        parts.push(state.protagonistName);
      }
      parts.push(`共 ${state.chat.length} 楼`);
      if (state.generating) parts.push('生成中…');
      metaEl.textContent = parts.join(' · ');
    }
    const floorsWrap = document.getElementById('host-floors-wrap');
    const floorsEl = document.getElementById('host-floors');
    if (floorsWrap) {
      floorsWrap.hidden = state.chat.length === 0;
    }
    if (floorsEl) {
      floorsEl.innerHTML = '';
      for (let i = state.chat.length - 1; i >= 0; i--) {
        const m = state.chat[i];
        const item = document.createElement('button');
        item.type = 'button';
        item.className = `host-floor-item ${m.is_user ? 'is-user' : 'is-ai'}`;
        const preview = String(m.mes || '')
          .replace(/\[igs-[^\]]+\]/g, '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 48) || '(无正文预览)';
        const tag = m.is_user ? '玩家' : String(m.name || '演出');
        item.innerHTML = `<span class="hf-id">#${i}</span><span class="hf-who"></span><span class="hf-txt"></span>`;
        item.querySelector('.hf-who').textContent = tag;
        item.querySelector('.hf-txt').textContent = preview;
        item.addEventListener('click', () => openIgsStage(false, i));
        floorsEl.appendChild(item);
      }
    }
  }

  function wireHostControls() {
    const titleBtn = document.getElementById('host-open-title');
    if (titleBtn) titleBtn.addEventListener('click', () => openIgsStage(false, 0, { showTitleScreen: true }));

    const openBtn = document.getElementById('host-open-stage');
    if (openBtn) openBtn.addEventListener('click', () => openIgsStage(true));

    const settingsBtn = document.getElementById('host-open-settings');
    if (settingsBtn) {
      settingsBtn.addEventListener('click', () => {
        if (window.IGS && typeof window.IGS.openSettings === 'function') {
          window.IGS.openSettings();
        } else {
          window.toastr.warning('IGS 设置面板尚未就绪');
        }
      });
    }

    const saveSelect = document.getElementById('host-save-select');
    if (saveSelect) {
      saveSelect.addEventListener('change', async () => {
        const target = saveSelect.value;
        if (!target || target === state.activeSave) return;
        await fetch(`${origin}/bridge/switch-save`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ saveName: target }),
        });
      });
    }
  }

  // Cross-device localStorage mirror so API keys & local prefs set on PC automatically sync to phone.
  async function syncLocalStorageMirror() {
    const ls = window.localStorage;
    if (!ls) return;
    const origSet = Storage.prototype.setItem;
    const origDel = Storage.prototype.removeItem;
    const pendingSet = {};
    const pendingDel = new Set();
    let flushTimer = null;

    const shouldSyncKey = (k) => {
      if (typeof k !== 'string' || !k) return false;
      if (k.startsWith('__')) return false;
      return true;
    };

    const scheduleFlush = () => {
      if (flushTimer) clearTimeout(flushTimer);
      flushTimer = setTimeout(() => {
        flushTimer = null;
        const setPayload = { ...pendingSet };
        const delPayload = Array.from(pendingDel);
        for (const k of Object.keys(setPayload)) delete pendingSet[k];
        pendingDel.clear();
        if (!Object.keys(setPayload).length && !delPayload.length) return;
        fetch(`${origin}/bridge/kv`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ set: setPayload, del: delPayload }),
        }).catch(() => {});
      }, 350);
    };

    try {
      const res = await fetch(`${origin}/bridge/kv`, { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        const serverKv = data && typeof data.kv === 'object' ? data.kv : {};
        const isLocalPc = /^(127\.0\.0\.1|localhost)$/i.test(window.location.hostname || '');

        // 1. Pull keys from server into this browser if missing (or overwrite empty on phone)
        for (const [k, v] of Object.entries(serverKv)) {
          if (!shouldSyncKey(k) || typeof v !== 'string') continue;
          const localVal = ls.getItem(k);
          if (localVal === null || (!isLocalPc && localVal !== v && v.length > 0)) {
            origSet.call(ls, k, v);
          }
        }

        // 2. Push any existing local keys (e.g. PC keys already saved before mirror existed) to server
        const toUpload = {};
        for (let i = 0; i < ls.length; i++) {
          const k = ls.key(i);
          if (!shouldSyncKey(k)) continue;
          const v = ls.getItem(k);
          if (typeof v !== 'string' || v.length > 2 * 1024 * 1024) continue;
          if (serverKv[k] === undefined || (isLocalPc && serverKv[k] !== v)) {
            toUpload[k] = v;
          }
        }
        if (Object.keys(toUpload).length > 0) {
          fetch(`${origin}/bridge/kv`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ set: toUpload }),
          }).catch(() => {});
        }
      }
    } catch {
      // Non-fatal
    }

    if (!window.__IGS_KV_PATCHED__) {
      window.__IGS_KV_PATCHED__ = true;
      Storage.prototype.setItem = function (k, v) {
        origSet.call(this, k, v);
        if (this === ls && shouldSyncKey(String(k))) {
          const sv = String(v ?? '');
          if (sv.length <= 2 * 1024 * 1024) {
            pendingSet[String(k)] = sv;
            pendingDel.delete(String(k));
            scheduleFlush();
          }
        }
      };
      Storage.prototype.removeItem = function (k) {
        origDel.call(this, k);
        if (this === ls && shouldSyncKey(String(k))) {
          delete pendingSet[String(k)];
          pendingDel.add(String(k));
          scheduleFlush();
        }
      };
    }
  }

  // Expose helper handle for debugging & bootstrap.
  window.__IGS_TAVERN_SHIM__ = {
    state,
    context,
    openIgsStage,
    async initAndLoadIgs() {
      wireHostSendDom();
      wireHostControls();

      // 0. Hydrate & mirror localStorage (API keys & prefs) BEFORE loading igs.bundle.js.
      await syncLocalStorageMirror();

      // 1. Fetch initial chat state BEFORE loading igs.bundle.js so bootstrap sees real floors.
      try {
        const res = await fetch(`${origin}/bridge/state`, { cache: 'no-store' });
        if (res.ok) {
          const snap = await res.json();
          applySnapshot(snap, { emitChatChanged: false });
        }
      } catch (err) {
        console.warn('[TavernShim] initial state fetch failed:', err);
      }

      // 2. Connect SSE for live updates.
      connectSse();

      // 3. Load IGS bundle ESM directly from /dist/igs.bundle.js.
      const statusEl = document.getElementById('host-engine-status');
      if (boot.igsDistExists === false) {
        if (statusEl) {
          statusEl.hidden = false;
          statusEl.textContent = '未检测到 IGS 舞台核心文件（igs.bundle.js）';
        }
        return;
      }

      try {
        await import(`${origin}/dist/igs.bundle.js`);
        eventSource.emit(event_types.APP_READY);
        if (statusEl) statusEl.hidden = true;
        updateHostShellUi();
        // Auto-open directly into IGS's own fullscreen ('web') Title Screen (开场白主界面) on page load.
        if (state.chat.length > 0) {
          setTimeout(() => openIgsStage(false, 0, { showTitleScreen: true }), 260);
        }
      } catch (err) {
        console.error('[TavernShim] failed to load igs.bundle.js:', err);
        if (statusEl) statusEl.textContent = `IGS 引擎加载失败：${err?.message || err}`;
        window.toastr.error(`IGS 加载失败：${err?.message || err}`, '启动错误');
      }
    },
  };
})();
