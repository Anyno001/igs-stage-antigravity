import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_FALLBACK_PROMPT = `【IGS 舞台演出标签语法（基础兜底版）】
标签独立成行，字段以 | 分隔，不改变正文的叙事文风与节奏：
- [igs-scene:场景名|时间|天气]（每轮开头输出一次，换场景时再输出；NSFW 第4栏填大写 NSFW，非 NSFW 留空；换场景第5栏可写此刻在场角色名逗号分隔，如 [igs-scene:客厅|傍晚|小雨||林小雨,陈澈]）
- [igs-char:角色全名|表情|服装|对白]（角色开口时使用；表情用常见2-3字神态词如 平和/喜悦/微笑/害羞/惊讶/愤怒/悲伤/冷漠/担忧/疲惫/思考；服装写此刻穿着短名）
- [igs-thought:角色全名|表情|服装|心里话]（角色内心独白）
- 旁白与动作描写直接按正常小说段落书写，穿插在标签之间。
- 提示：打开浏览器中的 IGS 完整舞台后，IGS 会自动回流你在舞台设置面板里开启的最新模式（GAL/纵向/线上聊天/论坛体/通讯）与角色/服装/场景精确词表。`;

function safeSlug(name) {
  const cleaned = String(name || 'default')
    .trim()
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, '_');
  return cleaned || 'default';
}

function nowDateLabel() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function extractProtagonistName(workspaceDir, saveName) {
  if (!workspaceDir || !saveName) return null;
  const heroPath = path.join(workspaceDir, '存档', saveName, '人物', '主角.md');
  try {
    const text = fs.readFileSync(heroPath, 'utf8');
    const patterns = [
      /(?:^|\n)\s*[-*]\s*\*{0,2}(?:姓名|名字|名称|角色名)\*{0,2}\s*[：:]\s*([^\n|（(]+)/,
      /(?:^|\n)#+\s*(?:主角档案|主角)[：:\s·—-]+([^\n（(]+)/,
      /(?:^|\n)\|\s*(?:姓名|名字)\s*\|\s*([^|\n]+)\|/,
    ];
    for (const re of patterns) {
      const m = re.exec(text);
      if (m && m[1]) {
        const candidate = m[1].replace(/[*`]/g, '').trim();
        if (candidate && candidate.length <= 24) return candidate;
      }
    }
  } catch {
    // Ignore missing hero file.
  }
  return null;
}

export class IgsStageStore {
  constructor({ workspaceDir, dataDir }) {
    this.workspaceDir = workspaceDir;
    this.dataDir = dataDir;
    this.chatsDir = path.join(dataDir, 'chats');
    this.prefsFile = path.join(dataDir, 'bridge-prefs.json');
    this.promptsFile = path.join(dataDir, 'extension-prompts.json');
    this.tavernUserDir = path.join(dataDir, 'tavern-user');

    fs.mkdirSync(this.chatsDir, { recursive: true });
    fs.mkdirSync(path.join(this.tavernUserDir, 'files'), { recursive: true });
    fs.mkdirSync(path.join(this.tavernUserDir, 'images'), { recursive: true });

    this.prefs = this._loadPrefs();
    this.extensionPrompts = this._loadExtensionPrompts();
    this.outgoingQueue = [];
    this.generating = false;
    this.generatingSince = 0;
    this.lastSeenPromptHashByAgent = '';
    this.revision = 1;
    this._chatCache = new Map();
    this.hostConversations = [];
    this._hostConvFetchedAt = 0;
    this._hostConvPromise = null;
    this.brainDir = this._detectBrainDir();
    this.annotationsDir = this.brainDir ? path.resolve(this.brainDir, '..', 'annotations') : '';
    this._brainIndex = [];
    this._archivedTitles = new Set();
    this._brainScannedAt = 0;

    // Ensure active save is sensible.
    if (!this.prefs.activeSave) {
      const saves = this.listSaves();
      this.prefs.activeSave = saves[0] || '默认舞台';
      this._savePrefs();
    }
  }

  _bump() {
    this.revision += 1;
    return this.revision;
  }

  _loadPrefs() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.prefsFile, 'utf8'));
      return {
        activeSave: typeof parsed.activeSave === 'string' && parsed.activeSave.trim() ? parsed.activeSave.trim() : null,
        autoSend: typeof parsed.autoSend === 'boolean' ? parsed.autoSend : true,
        protagonistName: typeof parsed.protagonistName === 'string' && parsed.protagonistName.trim() ? parsed.protagonistName.trim() : '主角',
        narratorName: typeof parsed.narratorName === 'string' && parsed.narratorName.trim() ? parsed.narratorName.trim() : '反重力跑团',
      };
    } catch {
      return {
        activeSave: null,
        autoSend: true,
        protagonistName: '主角',
        narratorName: '反重力跑团',
      };
    }
  }

  _savePrefs() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(this.prefsFile, JSON.stringify(this.prefs, null, 2), 'utf8');
  }

  _loadExtensionPrompts() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.promptsFile, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.entries) {
        return parsed;
      }
    } catch {
      // Ignore
    }
    return {
      entries: {},
      updatedAt: 0,
      hash: '',
      source: 'fallback',
    };
  }

  _saveExtensionPrompts() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(this.promptsFile, JSON.stringify(this.extensionPrompts, null, 2), 'utf8');
  }

  async refreshHostConversations({ force = false } = {}) {
    const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS || '';
    const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
    if (!lsAddr || !csrfToken) return this.hostConversations;

    const now = Date.now();
    if (!force && now - this._hostConvFetchedAt < 4000) {
      return this.hostConversations;
    }
    if (this._hostConvPromise) return this._hostConvPromise;

    this._hostConvPromise = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1500);
      try {
        const res = await fetch(`http://${lsAddr}/product.v1.ConversationService/ListConversations`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': csrfToken,
          },
          body: JSON.stringify({ pageSize: 30, includeArchived: false }),
          signal: controller.signal,
        });
        if (!res.ok) return this.hostConversations;
        const data = await res.json();
        const rawList = Array.isArray(data?.conversations) ? data.conversations : [];
        const parsed = [];
        const seenTitle = new Set();
        for (const c of rawList) {
          if (!c || !c.id) continue;
          const rawTitle = String(c.annotations?.title || '').trim();
          const rawSummary = String(c.state?.summary || '').replace(/\s+/g, ' ').trim();
          const title = rawTitle || (rawSummary ? rawSummary.slice(0, 28) : c.id.slice(0, 8));
          if (!title || seenTitle.has(title)) continue;
          seenTitle.add(title);
          const updatedAt = Date.parse(c.state?.updateTime || c.metadata?.createTime || '') || 0;
          parsed.push({
            id: String(c.id),
            title,
            projectId: String(c.metadata?.projectId || ''),
            updatedAt,
          });
        }
        this.hostConversations = parsed;
        this._hostConvFetchedAt = Date.now();
      } catch {
        // Silent fallback if Antigravity LS is unreachable.
      } finally {
        clearTimeout(timer);
        this._hostConvPromise = null;
      }
      return this.hostConversations;
    })();

    return this._hostConvPromise;
  }

  _detectBrainDir() {
    const candidates = [];
    if (process.env.ANTIGRAVITY_APP_DATA_DIR) {
      candidates.push(path.join(process.env.ANTIGRAVITY_APP_DATA_DIR, 'brain'));
    }
    if (this.dataDir) {
      candidates.push(path.resolve(this.dataDir, '..', '..', 'brain'));
    }
    const home = process.env.USERPROFILE || process.env.HOME || '';
    if (home) {
      candidates.push(path.join(home, '.gemini', 'antigravity', 'brain'));
    }
    for (const dir of candidates) {
      try {
        if (dir && fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
          return dir;
        }
      } catch {
        // Ignore
      }
    }
    return '';
  }

  _extractUserTextFromTranscript(rawContent) {
    const str = String(rawContent || '');
    const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(str);
    let body = (m ? m[1] : str).trim();
    // Strip Antigravity MCP App attached context headers from user display text
    body = body
      .replace(/^Attached context:\s*@\[[^\]]+\]\s*/gim, '')
      .replace(/^Attached context:\s*\[IGS 舞台已连接\][^\n]*\n?/gim, '')
      .trim();
    return body;
  }

  _cleanAssistantTextFromTranscript(rawContent) {
    const cleaned = String(rawContent || '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .trim();
    if (!cleaned) return '';

    // 1. If <content>...</content> exists, extract strictly the inner story text.
    const contentMatches = [...cleaned.matchAll(/<content>([\s\S]*?)<\/content>/gi)]
      .map((m) => String(m[1] || '').trim())
      .filter(Boolean);
    if (contentMatches.length > 0) {
      return contentMatches.join('\n\n');
    }

    // 2. Fallback for unwrapped turns: if [igs-scene:...] exists, strip leading system report before it.
    const sceneIdx = cleaned.search(/\[igs-scene:/i);
    if (sceneIdx > 0) {
      return cleaned.slice(sceneIdx).trim();
    }

    return cleaned;
  }

  _readConversationAnnotation(cid) {
    if (!this.annotationsDir || !cid) return { exists: false, title: '', archived: false };
    const pbtxtPath = path.join(this.annotationsDir, `${cid}.pbtxt`);
    try {
      if (!fs.existsSync(pbtxtPath)) return { exists: false, title: '', archived: false };
      const raw = fs.readFileSync(pbtxtPath, 'utf8');
      const archived = /\barchived\s*:\s*true\b/i.test(raw);
      let title = '';
      const titleM = /\btitle\s*:\s*"((?:\\.|[^"\\])*)"/.exec(raw);
      if (titleM && titleM[1]) {
        try {
          title = JSON.parse(`"${titleM[1]}"`).trim();
        } catch {
          title = titleM[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
        }
      }
      return { exists: true, title, archived };
    } catch {
      return { exists: false, title: '', archived: false };
    }
  }

  _scanBrainConversations({ force = false } = {}) {
    if (!this.brainDir) return [];
    const now = Date.now();
    if (!force && now - this._brainScannedAt < 1500 && this._brainIndex.length > 0) {
      return this._brainIndex;
    }

    const found = [];
    const archivedTitles = new Set();
    try {
      const entries = fs.readdirSync(this.brainDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const cid = entry.name;
        if (!/^[0-9a-f-]{16,}$/i.test(cid)) continue;

        // Skip subagent/internal/untitled conversations and archived conversations
        const ann = this._readConversationAnnotation(cid);
        if (!ann.exists) continue;
        if (ann.archived) {
          if (ann.title) archivedTitles.add(ann.title);
          archivedTitles.add(`对话 ${cid.slice(0, 8)}`);
          continue;
        }
        if (!ann.title) continue;

        const logsDir = path.join(this.brainDir, cid, '.system_generated', 'logs');
        const fullPath = path.join(logsDir, 'transcript_full.jsonl');
        const compactPath = path.join(logsDir, 'transcript.jsonl');
        const transcriptPath = fs.existsSync(fullPath)
          ? fullPath
          : fs.existsSync(compactPath)
            ? compactPath
            : '';
        if (!transcriptPath) continue;

        let stat;
        try {
          stat = fs.statSync(transcriptPath);
        } catch {
          continue;
        }
        if (!stat.size) continue;

        // Prefer real Antigravity title from annotations/*.pbtxt; fallback to opening user prompt.
        let firstTitle = ann.title || '';
        if (!firstTitle) {
          try {
            const fd = fs.openSync(transcriptPath, 'r');
            const buf = Buffer.alloc(Math.min(stat.size, 16384));
            fs.readSync(fd, buf, 0, buf.length, 0);
            fs.closeSync(fd);
            const chunk = buf.toString('utf8');
            const lines = chunk.split(/\r?\n/);
            for (const line of lines) {
              if (!line.trim()) continue;
              try {
                const obj = JSON.parse(line);
                if (obj && obj.type === 'USER_INPUT' && obj.content) {
                  const txt = this._extractUserTextFromTranscript(obj.content).replace(/\s+/g, ' ').trim();
                  if (txt) {
                    firstTitle = txt.length > 24 ? `${txt.slice(0, 24)}…` : txt;
                    break;
                  }
                }
              } catch {
                // Incomplete line at buffer end
              }
            }
          } catch {
            // Ignore read error
          }
        }

        const label = firstTitle || `对话 ${cid.slice(0, 8)}`;
        found.push({
          id: cid,
          title: label,
          transcriptPath,
          updatedAt: stat.mtimeMs || 0,
        });
      }
    } catch {
      // Ignore scan errors
    }

    found.sort((a, b) => b.updatedAt - a.updatedAt);
    // Keep top 25 most recent conversations, deduplicate titles with short ID suffix if needed
    const top = found.slice(0, 25);
    const titleCounts = new Map();
    for (const item of top) {
      titleCounts.set(item.title, (titleCounts.get(item.title) || 0) + 1);
    }
    for (const item of top) {
      if ((titleCounts.get(item.title) || 0) > 1) {
        item.title = `${item.title} (${item.id.slice(0, 4)})`;
      }
    }

    this._brainIndex = top;
    this._archivedTitles = archivedTitles;
    this._brainScannedAt = now;
    return top;
  }

  _loadMessagesFromTranscript(transcriptPath) {
    const entries = [];
    if (!transcriptPath || !fs.existsSync(transcriptPath)) return [];
    try {
      const raw = fs.readFileSync(transcriptPath, 'utf8');
      const lines = raw.split(/\r?\n/);
      for (const line of lines) {
        if (!line.trim()) continue;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        if (!obj || typeof obj !== 'object') continue;

        // Antigravity transcript is append-only; on undo/rewind, step_index restarts from the rewind point.
        // Drop any previously recorded messages at or after the new step_index.
        const stepIdx = Number(obj.step_index);
        if (Number.isFinite(stepIdx)) {
          while (entries.length > 0 && entries[entries.length - 1].stepIdx >= stepIdx) {
            entries.pop();
          }
        }

        const stamp = obj.created_at
          ? String(obj.created_at).replace('T', ' ').replace(/Z$/, '')
          : nowDateLabel();

        if (obj.type === 'USER_INPUT' && obj.content) {
          const text = this._extractUserTextFromTranscript(obj.content);
          if (!text) continue;
          entries.push({
            stepIdx: Number.isFinite(stepIdx) ? stepIdx : entries.length,
            msg: {
              name: this.prefs.protagonistName || '主角',
              is_user: true,
              is_system: false,
              is_hidden: false,
              send_date: stamp,
              mes: text,
              swipe_id: 0,
              swipes: [text],
              swipe_info: [{ send_date: stamp, extra: {} }],
              extra: { fromAntigravityTranscript: true },
            },
          });
        } else if (obj.type === 'PLANNER_RESPONSE' && obj.content) {
          const rawStr = String(obj.content || '');
          const hasToolCalls = Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0;
          const hasStoryMarkers = /<content>|\[igs-(?:scene|char|thought):/i.test(rawStr);
          // Skip transient progress updates spoken right before calling tools/subagents (e.g. "正在拉取…", "正在核对…")
          if (hasToolCalls && !hasStoryMarkers) continue;

          const text = this._cleanAssistantTextFromTranscript(rawStr);
          if (!text) continue;
          // Also skip standalone roll-summary footers like "> [检定 · ...]" when not wrapping story
          if (!hasStoryMarkers && /^>\s*\[检定[^\n]*\]\s*$/.test(text)) continue;

          entries.push({
            stepIdx: Number.isFinite(stepIdx) ? stepIdx : entries.length,
            hasStoryMarkers,
            msg: {
              name: this.prefs.narratorName || '反重力跑团',
              is_user: false,
              is_system: false,
              is_hidden: false,
              send_date: stamp,
              mes: text,
              swipe_id: 0,
              swipes: [text],
              swipe_info: [{ send_date: stamp, extra: {} }],
              extra: { fromAntigravityTranscript: true },
            },
          });
        }
      }
    } catch {
      // Ignore parse failures
    }

    // Within each user->AI turn group, if any AI reply carries <content> or [igs-*] story tags,
    // drop transient progress-only AI messages (e.g. "正在拉取…", "正在核对…") from the same turn.
    const filtered = [];
    let i = 0;
    while (i < entries.length) {
      if (entries[i].msg.is_user) {
        filtered.push(entries[i].msg);
        i += 1;
        continue;
      }
      const group = [];
      while (i < entries.length && !entries[i].msg.is_user) {
        group.push(entries[i]);
        i += 1;
      }
      const storyOnly = group.filter((e) => e.hasStoryMarkers);
      const chosen = storyOnly.length > 0 ? storyOnly : group;
      for (const e of chosen) filtered.push(e.msg);
    }
    return filtered;
  }

  listSaves() {
    const out = [];
    const seen = new Set();

    // 1. Live Antigravity conversations (if LS API available)
    for (const c of this.hostConversations) {
      if (c && c.title && !seen.has(c.title)) {
        seen.add(c.title);
        out.push(c.title);
      }
    }

    // 2. Local Antigravity brain conversations (works automatically without LS env vars)
    const brainList = this._scanBrainConversations();
    for (const b of brainList) {
      if (b && b.title && !seen.has(b.title)) {
        seen.add(b.title);
        out.push(b.title);
      }
    }

    // 3. Optional workspace saves directory if explicitly configured
    if (this.workspaceDir) {
      const savesRoot = path.join(this.workspaceDir, '存档');
      try {
        const entries = fs.readdirSync(savesRoot, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          if (entry.name.startsWith('_') || entry.name.startsWith('.')) continue;
          if (!seen.has(entry.name)) {
            seen.add(entry.name);
            out.push(entry.name);
          }
        }
      } catch {
        // No workspace saves dir yet.
      }
    }

    // 4. Stage-local chats persisted in PLUGIN_DATA/chats (excluding archived conversations)
    try {
      for (const file of fs.readdirSync(this.chatsDir)) {
        if (!file.endsWith('.json')) continue;
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(this.chatsDir, file), 'utf8'));
          if (
            parsed &&
            typeof parsed.saveName === 'string' &&
            parsed.saveName &&
            !seen.has(parsed.saveName) &&
            !this._archivedTitles.has(parsed.saveName)
          ) {
            seen.add(parsed.saveName);
            out.push(parsed.saveName);
          }
        } catch {
          // Ignore malformed chat file.
        }
      }
    } catch {
      // Ignore.
    }

    if (!out.length) out.push('默认舞台');
    return out;
  }

  listSaveSummaries() {
    const activeSave = this.getActiveSave();
    const names = this.listSaves();
    const hostMap = new Map(this.hostConversations.map((c) => [c.title, c]));
    const brainMap = new Map(this._scanBrainConversations().map((b) => [b.title, b]));
    const canDeleteAny = names.length > 1;
    const summaries = names.map((name) => {
      const chat = this.loadChat(name);
      const msgs = Array.isArray(chat.messages) ? chat.messages : [];
      const hasChatFile = fs.existsSync(this._chatFilePath(name));
      const hostInfo = hostMap.get(name);
      const brainInfo = brainMap.get(name);
      return {
        saveName: name,
        conversationId: hostInfo?.id || brainInfo?.id || '',
        fromHost: Boolean(hostInfo || brainInfo),
        protagonistName: chat.protagonistName || '',
        messageCount: msgs.length,
        updatedAt: Math.max(
          Number(chat.updatedAt) || 0,
          Number(hostInfo?.updatedAt) || 0,
          Number(brainInfo?.updatedAt) || 0,
        ),
        active: name === activeSave,
        deletable: canDeleteAny && hasChatFile && !hostInfo && !brainInfo,
      };
    });
    summaries.sort((a, b) => {
      if (a.active !== b.active) return a.active ? -1 : 1;
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
      return a.saveName.localeCompare(b.saveName, 'zh-CN');
    });
    return summaries;
  }

  getActiveSave() {
    return this.prefs.activeSave || '默认舞台';
  }

  getChatId(saveName = this.getActiveSave()) {
    return `antigravity-save:${saveName}`;
  }

  _chatFilePath(saveName) {
    const slug = safeSlug(saveName);
    const shortHash = crypto.createHash('sha1').update(String(saveName)).digest('hex').slice(0, 8);
    return path.join(this.chatsDir, `${slug}-${shortHash}.json`);
  }

  loadChat(saveName = this.getActiveSave()) {
    const key = String(saveName || '默认舞台');
    if (this._chatCache.has(key)) return this._chatCache.get(key);
    const filePath = this._chatFilePath(key);
    let record = null;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        record = {
          saveName: key,
          chatId: this.getChatId(key),
          protagonistName: parsed.protagonistName || extractProtagonistName(this.workspaceDir, key) || this.prefs.protagonistName || '主角',
          narratorName: parsed.narratorName || this.prefs.narratorName || '反重力跑团',
          messages: Array.isArray(parsed.messages) ? parsed.messages : [],
          chatMetadata: parsed.chatMetadata && typeof parsed.chatMetadata === 'object' ? parsed.chatMetadata : {},
          updatedAt: Number(parsed.updatedAt) || Date.now(),
        };
      }
    } catch {
      // Fresh chat.
    }

    if (!record) {
      record = {
        saveName: key,
        chatId: this.getChatId(key),
        protagonistName: extractProtagonistName(this.workspaceDir, key) || this.prefs.protagonistName || '主角',
        narratorName: this.prefs.narratorName || '反重力跑团',
        messages: [],
        chatMetadata: {},
        updatedAt: Date.now(),
      };
    }

    // Auto-hydrate or refresh stage chat from matching Antigravity transcript
    const allFromTranscript =
      record.messages.length === 0 ||
      record.messages.every((m) => m && m.extra && m.extra.fromAntigravityTranscript);
    if (allFromTranscript) {
      const brainMatch = this._scanBrainConversations().find((b) => b.title === key);
      if (brainMatch && brainMatch.transcriptPath) {
        const imported = this._loadMessagesFromTranscript(brainMatch.transcriptPath);
        if (imported.length > 0) {
          record.messages = imported;
          record.updatedAt = Math.max(record.updatedAt, brainMatch.updatedAt || 0);
        }
      }
    }

    this._chatCache.set(key, record);
    return record;
  }

  saveChatRecord(record) {
    record.updatedAt = Date.now();
    this._chatCache.set(record.saveName, record);
    const filePath = this._chatFilePath(record.saveName);
    fs.mkdirSync(this.chatsDir, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(record, null, 2), 'utf8');
    this._bump();
    return record;
  }

  switchSave(saveName, { protagonistName, narratorName } = {}) {
    const target = String(saveName || '').trim() || '默认舞台';
    this.prefs.activeSave = target;
    if (protagonistName && String(protagonistName).trim()) {
      this.prefs.protagonistName = String(protagonistName).trim();
    }
    if (narratorName && String(narratorName).trim()) {
      this.prefs.narratorName = String(narratorName).trim();
    }
    this._savePrefs();
    const chat = this.loadChat(target);
    if (protagonistName && String(protagonistName).trim()) {
      chat.protagonistName = String(protagonistName).trim();
    } else {
      const detected = extractProtagonistName(this.workspaceDir, target);
      if (detected) chat.protagonistName = detected;
    }
    if (narratorName && String(narratorName).trim()) {
      chat.narratorName = String(narratorName).trim();
    }
    this.saveChatRecord(chat);
    return chat;
  }

  createSave(saveName, { protagonistName, narratorName } = {}) {
    const cleaned = String(saveName || '')
      .trim()
      .replace(/[\\/:*?"<>|]/g, '')
      .slice(0, 48);
    if (!cleaned) {
      throw new Error('对话名称不能为空');
    }
    return this.switchSave(cleaned, { protagonistName, narratorName });
  }

  deleteSave(saveName) {
    const target = String(saveName || '').trim();
    if (!target) return this.loadChat();
    const filePath = this._chatFilePath(target);
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {
      // Ignore missing or locked file.
    }
    this._chatCache.delete(target);

    const remaining = this.listSaves();
    if (this.prefs.activeSave === target) {
      this.prefs.activeSave = remaining[0] || '默认舞台';
      this._savePrefs();
    }
    this._bump();
    return this.loadChat(this.getActiveSave());
  }

  setPrefs(patch = {}) {
    if (typeof patch.autoSend === 'boolean') this.prefs.autoSend = patch.autoSend;
    if (typeof patch.activeSave === 'string' && patch.activeSave.trim()) {
      this.prefs.activeSave = patch.activeSave.trim();
    }
    if (typeof patch.protagonistName === 'string' && patch.protagonistName.trim()) {
      this.prefs.protagonistName = patch.protagonistName.trim();
    }
    if (typeof patch.narratorName === 'string' && patch.narratorName.trim()) {
      this.prefs.narratorName = patch.narratorName.trim();
    }
    this._savePrefs();
    this._bump();
    return this.prefs;
  }

  _makeMessage({ text, isUser, name, extra = {} }) {
    const mes = String(text ?? '');
    const stamp = nowDateLabel();
    return {
      name: String(name || (isUser ? this.prefs.protagonistName : this.prefs.narratorName) || 'GM'),
      is_user: Boolean(isUser),
      is_system: false,
      is_hidden: false,
      send_date: stamp,
      mes,
      swipe_id: 0,
      swipes: [mes],
      swipe_info: [{ send_date: stamp, extra: {} }],
      extra: extra && typeof extra === 'object' ? extra : {},
    };
  }

  appendUserMessage(text, { saveName, protagonistName, enqueueOutgoing = false } = {}) {
    const targetSave = saveName ? String(saveName).trim() : this.getActiveSave();
    if (targetSave !== this.getActiveSave()) {
      this.switchSave(targetSave, { protagonistName });
    }
    const chat = this.loadChat(targetSave);
    if (protagonistName && String(protagonistName).trim()) {
      chat.protagonistName = String(protagonistName).trim();
    }

    const trimmed = String(text ?? '').trim();
    const last = chat.messages[chat.messages.length - 1];
    let messageIndex = chat.messages.length - 1;
    let duplicated = false;

    // Avoid duplicate consecutive identical user floor when player typed in IGS stage
    // and the agent also passes userMessage to igs_push_turn.
    if (last && last.is_user && String(last.mes || '').trim() === trimmed && !enqueueOutgoing) {
      duplicated = true;
    } else {
      const msg = this._makeMessage({
        text: trimmed,
        isUser: true,
        name: chat.protagonistName || '主角',
      });
      chat.messages.push(msg);
      messageIndex = chat.messages.length - 1;
      this.saveChatRecord(chat);
    }

    let queuedItem = null;
    if (enqueueOutgoing && trimmed) {
      queuedItem = {
        id: `out-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        text: trimmed,
        saveName: chat.saveName,
        messageId: messageIndex,
        createdAt: Date.now(),
        status: 'pending',
      };
      this.outgoingQueue.push(queuedItem);
      if (this.outgoingQueue.length > 50) {
        this.outgoingQueue = this.outgoingQueue.slice(-50);
      }
      this._bump();
    }

    return {
      chat,
      messageId: messageIndex,
      message: chat.messages[messageIndex],
      duplicated,
      queuedItem,
    };
  }

  pushAiTurn({ text, saveName, speakerName, protagonistName, userMessage, replaceLast = false }) {
    const targetSave = saveName ? String(saveName).trim() : this.getActiveSave();
    const switched = targetSave !== this.getActiveSave();
    if (switched) {
      this.switchSave(targetSave, { protagonistName, narratorName: speakerName });
    }

    const chat = this.loadChat(targetSave);
    if (protagonistName && String(protagonistName).trim()) {
      chat.protagonistName = String(protagonistName).trim();
    }
    if (speakerName && String(speakerName).trim()) {
      chat.narratorName = String(speakerName).trim();
    }

    let userAdded = null;
    if (userMessage && String(userMessage).trim()) {
      const res = this.appendUserMessage(userMessage, {
        saveName: chat.saveName,
        protagonistName: chat.protagonistName,
        enqueueOutgoing: false,
      });
      if (!res.duplicated) {
        userAdded = { messageId: res.messageId, message: res.message };
      }
    }

    const cleanText = this._cleanAssistantTextFromTranscript(text) || String(text ?? '');
    const lastIdx = chat.messages.length - 1;
    let messageId;
    let replaced = false;

    if (replaceLast && lastIdx >= 0 && !chat.messages[lastIdx].is_user) {
      const target = chat.messages[lastIdx];
      target.mes = cleanText;
      if (!Array.isArray(target.swipes)) target.swipes = [];
      target.swipes.push(cleanText);
      target.swipe_id = target.swipes.length - 1;
      if (!Array.isArray(target.swipe_info)) target.swipe_info = [];
      target.swipe_info.push({ send_date: nowDateLabel(), extra: {} });
      target.send_date = nowDateLabel();
      if (speakerName && String(speakerName).trim()) target.name = String(speakerName).trim();
      messageId = lastIdx;
      replaced = true;
    } else {
      const msg = this._makeMessage({
        text: cleanText,
        isUser: false,
        name: speakerName || chat.narratorName || '反重力跑团',
      });
      chat.messages.push(msg);
      messageId = chat.messages.length - 1;
    }

    this.generating = false;
    this.generatingSince = 0;
    this.saveChatRecord(chat);

    return {
      switched,
      chat,
      userAdded,
      messageId,
      message: chat.messages[messageId],
      replaced,
      promptChanged: Boolean(
        this.extensionPrompts.hash &&
          this.extensionPrompts.hash !== this.lastSeenPromptHashByAgent,
      ),
    };
  }

  popMessages(count = 1, saveName = this.getActiveSave()) {
    const chat = this.loadChat(saveName);
    const n = Math.max(1, Math.min(20, Number(count) || 1));
    const removed = chat.messages.splice(-n, n);
    this.saveChatRecord(chat);
    return { chat, removedCount: removed.length };
  }

  clearChat(saveName = this.getActiveSave()) {
    const chat = this.loadChat(saveName);
    chat.messages = [];
    chat.chatMetadata = {};
    this.saveChatRecord(chat);
    return chat;
  }

  createSave(saveName, { protagonistName, narratorName } = {}) {
    const cleaned = String(saveName || '')
      .trim()
      .replace(/[\\/:*?"<>|]/g, '')
      .slice(0, 48);
    if (!cleaned) {
      throw new Error('对话名称不能为空');
    }
    return this.switchSave(cleaned, { protagonistName, narratorName });
  }

  deleteSave(saveName) {
    const target = String(saveName || '').trim();
    if (!target) return this.loadChat();
    const filePath = this._chatFilePath(target);
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {
      // Ignore missing or locked file.
    }
    this._chatCache.delete(target);

    const remaining = this.listSaves();
    if (this.prefs.activeSave === target) {
      this.prefs.activeSave = remaining[0] || '默认舞台';
      this._savePrefs();
    }
    this._bump();
    return this.loadChat(this.getActiveSave());
  }

  syncChatFromClient({ chatId, saveName, messages, chatMetadata }) {
    const targetSave =
      saveName ||
      (typeof chatId === 'string' && chatId.startsWith('antigravity-save:')
        ? chatId.slice('antigravity-save:'.length)
        : this.getActiveSave());
    const chat = this.loadChat(targetSave);
    if (Array.isArray(messages)) {
      chat.messages = messages;
    }
    if (chatMetadata && typeof chatMetadata === 'object') {
      chat.chatMetadata = chatMetadata;
    }
    this.saveChatRecord(chat);
    return chat;
  }

  createSave(saveName, { protagonistName, narratorName } = {}) {
    const cleaned = String(saveName || '')
      .trim()
      .replace(/[\\/:*?"<>|]/g, '')
      .slice(0, 48);
    if (!cleaned) {
      throw new Error('对话名称不能为空');
    }
    return this.switchSave(cleaned, { protagonistName, narratorName });
  }

  deleteSave(saveName) {
    const target = String(saveName || '').trim();
    if (!target) return this.loadChat();
    const filePath = this._chatFilePath(target);
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {
      // Ignore missing or locked file.
    }
    this._chatCache.delete(target);

    const remaining = this.listSaves();
    if (this.prefs.activeSave === target) {
      this.prefs.activeSave = remaining[0] || '默认舞台';
      this._savePrefs();
    }
    this._bump();
    return this.loadChat(this.getActiveSave());
  }

  setGenerating(active) {
    this.generating = Boolean(active);
    this.generatingSince = this.generating ? Date.now() : 0;
    this._bump();
  }

  updateExtensionPrompt({ key, value, position = 1, depth = 0 }) {
    const id = String(key || '').trim();
    if (!id) return this.extensionPrompts;
    const text = String(value ?? '');
    if (!text.trim()) {
      delete this.extensionPrompts.entries[id];
    } else {
      this.extensionPrompts.entries[id] = {
        value: text,
        position: Number(position) || 0,
        depth: Number(depth) || 0,
        updatedAt: Date.now(),
      };
    }
    const serialized = JSON.stringify(
      Object.keys(this.extensionPrompts.entries)
        .sort()
        .map((k) => [k, this.extensionPrompts.entries[k].value]),
    );
    this.extensionPrompts.hash = crypto.createHash('sha1').update(serialized).digest('hex').slice(0, 12);
    this.extensionPrompts.updatedAt = Date.now();
    this.extensionPrompts.source = Object.keys(this.extensionPrompts.entries).length ? 'igs-live' : 'fallback';
    this._saveExtensionPrompts();
    this._bump();
    return this.extensionPrompts;
  }

  getCompiledPrompt({ markSeenByAgent = false } = {}) {
    const entries = this.extensionPrompts.entries || {};
    const keys = Object.keys(entries);
    if (markSeenByAgent && this.extensionPrompts.hash) {
      this.lastSeenPromptHashByAgent = this.extensionPrompts.hash;
    }
    const wrapRule =
      '【正文包裹规范】每轮正式剧情演出正文请用 <content>...</content> 完整包裹；任何系统汇报、存档提示或工具说明均写在 <content> 之外，切勿混入正文。';
    if (!keys.length) {
      return {
        source: 'fallback',
        hash: '',
        updatedAt: 0,
        entryKeys: [],
        promptText: `${wrapRule}\n\n${DEFAULT_FALLBACK_PROMPT}`,
      };
    }
    // Keep system prompts first, then chat depth prompts.
    const sorted = keys.sort((a, b) => {
      const ea = entries[a];
      const eb = entries[b];
      if (ea.position !== eb.position) return ea.position - eb.position;
      return a.localeCompare(b);
    });
    const combined = sorted
      .map((k) => entries[k].value)
      .filter(Boolean)
      .join('\n\n');
    return {
      source: 'igs-live',
      hash: this.extensionPrompts.hash,
      updatedAt: this.extensionPrompts.updatedAt,
      entryKeys: sorted,
      promptText: `${wrapRule}\n\n${combined || DEFAULT_FALLBACK_PROMPT}`,
    };
  }

  getPendingOutgoing() {
    return this.outgoingQueue.filter((item) => item.status === 'pending');
  }

  ackOutgoing(id, status = 'sent') {
    const item = this.outgoingQueue.find((q) => q.id === id);
    if (!item) return null;
    item.status = status === 'discarded' ? 'discarded' : 'sent';
    item.ackedAt = Date.now();
    this._bump();
    return item;
  }

  getBridgeSnapshot(stageUrl, stageClientsCount, lanOrigin = '') {
    const activeSave = this.getActiveSave();
    const chat = this.loadChat(activeSave);
    const compiled = this.getCompiledPrompt({ markSeenByAgent: false });
    const cleanLan = String(lanOrigin || stageUrl || '').replace(/\/+$/, '');
    return {
      revision: this.revision,
      stageUrl,
      lanStageUrl: cleanLan ? `${cleanLan}/stage` : '',
      stageClientsCount,
      generating: this.generating,
      activeSave,
      chatId: chat.chatId,
      protagonistName: chat.protagonistName,
      narratorName: chat.narratorName,
      saves: this.listSaves(),
      saveSummaries: this.listSaveSummaries(),
      messageCount: chat.messages.length,
      lastMessagePreview:
        chat.messages.length > 0
          ? String(chat.messages[chat.messages.length - 1].mes || '').slice(0, 120)
          : '',
      prefs: { ...this.prefs },
      promptMeta: {
        source: compiled.source,
        hash: compiled.hash,
        updatedAt: compiled.updatedAt,
        entryKeys: compiled.entryKeys,
        charCount: compiled.promptText.length,
      },
      pendingOutgoing: this.getPendingOutgoing(),
      recentOutgoing: this.outgoingQueue.slice(-8).reverse(),
    };
  }
}
