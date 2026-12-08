// SillyTavern + TavernHelper compatibility shim running inside Antigravity MCP App sandbox.
// Bridges all IGS engine I/O over MCP server tools + app.sendMessage (zero 127.0.0.1 dependency).

const IGS_CDN_BASE = 'https://cdn.jsdelivr.net/gh/Anyno001/Immersive-Galgame-System-AnyNo001@main/app/dist';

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
        console.warn(`[McpTavernShim] listener error for ${event}:`, err);
      }
    }
  }
}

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

function base64ToUint8Array(b64) {
  const bin = atob(String(b64 || ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export function createMcpTavernBridge({ callTool, sendUserMessage, showToast }) {
  const eventSource = new TavernEventEmitter();
  const state = {
    initialized: false,
    igsLoaded: false,
    igsLoadingPromise: null,
    activeSave: '默认舞台',
    chatId: 'antigravity-save:默认舞台',
    protagonistName: '主角',
    narratorName: '反重力跑团',
    chat: [],
    chatMetadata: {},
    extensionPrompts: {},
    generating: false,
    sendingLock: false,
    saveTimer: null,
    promptTimers: new Map(),
    lastRevision: -1,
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

    block.append(nameEl, textEl);
    el.appendChild(block);
    return el;
  }

  function rebuildChatDom() {
    const chatEl = getChatDom();
    if (!chatEl) return;
    while (chatEl.firstChild) chatEl.removeChild(chatEl.firstChild);
    for (let i = 0; i < state.chat.length; i++) {
      chatEl.appendChild(createMesElement(state.chat[i], i));
    }
  }

  function upsertMesDom(index, msg) {
    const chatEl = getChatDom();
    if (!chatEl) return;
    const existing = chatEl.querySelector(`.mes[mesid="${index}"]`);
    const nextEl = createMesElement(msg, index);
    if (existing) existing.replaceWith(nextEl);
    else chatEl.appendChild(nextEl);
  }

  function setStopVisible(visible) {
    state.generating = Boolean(visible);
    const stopBtn = document.getElementById('mes_stop');
    if (stopBtn) {
      stopBtn.hidden = !visible;
      stopBtn.style.display = visible ? 'inline-block' : 'none';
    }
  }

  function persistChatDebounced() {
    if (state.saveTimer) clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(() => {
      state.saveTimer = null;
      void callTool('bridge_save_chat_from_app', {
        chatId: state.chatId,
        saveName: state.activeSave,
        chatMetadata: state.chatMetadata,
      }).catch(() => {});
    }, 300);
  }

  function syncPromptDebounced(key, value, position, depth) {
    const prev = state.promptTimers.get(key);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      state.promptTimers.delete(key);
      void callTool('bridge_sync_prompt_from_app', {
        key,
        value,
        position: Number(position) || 1,
        depth: Number(depth) || 0,
      }).catch(() => {});
    }, 220);
    state.promptTimers.set(key, timer);
  }

  async function dispatchUserInput(rawText) {
    const text = String(rawText || '').trim();
    if (!text || state.sendingLock) return;
    state.sendingLock = true;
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

      setStopVisible(true);
      eventSource.emit(event_types.GENERATION_STARTED, 'normal', {}, false);

      const ok = await sendUserMessage(text, state.activeSave);
      if (!ok) {
        setStopVisible(false);
        eventSource.emit(event_types.GENERATION_STOPPED);
      }
    } catch (err) {
      setStopVisible(false);
      eventSource.emit(event_types.GENERATION_STOPPED);
      showToast(`发送失败：${err?.message || err}`);
    } finally {
      state.sendingLock = false;
    }
  }

  async function handleSlashCommand(cmd) {
    const raw = String(cmd || '').trim();
    if (!raw) return { ok: true };
    const sendMatch = /^\/send\s+([\s\S]+)/i.exec(raw);
    if (sendMatch) {
      await dispatchUserInput(sendMatch[1].trim());
      return { ok: true };
    }
    return { ok: true };
  }

  function installFetchInterceptor() {
    if (window.__IGS_MCP_FETCH_PATCHED__) return;
    window.__IGS_MCP_FETCH_PATCHED__ = true;
    const nativeFetch = window.fetch.bind(window);

    window.fetch = async (input, init) => {
      const rawUrl = typeof input === 'string' ? input : input?.url || '';
      const method = String(init?.method || (typeof input !== 'string' ? input?.method : '') || 'GET').toUpperCase();

      // Intercept SillyTavern relative file APIs and route through MCP tool
      if (rawUrl.startsWith('/api/files/upload') && method === 'POST') {
        try {
          const body = JSON.parse(String(init?.body || '{}'));
          const res = await callTool('bridge_tavern_file', {
            op: 'upload',
            name: String(body.name || 'igs-data.json'),
            data: String(body.data || ''),
          });
          return new Response(JSON.stringify(res || { ok: true }), {
            status: res?.ok ? 200 : 400,
            headers: { 'Content-Type': 'application/json' },
          });
        } catch {
          return new Response(JSON.stringify({ ok: false }), { status: 500 });
        }
      }

      if (rawUrl.startsWith('/api/files/delete') && method === 'POST') {
        try {
          const body = JSON.parse(String(init?.body || '{}'));
          const res = await callTool('bridge_tavern_file', {
            op: 'delete',
            name: String(body.path || body.name || ''),
          });
          return new Response(JSON.stringify(res || { ok: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        } catch {
          return new Response(JSON.stringify({ ok: false }), { status: 500 });
        }
      }

      if (rawUrl.startsWith('/user/files/') && (method === 'GET' || method === 'HEAD')) {
        try {
          const name = rawUrl.slice('/user/files/'.length).split('?')[0];
          const res = await callTool('bridge_tavern_file', { op: 'get', name });
          if (res?.ok && typeof res.base64 === 'string') {
            const bytes = base64ToUint8Array(res.base64);
            return new Response(method === 'HEAD' ? null : bytes, {
              status: 200,
              headers: { 'Content-Type': name.endsWith('.json') ? 'application/json' : 'application/octet-stream' },
            });
          }
          return new Response('Not found', { status: 404 });
        } catch {
          return new Response('Not found', { status: 404 });
        }
      }

      return nativeFetch(input, init);
    };
  }

  function installGlobals() {
    if (state.initialized) return;
    state.initialized = true;

    window.toastr = {
      info: (m) => showToast(String(m || '')),
      success: (m) => showToast(String(m || '')),
      warning: (m) => showToast(String(m || '')),
      error: (m) => showToast(String(m || '')),
      clear: () => {},
    };

    const context = {
      get chat() { return state.chat; },
      set chat(next) {
        state.chat = Array.isArray(next) ? next : [];
        rebuildChatDom();
      },
      get chatId() { return state.chatId; },
      getCurrentChatId() { return state.chatId; },
      get name1() { return state.protagonistName; },
      get name2() { return state.narratorName; },
      characterId: 0,
      get characters() {
        return [{
          name: state.narratorName,
          avatar: 'antigravity-gm.png',
          description: '',
          personality: '',
          scenario: '',
          first_mes: '',
          data: { name: state.narratorName, extensions: {} },
        }];
      },
      groupId: null,
      groups: [],
      get chatMetadata() { return state.chatMetadata; },
      set chatMetadata(v) { state.chatMetadata = v && typeof v === 'object' ? v : {}; },
      get chat_metadata() { return state.chatMetadata; },
      set chat_metadata(v) { state.chatMetadata = v && typeof v === 'object' ? v : {}; },
      extensionPrompts: state.extensionPrompts,
      setExtensionPrompt(key, value, position = 1, depth = 0, scan = false, role = 0) {
        const k = String(key || '').trim();
        if (!k) return;
        const text = String(value ?? '');
        if (!text) delete state.extensionPrompts[k];
        else {
          state.extensionPrompts[k] = {
            identifier: k,
            value: text,
            position: Number(position) || 0,
            depth: Number(depth) || 0,
            scan: Boolean(scan),
            role: Number(role) || 0,
          };
        }
        syncPromptDebounced(k, text, position, depth);
      },
      getRequestHeaders() {
        return { 'Content-Type': 'application/json', 'X-CSRF-Token': 'igs-mcp-bridge' };
      },
      async saveChat() { persistChatDebounced(); return true; },
      async saveChatConditional() { persistChatDebounced(); return true; },
      async saveMetadata() { persistChatDebounced(); return true; },
      saveMetadataDebounced() { persistChatDebounced(); },
      eventSource,
      event_types,
      eventTypes: event_types,
      powerUserSettings: { persona_description: '' },
      extensionSettings: {},
      async generate() { return ''; },
      async executeSlashCommandsWithOptions(cmd) { return handleSlashCommand(cmd); },
      async executeSlashCommands(cmd) { return handleSlashCommand(cmd); },
    };

    window.SillyTavern = { getContext: () => context };
    window.eventSource = eventSource;
    window.event_types = event_types;

    function parseRange(range) {
      const total = state.chat.length;
      if (!total) return [];
      if (typeof range === 'number') {
        const idx = range < 0 ? total + range : range;
        return idx >= 0 && idx < total ? [idx] : [];
      }
      const raw = String(range ?? '').trim();
      if (!raw || raw === 'all') return Array.from({ length: total }, (_, i) => i);
      const norm = raw.replace(/\{\{lastMessageId\}\}/gi, String(total - 1));
      if (/^-?\d+$/.test(norm)) {
        const n = Number(norm);
        const idx = n < 0 ? total + n : n;
        return idx >= 0 && idx < total ? [idx] : [];
      }
      const m = /^(\d+)\s*-\s*(\d+)$/.exec(norm);
      if (m) {
        const s = Math.max(0, Number(m[1]));
        const e = Math.min(total - 1, Number(m[2]));
        const out = [];
        for (let i = s; i <= e; i++) out.push(i);
        return out;
      }
      return Array.from({ length: total }, (_, i) => i);
    }

    window.TavernHelper = {
      getLastMessageId: () => state.chat.length - 1,
      getChatMessages: (range = '0-{{lastMessageId}}') =>
        parseRange(range).map((i) => {
          const msg = state.chat[i];
          return {
            message_id: i,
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
        }),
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
      triggerSlash: (cmd) => handleSlashCommand(cmd),
      eventOn: (ev, fn) => {
        eventSource.on(ev, fn);
        return () => eventSource.removeListener(ev, fn);
      },
      eventEmit: (ev, ...args) => eventSource.emit(ev, ...args),
      eventRemoveListener: (ev, fn) => eventSource.removeListener(ev, fn),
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
        for (const id of Array.isArray(ids) ? ids : []) context.setExtensionPrompt(id, '');
      },
      getVariables: () => ({}),
    };

    const sendBtn = document.getElementById('send_but');
    const textarea = document.getElementById('send_textarea');
    if (sendBtn && textarea) {
      sendBtn.addEventListener('click', (ev) => {
        ev.preventDefault();
        const text = textarea.value;
        if (!String(text || '').trim()) return;
        textarea.value = '';
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        void dispatchUserInput(text);
      });
    }

    installFetchInterceptor();
  }

  function applyFullChatPayload(payload, { emitEvents = true } = {}) {
    if (!payload) return;
    const prevSave = state.activeSave;
    const prevLen = state.chat.length;
    const prevGenerating = state.generating;

    state.activeSave = String(payload.activeSave || state.activeSave || '默认舞台');
    state.chatId = String(payload.chatId || `antigravity-save:${state.activeSave}`);
    state.protagonistName = String(payload.protagonistName || '主角');
    state.narratorName = String(payload.narratorName || '反重力跑团');
    state.chatMetadata = payload.chatMetadata && typeof payload.chatMetadata === 'object' ? payload.chatMetadata : {};
    state.chat = Array.isArray(payload.messages) ? payload.messages : [];
    state.lastRevision = Number(payload.revision ?? state.lastRevision);
    setStopVisible(Boolean(payload.generating));
    rebuildChatDom();

    if (!emitEvents || !state.igsLoaded) return;
    if (state.activeSave !== prevSave) {
      eventSource.emit(event_types.CHAT_CHANGED, state.chatId);
    } else if (state.chat.length > prevLen) {
      const lastId = state.chat.length - 1;
      eventSource.emit(event_types.MESSAGE_RECEIVED, lastId);
      if (prevGenerating && !state.generating) {
        eventSource.emit(event_types.GENERATION_ENDED, state.chat.length);
      }
    } else if (prevGenerating && !state.generating) {
      eventSource.emit(event_types.GENERATION_ENDED, state.chat.length);
    }
  }

  async function ensureIgsEngineLoaded() {
    installGlobals();
    if (state.igsLoaded && window.IGS) return true;
    if (state.igsLoadingPromise) return state.igsLoadingPromise;

    state.igsLoadingPromise = (async () => {
      // Inject IGS stylesheet once
      if (!document.getElementById('igs-cdn-css')) {
        const link = document.createElement('link');
        link.id = 'igs-cdn-css';
        link.rel = 'stylesheet';
        link.href = `${IGS_CDN_BASE}/igs.bundle.css`;
        document.head.appendChild(link);
      }
      await import(`${IGS_CDN_BASE}/igs.bundle.js`);
      eventSource.emit(event_types.APP_READY);
      state.igsLoaded = true;
      return Boolean(window.IGS);
    })();

    try {
      return await state.igsLoadingPromise;
    } finally {
      state.igsLoadingPromise = null;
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

  function isIgsReaderOpen() {
    return Boolean(document.querySelector('#igs-overlay, [data-igs-reader="1"], .igs-reader-overlay, #igs-reader-root, .igs-stage-overlay'));
  }

  async function openRealIgsStage(payload) {
    applyFullChatPayload(payload, { emitEvents: false });
    const ok = await ensureIgsEngineLoaded();
    if (!ok || !window.IGS) {
      throw new Error('IGS 引擎未初始化');
    }
    eventSource.emit(event_types.CHAT_CHANGED, state.chatId);
    const hasFloors = state.chat.length > 0;
    const targetId = hasFloors ? findLastReadableAiMessageId() : 0;
    const mode = 'web';
    if (targetId != null && typeof window.IGS.openViewerFromMessage === 'function') {
      await window.IGS.openViewerFromMessage(targetId, mode, {
        replaceActive: isIgsReaderOpen(),
        skipTitle: hasFloors,
      });
      return true;
    }
    if (typeof window.IGS.openLatestAvailable === 'function') {
      await window.IGS.openLatestAvailable(mode);
      return true;
    }
    throw new Error(`IGS API 不匹配 (${Object.keys(window.IGS).slice(0, 8).join(',')})`);
  }

  return {
    get isLoaded() {
      return state.igsLoaded;
    },
    applyFullChatPayload,
    openRealIgsStage,
  };
}
