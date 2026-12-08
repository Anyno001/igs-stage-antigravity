#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { IgsHttpBridge } from './http-bridge.mjs';
import { IgsStageStore } from './state-store.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');

function logErr(...args) {
  const line = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  process.stderr.write(`[igs-stage] ${line}\n`);
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--workspace' && argv[i + 1]) out.workspace = argv[++i];
    else if (token.startsWith('--workspace=')) out.workspace = token.slice('--workspace='.length);
    else if (token === '--igs-dist' && argv[i + 1]) out.igsDist = argv[++i];
    else if (token.startsWith('--igs-dist=')) out.igsDist = token.slice('--igs-dist='.length);
    else if (token === '--data-dir' && argv[i + 1]) out.dataDir = argv[++i];
    else if (token.startsWith('--data-dir=')) out.dataDir = token.slice('--data-dir='.length);
    else if (token === '--port' && argv[i + 1]) out.port = Number(argv[++i]);
    else if (token.startsWith('--port=')) out.port = Number(token.slice('--port='.length));
  }
  return out;
}

const cli = parseArgs(process.argv.slice(2));
const rawWorkspace = cli.workspace || process.env.IGS_STAGE_WORKSPACE || '';
const WORKSPACE_DIR = rawWorkspace ? path.resolve(rawWorkspace) : '';
const BUILTIN_IGS_DIST = path.join(PLUGIN_ROOT, 'igs-dist');
const customIgsDist = cli.igsDist || process.env.IGS_STAGE_DIST || '';
const IGS_DIST_DIR =
  customIgsDist && fs.existsSync(path.resolve(customIgsDist))
    ? path.resolve(customIgsDist)
    : BUILTIN_IGS_DIST;
const DATA_DIR = path.resolve(cli.dataDir || process.env.IGS_STAGE_DATA_DIR || path.join(PLUGIN_ROOT, '.data'));
const PREFERRED_PORT = Number(cli.port || process.env.IGS_STAGE_PORT || 17420);
const SHIM_DIR = path.join(PLUGIN_ROOT, 'shim');

const APP_URI = 'ui://igs-stage/bridge.html';
const APP_MIME = 'text/html;profile=mcp-app';

const store = new IgsStageStore({
  workspaceDir: WORKSPACE_DIR,
  dataDir: DATA_DIR,
});

const bridge = new IgsHttpBridge({
  store,
  igsDistDir: IGS_DIST_DIR,
  shimDir: SHIM_DIR,
  preferredPort: PREFERRED_PORT,
  log: logErr,
});

function openUrlInDefaultBrowser(url) {
  try {
    if (process.platform === 'win32') {
      const child = spawn('cmd', ['/c', 'start', '', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
      return { ok: true };
    }
    if (process.platform === 'darwin') {
      const child = spawn('open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
      return { ok: true };
    }
    const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    child.unref();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

function loadBridgeHtml() {
  const htmlPath = process.env.IGS_STAGE_APP_HTML || path.join(PLUGIN_ROOT, 'dist', 'bridge-app.html');
  try {
    return fs.readFileSync(htmlPath, 'utf8');
  } catch {
    return `<!doctype html><html><body style="font-family:system-ui;padding:16px"><h3>IGS 联机桥 UI 尚未构建</h3><p>缺少文件：${htmlPath}</p><p>大屏地址：${bridge.origin}</p></body></html>`;
  }
}

const server = new McpServer(
  {
    name: 'igs-stage',
    version: '1.0.0',
  },
  {
    capabilities: {
      resources: {},
      tools: {},
    },
  },
);

function buildUiCsp() {
  const port = bridge.port || PREFERRED_PORT || 17420;
  const origins = [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
  const cdnOrigins = ['https://cdn.jsdelivr.net'];
  return {
    frameDomains: origins,
    connectDomains: [...origins, ...cdnOrigins],
    resourceDomains: [...origins, ...cdnOrigins],
  };
}

server.registerResource(
  'igs-bridge-ui',
  APP_URI,
  {
    title: 'IGS 舞台联机桥',
    description: 'Antigravity 联机桥：支持在反重力内置页直接打开完整 IGS 舞台或拉起外部浏览器，并自动将舞台操作回传当前对话。',
    mimeType: APP_MIME,
    _meta: {
      ui: {
        prefersBorder: false,
        csp: buildUiCsp(),
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: APP_MIME,
        text: loadBridgeHtml(),
        _meta: {
          ui: {
            prefersBorder: false,
            csp: buildUiCsp(),
          },
        },
      },
    ],
  }),
);

// 1. Open side-pane bridge UI (also entrypoint for aux_pane & global)
server.registerTool(
  'open_igs_bridge',
  {
    title: '打开 IGS 舞台联机桥',
    description:
      '打开 Antigravity 右侧栏的「IGS 舞台」联机桥面板，用于一键在浏览器打开完整 16:9 IGS 舞台、查看在线状态、切换周目并自动接收舞台回传的玩家选项/输入。',
    inputSchema: {
      saveName: z.string().optional().describe('可选：同时切换到的周目名'),
      openBrowser: z.boolean().optional().describe('可选：是否立即用默认浏览器打开大屏舞台'),
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'IGS 舞台' },
          { type: 'global', title: 'IGS 舞台' },
        ],
      },
    },
  },
  async (args = {}) => {
    if (args.saveName && String(args.saveName).trim()) {
      const chat = store.switchSave(args.saveName);
      bridge.broadcast('chat_changed', {
        activeSave: chat.saveName,
        chatId: chat.chatId,
        protagonistName: chat.protagonistName,
        narratorName: chat.narratorName,
        saves: store.listSaves(),
        messages: chat.messages,
        chatMetadata: chat.chatMetadata,
      });
    }

    let browserOpened = false;
    if (args.openBrowser) {
      browserOpened = openUrlInDefaultBrowser(bridge.origin).ok;
    }

    await store.refreshHostConversations();
    const snapshot = store.getBridgeSnapshot(bridge.origin, bridge.clientCount, bridge.lanOrigin);
    return {
      content: [
        {
          type: 'text',
          text: `IGS 舞台联机桥已就绪（周目：${snapshot.activeSave}｜楼层：${snapshot.messageCount}｜大屏在线：${snapshot.stageClientsCount}｜地址：${snapshot.stageUrl}${browserOpened ? '｜已拉起浏览器' : ''}）。`,
        },
      ],
      structuredContent: snapshot,
    };
  },
);

// 2. Get live IGS prompt grammar synced from stage's setExtensionPrompt
server.registerTool(
  'igs_get_stage_prompt',
  {
    title: '获取 IGS 舞台动态规则',
    description:
      '读取当前浏览器 IGS 舞台通过 setExtensionPrompt 实时回流的演出标签规则（当前阅读模式、可用表情/服装/场景词表等）。开启 IGS 舞台模式或收到 promptChanged 提醒时调用。',
    inputSchema: {
      saveName: z.string().optional().describe('可选：先切换到指定周目再读取'),
    },
  },
  async (args = {}) => {
    if (args.saveName && String(args.saveName).trim() && args.saveName.trim() !== store.getActiveSave()) {
      const chat = store.switchSave(args.saveName);
      bridge.broadcast('chat_changed', {
        activeSave: chat.saveName,
        chatId: chat.chatId,
        protagonistName: chat.protagonistName,
        narratorName: chat.narratorName,
        saves: store.listSaves(),
        messages: chat.messages,
        chatMetadata: chat.chatMetadata,
      });
    }
    const compiled = store.getCompiledPrompt({ markSeenByAgent: true });
    await store.refreshHostConversations();
    const snapshot = store.getBridgeSnapshot(bridge.origin, bridge.clientCount, bridge.lanOrigin);
    const header = [
      `【IGS 舞台状态】周目：${snapshot.activeSave} | 楼层：${snapshot.messageCount} | 大屏在线：${snapshot.stageClientsCount} | 地址：${snapshot.stageUrl}`,
      `【规则来源】${compiled.source === 'igs-live' ? `IGS 舞台实时同步（${compiled.entryKeys.join(', ')}）` : '内置基础兜底规则（打开浏览器大屏后将自动同步你在舞台内设定的模式与词表）'}`,
      '---',
      compiled.promptText,
    ].join('\n');

    return {
      content: [{ type: 'text', text: header }],
      structuredContent: {
        ...compiled,
        activeSave: snapshot.activeSave,
        stageUrl: snapshot.stageUrl,
        stageClientsCount: snapshot.stageClientsCount,
      },
    };
  },
);

// 3. Begin turn (arm IGS waiting stage & wait mini-games)
server.registerTool(
  'igs_begin_turn',
  {
    title: '通知 IGS 舞台进入等待态',
    description:
      '在开始撰写本轮正文前调用：让浏览器 IGS 大屏平滑切入等待过场（并可玩等待小游戏），待本轮写完调用 igs_push_turn 后自动结束等待并演出。',
    inputSchema: {
      saveName: z.string().optional().describe('可选：当前周目名'),
      userMessage: z.string().optional().describe('可选：若玩家本轮是在对话区直接输入而非舞台发送，可先补入用户楼层'),
      protagonistName: z.string().optional().describe('可选：主角名'),
    },
  },
  async (args = {}) => {
    if (args.saveName && String(args.saveName).trim() && args.saveName.trim() !== store.getActiveSave()) {
      const chat = store.switchSave(args.saveName, { protagonistName: args.protagonistName });
      bridge.broadcast('chat_changed', {
        activeSave: chat.saveName,
        chatId: chat.chatId,
        protagonistName: chat.protagonistName,
        narratorName: chat.narratorName,
        saves: store.listSaves(),
        messages: chat.messages,
        chatMetadata: chat.chatMetadata,
      });
    }
    if (args.userMessage && String(args.userMessage).trim()) {
      const added = store.appendUserMessage(args.userMessage, {
        saveName: args.saveName,
        protagonistName: args.protagonistName,
        enqueueOutgoing: false,
      });
      if (!added.duplicated) {
        bridge.broadcast('user_message', {
          chatId: added.chat.chatId,
          saveName: added.chat.saveName,
          messageId: added.messageId,
          message: added.message,
        });
      }
    }
    store.setGenerating(true);
    bridge.broadcast('generation_started', {
      chatId: store.getChatId(),
      saveName: store.getActiveSave(),
      at: Date.now(),
    });
    return {
      content: [
        {
          type: 'text',
          text: `已通知 IGS 舞台进入等待态（在线大屏：${bridge.clientCount}）。`,
        },
      ],
    };
  },
);

// 4. Push AI turn to IGS stage
server.registerTool(
  'igs_push_turn',
  {
    title: '推送本轮演出到 IGS 舞台',
    description:
      'IGS 舞台模式核心工具：将本轮写好的带 IGS 标签正文落盘并实时推送到浏览器 IGS 大屏舞台触发演出。支持按周目隔离与 replaceLast 重 Roll 覆盖上一楼。',
    inputSchema: {
      text: z.string().min(1).describe('本轮完整正文（含 [igs-scene] / [igs-char] / [igs-thought] 等 IGS 演出标签）'),
      saveName: z.string().optional().describe('周目名；不传则沿用当前周目'),
      speakerName: z.string().optional().describe('楼层显示名（默认当前周目 GM/叙事名）'),
      protagonistName: z.string().optional().describe('主角名'),
      userMessage: z.string().optional().describe('可选：玩家本轮发言（若玩家不是从舞台发出的，传入后会自动补成上一层用户楼）'),
      replaceLast: z.boolean().optional().describe('重 Roll 时设 true，覆盖当前周目最后一楼 AI 正文并记录新 swipe'),
    },
  },
  async (args) => {
    const result = store.pushAiTurn({
      text: args.text,
      saveName: args.saveName,
      speakerName: args.speakerName,
      protagonistName: args.protagonistName,
      userMessage: args.userMessage,
      replaceLast: Boolean(args.replaceLast),
    });

    if (result.switched) {
      bridge.broadcast('chat_changed', {
        activeSave: result.chat.saveName,
        chatId: result.chat.chatId,
        protagonistName: result.chat.protagonistName,
        narratorName: result.chat.narratorName,
        saves: store.listSaves(),
        messages: result.chat.messages,
        chatMetadata: result.chat.chatMetadata,
      });
    } else {
      if (result.userAdded) {
        bridge.broadcast('user_message', {
          chatId: result.chat.chatId,
          saveName: result.chat.saveName,
          messageId: result.userAdded.messageId,
          message: result.userAdded.message,
        });
      }
      bridge.broadcast('floor_pushed', {
        chatId: result.chat.chatId,
        saveName: result.chat.saveName,
        messageId: result.messageId,
        message: result.message,
        replaced: result.replaced,
        totalMessages: result.chat.messages.length,
      });
    }

    const noteParts = [
      `已推送至 IGS 舞台（周目：${result.chat.saveName}｜楼层 #${result.messageId}${result.replaced ? ' [重Roll覆盖]' : ''}｜在线大屏：${bridge.clientCount}）`,
    ];
    if (bridge.clientCount === 0) {
      noteParts.push(`提示：当前尚未打开浏览器大屏，可访问 ${bridge.origin} 或在右侧栏点「打开大屏舞台」`);
    }
    if (result.promptChanged) {
      noteParts.push('注意：检测到用户在 IGS 舞台修改了模式或素材词表，下轮前可调 igs_get_stage_prompt 同步最新规则');
    }

    return {
      content: [{ type: 'text', text: noteParts.join('；') }],
      structuredContent: {
        ok: true,
        saveName: result.chat.saveName,
        chatId: result.chat.chatId,
        messageId: result.messageId,
        replaced: result.replaced,
        stageClientsCount: bridge.clientCount,
        stageUrl: bridge.origin,
        promptChanged: result.promptChanged,
      },
    };
  },
);

// 5. Sync save / pop / clear / status
server.registerTool(
  'igs_sync_save',
  {
    title: '管理 IGS 舞台周目与楼层',
    description: '切换周目、查询当前舞台状态、撤回最后 N 楼（pop）或清空当前周目舞台楼层（clear）。',
    inputSchema: {
      action: z.enum(['status', 'switch', 'pop', 'clear']).default('status'),
      saveName: z.string().optional(),
      protagonistName: z.string().optional(),
      narratorName: z.string().optional(),
      count: z.number().int().min(1).max(20).optional(),
    },
  },
  async (args) => {
    if (args.action === 'switch') {
      const chat = store.switchSave(args.saveName || store.getActiveSave(), {
        protagonistName: args.protagonistName,
        narratorName: args.narratorName,
      });
      bridge.broadcast('chat_changed', {
        activeSave: chat.saveName,
        chatId: chat.chatId,
        protagonistName: chat.protagonistName,
        narratorName: chat.narratorName,
        saves: store.listSaves(),
        messages: chat.messages,
        chatMetadata: chat.chatMetadata,
      });
      return {
        content: [{ type: 'text', text: `已切换 IGS 舞台到周目「${chat.saveName}」（共 ${chat.messages.length} 楼，主角：${chat.protagonistName}）。` }],
      };
    }

    if (args.action === 'pop') {
      const { chat, removedCount } = store.popMessages(args.count || 1, args.saveName);
      bridge.broadcast('chat_changed', {
        activeSave: chat.saveName,
        chatId: chat.chatId,
        protagonistName: chat.protagonistName,
        narratorName: chat.narratorName,
        saves: store.listSaves(),
        messages: chat.messages,
        chatMetadata: chat.chatMetadata,
      });
      return {
        content: [{ type: 'text', text: `已从周目「${chat.saveName}」撤回 ${removedCount} 楼，剩余 ${chat.messages.length} 楼。` }],
      };
    }

    if (args.action === 'clear') {
      const chat = store.clearChat(args.saveName);
      bridge.broadcast('chat_changed', {
        activeSave: chat.saveName,
        chatId: chat.chatId,
        protagonistName: chat.protagonistName,
        narratorName: chat.narratorName,
        saves: store.listSaves(),
        messages: chat.messages,
        chatMetadata: chat.chatMetadata,
      });
      return {
        content: [{ type: 'text', text: `已清空周目「${chat.saveName}」的舞台楼层记录。` }],
      };
    }

    const snap = store.getBridgeSnapshot(bridge.origin, bridge.clientCount, bridge.lanOrigin);
    return {
      content: [
        {
          type: 'text',
          text: `周目：${snap.activeSave}｜楼层：${snap.messageCount}｜大屏在线：${snap.stageClientsCount}｜待发消息：${snap.pendingOutgoing.length}｜地址：${snap.stageUrl}`,
        },
      ],
      structuredContent: snap,
    };
  },
);

// === App-only tools for the side-pane bridge UI ===
const APP_ONLY = { ui: { visibility: ['app'] } };

server.registerTool(
  'bridge_poll_state',
  {
    title: '轮询联机桥状态',
    inputSchema: {},
    _meta: APP_ONLY,
  },
  async () => {
    await store.refreshHostConversations();
    const snap = store.getBridgeSnapshot(bridge.origin, bridge.clientCount, bridge.lanOrigin);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: snap,
    };
  },
);

server.registerTool(
  'bridge_ack_outgoing',
  {
    title: '确认已转发舞台消息',
    inputSchema: {
      id: z.string(),
      status: z.enum(['sent', 'discarded']).optional(),
    },
    _meta: APP_ONLY,
  },
  async (args) => {
    store.ackOutgoing(args.id, args.status || 'sent');
    const snap = store.getBridgeSnapshot(bridge.origin, bridge.clientCount, bridge.lanOrigin);
    return {
      content: [{ type: 'text', text: 'acked' }],
      structuredContent: snap,
    };
  },
);

server.registerTool(
  'bridge_set_prefs',
  {
    title: '更新联机桥偏好',
    inputSchema: {
      autoSend: z.boolean().optional(),
      protagonistName: z.string().optional(),
      narratorName: z.string().optional(),
    },
    _meta: APP_ONLY,
  },
  async (args) => {
    store.setPrefs(args);
    const snap = store.getBridgeSnapshot(bridge.origin, bridge.clientCount, bridge.lanOrigin);
    return {
      content: [{ type: 'text', text: 'updated' }],
      structuredContent: snap,
    };
  },
);

server.registerTool(
  'bridge_switch_save',
  {
    title: '从侧边栏切换周目',
    inputSchema: {
      saveName: z.string(),
    },
    _meta: APP_ONLY,
  },
  async (args) => {
    const chat = store.switchSave(args.saveName);
    bridge.broadcast('chat_changed', {
      activeSave: chat.saveName,
      chatId: chat.chatId,
      protagonistName: chat.protagonistName,
      narratorName: chat.narratorName,
      saves: store.listSaves(),
      messages: chat.messages,
      chatMetadata: chat.chatMetadata,
    });
    const snap = store.getBridgeSnapshot(bridge.origin, bridge.clientCount, bridge.lanOrigin);
    return {
      content: [{ type: 'text', text: 'switched' }],
      structuredContent: snap,
    };
  },
);

server.registerTool(
  'bridge_create_save',
  {
    title: '新建并切换到指定对话',
    inputSchema: {
      saveName: z.string().min(1),
    },
    _meta: APP_ONLY,
  },
  async (args) => {
    const chat = store.createSave(args.saveName);
    bridge.broadcast('chat_changed', {
      activeSave: chat.saveName,
      chatId: chat.chatId,
      protagonistName: chat.protagonistName,
      narratorName: chat.narratorName,
      saves: store.listSaves(),
      messages: chat.messages,
      chatMetadata: chat.chatMetadata,
    });
    const snap = store.getBridgeSnapshot(bridge.origin, bridge.clientCount, bridge.lanOrigin);
    return {
      content: [{ type: 'text', text: 'created' }],
      structuredContent: snap,
    };
  },
);

server.registerTool(
  'bridge_delete_save',
  {
    title: '删除指定舞台对话',
    inputSchema: {
      saveName: z.string().min(1),
    },
    _meta: APP_ONLY,
  },
  async (args) => {
    const chat = store.deleteSave(args.saveName);
    bridge.broadcast('chat_changed', {
      activeSave: chat.saveName,
      chatId: chat.chatId,
      protagonistName: chat.protagonistName,
      narratorName: chat.narratorName,
      saves: store.listSaves(),
      messages: chat.messages,
      chatMetadata: chat.chatMetadata,
    });
    const snap = store.getBridgeSnapshot(bridge.origin, bridge.clientCount, bridge.lanOrigin);
    return {
      content: [{ type: 'text', text: 'deleted' }],
      structuredContent: snap,
    };
  },
);

server.registerTool(
  'bridge_open_browser',
  {
    title: '在默认浏览器打开 IGS 大屏舞台',
    inputSchema: {},
    _meta: APP_ONLY,
  },
  async () => {
    const res = openUrlInDefaultBrowser(bridge.origin);
    const snap = store.getBridgeSnapshot(bridge.origin, bridge.clientCount, bridge.lanOrigin);
    return {
      content: [{ type: 'text', text: res.ok ? 'opened' : res.error || 'failed' }],
      structuredContent: { ...snap, openResult: res },
    };
  },
);

server.registerTool(
  'bridge_push_demo',
  {
    title: '推送示例演出到舞台',
    inputSchema: {},
    _meta: APP_ONLY,
  },
  async () => {
    const demoText = [
      '[igs-scene:街角咖啡馆|傍晚|小雨||林雾]',
      '玻璃窗外的雨点顺着霓虹灯影滑落，门铃轻响了一声，暖黄的灯光把木质吧台照得微亮。',
      '[igs-char:林雾|微笑|风衣|欢迎来到反重力跑团的 IGS 全屏舞台——联机桥已经接通了。]',
      '[igs-thought:林雾|思考|风衣|试试切一套你喜欢的皮肤，或者直接在对话框下方发一句话看看能不能传回 Antigravity 吧。]',
      '她把刚冲好的热可可推到桌边，指尖轻轻点了点桌面，静静等着你的下一句指示。',
    ].join('\n');

    const result = store.pushAiTurn({
      text: demoText,
      speakerName: '林雾',
    });

    bridge.broadcast('floor_pushed', {
      chatId: result.chat.chatId,
      saveName: result.chat.saveName,
      messageId: result.messageId,
      message: result.message,
      replaced: false,
      totalMessages: result.chat.messages.length,
    });

    const snap = store.getBridgeSnapshot(bridge.origin, bridge.clientCount, bridge.lanOrigin);
    return {
      content: [{ type: 'text', text: 'demo pushed' }],
      structuredContent: snap,
    };
  },
);

server.registerTool(
  'bridge_get_full_chat',
  {
    title: '获取当前周目完整楼层（供手机全屏油猴同步）',
    inputSchema: {},
    _meta: APP_ONLY,
  },
  async () => {
    await store.refreshHostConversations();
    const chat = store.loadChat();
    // Cap payload well under Antigravity's 1 MiB structuredContent limit.
    let messages = Array.isArray(chat.messages) ? chat.messages : [];
    const MAX_BYTES = 720 * 1024;
    if (Buffer.byteLength(JSON.stringify(messages), 'utf8') > MAX_BYTES && messages.length > 1) {
      const kept = [];
      let used = 0;
      for (let i = messages.length - 1; i >= 0; i--) {
        const size = Buffer.byteLength(JSON.stringify(messages[i]), 'utf8');
        if (used + size > MAX_BYTES && kept.length > 0) break;
        kept.unshift(messages[i]);
        used += size;
      }
      messages = kept;
    }
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        revision: store.revision,
        generating: store.generating,
        activeSave: chat.saveName,
        chatId: chat.chatId,
        protagonistName: chat.protagonistName,
        narratorName: chat.narratorName,
        saves: store.listSaves(),
        messages,
        chatMetadata: chat.chatMetadata || {},
      },
    };
  },
);

server.registerTool(
  'bridge_user_send_from_app',
  {
    title: '记录手机全屏油猴已直发的用户楼层',
    inputSchema: {
      text: z.string().min(1),
      saveName: z.string().optional(),
    },
    _meta: APP_ONLY,
  },
  async (args) => {
    const resData = store.appendUserMessage(args.text, {
      saveName: args.saveName,
      enqueueOutgoing: false,
    });
    if (!resData.duplicated) {
      bridge.broadcast('user_message', {
        chatId: resData.chat.chatId,
        saveName: resData.chat.saveName,
        messageId: resData.messageId,
        message: resData.message,
      });
    }
    store.setGenerating(true);
    bridge.broadcast('generation_started', {
      chatId: resData.chat.chatId,
      saveName: resData.chat.saveName,
      at: Date.now(),
    });
    const snap = store.getBridgeSnapshot(bridge.origin, bridge.clientCount, bridge.lanOrigin);
    return {
      content: [{ type: 'text', text: 'recorded' }],
      structuredContent: snap,
    };
  },
);

server.registerTool(
  'bridge_sync_prompt_from_app',
  {
    title: '同步手机全屏油猴回流的 IGS 动态规则',
    inputSchema: {
      key: z.string().min(1),
      value: z.string(),
      position: z.number().optional(),
      depth: z.number().optional(),
    },
    _meta: APP_ONLY,
  },
  async (args) => {
    store.updateExtensionPrompt({
      key: args.key,
      value: args.value,
      position: args.position ?? 1,
      depth: args.depth ?? 0,
    });
    const snap = store.getBridgeSnapshot(bridge.origin, bridge.clientCount, bridge.lanOrigin);
    return {
      content: [{ type: 'text', text: 'synced' }],
      structuredContent: snap,
    };
  },
);

server.registerTool(
  'bridge_save_chat_from_app',
  {
    title: '持久化手机全屏油猴回传的聊天元数据',
    inputSchema: {
      chatId: z.string().optional(),
      saveName: z.string().optional(),
      chatMetadata: z.record(z.string(), z.any()).optional(),
    },
    _meta: APP_ONLY,
  },
  async (args) => {
    store.syncChatFromClient({
      chatId: args.chatId,
      saveName: args.saveName,
      chatMetadata: args.chatMetadata,
    });
    const snap = store.getBridgeSnapshot(bridge.origin, bridge.clientCount, bridge.lanOrigin);
    return {
      content: [{ type: 'text', text: 'saved' }],
      structuredContent: snap,
    };
  },
);

server.registerTool(
  'bridge_tavern_file',
  {
    title: '读写内置真 IGS 舞台的持久化设置/文件',
    inputSchema: {
      op: z.enum(['get', 'upload', 'delete']),
      name: z.string().min(1),
      data: z.string().optional(),
    },
    _meta: APP_ONLY,
  },
  async (args) => {
    const filesRoot = path.resolve(store.tavernUserDir, 'files');
    fs.mkdirSync(filesRoot, { recursive: true });
    const safeName = String(args.name || '')
      .replace(/^\/?(?:user\/files\/)?/, '')
      .replace(/[\\/:*?"<>|]/g, '_')
      .replace(/\.\./g, '_')
      .trim();
    const target = path.resolve(filesRoot, safeName);
    if (!safeName || (target !== filesRoot && !target.startsWith(filesRoot + path.sep))) {
      return {
        content: [{ type: 'text', text: 'invalid' }],
        structuredContent: { ok: false, status: 400 },
      };
    }

    if (args.op === 'get') {
      try {
        const buf = fs.readFileSync(target);
        return {
          content: [{ type: 'text', text: 'ok' }],
          structuredContent: { ok: true, status: 200, base64: buf.toString('base64') },
        };
      } catch {
        return {
          content: [{ type: 'text', text: 'not_found' }],
          structuredContent: { ok: false, status: 404 },
        };
      }
    }

    if (args.op === 'upload') {
      const buf = Buffer.from(String(args.data || ''), 'base64');
      fs.writeFileSync(target, buf);
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: { ok: true, status: 200, path: `/user/files/${safeName}` },
      };
    }

    if (args.op === 'delete') {
      try {
        if (fs.existsSync(target)) fs.unlinkSync(target);
      } catch {
        // Ignore
      }
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: { ok: true, status: 200 },
      };
    }

    return {
      content: [{ type: 'text', text: 'noop' }],
      structuredContent: { ok: false, status: 400 },
    };
  },
);

async function main() {
  await bridge.start();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logErr(`MCP server ready. workspace=${WORKSPACE_DIR} igsDist=${IGS_DIST_DIR} dataDir=${DATA_DIR}`);

  const shutdown = async () => {
    await bridge.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  logErr('Fatal error:', err?.stack || String(err));
  process.exit(1);
});
