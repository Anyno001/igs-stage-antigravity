import {
  App,
  applyDocumentTheme,
} from '@modelcontextprotocol/ext-apps';
import { createMcpTavernBridge } from './mcp-tavern-shim.js';

const app = new App({ name: 'igs-stage', version: '1.4.0' }, {});

const state = {
  connected: false,
  caps: {
    serverTools: false,
    message: false,
    updateModelContext: false,
    openLinks: false,
  },
  snapshot: null,
  inFlightIds: new Set(),
  pollTimer: null,
  helloTimer: null,
  polling: false,
  paperOverride: null, // 'light' | 'dark' | null
  mobileHostReady: false,
  mobileHostVersion: '',
  lastSyncedRevision: -1,
  syncingFull: false,
  switchingSave: null,
  confirmDeleteSave: null,
  embeddedOpen: false,
  mcpLoading: false,
  mcpError: '',
  mcpMessages: [],
  mcpIndex: -1,
  mcpRevision: -1,
  mcpSending: false,
};

let toastTimer = null;

function $(id) {
  return document.getElementById(id);
}

function showToast(msg) {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2000);
}

function pad2(n) {
  return String(Math.max(0, Number(n) || 0)).padStart(2, '0');
}

function formatTime(ts) {
  try {
    const d = new Date(ts);
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  } catch {
    return '';
  }
}

function formatShortDate(ts) {
  const n = Number(ts);
  if (!n || n <= 0) return '';
  try {
    const d = new Date(n);
    const now = new Date();
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    if (sameDay) return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    return `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}`;
  } catch {
    return '';
  }
}

function setPaperTheme(mode) {
  const normalized = mode === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-paper', normalized);
  applyDocumentTheme(normalized);
  const toggleBtn = $('btn-paper-toggle');
  if (toggleBtn) toggleBtn.textContent = normalized === 'dark' ? '浅纸' : '暗刊';
}

function applyTheme(ctx) {
  if (state.paperOverride) {
    setPaperTheme(state.paperOverride);
    return;
  }
  const hostTheme = ctx?.theme === 'dark' ? 'dark' : 'light';
  setPaperTheme(hostTheme);
}

function postToTopHost(msg) {
  try {
    if (window.top && window.top !== window) {
      window.top.postMessage(msg, '*');
    }
  } catch { /* ignore */ }
  try {
    if (window.parent && window.parent !== window && window.parent !== window.top) {
      window.parent.postMessage(msg, '*');
    }
  } catch { /* ignore */ }
}

async function callTool(name, args = {}) {
  if (!state.caps.serverTools) return null;
  const res = await app.callServerTool({ name, arguments: args });
  return res?.structuredContent || null;
}

const tavernBridge = createMcpTavernBridge({
  callTool,
  showToast,
  async sendUserMessage(text, saveName) {
    if (!state.caps.message) {
      showToast('请在对话内打开本面板以直接发送');
      return false;
    }
    const res = await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text }],
    });
    if (res?.isError) {
      showToast('发送受阻，请稍后重试');
      return false;
    }
    const nextSnap = await callTool('bridge_user_send_from_app', {
      text,
      saveName: saveName || state.snapshot?.activeSave,
    });
    if (nextSnap) applySnapshot(nextSnap);
    showToast('已送入对话');
    return true;
  },
});

async function syncFullChatToMobileHost(force = false) {
  if (!state.mobileHostReady || !state.caps.serverTools || state.syncingFull) return;
  const curRev = Number(state.snapshot?.revision ?? -1);
  if (!force && curRev >= 0 && curRev === state.lastSyncedRevision) return;
  state.syncingFull = true;
  try {
    const payload = await callTool('bridge_get_full_chat');
    if (payload) {
      state.lastSyncedRevision = Number(payload.revision ?? curRev);
      postToTopHost({
        type: 'igs-mobile-sync',
        payload: {
          ...payload,
          lanStageUrl: state.snapshot?.lanStageUrl || '',
        },
      });
    }
  } catch {
    // Retry on next poll
  } finally {
    state.syncingFull = false;
  }
}

async function forwardOutgoingItem(item) {
  if (!item || !item.id || state.inFlightIds.has(item.id)) return;
  if (!state.caps.message) {
    showToast('请在对话侧栏内打开以直发消息');
    return;
  }
  state.inFlightIds.add(item.id);
  try {
    const res = await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: item.text }],
    });
    if (res?.isError) {
      showToast('发送受阻，请稍后重试');
      return;
    }
    const nextSnap = await callTool('bridge_ack_outgoing', { id: item.id, status: 'sent' });
    if (nextSnap) applySnapshot(nextSnap);
    showToast('已送入对话');
  } catch (err) {
    showToast(`转发失败：${err?.message || err}`);
  } finally {
    state.inFlightIds.delete(item.id);
  }
}

async function discardOutgoingItem(id) {
  const nextSnap = await callTool('bridge_ack_outgoing', { id, status: 'discarded' });
  if (nextSnap) applySnapshot(nextSnap);
}

async function attachStageModelContext(saveName) {
  if (!state.caps.updateModelContext) return;
  const target = String(saveName || state.snapshot?.activeSave || '默认舞台').trim();
  try {
    await app.updateModelContext({
      content: [
        {
          type: 'text',
          text: `[IGS 舞台已连接] 当前舞台对话：「${target}」。请在本轮及后续回复中直接进入 IGS 演出模式：先读取 igs_get_stage_prompt（如尚未同步），开始写作前调用 igs_begin_turn，完成后调用 igs_push_turn(saveName="${target}") 将本轮正文推入舞台。`,
        },
      ],
    });
  } catch {
    // Ignore if host rejects context update outside conversation
  }
}

async function checkLocalStageReachable(baseUrl) {
  const clean = String(baseUrl || 'http://127.0.0.1:17420').replace(/\/+$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 550);
  try {
    const res = await fetch(`${clean}/bridge/health`, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });
    return Boolean(res && res.ok);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function parseIgsBlocks(rawText) {
  const lines = String(rawText || '').split(/\r?\n/);
  const blocks = [];
  let scene = '';
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const sceneM = /^\[igs-scene:([^\]]+)\]$/i.exec(line);
    if (sceneM) {
      const parts = sceneM[1].split('|').map((s) => s.trim());
      scene = [parts[0], parts[1], parts[2]].filter(Boolean).join(' · ');
      continue;
    }
    const charM = /^\[igs-char:([^\]]+)\]$/i.exec(line);
    if (charM) {
      const parts = charM[1].split('|');
      blocks.push({
        type: 'char',
        speaker: (parts[0] || '').trim(),
        mood: (parts[1] || '').trim(),
        text: parts.slice(3).join('|').trim() || (parts[2] || '').trim(),
      });
      continue;
    }
    const thoughtM = /^\[igs-thought:([^\]]+)\]$/i.exec(line);
    if (thoughtM) {
      const parts = thoughtM[1].split('|');
      blocks.push({
        type: 'thought',
        speaker: (parts[0] || '').trim(),
        text: parts.slice(3).join('|').trim() || (parts[2] || '').trim(),
      });
      continue;
    }
    if (/^\[igs-[a-z0-9_-]+:[^\]]*\]$/i.test(line)) continue;
    blocks.push({ type: 'narration', text: line });
  }
  return { scene, blocks };
}

function renderMcpStage() {
  const bodyEl = $('mcp-body');
  const sceneEl = $('mcp-scene');
  const floorEl = $('mcp-floor');
  const prevBtn = $('mcp-prev');
  const nextBtn = $('mcp-next');
  if (!bodyEl) return;

  const msgs = state.mcpMessages;
  const total = msgs.length;
  if (total > 0 && (state.mcpIndex < 0 || state.mcpIndex >= total)) {
    state.mcpIndex = total - 1;
  }

  if (floorEl) floorEl.textContent = total > 0 ? `${state.mcpIndex + 1} / ${total}` : '0 / 0';
  if (prevBtn) prevBtn.disabled = state.mcpIndex <= 0;
  if (nextBtn) nextBtn.disabled = state.mcpIndex >= total - 1;

  bodyEl.innerHTML = '';
  if (state.mcpLoading && total === 0) {
    if (sceneEl) sceneEl.textContent = state.snapshot?.activeSave || '';
    const loading = document.createElement('div');
    loading.className = 'mcp-empty';
    loading.textContent = '正在载入对话楼层…';
    bodyEl.appendChild(loading);
    return;
  }
  if (state.mcpError && total === 0) {
    if (sceneEl) sceneEl.textContent = '载入失败';
    const errEl = document.createElement('div');
    errEl.className = 'mcp-empty';
    errEl.textContent = state.mcpError;
    bodyEl.appendChild(errEl);
    return;
  }
  if (total === 0) {
    if (sceneEl) sceneEl.textContent = state.snapshot?.generating ? '正在演出中…' : (state.snapshot?.activeSave || '');
    const empty = document.createElement('div');
    empty.className = 'mcp-empty';
    empty.textContent = state.snapshot?.generating ? '正在生成本轮演出…' : '暂无楼层，直接输入即可开始';
    bodyEl.appendChild(empty);
    return;
  }

  const cur = msgs[state.mcpIndex];
  const parsed = parseIgsBlocks(cur?.mes || '');
  if (sceneEl) {
    sceneEl.textContent = state.snapshot?.generating
      ? '正在生成下一轮…'
      : (parsed.scene || (cur?.is_user ? '玩家输入' : cur?.name || ''));
  }

  if (cur?.is_user) {
    const u = document.createElement('div');
    u.className = 'mcp-user';
    u.textContent = cur.mes || '';
    bodyEl.appendChild(u);
    return;
  }

  for (const b of parsed.blocks) {
    if (b.type === 'char') {
      const card = document.createElement('div');
      card.className = 'mcp-char';
      const head = document.createElement('div');
      head.className = 'mcp-char-head';
      const sp = document.createElement('span');
      sp.className = 'mcp-speaker';
      sp.textContent = b.speaker || '角色';
      head.appendChild(sp);
      if (b.mood) {
        const md = document.createElement('span');
        md.className = 'mcp-mood';
        md.textContent = b.mood;
        head.appendChild(md);
      }
      const txt = document.createElement('div');
      txt.className = 'mcp-speech';
      txt.textContent = b.text;
      card.append(head, txt);
      bodyEl.appendChild(card);
    } else if (b.type === 'thought') {
      const th = document.createElement('div');
      th.className = 'mcp-thought';
      th.textContent = b.speaker ? `${b.speaker}：${b.text}` : b.text;
      bodyEl.appendChild(th);
    } else {
      const nar = document.createElement('div');
      nar.className = 'mcp-narration';
      nar.textContent = b.text;
      bodyEl.appendChild(nar);
    }
  }
}

async function refreshMcpStageMessages(force = false) {
  if (!state.caps.serverTools) {
    state.mcpLoading = false;
    state.mcpError = '当前面板未连接服务端工具，请重新打开面板';
    renderMcpStage();
    return;
  }
  const curRev = Number(state.snapshot?.revision ?? -1);
  if (!force && curRev >= 0 && curRev === state.mcpRevision && state.mcpMessages.length > 0) return;
  state.mcpLoading = true;
  state.mcpError = '';
  if (state.mcpMessages.length === 0) renderMcpStage();
  try {
    const payload = await callTool('bridge_get_full_chat');
    if (payload && Array.isArray(payload.messages)) {
      const prevLen = state.mcpMessages.length;
      state.mcpMessages = payload.messages;
      state.mcpRevision = Number(payload.revision ?? curRev);
      if (force || state.mcpMessages.length > prevLen || state.mcpIndex < 0) {
        state.mcpIndex = Math.max(0, state.mcpMessages.length - 1);
      }
    } else {
      state.mcpMessages = [];
    }
  } catch (err) {
    state.mcpError = `读取失败：${err?.message || err}`;
  } finally {
    state.mcpLoading = false;
    renderMcpStage();
  }
}

async function openFallbackMcpStage() {
  const rootEl = $('root');
  const wrap = $('embedded-stage');
  const titleEl = $('embedded-title');
  if (titleEl) titleEl.textContent = state.snapshot?.activeSave || 'IGS 舞台';
  if (rootEl) rootEl.hidden = true;
  if (wrap) wrap.hidden = false;
  state.embeddedOpen = true;
  state.mcpMessages = [];
  state.mcpIndex = -1;
  state.mcpRevision = -1;
  state.mcpLoading = true;
  state.mcpError = '';
  renderMcpStage();
  await refreshMcpStageMessages(true);
}

async function openEmbeddedStage() {
  void attachStageModelContext(state.snapshot?.activeSave);
  const btnCn = document.querySelector('#btn-open-embedded .menu-primary-cn');
  const origLabel = btnCn ? btnCn.textContent : '内置舞台';
  if (btnCn) btnCn.textContent = '加载 IGS 引擎…';
  showToast('正在加载完整 IGS 舞台…');
  try {
    const payload = await callTool('bridge_get_full_chat');
    if (!payload) throw new Error('未能读取对话数据');
    await tavernBridge.openRealIgsStage(payload);
  } catch (err) {
    const reason = err?.message || String(err);
    console.warn('[igs-stage ui] real IGS engine failed, falling back to lightweight stage:', err);
    showToast(`完整引擎降级：${reason}`);
    await openFallbackMcpStage();
  } finally {
    if (btnCn) btnCn.textContent = origLabel;
  }
}

function closeEmbeddedStage() {
  const rootEl = $('root');
  const wrap = $('embedded-stage');
  if (wrap) wrap.hidden = true;
  if (rootEl) rootEl.hidden = false;
  state.embeddedOpen = false;
}

async function selectSave(saveName) {
  if (!saveName || saveName === state.snapshot?.activeSave || state.switchingSave === saveName) return;
  state.switchingSave = saveName;
  state.confirmDeleteSave = null;
  try {
    const snap = await callTool('bridge_switch_save', { saveName });
    if (snap) {
      applySnapshot(snap);
      if (state.mobileHostReady) void syncFullChatToMobileHost(true);
    }
    void attachStageModelContext(saveName);
    showToast(`已切换：${saveName}`);
  } finally {
    state.switchingSave = null;
  }
}

async function createSave(saveName) {
  const cleaned = String(saveName || '').trim();
  if (!cleaned) return;
  const snap = await callTool('bridge_create_save', { saveName: cleaned });
  if (snap) {
    applySnapshot(snap);
    if (state.mobileHostReady) void syncFullChatToMobileHost(true);
  }
  showToast(`已新建：${cleaned}`);
}

async function deleteSave(saveName) {
  if (!saveName) return;
  state.confirmDeleteSave = null;
  const snap = await callTool('bridge_delete_save', { saveName });
  if (snap) {
    applySnapshot(snap);
    if (state.mobileHostReady) void syncFullChatToMobileHost(true);
  }
  showToast(`已删除：${saveName}`);
}

function buildSaveEntries(snap) {
  if (Array.isArray(snap.saveSummaries) && snap.saveSummaries.length > 0) {
    return snap.saveSummaries;
  }
  const active = snap.activeSave || '默认舞台';
  const list = Array.isArray(snap.saves) && snap.saves.length > 0 ? snap.saves : [active];
  return list.map((name) => ({
    saveName: name,
    protagonistName: name === active ? snap.protagonistName || '' : '',
    messageCount: name === active ? Number(snap.messageCount || 0) : 0,
    updatedAt: 0,
    active: name === active,
  }));
}

function renderSnapshot(snap) {
  if (!snap) return;

  const desktopN = Number(snap.stageClientsCount) || 0;
  const statusWrap = $('stage-status');
  const statusLbl = $('stage-status-label');
  if (statusWrap && statusLbl) {
    const online = state.mobileHostReady || desktopN > 0;
    statusWrap.className = `status-text ${online ? 'on' : 'off'}`;
    if (state.mobileHostReady && desktopN > 0) {
      statusLbl.textContent = `已连 ${desktopN + 1}`;
    } else if (state.mobileHostReady) {
      statusLbl.textContent = '全屏就绪';
    } else if (desktopN > 0) {
      statusLbl.textContent = `大屏在线`;
    } else {
      statusLbl.textContent = '未连接';
    }
  }

  const issueNo = $('issue-no');
  if (issueNo) issueNo.textContent = `第${pad2(snap.messageCount ?? 0)}楼`;

  const saveTitle = $('save-title');
  if (saveTitle) saveTitle.textContent = snap.activeSave || '默认舞台';

  const embeddedTitle = $('embedded-title');
  if (embeddedTitle) embeddedTitle.textContent = snap.activeSave || 'IGS 舞台';

  const heroEl = $('stat-hero');
  if (heroEl) {
    const hero = String(snap.protagonistName || '').trim();
    if (hero && hero !== '-' && hero !== '主角') {
      heroEl.textContent = hero;
      heroEl.hidden = false;
    } else {
      heroEl.hidden = true;
    }
  }

  const primaryCn = document.querySelector('#btn-open-embedded .menu-primary-cn');
  if (primaryCn) {
    primaryCn.textContent = state.mobileHostReady ? '拉起全屏舞台' : '内置舞台';
  }

  // Render conversation / save directory list
  const entries = buildSaveEntries(snap);
  const saveCount = $('save-count');
  if (saveCount) saveCount.textContent = pad2(entries.length);

  const saveList = $('save-list');
  if (saveList) {
    saveList.innerHTML = '';
    entries.forEach((entry, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `save-item${entry.active ? ' is-active' : ''}`;
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', entry.active ? 'true' : 'false');

      const idxEl = document.createElement('span');
      idxEl.className = 'save-idx';
      idxEl.textContent = pad2(idx + 1);

      const mainEl = document.createElement('span');
      mainEl.className = 'save-main';

      const nameEl = document.createElement('span');
      nameEl.className = 'save-name';
      nameEl.textContent = entry.saveName;
      mainEl.appendChild(nameEl);

      const subParts = [];
      const hero = String(entry.protagonistName || '').trim();
      if (hero && hero !== '-' && hero !== '主角') subParts.push(hero);
      const timeLbl = formatShortDate(entry.updatedAt);
      if (timeLbl) subParts.push(timeLbl);
      if (subParts.length > 0) {
        const subEl = document.createElement('span');
        subEl.className = 'save-sub';
        subEl.textContent = subParts.join(' · ');
        mainEl.appendChild(subEl);
      }

      const rightEl = document.createElement('span');
      rightEl.className = 'save-right';

      const floorsEl = document.createElement('span');
      floorsEl.className = 'save-floors';
      floorsEl.textContent = `${Number(entry.messageCount || 0)}楼`;
      rightEl.appendChild(floorsEl);

      if (entry.active) {
        const badgeEl = document.createElement('span');
        badgeEl.className = 'save-badge';
        badgeEl.textContent = '当前';
        rightEl.appendChild(badgeEl);
      } else if (entry.deletable) {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        const isConfirm = state.confirmDeleteSave === entry.saveName;
        delBtn.className = `save-del${isConfirm ? ' is-confirm' : ''}`;
        delBtn.textContent = isConfirm ? '确认?' : '×';
        delBtn.title = isConfirm ? '再次点击确认删除' : '删除此对话';
        delBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (state.confirmDeleteSave === entry.saveName) {
            void deleteSave(entry.saveName);
          } else {
            state.confirmDeleteSave = entry.saveName;
            renderSnapshot(state.snapshot);
          }
        });
        rightEl.appendChild(delBtn);
      }

      btn.append(idxEl, mainEl, rightEl);
      btn.addEventListener('click', () => {
        void selectSave(entry.saveName);
      });
      saveList.appendChild(btn);
    });
  }

  // Auto-send pill
  const autoOn = snap.prefs?.autoSend !== false;
  const autoState = $('auto-state');
  if (autoState) {
    autoState.textContent = autoOn ? '开' : '关';
    autoState.className = `util-pill ${autoOn ? 'is-on' : ''}`;
  }

  // Pending outgoing messages (only shown when non-empty)
  const pending = Array.isArray(snap.pendingOutgoing) ? snap.pendingOutgoing : [];
  const pendingSection = $('pending-section');
  const pendingCount = $('pending-count');
  const pendingList = $('pending-list');
  if (pendingSection) pendingSection.hidden = pending.length === 0;
  if (pendingCount) pendingCount.textContent = pad2(pending.length);

  if (pendingList) {
    pendingList.innerHTML = '';
    for (const item of pending) {
      const row = document.createElement('div');
      row.className = 'msg-row';

      const textEl = document.createElement('div');
      textEl.className = 'msg-text';
      textEl.textContent = item.text;

      const foot = document.createElement('div');
      foot.className = 'msg-foot';

      const timeEl = document.createElement('span');
      timeEl.textContent = formatTime(item.createdAt);

      const acts = document.createElement('div');
      acts.className = 'msg-actions';

      const sendBtn = document.createElement('button');
      sendBtn.className = 'act-link spot';
      sendBtn.type = 'button';
      sendBtn.textContent = '发进对话';
      sendBtn.addEventListener('click', () => forwardOutgoingItem(item));

      const dropBtn = document.createElement('button');
      dropBtn.className = 'act-link';
      dropBtn.type = 'button';
      dropBtn.textContent = '忽略';
      dropBtn.addEventListener('click', () => discardOutgoingItem(item.id));

      acts.append(sendBtn, dropBtn);
      foot.append(timeEl, acts);
      row.append(textEl, foot);
      pendingList.appendChild(row);
    }
  }
}

function applySnapshot(snap) {
  if (!snap || typeof snap !== 'object') return;
  const prevRev = state.snapshot?.revision;
  state.snapshot = snap;
  renderSnapshot(snap);

  if (state.mobileHostReady && snap.revision !== prevRev) {
    void syncFullChatToMobileHost(false);
  }

  if (state.embeddedOpen && snap.revision !== prevRev) {
    void refreshMcpStageMessages(false);
  }

  if (tavernBridge.isLoaded && snap.revision !== prevRev) {
    void callTool('bridge_get_full_chat')
      .then((payload) => {
        if (payload) tavernBridge.applyFullChatPayload(payload, { emitEvents: true });
      })
      .catch(() => {});
  }

  if (snap.prefs?.autoSend !== false && state.caps.message && Array.isArray(snap.pendingOutgoing)) {
    const firstPending = snap.pendingOutgoing.find((item) => !state.inFlightIds.has(item.id));
    if (firstPending) {
      void forwardOutgoingItem(firstPending);
    }
  }
}

async function pollOnce() {
  if (state.polling || !state.caps.serverTools) return;
  state.polling = true;
  try {
    const snap = await callTool('bridge_poll_state');
    if (snap) applySnapshot(snap);
  } catch {
    // Silent retry next tick
  } finally {
    state.polling = false;
  }
}

function startPolling() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = setInterval(pollOnce, 1200);
}

function startMobileHandshake() {
  const sendHello = () => {
    postToTopHost({
      type: 'igs-mobile-bridge-hello',
      version: '1.4.0',
      caps: { ...state.caps },
      activeSave: state.snapshot?.activeSave || '',
      lanStageUrl: state.snapshot?.lanStageUrl || '',
    });
  };
  sendHello();
  if (state.helloTimer) clearInterval(state.helloTimer);
  state.helloTimer = setInterval(sendHello, 3000);
}

// Listen for messages from top-level mobile userscript & theme sync
window.addEventListener('message', async (ev) => {
  const data = ev?.data;
  if (!data || typeof data !== 'object' || typeof data.type !== 'string') return;

  // 1. oat-cream.user.js theme sync
  if (data.type === 'agy-cream-theme-sync') {
    if (!state.paperOverride && (data.mode === 'dark' || data.mode === 'light')) {
      setPaperTheme(data.mode);
    }
    const p = data.palette;
    if (data.enabled && p && typeof p === 'object') {
      const root = document.documentElement;
      if (p.bgPage) root.style.setProperty('--paper', p.bgPage);
      if (p.bgSubtle) root.style.setProperty('--paper-alt', p.bgSubtle);
      if (p.fgPrimary) root.style.setProperty('--ink', p.fgPrimary);
      if (p.fgSecondary) root.style.setProperty('--ink-mid', p.fgSecondary);
      if (p.fgMuted) root.style.setProperty('--ink-muted', p.fgMuted);
      if (p.accent) {
        root.style.setProperty('--spot', p.accent);
        root.style.setProperty('--accent-dot', p.accent);
      }
      if (p.accentFg) root.style.setProperty('--spot-ink', p.accentFg);
    }
    return;
  }

  // 2. Top-level igs-stage-mobile.user.js handshake
  if (data.type === 'igs-mobile-host-ready') {
    const wasReady = state.mobileHostReady;
    state.mobileHostReady = true;
    state.mobileHostVersion = String(data.version || '');
    if (state.snapshot) renderSnapshot(state.snapshot);
    if (!wasReady || data.wantSync) {
      void syncFullChatToMobileHost(true);
    }
    return;
  }

  if (data.type === 'igs-mobile-request-sync') {
    state.mobileHostReady = true;
    void syncFullChatToMobileHost(true);
    return;
  }

  if (data.type === 'igs-mobile-user-send') {
    const text = String(data.text || '').trim();
    const reqId = data.reqId || '';
    if (!text) return;
    if (!state.caps.message) {
      postToTopHost({
        type: 'igs-mobile-user-send-ack',
        reqId,
        ok: false,
        error: '请在对话右侧栏打开 IGS 舞台标签页',
      });
      return;
    }
    try {
      const res = await app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text }],
      });
      if (res?.isError) {
        postToTopHost({ type: 'igs-mobile-user-send-ack', reqId, ok: false, error: '对话拒绝了发送请求' });
        return;
      }
      const nextSnap = await callTool('bridge_user_send_from_app', {
        text,
        saveName: data.saveName || state.snapshot?.activeSave,
      });
      if (nextSnap) applySnapshot(nextSnap);
      postToTopHost({ type: 'igs-mobile-user-send-ack', reqId, ok: true });
      showToast('已送入对话');
    } catch (err) {
      postToTopHost({
        type: 'igs-mobile-user-send-ack',
        reqId,
        ok: false,
        error: err?.message || String(err),
      });
    }
    return;
  }

  if (data.type === 'igs-mobile-extension-prompt') {
    if (!data.key) return;
    const nextSnap = await callTool('bridge_sync_prompt_from_app', {
      key: String(data.key),
      value: String(data.value ?? ''),
      position: Number(data.position ?? 1),
      depth: Number(data.depth ?? 0),
    });
    if (nextSnap) applySnapshot(nextSnap);
    return;
  }

  if (data.type === 'igs-mobile-save-chat') {
    const nextSnap = await callTool('bridge_save_chat_from_app', {
      chatId: data.chatId,
      saveName: data.saveName,
      chatMetadata: data.chatMetadata,
    });
    if (nextSnap) applySnapshot(nextSnap);
    return;
  }

  if (data.type === 'igs-mobile-switch-save' && data.saveName) {
    const nextSnap = await callTool('bridge_switch_save', { saveName: String(data.saveName) });
    if (nextSnap) {
      applySnapshot(nextSnap);
      void syncFullChatToMobileHost(true);
    }
    return;
  }

  if (data.type === 'igs-mobile-push-demo') {
    const nextSnap = await callTool('bridge_push_demo');
    if (nextSnap) {
      applySnapshot(nextSnap);
      void syncFullChatToMobileHost(true);
    }
  }
});

function isMobileClient() {
  return /Android|iPhone|iPad|iPod|Mobile|HarmonyOS/i.test(navigator.userAgent || '');
}

async function copyTextSafe(text) {
  const value = String(text || '').trim();
  if (!value) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch { /* fallback below */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, value.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return Boolean(ok);
  } catch {
    return false;
  }
}

function getShareableStageUrl() {
  const lan = String(state.snapshot?.lanStageUrl || '').trim();
  if (lan) return lan;
  const base = String(state.snapshot?.stageUrl || '').trim().replace(/\/+$/, '');
  return base ? `${base}/stage` : '';
}

async function openExternalStage() {
  const lanUrl = getShareableStageUrl();
  void attachStageModelContext(state.snapshot?.activeSave);

  if (isMobileClient()) {
    if (!lanUrl) {
      showToast('未获取到舞台地址');
      return;
    }
    if (state.caps.openLinks && typeof app.openLink === 'function') {
      try {
        const res = await app.openLink({ url: lanUrl });
        if (!res?.isError) {
          showToast('已拉起手机浏览器');
          return;
        }
      } catch { /* fallback below */ }
    }
    const win = window.open(lanUrl, '_blank', 'noopener');
    if (win) {
      showToast('已拉起手机浏览器');
      return;
    }
    const copied = await copyTextSafe(lanUrl);
    showToast(copied ? `已复制：${lanUrl}` : lanUrl);
    return;
  }

  const snap = await callTool('bridge_open_browser');
  if (snap) applySnapshot(snap);
  showToast('已在外部浏览器打开');
}

function wireControls() {
  $('btn-paper-toggle')?.addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-paper') === 'dark' ? 'dark' : 'light';
    state.paperOverride = cur === 'dark' ? 'light' : 'dark';
    setPaperTheme(state.paperOverride);
  });

  $('btn-open-embedded')?.addEventListener('click', async () => {
    await openEmbeddedStage();
  });

  $('mcp-prev')?.addEventListener('click', () => {
    if (state.mcpIndex > 0) {
      state.mcpIndex -= 1;
      renderMcpStage();
    }
  });

  $('mcp-next')?.addEventListener('click', () => {
    if (state.mcpIndex < state.mcpMessages.length - 1) {
      state.mcpIndex += 1;
      renderMcpStage();
    }
  });

  $('mcp-composer')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const input = $('mcp-input');
    const text = String(input?.value || '').trim();
    if (!text || state.mcpSending) return;
    if (!state.caps.message) {
      showToast('请在对话内打开本面板以直接发送');
      return;
    }
    state.mcpSending = true;
    try {
      const res = await app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text }],
      });
      if (res?.isError) {
        showToast('发送受阻，请稍后重试');
        return;
      }
      if (input) input.value = '';
      const nextSnap = await callTool('bridge_user_send_from_app', {
        text,
        saveName: state.snapshot?.activeSave,
      });
      if (nextSnap) applySnapshot(nextSnap);
      await refreshMcpStageMessages(true);
      showToast('已送入对话');
    } catch (err) {
      showToast(`发送失败：${err?.message || err}`);
    } finally {
      state.mcpSending = false;
    }
  });

  $('btn-exit-embedded')?.addEventListener('click', closeEmbeddedStage);

  $('btn-embedded-ext')?.addEventListener('click', () => {
    void openExternalStage();
  });

  $('btn-open-browser')?.addEventListener('click', () => {
    void openExternalStage();
  });

  $('btn-copy-url')?.addEventListener('click', async () => {
    const url = getShareableStageUrl();
    if (!url) {
      showToast('未获取到舞台地址');
      return;
    }
    const ok = await copyTextSafe(url);
    showToast(ok ? `已复制：${url}` : url);
  });

  $('btn-toggle-auto')?.addEventListener('click', async () => {
    const cur = state.snapshot?.prefs?.autoSend !== false;
    const snap = await callTool('bridge_set_prefs', { autoSend: !cur });
    if (snap) applySnapshot(snap);
    showToast(!cur ? '自动发进对话：开' : '自动发进对话：关');
  });

  const newForm = $('new-save-form');
  const newInput = $('new-save-input');
  const closeNewForm = () => {
    if (newForm) newForm.hidden = true;
    if (newInput) newInput.value = '';
  };

  $('btn-new-save')?.addEventListener('click', () => {
    if (!newForm) return;
    newForm.hidden = !newForm.hidden;
    if (!newForm.hidden && newInput) {
      newInput.focus();
    }
  });

  $('btn-cancel-new')?.addEventListener('click', closeNewForm);

  newInput?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') closeNewForm();
  });

  newForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const name = String(newInput?.value || '').trim();
    if (!name) return;
    closeNewForm();
    await createSave(name);
  });
}

app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    applySnapshot(result.structuredContent);
  }
};

app.onhostcontextchanged = (ctx) => {
  applyTheme(ctx);
};

async function init() {
  wireControls();
  await app.connect();
  state.connected = true;
  const caps = app.getHostCapabilities() || {};
  state.caps.serverTools = Boolean(caps.serverTools);
  state.caps.message = Boolean(caps.message);
  state.caps.updateModelContext = Boolean(caps.updateModelContext);
  state.caps.openLinks = Boolean(caps.openLinks);
  applyTheme(app.getHostContext());
  await pollOnce();
  startPolling();
  startMobileHandshake();
}

init().catch((err) => {
  console.error('[igs-stage ui] init failed:', err);
});
