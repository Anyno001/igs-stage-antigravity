import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

function detectLanIpv4() {
  try {
    const nets = os.networkInterfaces();
    const candidates = [];
    for (const [name, addrs] of Object.entries(nets)) {
      if (!Array.isArray(addrs)) continue;
      // Deprioritize virtual adapters (WSL, Hyper-V, Docker, VMware, VirtualBox)
      const isVirtual = /vEthernet|WSL|Docker|VMware|VirtualBox|Loopback|Tailscale|ZeroTier/i.test(name);
      for (const info of addrs) {
        if (!info || info.family !== 'IPv4' || info.internal) continue;
        const ip = info.address;
        if (!ip || ip.startsWith('127.') || ip.startsWith('169.254.')) continue;
        let score = isVirtual ? 1 : 10;
        if (ip.startsWith('192.168.')) score += 5;
        else if (ip.startsWith('10.')) score += 3;
        else if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) score += 2;
        candidates.push({ ip, score });
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0]?.ip || '';
  } catch {
    return '';
  }
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
};

const MAX_BODY_BYTES = 64 * 1024 * 1024; // 64 MiB for image/settings uploads

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] || 'application/octet-stream';
}

function safeResolve(baseDir, relPath) {
  const normalizedBase = path.resolve(baseDir);
  const cleaned = String(relPath || '')
    .replace(/^\/+/, '')
    .replace(/\\/g, '/');
  const resolved = path.resolve(normalizedBase, cleaned);
  if (resolved !== normalizedBase && !resolved.startsWith(normalizedBase + path.sep)) {
    return null;
  }
  return resolved;
}

function sanitizeSegment(seg) {
  return String(seg || '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\.\./g, '_')
    .trim();
}

function applyCors(req, res) {
  const origin = req.headers.origin;
  res.setHeader('Access-Control-Allow-Origin', origin && origin !== 'null' ? origin : '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-CSRF-Token, X-IGS-Bridge');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function parseCustomHeaders(raw) {
  const out = {};
  if (!raw) return out;
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      if (k && v != null && String(v).trim() !== '') out[k] = String(v);
    }
    return out;
  }
  const str = String(raw).trim();
  if (!str) return out;
  try {
    const parsed = JSON.parse(str);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed)) {
        if (k && v != null && String(v).trim() !== '') out[k] = String(v);
      }
      return out;
    }
  } catch {
    // Parse simple "Header: Value" lines
    for (const line of str.split(/\r?\n/)) {
      const idx = line.indexOf(':');
      if (idx <= 0) continue;
      const k = line.slice(0, idx).trim().replace(/^["']|["']$/g, '');
      const v = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
      if (k && v) out[k] = v;
    }
  }
  return out;
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Payload too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Payload too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (!raw.trim()) return resolve({});
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(Object.assign(new Error(`Invalid JSON: ${err.message}`), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function serveStaticFile(req, res, filePath, { cacheControl = 'no-cache' } = {}) {
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }

    const mime = getMimeType(filePath);
    const total = stat.size;
    const range = req.headers.range;

    if (range && /^bytes=\d*-\d*$/.test(range)) {
      const [startStr, endStr] = range.replace(/^bytes=/, '').split('-');
      const start = startStr ? parseInt(startStr, 10) : 0;
      const end = endStr ? Math.min(parseInt(endStr, 10), total - 1) : total - 1;
      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        'Content-Type': mime,
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        'Cache-Control': cacheControl,
      });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(filePath, { start, end }).pipe(res);
      return;
    }

    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': total,
      'Accept-Ranges': 'bytes',
      'Cache-Control': cacheControl,
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(filePath).pipe(res);
  });
}

export class IgsHttpBridge {
  constructor({ store, igsDistDir, shimDir, preferredPort = 17420, log = () => {} }) {
    this.store = store;
    this.igsDistDir = path.resolve(igsDistDir);
    this.shimDir = path.resolve(shimDir);
    this.preferredPort = Number(preferredPort) || 17420;
    this.log = log;
    this.port = 0;
    this.origin = '';
    this.server = null;
    this.sseClients = new Set();
    this.heartbeatTimer = null;
  }

  get lanOrigin() {
    const ip = detectLanIpv4();
    const port = this.port || this.preferredPort || 17420;
    return ip ? `http://${ip}:${port}` : this.origin;
  }

  get clientCount() {
    return this.sseClients.size;
  }

  broadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of this.sseClients) {
      try {
        res.write(payload);
      } catch {
        this.sseClients.delete(res);
      }
    }
  }

  async start() {
    this.server = http.createServer((req, res) => {
      this._handleRequest(req, res).catch((err) => {
        const status = Number(err?.status) || 500;
        this.log('HTTP error:', err?.message || String(err));
        if (!res.headersSent) {
          sendJson(res, status, { ok: false, error: err?.message || 'Internal Server Error' });
        }
      });
    });

    const candidates = [];
    for (let i = 0; i < 16; i++) candidates.push(this.preferredPort + i);
    candidates.push(0);

    let boundPort = 0;
    for (const port of candidates) {
      try {
        boundPort = await new Promise((resolve, reject) => {
          const onErr = (err) => {
            this.server.off('listening', onListen);
            reject(err);
          };
          const onListen = () => {
            this.server.off('error', onErr);
            const addr = this.server.address();
            resolve(typeof addr === 'object' && addr ? addr.port : port);
          };
          this.server.once('error', onErr);
          this.server.once('listening', onListen);
          this.server.listen(port, '0.0.0.0');
        });
        break;
      } catch (err) {
        if (err?.code !== 'EADDRINUSE') throw err;
      }
    }

    this.port = boundPort;
    this.origin = `http://127.0.0.1:${this.port}`;

    this.heartbeatTimer = setInterval(() => {
      for (const res of this.sseClients) {
        try {
          res.write(': ping\n\n');
        } catch {
          this.sseClients.delete(res);
        }
      }
    }, 20000);
    this.heartbeatTimer.unref?.();

    this.log(`IGS stage HTTP bridge listening at ${this.origin}`);
    return this.origin;
  }

  async stop() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const res of this.sseClients) {
      try {
        res.end();
      } catch {
        // Ignore
      }
    }
    this.sseClients.clear();
    if (this.server) {
      await new Promise((resolve) => this.server.close(() => resolve()));
      this.server = null;
    }
  }

  async _handleRequest(req, res) {
    applyCors(req, res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = decodeURIComponent(url.pathname);

    // 1. Stage HTML entry
    if ((pathname === '/' || pathname === '/stage' || pathname === '/stage.html' || pathname === '/index.html') && (req.method === 'GET' || req.method === 'HEAD')) {
      const stagePath = path.join(this.shimDir, 'stage.html');
      const html = fs.readFileSync(stagePath, 'utf8');
      const activeChat = this.store.loadChat();
      const reqOrigin = req.headers.host ? `http://${req.headers.host}` : this.origin;
      const boot = {
        origin: reqOrigin,
        activeSave: activeChat.saveName,
        chatId: activeChat.chatId,
        protagonistName: activeChat.protagonistName,
        narratorName: activeChat.narratorName,
        saves: this.store.listSaves(),
        igsDistExists: fs.existsSync(path.join(this.igsDistDir, 'igs.bundle.js')),
      };
      const injected = html.replace(
        '/*__IGS_BRIDGE_BOOT__*/',
        `window.__IGS_BRIDGE_BOOT__ = ${JSON.stringify(boot)};`,
      );
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(req.method === 'HEAD' ? undefined : injected);
      return;
    }

    // 2. Shim & userscript assets
    if (pathname.startsWith('/shim/') && (req.method === 'GET' || req.method === 'HEAD')) {
      const filePath = safeResolve(this.shimDir, pathname.slice('/shim/'.length));
      if (!filePath) return sendJson(res, 403, { ok: false, error: 'Forbidden' });
      serveStaticFile(req, res, filePath, { cacheControl: 'no-store' });
      return;
    }

    if (pathname.startsWith('/userscript/') && (req.method === 'GET' || req.method === 'HEAD')) {
      const userscriptDir = path.resolve(this.shimDir, '..', 'userscript');
      const filePath = safeResolve(userscriptDir, pathname.slice('/userscript/'.length));
      if (!filePath) return sendJson(res, 403, { ok: false, error: 'Forbidden' });
      serveStaticFile(req, res, filePath, { cacheControl: 'no-store' });
      return;
    }

    // 3. IGS dist static hosting (local bundled core first, fallback to jsDelivr CDN for large media packs)
    if (pathname.startsWith('/dist/') && (req.method === 'GET' || req.method === 'HEAD')) {
      const rel = pathname.slice('/dist/'.length);
      const filePath = safeResolve(this.igsDistDir, rel);
      if (!filePath) return sendJson(res, 403, { ok: false, error: 'Forbidden' });
      if (!fs.existsSync(filePath)) {
        const encodedRel = rel
          .split('/')
          .filter(Boolean)
          .map((seg) => encodeURIComponent(seg))
          .join('/');
        const cdnUrl = `https://cdn.jsdelivr.net/gh/Anyno001/Immersive-Galgame-System-AnyNo001@main/app/dist/${encodedRel}`;
        res.writeHead(302, {
          Location: cdnUrl,
          'Cache-Control': 'public, max-age=3600',
        });
        res.end();
        return;
      }
      serveStaticFile(req, res, filePath, { cacheControl: 'no-cache' });
      return;
    }

    // 4. SillyTavern-compatible user file / image endpoints
    if (pathname === '/api/files/upload' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const rawName = String(body.name || '').replace(/\\/g, '/').replace(/^\/+/, '');
      const filePath = safeResolve(path.join(this.store.tavernUserDir, 'files'), rawName);
      if (!rawName || !filePath) {
        return sendJson(res, 400, { ok: false, error: 'Invalid file name' });
      }
      const data = typeof body.data === 'string' ? Buffer.from(body.data, 'base64') : Buffer.alloc(0);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, data);
      return sendJson(res, 200, { ok: true, path: `user/files/${rawName}` });
    }

    if (pathname === '/api/files/delete' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const rel = String(body.path || '').replace(/^\/?user\/files\//, '');
      const filePath = safeResolve(path.join(this.store.tavernUserDir, 'files'), rel);
      if (!rel || !filePath) return sendJson(res, 400, { ok: false, error: 'Invalid path' });
      try {
        fs.unlinkSync(filePath);
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
      return sendJson(res, 200, { ok: true });
    }

    if (pathname.startsWith('/user/files/') && (req.method === 'GET' || req.method === 'HEAD')) {
      const rel = pathname.slice('/user/files/'.length);
      const filePath = safeResolve(path.join(this.store.tavernUserDir, 'files'), rel);
      if (!filePath) return sendJson(res, 403, { ok: false, error: 'Forbidden' });
      if (rel.toLowerCase().endsWith('.json') && fs.existsSync(filePath)) {
        const reqOrigin = req.headers.host ? `http://${req.headers.host}` : this.origin;
        const port = this.port || this.preferredPort || 17420;
        const loopbackRe = new RegExp(`https?://(?:127\\.0\\.0\\.1|localhost):${port}(?=/)`, 'gi');
        const text = fs.readFileSync(filePath, 'utf8').replace(loopbackRe, reqOrigin);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(req.method === 'HEAD' ? undefined : text);
        return;
      }
      serveStaticFile(req, res, filePath, { cacheControl: 'no-store' });
      return;
    }

    if (pathname === '/api/images/upload' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const chName = sanitizeSegment(body.ch_name || 'igs-media') || 'igs-media';
      const baseFilename = sanitizeSegment(String(body.filename || `img_${Date.now()}`).replace(/\.[^.]+$/, ''));
      const fmt = sanitizeSegment(body.format || 'png').toLowerCase() || 'png';
      const rel = `${chName}/${baseFilename}.${fmt}`;
      const filePath = safeResolve(path.join(this.store.tavernUserDir, 'images'), rel);
      if (!filePath) return sendJson(res, 400, { ok: false, error: 'Invalid image path' });

      let rawBase64 = String(body.image || '');
      const prefixIdx = rawBase64.indexOf(',');
      if (rawBase64.startsWith('data:') && prefixIdx >= 0) {
        rawBase64 = rawBase64.slice(prefixIdx + 1);
      }
      const bytes = Buffer.from(rawBase64, 'base64');
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, bytes);
      return sendJson(res, 200, { ok: true, path: `user/images/${rel}` });
    }

    if (pathname === '/api/images/delete' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const rel = String(body.path || '').replace(/^\/?user\/images\//, '');
      const filePath = safeResolve(path.join(this.store.tavernUserDir, 'images'), rel);
      if (!rel || !filePath) return sendJson(res, 400, { ok: false, error: 'Invalid path' });
      try {
        fs.unlinkSync(filePath);
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/images/list' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const folder = sanitizeSegment(body.folder || 'igs-media');
      const dirPath = safeResolve(path.join(this.store.tavernUserDir, 'images'), folder);
      if (!dirPath) return sendJson(res, 400, { ok: false, error: 'Invalid folder' });
      let files = [];
      try {
        files = fs
          .readdirSync(dirPath, { withFileTypes: true })
          .filter((d) => d.isFile())
          .map((d) => d.name);
      } catch {
        files = [];
      }
      return sendJson(res, 200, files);
    }

    if (pathname.startsWith('/user/images/') && (req.method === 'GET' || req.method === 'HEAD')) {
      const rel = pathname.slice('/user/images/'.length);
      const filePath = safeResolve(path.join(this.store.tavernUserDir, 'images'), rel);
      if (!filePath) return sendJson(res, 403, { ok: false, error: 'Forbidden' });
      serveStaticFile(req, res, filePath, { cacheControl: 'no-store' });
      return;
    }

    // 5. Bridge SSE & REST APIs
    if (pathname === '/bridge/health' && req.method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        origin: this.origin,
        stageClients: this.clientCount,
        activeSave: this.store.getActiveSave(),
        igsDistReady: fs.existsSync(path.join(this.igsDistDir, 'igs.bundle.js')),
      });
    }

    if (pathname === '/bridge/state' && req.method === 'GET') {
      await this.store.refreshHostConversations();
      const chat = this.store.loadChat();
      return sendJson(res, 200, {
        ok: true,
        revision: this.store.revision,
        generating: this.store.generating,
        activeSave: chat.saveName,
        chatId: chat.chatId,
        protagonistName: chat.protagonistName,
        narratorName: chat.narratorName,
        saves: this.store.listSaves(),
        messages: chat.messages,
        chatMetadata: chat.chatMetadata,
      });
    }

    if (pathname === '/bridge/events' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      this.sseClients.add(res);
      const chat = this.store.loadChat();
      res.write(
        `event: snapshot\ndata: ${JSON.stringify({
          revision: this.store.revision,
          generating: this.store.generating,
          activeSave: chat.saveName,
          chatId: chat.chatId,
          protagonistName: chat.protagonistName,
          narratorName: chat.narratorName,
          saves: this.store.listSaves(),
          messages: chat.messages,
          chatMetadata: chat.chatMetadata,
        })}\n\n`,
      );
      req.on('close', () => {
        this.sseClients.delete(res);
      });
      return;
    }

    if (pathname === '/bridge/user-send' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const text = String(body.text || '').trim();
      if (!text) return sendJson(res, 400, { ok: false, error: 'Empty message' });
      const resData = this.store.appendUserMessage(text, {
        saveName: body.saveName,
        enqueueOutgoing: true,
      });
      this.broadcast('user_message', {
        chatId: resData.chat.chatId,
        saveName: resData.chat.saveName,
        messageId: resData.messageId,
        message: resData.message,
      });
      return sendJson(res, 200, {
        ok: true,
        messageId: resData.messageId,
        outgoingId: resData.queuedItem?.id || null,
      });
    }

    if (pathname === '/bridge/save-chat' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const chat = this.store.syncChatFromClient({
        chatId: body.chatId,
        saveName: body.saveName,
        messages: body.messages,
        chatMetadata: body.chatMetadata,
      });
      return sendJson(res, 200, {
        ok: true,
        chatId: chat.chatId,
        messageCount: chat.messages.length,
      });
    }

    if (pathname === '/bridge/extension-prompt' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const prompts = this.store.updateExtensionPrompt({
        key: body.key,
        value: body.value,
        position: body.position,
        depth: body.depth,
      });
      return sendJson(res, 200, {
        ok: true,
        hash: prompts.hash,
        source: prompts.source,
        entryCount: Object.keys(prompts.entries || {}).length,
      });
    }

    if (pathname === '/bridge/switch-save' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const chat = this.store.switchSave(body.saveName, {
        protagonistName: body.protagonistName,
        narratorName: body.narratorName,
      });
      this.broadcast('chat_changed', {
        activeSave: chat.saveName,
        chatId: chat.chatId,
        protagonistName: chat.protagonistName,
        narratorName: chat.narratorName,
        saves: this.store.listSaves(),
        messages: chat.messages,
        chatMetadata: chat.chatMetadata,
      });
      return sendJson(res, 200, {
        ok: true,
        activeSave: chat.saveName,
        chatId: chat.chatId,
        messageCount: chat.messages.length,
      });
    }

    // Cross-device localStorage mirror (API keys & local IGS prefs, stored only in PLUGIN_DATA)
    if (pathname === '/bridge/kv' && (req.method === 'GET' || req.method === 'POST')) {
      const kvPath = path.join(this.store.dataDir, 'igs-local-kv.json');
      let current = {};
      try {
        if (fs.existsSync(kvPath)) {
          const parsed = JSON.parse(fs.readFileSync(kvPath, 'utf8'));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) current = parsed;
        }
      } catch {
        current = {};
      }

      if (req.method === 'GET') {
        const reqOrigin = req.headers.host ? `http://${req.headers.host}` : this.origin;
        const port = this.port || this.preferredPort || 17420;
        const loopbackRe = new RegExp(`https?://(?:127\\.0\\.0\\.1|localhost):${port}(?=/)`, 'gi');
        const rewritten = {};
        for (const [k, v] of Object.entries(current)) {
          rewritten[k] = typeof v === 'string' ? v.replace(loopbackRe, reqOrigin) : v;
        }
        return sendJson(res, 200, { ok: true, kv: rewritten });
      }

      const body = await readJsonBody(req);
      const setMap = body && typeof body.set === 'object' && !Array.isArray(body.set) ? body.set : {};
      const delList = Array.isArray(body?.del) ? body.del : [];
      let changed = false;

      for (const [k, v] of Object.entries(setMap)) {
        if (typeof k !== 'string' || !k || typeof v !== 'string') continue;
        if (current[k] !== v) {
          current[k] = v;
          changed = true;
        }
      }
      for (const k of delList) {
        if (typeof k === 'string' && Object.prototype.hasOwnProperty.call(current, k)) {
          delete current[k];
          changed = true;
        }
      }

      if (changed) {
        fs.mkdirSync(this.store.dataDir, { recursive: true });
        fs.writeFileSync(kvPath, JSON.stringify(current, null, 2), 'utf8');
      }
      return sendJson(res, 200, { ok: true, count: Object.keys(current).length });
    }

    // 6. SillyTavern-compatible Secondary LLM Backend Proxy (/api/backends/chat-completions/status|generate)
    if (
      (pathname === '/api/backends/chat-completions/status' ||
        pathname === '/api/backends/chat-completions/generate') &&
      req.method === 'POST'
    ) {
      const body = await readJsonBody(req);
      const base = String(body.custom_url || '').trim().replace(/\/+$/, '');
      if (!base) {
        return sendJson(res, 400, { error: { message: 'Missing custom_url' } });
      }
      const extraHeaders = parseCustomHeaders(body.custom_include_headers);
      const isStatus = pathname.endsWith('/status');
      const targetUrl = isStatus ? `${base}/models` : `${base}/chat/completions`;

      let upstreamRes;
      try {
        if (isStatus) {
          upstreamRes = await fetch(targetUrl, {
            method: 'GET',
            headers: {
              Accept: 'application/json',
              ...extraHeaders,
            },
          });
        } else {
          const payload = {
            model: body.model,
            messages: body.messages,
            stream: Boolean(body.stream),
          };
          for (const optKey of ['temperature', 'top_p', 'max_tokens', 'presence_penalty', 'frequency_penalty', 'stop', 'response_format', 'seed']) {
            if (body[optKey] !== undefined) payload[optKey] = body[optKey];
          }
          if (body.custom_include_body) {
            try {
              const inc = JSON.parse(String(body.custom_include_body));
              if (inc && typeof inc === 'object' && !Array.isArray(inc)) Object.assign(payload, inc);
            } catch { /* ignore */ }
          }
          if (body.custom_exclude_body) {
            try {
              const exc = JSON.parse(String(body.custom_exclude_body));
              if (Array.isArray(exc)) {
                for (const k of exc) delete payload[k];
              }
            } catch { /* ignore */ }
          }
          upstreamRes = await fetch(targetUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
              ...extraHeaders,
            },
            body: JSON.stringify(payload),
          });
        }
      } catch (err) {
        return sendJson(res, 502, {
          error: { message: `无法连接上游独立 API (${targetUrl}): ${err?.message || err}` },
        });
      }

      const rawBuf = Buffer.from(await upstreamRes.arrayBuffer());
      res.writeHead(upstreamRes.status, {
        'Content-Type': upstreamRes.headers.get('content-type') || 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(rawBuf);
      return;
    }

    // 7. SillyTavern-compatible CORS Proxy (/proxy/<targetUrl>)
    if (pathname.startsWith('/proxy/')) {
      const rawTarget = req.url.slice('/proxy/'.length);
      let decodedTarget = rawTarget;
      if (/^https?%3A/i.test(rawTarget)) {
        try { decodedTarget = decodeURIComponent(rawTarget); } catch { /* keep raw */ }
      }
      let parsedTarget;
      try {
        parsedTarget = new URL(decodedTarget);
      } catch {
        return sendJson(res, 400, { error: 'Invalid proxy target URL' });
      }
      if (!['http:', 'https:'].includes(parsedTarget.protocol)) {
        return sendJson(res, 400, { error: 'Unsupported protocol' });
      }
      // Reject loopback probes cleanly with 400 (signals SillyTavern CORS proxy is enabled)
      const h = parsedTarget.hostname.toLowerCase();
      if (h === '127.0.0.1' || h === 'localhost' || h === '::1') {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Loopback request rejected');
        return;
      }

      const forwardHeaders = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (!v) continue;
        const lk = k.toLowerCase();
        if (['host', 'connection', 'content-length', 'origin', 'referer', 'x-csrf-token', 'x-igs-bridge', 'cookie'].includes(lk)) continue;
        forwardHeaders[k] = Array.isArray(v) ? v.join(', ') : String(v);
      }

      const hasBody = !['GET', 'HEAD'].includes(req.method || 'GET');
      const bodyBuf = hasBody ? await readRawBody(req) : undefined;

      try {
        const up = await fetch(parsedTarget.toString(), {
          method: req.method,
          headers: forwardHeaders,
          body: hasBody ? bodyBuf : undefined,
        });
        const outBuf = Buffer.from(await up.arrayBuffer());
        res.writeHead(up.status, {
          'Content-Type': up.headers.get('content-type') || 'application/octet-stream',
          'Cache-Control': 'no-store',
        });
        res.end(outBuf);
      } catch (err) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`Proxy upstream failed: ${err?.message || err}`);
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: `Unknown endpoint: ${pathname}` }));
  }
}
