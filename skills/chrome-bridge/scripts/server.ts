/**
 * chrome-cdp-bridge · 本地桥接服务（多浏览器版）
 * ---------------------------------------------------------------------------
 * 作用：
 *   在「外部控制方（Agent / 脚本）」和「一个或多个浏览器里的扩展」之间做中转。
 *
 *   Agent --HTTP--> 本服务 --WebSocket--> 浏览器 A 的扩展 --chrome.debugger--> 标签页
 *                                      └-> 浏览器 B 的扩展 --chrome.debugger--> 标签页
 *
 * 安全：
 *   仅监听 127.0.0.1（本机），不对外网开放。
 *   可选设置环境变量 BRIDGE_TOKEN，设置后除 /health 外的请求必须带 X-Bridge-Token 头。
 * ---------------------------------------------------------------------------
 */

import http from 'node:http';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';

// ---- 基础配置 -------------------------------------------------------------
const PORT = Number(process.env.BRIDGE_PORT || 8765);
const HOST = '127.0.0.1';
const TOKEN = process.env.BRIDGE_TOKEN || '';
const CMD_TIMEOUT = Number(process.env.BRIDGE_TIMEOUT || 20000);
const REGISTER_GRACE = Number(process.env.BRIDGE_REGISTER_GRACE || 4000);
const SERVER_VERSION = '2.0.0';
const startedAt = Date.now();

// ---- 类型 -----------------------------------------------------------------

interface BrowserInfo {
  browser?: string;
  browserVersion?: string;
  os?: string;
  arch?: string;
  platform?: string;
  language?: string;
  timezone?: string;
  extensionVersion?: string;
  extensionId?: string;
  userAgent?: string;
  name?: string;
  clientId?: string;
  [key: string]: unknown;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  cmd: string;
}

interface Client {
  clientId: string | null;
  name: string | null;
  info: BrowserInfo | null;
  ws: WebSocket;
  connectedAt: number;
  registered: boolean;
  provisionalKey: string;
  seq: number;
  pending: Map<number, Pending>;
  commands: number;
  lastCmd: string | null;
  lastAt: number | null;
  lastError: string | null;
  legacyTimer: NodeJS.Timeout | null;
}

interface PickError {
  status: number;
  body: Record<string, unknown>;
}

interface PickResult {
  client?: Client;
  error?: PickError;
}

// ---- 运行时状态 -----------------------------------------------------------
const clients = new Map<string, Client>();
let anonymousSeq = 0;
let legacySeq = 0;

// ---- 工具函数 -------------------------------------------------------------

function json(res: http.ServerResponse, code: number, obj: unknown): void {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function isOpen(ws: WebSocket | null): boolean {
  return !!ws && ws.readyState === 1;
}

function activeClients(): Client[] {
  return [...clients.values()].filter((c) => isOpen(c.ws));
}

function brief(c: Client): Record<string, unknown> {
  const info = c.info || {};
  return {
    clientId: c.clientId,
    name: c.name,
    browser: info.browser || null,
    browserVersion: info.browserVersion || null,
    os: info.os || null,
    arch: info.arch || null,
    connectedForMs: c.connectedAt ? Date.now() - c.connectedAt : 0,
    commands: c.commands,
    registered: c.registered
  };
}

function publicClient(c: Client): Record<string, unknown> {
  const info = c.info || {};
  return {
    ...brief(c),
    platform: info.platform || null,
    language: info.language || null,
    timezone: info.timezone || null,
    extensionVersion: info.extensionVersion || null,
    extensionId: info.extensionId || null,
    userAgent: info.userAgent || null,
    connectedAt: c.connectedAt,
    lastCmd: c.lastCmd,
    lastAt: c.lastAt,
    lastError: c.lastError
  };
}

function defaultName(info: BrowserInfo): string {
  const browser = info.browser || 'Browser';
  const major = String(info.browserVersion || '').split('.')[0];
  const os = info.os || info.platform || '';
  return [browser + (major ? ' ' + major : ''), os ? '· ' + os : '']
    .filter(Boolean)
    .join(' ')
    .trim();
}

function detectUA(ua: string): BrowserInfo {
  const tests: Array<[string, RegExp]> = [
    ['Edge', /Edg\/([\d.]+)/],
    ['Opera', /OPR\/([\d.]+)/],
    ['Vivaldi', /Vivaldi\/([\d.]+)/],
    ['Chrome', /Chrome\/([\d.]+)/],
    ['Chromium', /Chromium\/([\d.]+)/]
  ];

  let browser = 'Unknown';
  let browserVersion = '';
  for (const [name, re] of tests) {
    const m = ua.match(re);
    if (m) {
      browser = name;
      browserVersion = m[1];
      break;
    }
  }

  let os = '';
  if (/Windows NT/.test(ua)) os = 'win';
  else if (/Mac OS X/.test(ua)) os = 'mac';
  else if (/Android/.test(ua)) os = 'android';
  else if (/CrOS/.test(ua)) os = 'cros';
  else if (/Linux/.test(ua)) os = 'linux';

  let arch = '';
  if (/Win64; x64|x86_64|x64/i.test(ua)) arch = 'x86-64';
  else if (/arm64|aarch64/i.test(ua)) arch = 'arm64';

  return {
    browser,
    browserVersion,
    os,
    arch,
    platform: [os, arch].filter(Boolean).join('-') || os,
    userAgent: ua,
    legacy: true
  };
}

function makeName(base: string, selfId: string | null): string {
  const clean = String(base || 'Browser').replace(/\s+/g, ' ').trim() || 'Browser';
  const taken = new Set(
    activeClients()
      .filter((c) => c.clientId !== selfId && c.name)
      .map((c) => c.name as string)
  );
  let name = clean;
  let n = 2;
  while (taken.has(name)) name = `${clean} #${n++}`;
  return name;
}

function sendRaw(c: Client, obj: unknown): void {
  if (!isOpen(c.ws)) return;
  try {
    c.ws.send(JSON.stringify(obj));
  } catch {
    /* 连接刚好断开，忽略 */
  }
}

function rejectPending(c: Client, reason: string): void {
  for (const [id, p] of c.pending) {
    clearTimeout(p.timer);
    c.pending.delete(id);
    p.reject(new Error(reason));
  }
}

function registerClient(c: Client, msg: any, notify = true): void {
  if (!isOpen(c.ws)) return;

  const info: BrowserInfo = msg && msg.info && typeof msg.info === 'object' ? msg.info : {};
  const supplied = String((msg && msg.clientId) || info.clientId || '').trim();
  const clientId =
    supplied || (c.registered && c.clientId ? c.clientId : `legacy-${++legacySeq}`);

  const previous = clients.get(clientId);
  if (previous && previous !== c) {
    rejectPending(previous, 'browser reconnected (replaced by a newer session)');
    try { previous.ws.close(4000, 'replaced'); } catch { /* ignore */ }
    clients.delete(clientId);
  }

  if (c.provisionalKey && clients.get(c.provisionalKey) === c) {
    clients.delete(c.provisionalKey);
  }
  if (c.registered && c.clientId && c.clientId !== clientId && clients.get(c.clientId) === c) {
    clients.delete(c.clientId);
  }
  if (c.legacyTimer) {
    clearTimeout(c.legacyTimer);
    c.legacyTimer = null;
  }

  c.clientId = clientId;
  c.info = { ...info, clientId };
  c.registered = true;
  c.name = makeName(String((msg && msg.name) || info.name || defaultName(info)), clientId);
  if (!c.connectedAt) c.connectedAt = Date.now();

  clients.set(clientId, c);

  const b = brief(c);
  console.log(
    `[bridge] browser registered: ${c.name} (${clientId})` +
      (b.browser ? ` · ${b.browser} ${b.browserVersion || ''}`.trimEnd() : '')
  );

  if (notify) {
    sendRaw(c, { type: 'registered', clientId, name: c.name, serverTime: Date.now() });
  }
}

function sendToClient(c: Client, msg: Record<string, unknown>, timeoutMs = CMD_TIMEOUT): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (!isOpen(c.ws)) {
      return reject(new Error('browser not connected'));
    }

    const id = ++c.seq;
    const timer = setTimeout(() => {
      if (c.pending.has(id)) {
        c.pending.delete(id);
        reject(new Error(`timeout after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    c.pending.set(id, { resolve, reject, timer, cmd: String(msg.cmd) });
    try {
      c.ws.send(JSON.stringify({ id, ...msg }));
    } catch (e) {
      clearTimeout(timer);
      c.pending.delete(id);
      reject(e instanceof Error ? e : new Error(String(e)));
    }
  });
}

function pickClient(selector: unknown): PickResult {
  const list = activeClients();

  if (list.length === 0) {
    return {
      error: {
        status: 503,
        body: {
          ok: false,
          code: 'NO_BROWSER',
          error: 'no browser connected',
          hint:
            'Open a Chromium browser with the OC CDP Bridge extension installed, ' +
            'or load the extension from output/extension via chrome://extensions.'
        }
      }
    };
  }

  if (selector == null || selector === '') {
    if (list.length === 1) return { client: list[0] };
    return {
      error: {
        status: 409,
        body: {
          ok: false,
          code: 'MULTIPLE_BROWSERS',
          error: 'multiple browsers connected; specify one with the "browser" field',
          browsers: list.map(brief)
        }
      }
    };
  }

  const raw = String(selector).trim();

  if (/^\d+$/.test(raw)) {
    const idx = Number(raw);
    if (idx >= 1 && idx <= list.length) return { client: list[idx - 1] };
  }

  let hit = list.find((c) => c.clientId === raw);
  if (!hit) hit = list.find((c) => c.name && c.name.toLowerCase() === raw.toLowerCase());
  if (hit) return { client: hit };

  const lower = raw.toLowerCase();
  const fuzzy = list.filter((c) => {
    const info = c.info || {};
    return (
      (c.clientId && c.clientId.toLowerCase().includes(lower)) ||
      (c.name && c.name.toLowerCase().includes(lower)) ||
      String(info.browser || '').toLowerCase().includes(lower)
    );
  });

  if (fuzzy.length === 1) return { client: fuzzy[0] };
  if (fuzzy.length > 1) {
    return {
      error: {
        status: 409,
        body: {
          ok: false,
          code: 'AMBIGUOUS_BROWSER',
          error: `"${raw}" matches ${fuzzy.length} browsers`,
          browsers: fuzzy.map(brief)
        }
      }
    };
  }

  return {
    error: {
      status: 404,
      body: {
        ok: false,
        code: 'BROWSER_NOT_FOUND',
        error: `browser not found: ${raw}`,
        browsers: list.map(brief)
      }
    }
  };
}

// ---- HTTP 控制接口 --------------------------------------------------------
const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Bridge-Token');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);

  if (url.pathname === '/health') {
    const list = activeClients().map(publicClient);
    return json(res, 200, {
      ok: true,
      extensionConnected: list.length > 0,
      count: list.length,
      browsers: list,
      server: {
        version: SERVER_VERSION,
        port: PORT,
        startedAt,
        uptimeMs: Date.now() - startedAt
      }
    });
  }

  if (TOKEN && req.headers['x-bridge-token'] !== TOKEN) {
    return json(res, 401, { ok: false, error: 'bad token' });
  }

  if (url.pathname === '/browsers' && req.method === 'GET') {
    const list = activeClients().map(publicClient);
    return json(res, 200, { ok: true, count: list.length, browsers: list });
  }

  if (url.pathname === '/env' && req.method === 'GET') {
    const picked = pickClient(url.searchParams.get('browser'));
    if (picked.error) return json(res, picked.error.status, picked.error.body);

    sendToClient(picked.client as Client, { cmd: 'env' }, 15000)
      .then((result) => json(res, 200, { ok: true, browser: publicClient(picked.client as Client), result }))
      .catch((e) => json(res, 500, { ok: false, error: String((e && e.message) || e) }));
    return;
  }

  if (url.pathname === '/cmd' && req.method === 'POST') {
    let body = '';
    req.on('data', (c: Buffer) => {
      body += String(c);
      if (body.length > 1e7) req.destroy();
    });
    req.on('end', async () => {
      let msg: any;
      try {
        msg = JSON.parse(body || '{}');
      } catch {
        return json(res, 400, { ok: false, error: 'bad json' });
      }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
        return json(res, 400, { ok: false, error: 'body must be a JSON object' });
      }

      const selector = msg.browser != null ? msg.browser : msg.clientId != null ? msg.clientId : msg.target;
      const picked = pickClient(selector);
      if (picked.error) return json(res, picked.error.status, picked.error.body);

      const target = picked.client as Client;
      const timeout = Number(msg.timeout) > 0 ? Number(msg.timeout) : CMD_TIMEOUT;

      delete msg.browser;
      delete msg.clientId;
      delete msg.target;
      delete msg.timeout;

      try {
        const result = await sendToClient(target, msg, timeout);
        json(res, 200, { ok: true, browser: publicClient(target), result });
      } catch (e) {
        json(res, 500, {
          ok: false,
          browser: publicClient(target),
          error: String((e && (e as Error).message) || e)
        });
      }
    });
    return;
  }

  json(res, 404, { ok: false, error: 'not found' });
});

// ---- WebSocket 通道（扩展主动连进来）--------------------------------------
const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws, req) => {
  const ua = String((req && req.headers && req.headers['user-agent']) || '');
  const uaHint = detectUA(ua);

  const c: Client = {
    clientId: null,
    name: null,
    info: null,
    ws,
    connectedAt: Date.now(),
    registered: false,
    provisionalKey: `pending-${++anonymousSeq}`,
    seq: 0,
    pending: new Map(),
    commands: 0,
    lastCmd: null,
    lastAt: null,
    lastError: null,
    legacyTimer: null
  };
  clients.set(c.provisionalKey, c);
  console.log(`[bridge] socket connected (${c.provisionalKey})`);

  c.legacyTimer = setTimeout(() => {
    if (!c.registered && isOpen(ws)) {
      registerClient(
        c,
        {
          info: {
            ...uaHint,
            browser:
              uaHint.browser === 'Unknown' ? 'Unknown (legacy extension)' : uaHint.browser
          }
        },
        false
      );
    }
  }, REGISTER_GRACE);

  ws.on('message', (data) => {
    let m: any;
    try {
      m = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (!m || typeof m !== 'object') return;

    if (m.type === 'register' || m.type === 'hello' || m.type === 'identify') {
      registerClient(c, m, true);
      return;
    }

    if (m.type === 'ping') {
      sendRaw(c, { type: 'pong', time: Date.now() });
      return;
    }

    if (m.id != null && c.pending.has(m.id)) {
      const p = c.pending.get(m.id) as Pending;
      c.pending.delete(m.id);
      clearTimeout(p.timer);

      c.commands += 1;
      c.lastCmd = p.cmd;
      c.lastAt = Date.now();

      if (m.ok) {
        p.resolve(m.result);
      } else {
        c.lastError = m.error || 'extension error';
        p.reject(new Error(c.lastError as string));
      }
    }
  });

  ws.on('close', () => {
    rejectPending(c, 'browser disconnected');

    if (c.clientId && clients.get(c.clientId) === c) {
      clients.delete(c.clientId);
      console.log(`[bridge] browser disconnected: ${c.name || c.clientId}`);
    } else if (c.provisionalKey && clients.get(c.provisionalKey) === c) {
      clients.delete(c.provisionalKey);
      console.log(`[bridge] socket disconnected (${c.provisionalKey})`);
    }
  });

  ws.on('error', () => { /* 忽略底层 socket 错误 */ });
});

// ---- 启动 -----------------------------------------------------------------
server.on('error', (e: NodeJS.ErrnoException) => {
  if (e && e.code === 'EADDRINUSE') {
    console.error(`[bridge] port ${PORT} is already in use. Is another bridge running?`);
  } else {
    console.error('[bridge] server error:', e);
  }
  process.exitCode = 1;
});

server.listen(PORT, HOST, () => {
  console.log(`[bridge] v${SERVER_VERSION} listening on http://${HOST}:${PORT}`);
  console.log(`[bridge] waiting for browser extensions at ws://${HOST}:${PORT}/ws`);
  console.log('[bridge] multiple browsers supported: select one with the "browser" field');
});
