// ==UserScript==
// @name         IGS 演出舞台 · Antigravity 手机页内全屏覆盖
// @namespace    https://gist.github.com/Anyno001/013b0b4997ed3d6647ff93d4e54f27dc
// @version      2.1.0
// @description  零硬编码地址、零弹窗拦截：点击直接在 Antigravity 手机网页内全屏覆盖弹出 IGS 演出舞台，实时同步对话列表与楼层并双向收发。
// @author       Anyno001 / Antigravity Bridge
// @updateURL    https://gist.githubusercontent.com/Anyno001/013b0b4997ed3d6647ff93d4e54f27dc/raw/igs-stage-mobile.user.js
// @downloadURL  https://gist.githubusercontent.com/Anyno001/013b0b4997ed3d6647ff93d4e54f27dc/raw/igs-stage-mobile.user.js
// @match        https://antigravity.google/*
// @match        https://*.antigravity.google/*
// @match        https://antigravity.google.com/*
// @match        https://antigravity.static.usercontent.goog/*
// @match        https://*.antigravity.static.usercontent.goog/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const VERSION = '2.1.0';
  if (window.top !== window.self) return;

  const KEY_FAB_TOP = 'igs_mobile_fab_top_v2';
  const KEY_THEME = 'igs_mobile_theme_v2';
  const KEY_DYNAMIC_URL = 'igs_mobile_dynamic_lan_url_v2';
  const KEY_CUSTOM_URL = 'igs_mobile_custom_stage_url_v2';

  const state = {
    bridgeWin: null,
    bridgeReady: false,
    qrDockActive: false,
    qrDockWin: null,
    open: false,
    theme: String(GM_getValue(KEY_THEME, 'light')) === 'dark' ? 'dark' : 'light',
    lanStageUrl: String(GM_getValue(KEY_DYNAMIC_URL, '') || ''),
    customStageUrl: String(GM_getValue(KEY_CUSTOM_URL, '') || ''),
    activeSave: '',
    saves: [],
    protagonistName: '',
    messages: [],
    currentIndex: -1,
    generating: false,
    sending: false,
  };

  function getActiveFullStageUrl() {
    const custom = String(state.customStageUrl || '').trim();
    if (custom) {
      return /\/stage\/?$/i.test(custom) ? custom : `${custom.replace(/\/+$/, '')}/stage`;
    }
    return String(state.lanStageUrl || '').trim();
  }

  function updateDynamicLanUrl(url) {
    const cleaned = String(url || '').trim();
    if (!cleaned || cleaned.includes('127.0.0.1') || cleaned.includes('localhost')) return;
    if (state.lanStageUrl !== cleaned) {
      state.lanStageUrl = cleaned;
      try { GM_setValue(KEY_DYNAMIC_URL, cleaned); } catch { /* ignore */ }
    }
  }

  function clearNode(el) {
    if (!el) return;
    while (el.firstChild) el.removeChild(el.firstChild);
  }

  function makeEl(tag, cssText, props, children) {
    const el = document.createElement(tag);
    if (cssText) el.style.cssText = cssText;
    if (props && typeof props === 'object') {
      for (const [k, v] of Object.entries(props)) {
        if (v === undefined || v === null) continue;
        if (k === 'text') el.textContent = String(v);
        else if (k.startsWith('on') && typeof v === 'function') {
          el.addEventListener(k.slice(2).toLowerCase(), v);
        } else {
          el.setAttribute(k, String(v));
        }
      }
    }
    if (Array.isArray(children)) {
      for (const c of children) {
        if (c) el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
      }
    }
    return el;
  }

  function showToast(msg) {
    if (!document.body) return;
    let el = document.getElementById('igs-m-toast');
    if (!el) {
      el = makeEl('div', [
        'position:fixed !important',
        'left:50% !important',
        'bottom:78px !important',
        'transform:translateX(-50%) !important',
        'z-index:2147483647 !important',
        'max-width:86vw !important',
        'padding:7px 14px !important',
        'border:none !important',
        'border-radius:999px !important',
        'background:rgba(24,26,31,0.92) !important',
        'color:#faf8f4 !important',
        'font-family:"PingFang SC",system-ui,sans-serif !important',
        'font-size:12px !important',
        'pointer-events:none !important',
        'opacity:0 !important',
        'transition:opacity 0.16s ease !important',
      ].join(';'), { id: 'igs-m-toast' });
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.style.setProperty('opacity', '1', 'important');
    clearTimeout(el.__t);
    el.__t = setTimeout(() => el.style.setProperty('opacity', '0', 'important'), 2000);
  }

  function postToBridge(msg) {
    if (state.bridgeWin) {
      try {
        state.bridgeWin.postMessage(msg, '*');
        return true;
      } catch { /* fall through */ }
    }
    // Broadcast to nested iframes in case bridge iframe reloaded
    const frames = document.querySelectorAll('iframe');
    let sent = false;
    frames.forEach((f) => {
      try {
        if (f.contentWindow) {
          f.contentWindow.postMessage(msg, '*');
          sent = true;
        }
      } catch { /* ignore cross-origin restrictions */ }
    });
    return sent;
  }

  function getPalette() {
    if (state.theme === 'dark') {
      return {
        bg: '#111216',
        surface: '#191b22',
        surface2: '#22252f',
        ink: '#f4f2ee',
        mid: '#c6c8ce',
        muted: '#848892',
        accent: '#4fd1c5',
        accentSoft: 'rgba(79,209,197,0.14)',
        btnBg: '#f4f2ee',
        btnInk: '#111216',
      };
    }
    return {
      bg: '#faf8f4',
      surface: '#f2efe9',
      surface2: '#e9e5dd',
      ink: '#1a1b1e',
      mid: '#46484e',
      muted: '#7c7f87',
      accent: '#2aa89c',
      accentSoft: 'rgba(42,168,156,0.12)',
      btnBg: '#1a1b1e',
      btnInk: '#faf8f4',
    };
  }

  // Parse IGS tags into clean blocks for mobile stage rendering
  function parseIgsBlocks(rawText) {
    const lines = String(rawText || '').split(/\r?\n/);
    const blocks = [];
    let scene = null;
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
        const speaker = (parts[0] || '').trim();
        const mood = (parts[1] || '').trim();
        const speech = parts.slice(3).join('|').trim() || (parts[2] || '').trim();
        blocks.push({ type: 'char', speaker, mood, text: speech });
        continue;
      }

      const thoughtM = /^\[igs-thought:([^\]]+)\]$/i.exec(line);
      if (thoughtM) {
        const parts = thoughtM[1].split('|');
        const speaker = (parts[0] || '').trim();
        const text = parts.slice(3).join('|').trim() || (parts[2] || '').trim();
        blocks.push({ type: 'thought', speaker, text });
        continue;
      }

      // Skip other control tags like [igs-bgm:...]
      if (/^\[igs-[a-z0-9_-]+:[^\]]*\]$/i.test(line)) continue;

      blocks.push({ type: 'narration', text: line });
    }
    return { scene, blocks };
  }

  function ensureOverlay() {
    let ov = document.getElementById('igs-m-overlay');
    if (ov) return ov;

    ov = makeEl('div', [
      'position:fixed !important',
      'inset:0 !important',
      'width:100vw !important',
      'height:100dvh !important',
      'z-index:2147483647 !important',
      'display:none !important',
      'flex-direction:column !important',
      'overflow:hidden !important',
      'font-family:"PingFang SC","Microsoft YaHei",system-ui,sans-serif !important',
      '-webkit-font-smoothing:antialiased !important',
    ].join(';'), { id: 'igs-m-overlay' });

    // Top bar
    const topBar = makeEl('div', [
      'display:flex',
      'align-items:center',
      'justify-content:space-between',
      'gap:8px',
      'padding:max(10px, env(safe-area-inset-top)) 14px 10px',
      'flex-shrink:0',
    ].join(';'), { id: 'igs-m-topbar' });

    const saveSelect = makeEl('select', [
      'flex:1',
      'min-width:0',
      'border:none',
      'outline:none',
      'padding:6px 10px',
      'border-radius:8px',
      'font-family:"Songti SC","Noto Serif SC",Georgia,serif',
      'font-size:14px',
      'font-weight:600',
    ].join(';'), {
      id: 'igs-m-save-select',
      onChange: (ev) => {
        const target = ev.target.value;
        if (!target || target === state.activeSave) return;
        state.activeSave = target;
        postToBridge({ type: 'igs-mobile-switch-save', saveName: target });
        showToast(`切换：${target}`);
      },
    });

    const fullLink = makeEl('a', [
      'text-decoration:none',
      'border:none',
      'padding:6px 10px',
      'border-radius:8px',
      'font-size:12px',
      'font-weight:600',
      'cursor:pointer',
      'flex-shrink:0',
      'white-space:nowrap',
      'display:none',
    ].join(';'), {
      id: 'igs-m-full-link',
      target: '_blank',
      rel: 'noopener',
      text: '完整舞台 ↗',
    });

    const themeBtn = makeEl('button', [
      'border:none',
      'padding:6px 10px',
      'border-radius:8px',
      'font-size:12px',
      'cursor:pointer',
      'flex-shrink:0',
    ].join(';'), {
      id: 'igs-m-theme-btn',
      type: 'button',
      onClick: () => {
        state.theme = state.theme === 'dark' ? 'light' : 'dark';
        GM_setValue(KEY_THEME, state.theme);
        renderOverlay();
      },
    });

    const closeBtn = makeEl('button', [
      'border:none',
      'padding:6px 11px',
      'border-radius:8px',
      'font-size:13px',
      'font-weight:600',
      'cursor:pointer',
      'flex-shrink:0',
    ].join(';'), {
      id: 'igs-m-close-btn',
      type: 'button',
      text: '收起',
      onClick: closeOverlay,
    });

    topBar.append(saveSelect, fullLink, themeBtn, closeBtn);

    // Scene banner + floor nav
    const subBar = makeEl('div', [
      'display:flex',
      'align-items:center',
      'justify-content:space-between',
      'gap:8px',
      'padding:0 14px 8px',
      'flex-shrink:0',
      'font-size:11.5px',
    ].join(';'), { id: 'igs-m-subbar' });

    const sceneLbl = makeEl('div', 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;', {
      id: 'igs-m-scene',
    });

    const navWrap = makeEl('div', 'display:flex;align-items:center;gap:6px;flex-shrink:0;');
    const prevBtn = makeEl('button', 'border:none;padding:3px 8px;border-radius:6px;font-size:11.5px;cursor:pointer;', {
      id: 'igs-m-prev',
      type: 'button',
      text: '‹',
      onClick: () => {
        if (state.currentIndex > 0) {
          state.currentIndex -= 1;
          renderOverlay();
        }
      },
    });
    const floorLbl = makeEl('span', 'font-family:Georgia,serif;font-size:11.5px;min-width:44px;text-align:center;', {
      id: 'igs-m-floor',
    });
    const nextBtn = makeEl('button', 'border:none;padding:3px 8px;border-radius:6px;font-size:11.5px;cursor:pointer;', {
      id: 'igs-m-next',
      type: 'button',
      text: '›',
      onClick: () => {
        if (state.currentIndex < state.messages.length - 1) {
          state.currentIndex += 1;
          renderOverlay();
        }
      },
    });
    navWrap.append(prevBtn, floorLbl, nextBtn);
    subBar.append(sceneLbl, navWrap);

    // Main stage body
    const stageBody = makeEl('div', [
      'flex:1',
      'overflow-y:auto',
      '-webkit-overflow-scrolling:touch',
      'padding:8px 16px 20px',
      'display:flex',
      'flex-direction:column',
      'gap:12px',
    ].join(';'), { id: 'igs-m-body' });

    // Bottom input composer
    const composer = makeEl('form', [
      'display:flex',
      'align-items:center',
      'gap:8px',
      'padding:10px 14px max(12px, env(safe-area-inset-bottom))',
      'flex-shrink:0',
    ].join(';'), {
      id: 'igs-m-composer',
      onSubmit: (ev) => {
        ev.preventDefault();
        const input = document.getElementById('igs-m-input');
        const text = String(input?.value || '').trim();
        if (!text || state.sending) return;
        if (!state.bridgeReady) {
          showToast('请先在对话右侧栏打开 IGS 舞台标签页');
          return;
        }
        state.sending = true;
        const reqId = `m_${Date.now()}`;
        postToBridge({
          type: 'igs-mobile-user-send',
          reqId,
          text,
          saveName: state.activeSave,
        });
        if (input) input.value = '';
        state.generating = true;
        renderOverlay();
        setTimeout(() => { state.sending = false; }, 1200);
      },
    });

    const inputEl = makeEl('input', [
      'flex:1',
      'min-width:0',
      'border:none',
      'outline:none',
      'padding:10px 12px',
      'border-radius:10px',
      'font-size:14px',
    ].join(';'), {
      id: 'igs-m-input',
      type: 'text',
      placeholder: '输入行动或台词…',
      autocomplete: 'off',
    });

    const sendBtn = makeEl('button', [
      'border:none',
      'padding:10px 16px',
      'border-radius:10px',
      'font-size:13.5px',
      'font-weight:600',
      'cursor:pointer',
      'flex-shrink:0',
    ].join(';'), {
      id: 'igs-m-send',
      type: 'submit',
      text: '发送',
    });

    composer.append(inputEl, sendBtn);
    ov.append(topBar, subBar, stageBody, composer);
    document.body.appendChild(ov);
    return ov;
  }

  function renderOverlay() {
    const ov = ensureOverlay();
    const p = getPalette();

    ov.style.setProperty('background', p.bg, 'important');
    ov.style.setProperty('color', p.ink, 'important');

    const saveSelect = document.getElementById('igs-m-save-select');
    if (saveSelect) {
      saveSelect.style.background = p.surface;
      saveSelect.style.color = p.ink;
      const list = state.saves.length ? state.saves : [state.activeSave || '默认舞台'];
      const same =
        saveSelect.options.length === list.length &&
        Array.from(saveSelect.options).every((o, i) => o.value === list[i]);
      if (!same) {
        clearNode(saveSelect);
        for (const name of list) {
          const opt = document.createElement('option');
          opt.value = name;
          opt.textContent = name;
          saveSelect.appendChild(opt);
        }
      }
      if (state.activeSave) saveSelect.value = state.activeSave;
    }

    const fullLink = document.getElementById('igs-m-full-link');
    if (fullLink) {
      const targetUrl = getActiveFullStageUrl();
      if (targetUrl) {
        fullLink.href = targetUrl;
        fullLink.style.setProperty('display', 'inline-flex', 'important');
        fullLink.style.setProperty('background', p.accent, 'important');
        fullLink.style.setProperty('color', '#111216', 'important');
      } else {
        fullLink.style.setProperty('display', 'none', 'important');
      }
    }

    const themeBtn = document.getElementById('igs-m-theme-btn');
    if (themeBtn) {
      themeBtn.textContent = state.theme === 'dark' ? '浅纸' : '暗刊';
      themeBtn.style.background = p.surface;
      themeBtn.style.color = p.mid;
    }

    const closeBtn = document.getElementById('igs-m-close-btn');
    if (closeBtn) {
      closeBtn.style.background = p.surface;
      closeBtn.style.color = p.ink;
    }

    const prevBtn = document.getElementById('igs-m-prev');
    const nextBtn = document.getElementById('igs-m-next');
    const floorLbl = document.getElementById('igs-m-floor');
    const sceneLbl = document.getElementById('igs-m-scene');

    const total = state.messages.length;
    if (total > 0 && (state.currentIndex < 0 || state.currentIndex >= total)) {
      state.currentIndex = total - 1;
    }

    if (prevBtn) {
      prevBtn.style.background = p.surface;
      prevBtn.style.color = state.currentIndex > 0 ? p.ink : p.muted;
      prevBtn.disabled = state.currentIndex <= 0;
    }
    if (nextBtn) {
      nextBtn.style.background = p.surface;
      nextBtn.style.color = state.currentIndex < total - 1 ? p.ink : p.muted;
      nextBtn.disabled = state.currentIndex >= total - 1;
    }
    if (floorLbl) {
      floorLbl.style.color = p.muted;
      floorLbl.textContent = total > 0 ? `${state.currentIndex + 1} / ${total}` : '0 / 0';
    }

    const bodyEl = document.getElementById('igs-m-body');
    if (bodyEl) {
      clearNode(bodyEl);
      if (!state.bridgeReady && total === 0) {
        if (sceneLbl) {
          sceneLbl.style.color = p.muted;
          sceneLbl.textContent = '等待侧栏连接';
        }
        bodyEl.appendChild(
          makeEl('div', `margin:auto;text-align:center;color:${p.muted};font-size:13px;line-height:1.8;padding:20px;`, {
            text: '请在当前对话的右侧栏点开一次「IGS 舞台」以建立实时同步',
          }),
        );
      } else if (total === 0) {
        if (sceneLbl) {
          sceneLbl.style.color = p.muted;
          sceneLbl.textContent = state.generating ? '正在生成演出…' : (state.activeSave || '');
        }
        bodyEl.appendChild(
          makeEl('div', `margin:auto;text-align:center;color:${p.muted};font-size:13px;`, {
            text: state.generating ? '正在演出中…' : '等待首轮剧情',
          }),
        );
      } else {
        const curMsg = state.messages[state.currentIndex];
        const parsed = parseIgsBlocks(curMsg?.mes || '');
        if (sceneLbl) {
          sceneLbl.style.color = p.accent;
          sceneLbl.textContent = state.generating
            ? '正在生成下一轮…'
            : (parsed.scene || (curMsg?.is_user ? '玩家输入' : curMsg?.name || ''));
        }

        if (curMsg?.is_user) {
          bodyEl.appendChild(
            makeEl('div', `background:${p.accentSoft};color:${p.ink};padding:12px 14px;border-radius:12px;font-size:14px;line-height:1.7;white-space:pre-wrap;`, {
              text: curMsg.mes || '',
            }),
          );
        } else {
          for (const b of parsed.blocks) {
            if (b.type === 'char') {
              const card = makeEl('div', `background:${p.surface};padding:12px 14px;border-radius:12px;display:flex;flex-direction:column;gap:5px;`);
              const head = makeEl('div', 'display:flex;align-items:baseline;gap:8px;');
              head.appendChild(
                makeEl('span', `font-family:"Songti SC","Noto Serif SC",Georgia,serif;font-size:14px;font-weight:700;color:${p.accent};`, {
                  text: b.speaker || '角色',
                }),
              );
              if (b.mood) {
                head.appendChild(makeEl('span', `font-size:11px;color:${p.muted};`, { text: b.mood }));
              }
              card.appendChild(head);
              card.appendChild(
                makeEl('div', `font-size:14.5px;line-height:1.75;color:${p.ink};white-space:pre-wrap;`, {
                  text: b.text,
                }),
              );
              bodyEl.appendChild(card);
            } else if (b.type === 'thought') {
              const box = makeEl('div', `background:${p.surface2};padding:10px 14px;border-radius:10px;font-style:italic;font-size:13.5px;line-height:1.7;color:${p.mid};white-space:pre-wrap;`, {
                text: b.speaker ? `${b.speaker}：${b.text}` : b.text,
              });
              bodyEl.appendChild(box);
            } else {
              bodyEl.appendChild(
                makeEl('div', `font-family:"Songti SC","Noto Serif SC",Georgia,serif;font-size:15px;line-height:1.85;color:${p.ink};white-space:pre-wrap;`, {
                  text: b.text,
                }),
              );
            }
          }
        }
      }
    }

    const inputEl = document.getElementById('igs-m-input');
    if (inputEl) {
      inputEl.style.background = p.surface;
      inputEl.style.color = p.ink;
    }
    const sendBtn = document.getElementById('igs-m-send');
    if (sendBtn) {
      sendBtn.style.setProperty('background', p.btnBg, 'important');
      sendBtn.style.setProperty('color', p.btnInk, 'important');
    }
  }

  function openOverlay() {
    state.open = true;
    const ov = ensureOverlay();
    ov.style.setProperty('display', 'flex', 'important');
    renderOverlay();
    postToBridge({ type: 'igs-mobile-request-sync', version: VERSION });
  }

  function closeOverlay() {
    state.open = false;
    const ov = document.getElementById('igs-m-overlay');
    if (ov) ov.style.setProperty('display', 'none', 'important');
  }

  function syncIgsToQrDock() {
    const payload = {
      type: 'agy-qr-dock-register',
      id: 'igs',
      label: 'IGS',
      title: '打开 IGS 全屏舞台',
      icon: 'stage',
      order: 20,
      online: Boolean(state.bridgeReady),
      badge: 0,
    };
    try {
      if (state.qrDockWin && state.qrDockWin !== window) {
        state.qrDockWin.postMessage(payload, '*');
      }
    } catch { /* ignore */ }
    try {
      window.postMessage(payload, '*');
    } catch { /* ignore */ }
  }

  function applyFabVisibility() {
    const fab = document.getElementById('igs-m-fab');
    if (fab) {
      fab.style.setProperty('display', state.qrDockActive || state.open ? 'none' : 'flex', 'important');
    }
  }

  function updateFabUi() {
    const dot = document.getElementById('igs-m-dot');
    if (dot) {
      dot.style.setProperty('background', state.bridgeReady ? '#2aa89c' : '#848892', 'important');
    }
    applyFabVisibility();
    syncIgsToQrDock();
  }

  function ensureTopUiMounted() {
    if (!document.body || document.getElementById('igs-m-fab')) return;
    const savedTop = Number(GM_getValue(KEY_FAB_TOP, 0)) || Math.round(window.innerHeight * 0.56);
    const clampedTop = Math.max(70, Math.min(window.innerHeight - 110, savedTop));

    const dot = makeEl('span', [
      'width:6px !important',
      'height:6px !important',
      'border-radius:50% !important',
      `background:${state.bridgeReady ? '#2aa89c' : '#848892'} !important`,
      'display:inline-block !important',
      'flex-shrink:0 !important',
    ].join(';'), { id: 'igs-m-dot' });

    const label = makeEl('span', [
      'color:#1a1b1e !important',
      'font-family:"PingFang SC",system-ui,sans-serif !important',
      'font-size:11px !important',
      'font-weight:600 !important',
      'letter-spacing:0.06em !important',
      'line-height:1 !important',
    ].join(';'), { text: 'IGS' });

    const fab = makeEl('div', [
      'position:fixed !important',
      'right:10px !important',
      `top:${clampedTop}px !important`,
      'z-index:2147483646 !important',
      `display:${state.qrDockActive ? 'none' : 'flex'} !important`,
      'align-items:center !important',
      'gap:5px !important',
      'padding:6px 10px !important',
      'border-radius:999px !important',
      'border:none !important',
      'background:#faf8f4 !important',
      'color:#1a1b1e !important',
      'box-shadow:0 2px 10px rgba(20,24,30,0.12) !important',
      'cursor:pointer !important',
      'user-select:none !important',
      'touch-action:none !important',
      'pointer-events:auto !important',
    ].join(';'), {
      id: 'igs-m-fab',
      role: 'button',
      tabindex: '0',
      title: '打开 IGS 全屏舞台',
    }, [dot, label]);

    let startY = 0;
    let baseTop = clampedTop;
    let dragged = false;
    let skipClick = false;

    fab.addEventListener('pointerdown', (e) => {
      startY = e.clientY;
      baseTop = parseFloat(fab.style.top) || clampedTop;
      dragged = false;
    });
    fab.addEventListener('pointermove', (e) => {
      if (!startY) return;
      const dy = e.clientY - startY;
      if (Math.abs(dy) > 16) {
        dragged = true;
        const next = Math.max(60, Math.min(window.innerHeight - 100, baseTop + dy));
        fab.style.setProperty('top', `${Math.round(next)}px`, 'important');
        GM_setValue(KEY_FAB_TOP, Math.round(next));
      }
    });
    const endDrag = () => {
      if (dragged) {
        skipClick = true;
        setTimeout(() => { skipClick = false; }, 140);
      }
      startY = 0;
      dragged = false;
    };
    fab.addEventListener('pointerup', endDrag);
    fab.addEventListener('pointercancel', endDrag);
    fab.addEventListener('click', (e) => {
      e.stopPropagation();
      if (skipClick) return;
      openOverlay();
    });

    document.body.appendChild(fab);
  }

  window.addEventListener('message', (ev) => {
    const data = ev?.data;
    if (!data || typeof data !== 'object' || typeof data.type !== 'string') return;

    // QR Dock integration
    if (data.type === 'agy-qr-dock-status') {
      state.qrDockActive = Boolean(data.active);
      if (ev.source && ev.source !== window) state.qrDockWin = ev.source;
      applyFabVisibility();
      if (state.qrDockActive) syncIgsToQrDock();
      return;
    }
    if (data.type === 'agy-qr-dock-action' && data.id === 'igs') {
      openOverlay();
      return;
    }

    // Bridge iframe handshake & sync
    if (data.type === 'igs-mobile-bridge-hello') {
      if (ev.source && ev.source !== window) state.bridgeWin = ev.source;
      state.bridgeReady = true;
      if (data.lanStageUrl) updateDynamicLanUrl(data.lanStageUrl);
      updateFabUi();
      if (state.open) renderOverlay();
      postToBridge({
        type: 'igs-mobile-host-ready',
        version: VERSION,
        wantSync: true,
      });
      return;
    }

    if (data.type === 'igs-mobile-open-stage') {
      if (ev.source && ev.source !== window) state.bridgeWin = ev.source;
      state.bridgeReady = true;
      updateFabUi();
      openOverlay();
      return;
    }

    if (data.type === 'igs-mobile-sync' && data.payload) {
      if (ev.source && ev.source !== window) state.bridgeWin = ev.source;
      state.bridgeReady = true;
      const p = data.payload;
      const prevLen = state.messages.length;
      const prevSave = state.activeSave;
      if (p.lanStageUrl) updateDynamicLanUrl(p.lanStageUrl);
      state.activeSave = String(p.activeSave || state.activeSave || '默认舞台');
      if (Array.isArray(p.saves) && p.saves.length > 0) state.saves = p.saves;
      state.protagonistName = String(p.protagonistName || '');
      state.generating = Boolean(p.generating);
      state.messages = Array.isArray(p.messages) ? p.messages : [];
      if (state.activeSave !== prevSave || state.messages.length > prevLen || state.currentIndex < 0) {
        state.currentIndex = Math.max(0, state.messages.length - 1);
      }
      updateFabUi();
      if (state.open) renderOverlay();
      return;
    }

    if (data.type === 'igs-mobile-user-send-ack') {
      state.sending = false;
      if (!data.ok && data.error) {
        state.generating = false;
        showToast(data.error);
        if (state.open) renderOverlay();
      }
    }
  });

  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('打开 / 收起 IGS 页内舞台', () => {
      if (state.open) closeOverlay();
      else openOverlay();
    });
    GM_registerMenuCommand('设置自定义舞台地址（留空自动跟随电脑 IP）', () => {
      const cur = state.customStageUrl || state.lanStageUrl || '';
      const next = prompt('可选：自定义公网/穿透地址（留空则自动使用电脑实时局域网地址）：', cur);
      if (next === null) return;
      state.customStageUrl = next.trim();
      GM_setValue(KEY_CUSTOM_URL, state.customStageUrl);
      if (state.open) renderOverlay();
      showToast(state.customStageUrl ? '已保存自定义舞台地址' : '已恢复自动同步电脑地址');
    });
  }

  ensureTopUiMounted();
  setTimeout(syncIgsToQrDock, 500);
  setInterval(() => {
    ensureTopUiMounted();
    applyFabVisibility();
    if (state.qrDockActive) syncIgsToQrDock();
  }, 4000);
})();
