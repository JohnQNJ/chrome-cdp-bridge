/**
 * chrome-cdp-bridge · 本地桥接服务（多浏览器 + 事件流）
 * ---------------------------------------------------------------------------
 * Agent --HTTP--> 本服务 --WebSocket--> 各浏览器扩展 --chrome.debugger--> 标签页
 *
 * 能力：
 *   - 多浏览器：clientId + 浏览器环境，命令通过 browser 选择目标。
 *   - CDP 事件流：Network / Runtime / Log / Fetch 等事件。
 *   - 网络请求模型、HAR、控制台日志、拦截日志。
 *   - 只监听 127.0.0.1，可选 BRIDGE_TOKEN。
 * ---------------------------------------------------------------------------
 */

import http from 'node:http';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';

const PORT = Number(process.env.BRIDGE_PORT || 8765);
const HOST = '127.0.0.1';
const TOKEN = process.env.BRIDGE_TOKEN || '';
const CMD_TIMEOUT = Number(process.env.BRIDGE_TIMEOUT || 20000);
const REGISTER_GRACE = Number(process.env.BRIDGE_REGISTER_GRACE || 4000);
const SERVER_VERSION = '2.2.4';
const startedAt = Date.now();

const EVENT_LIMIT = Number(process.env.BRIDGE_EVENT_LIMIT || 5000);
const EVENT_BYTES_LIMIT = Number(process.env.BRIDGE_EVENT_BYTES || 16 * 1024 * 1024);
const NETWORK_LIMIT = Number(process.env.BRIDGE_NETWORK_LIMIT || 5000);
const CONSOLE_LIMIT = Number(process.env.BRIDGE_CONSOLE_LIMIT || 2000);
const INTERCEPT_LOG_LIMIT = Number(process.env.BRIDGE_INTERCEPT_LOG_LIMIT || 2000);
const DIALOG_LOG_LIMIT = Number(process.env.BRIDGE_DIALOG_LOG_LIMIT || 1000);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const IGNORED_EVENTS = new Set([
  'Network.dataReceived',
  'Network.webSocketFrameReceived',
  'Network.webSocketFrameSent',
  'Network.webSocketFrameError',
  'Network.resourceChangedPriority',
  'Page.screencastFrame',
  'Tracing.dataCollected'
]);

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
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  cmd: string;
}

interface TraceState {
  tabId: number;
  status: 'recording' | 'complete' | 'reading' | 'done' | 'error';
  startedAt: number;
  categories: string[];
  out: string;
  stream?: string;
  dataLossOccurred?: boolean;
  bytes?: number;
  error?: string;
  waiters: Array<(err?: Error) => void>;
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
  events: any[];
  eventSeq: number;
  eventBytes: number;
  droppedEvents: number;
  network: Map<string, any>;
  networkOrder: string[];
  console: any[];
  consoleSeq: number;
  interceptLog: any[];
  interceptSeq: number;
  trace: Map<number, TraceState>;
  dialogLog: any[];
  dialogSeq: number;
}

interface PickError {
  status: number;
  body: Record<string, unknown>;
}

interface PickResult {
  client?: Client;
  error?: PickError;
}

const clients = new Map<string, Client>();
let anonymousSeq = 0;
let legacySeq = 0;

const HISTORY_KEYS: Array<keyof Client> = [
  'events',
  'eventSeq',
  'eventBytes',
  'droppedEvents',
  'network',
  'networkOrder',
  'console',
  'consoleSeq',
  'interceptLog',
  'interceptSeq',
  'dialogLog',
  'dialogSeq'
];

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
    lastError: c.lastError,
    eventCount: c.events.length,
    eventSeq: c.eventSeq,
    droppedEvents: c.droppedEvents,
    networkCount: c.network.size,
    consoleCount: c.console.length,
    interceptLogCount: c.interceptLog.length,
    dialogLogCount: c.dialogLog.length,
    traceCount: c.trace.size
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

function rejectTraces(c: Client, reason: string): void {
  for (const st of c.trace.values()) {
    st.status = 'error';
    st.error = reason;
    for (const waiter of st.waiters.splice(0)) waiter(new Error(reason));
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
    rejectTraces(previous, 'browser reconnected (replaced by a newer session)');
    try {
      previous.ws.close(4000, 'replaced');
    } catch {
      /* ignore */
    }
    clients.delete(clientId);

    for (const key of HISTORY_KEYS) {
      (c as any)[key] = (previous as any)[key];
    }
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

function sendToClient(
  c: Client,
  msg: Record<string, unknown>,
  timeoutMs = CMD_TIMEOUT
): Promise<any> {
  return new Promise((resolve, reject) => {
    if (!isOpen(c.ws)) return reject(new Error('browser not connected'));

    const id = ++c.seq;
    const timer = setTimeout(() => {
      if (c.pending.has(id)) {
        c.pending.delete(id);
        reject(new Error(`timeout after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    c.pending.set(id, { resolve, reject, timer, cmd: String(msg.cmd) });
    try {
      c.ws.send(JSON.stringify({ ...msg, id }));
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

// ---- 通用查询参数 ---------------------------------------------------------
function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function numParam(v: string | null, def: number | null): number | null {
  if (v == null || v === '') return def;
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}

function boolParam(v: string | null, def = false): boolean {
  if (v == null || v === '') return def;
  return /^(1|true|yes|on)$/i.test(String(v));
}

function tabIdParam(url: URL): number | null {
  const raw = url.searchParams.get('tabId');
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function parseMethods(v: string | null): string[] {
  if (!v) return [];
  return String(v)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseList(v: string | null): string[] {
  if (!v) return [];
  return String(v)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

// ---- 事件存储 -------------------------------------------------------------
function eventSize(ev: any): number {
  try {
    return JSON.stringify(ev).length + 16;
  } catch {
    return 512;
  }
}

function pushEvent(c: Client, ev: any): void {
  if (!ev || !ev.method || IGNORED_EVENTS.has(ev.method)) return;

  const seq = ++c.eventSeq;
  const item: any = {
    seq,
    clientId: c.clientId,
    tabId: ev.tabId != null ? ev.tabId : null,
    sessionId: ev.sessionId || null,
    method: ev.method,
    params: ev.params || {},
    ts: ev.ts || Date.now()
  };
  const size = eventSize(item);
  Object.defineProperty(item, '_size', { value: size, enumerable: false });

  c.events.push(item);
  c.eventBytes += size;

  while (c.events.length > EVENT_LIMIT || c.eventBytes > EVENT_BYTES_LIMIT) {
    const removed = c.events.shift();
    c.eventBytes -= removed._size || 0;
    c.droppedEvents += 1;
  }

  processEvent(c, item);
}

function filterEvents(
  c: Client,
  opts: { tabId?: number | null; methods?: string[]; since?: number | null; limit?: number; tail?: boolean }
): any[] {
  let list = c.events;
  const { tabId, methods, since, limit = 100, tail = false } = opts;
  if (tabId != null) list = list.filter((e) => e.tabId === tabId);
  if (methods && methods.length) {
    list = list.filter((e) =>
      methods.some((m) => (m.endsWith('*') ? e.method.startsWith(m.slice(0, -1)) : e.method === m))
    );
  }
  if (since != null) list = list.filter((e) => e.seq > since);
  return tail ? list.slice(-limit) : list.slice(0, limit);
}

// ---- Network 模型 ---------------------------------------------------------
function netKey(tabId: number, requestId: string): string {
  return `${tabId}:${requestId}`;
}

function ensureNet(c: Client, tabId: number, requestId: string): any {
  const key = netKey(tabId, requestId);
  let rec = c.network.get(key);
  if (!rec) {
    rec = { key, tabId, requestId, redirects: [], createdAt: Date.now() };
    c.network.set(key, rec);
    c.networkOrder.push(key);
    while (c.networkOrder.length > NETWORK_LIMIT) {
      const old = c.networkOrder.shift() as string;
      c.network.delete(old);
    }
  }
  return rec;
}

function processNetworkEvent(c: Client, ev: any): void {
  const p = ev.params || {};
  const tabId = ev.tabId;
  const m = ev.method;
  if (tabId == null || !p.requestId) return;

  // 只对 requestWillBeSent 建立新记录；loadingFinished 等事件如果没有对应请求
  // （例如 Network.enable 之前就发出、之后才收到完成事件），直接忽略，
  // 避免 HAR 里出现空 URL / 空 method 的幽灵条目。
  if (m !== 'Network.requestWillBeSent' && !c.network.has(netKey(tabId, p.requestId))) {
    return;
  }

  const rec = ensureNet(c, tabId, p.requestId);

  switch (m) {
    case 'Network.requestWillBeSent': {
      const req = p.request || {};
      if (p.redirectResponse && rec.url) {
        rec.redirects.push({
          url: rec.url,
          method: rec.method,
          requestHeaders: rec.requestHeaders || {},
          postData: rec.postData,
          response: p.redirectResponse,
          startedAt: rec.startedAt,
          finishedAt: ev.ts,
          durationMs: Math.max(0, ev.ts - (rec.startedAt || ev.ts))
        });
      }

      rec.url = req.url || '';
      rec.method = req.method || 'GET';
      rec.requestHeaders = req.headers || {};
      rec.postData = req.postData;
      rec.hasPostData = !!req.hasPostData;
      rec.resourceType = p.type || '';
      rec.frameId = p.frameId;
      rec.loaderId = p.loaderId;
      rec.documentURL = p.documentURL;
      rec.initiator = p.initiator;
      rec.wallTime = p.wallTime;
      rec.timestamp = p.timestamp;
      rec.startedAt = p.wallTime ? p.wallTime * 1000 : ev.ts;
      rec.finishedAt = null;
      rec.durationMs = null;
      rec.response = null;
      rec.responseHeaders = null;
      rec.responseStatusCode = null;
      rec.failed = false;
      rec.errorText = null;
      rec.canceled = false;
      rec.finished = false;
      rec.fromCache = false;
      rec.encodedDataLength = null;
      break;
    }

    case 'Network.requestWillBeSentExtraInfo':
      rec.requestExtraHeaders = p.headers || {};
      break;

    case 'Network.responseReceived':
      rec.response = p.response || {};
      rec.responseAt = ev.ts;
      rec.responseTimestamp = p.timestamp;
      if (!rec.resourceType) rec.resourceType = p.type || '';
      break;

    case 'Network.responseReceivedExtraInfo':
      rec.responseExtraHeaders = p.headers || {};
      if (p.statusCode != null) rec.responseStatusCode = p.statusCode;
      break;

    case 'Network.requestServedFromCache':
      rec.fromCache = true;
      break;

    case 'Network.loadingFinished': {
      rec.finished = true;
      rec.encodedDataLength = p.encodedDataLength;
      const end = p.timestamp != null ? p.timestamp : null;
      rec.durationMs =
        end != null && rec.timestamp != null
          ? Math.max(0, (end - rec.timestamp) * 1000)
          : Math.max(0, ev.ts - (rec.startedAt || ev.ts));
      rec.finishedAt = (rec.startedAt || ev.ts) + rec.durationMs;
      break;
    }

    case 'Network.loadingFailed': {
      rec.finished = true;
      rec.failed = true;
      rec.errorText = p.errorText || 'failed';
      rec.canceled = !!p.canceled;
      const end = p.timestamp != null ? p.timestamp : null;
      rec.durationMs =
        end != null && rec.timestamp != null
          ? Math.max(0, (end - rec.timestamp) * 1000)
          : Math.max(0, ev.ts - (rec.startedAt || ev.ts));
      rec.finishedAt = (rec.startedAt || ev.ts) + rec.durationMs;
      break;
    }

    default:
      break;
  }
}

function networkSummary(rec: any): any {
  const resp = rec.response || {};
  const status = resp.status != null ? resp.status : rec.responseStatusCode;
  return {
    id: rec.requestId,
    tabId: rec.tabId,
    url: rec.url || '',
    method: rec.method || '',
    status: status != null ? status : null,
    statusText: resp.statusText || '',
    mimeType: resp.mimeType || '',
    type: rec.resourceType || resp.resourceType || '',
    startedAt: rec.startedAt || null,
    durationMs:
      rec.durationMs != null
        ? rec.durationMs
        : rec.startedAt
          ? Math.max(0, Date.now() - rec.startedAt)
          : null,
    size: rec.encodedDataLength != null ? rec.encodedDataLength : resp.encodedDataLength,
    fromCache: !!rec.fromCache,
    finished: !!rec.finished,
    failed: !!rec.failed,
    errorText: rec.errorText || ''
  };
}

function networkDetail(rec: any): any {
  const resp = rec.response || {};
  return {
    ...networkSummary(rec),
    request: {
      url: rec.url || '',
      method: rec.method || '',
      headers: { ...(rec.requestHeaders || {}), ...(rec.requestExtraHeaders || {}) },
      postData: rec.postData,
      hasPostData: !!rec.hasPostData,
      resourceType: rec.resourceType || '',
      frameId: rec.frameId,
      loaderId: rec.loaderId,
      documentURL: rec.documentURL,
      initiator: rec.initiator
    },
    response: {
      ...resp,
      headers: { ...(resp.headers || {}), ...(rec.responseExtraHeaders || {}) },
      statusCode: resp.status != null ? resp.status : rec.responseStatusCode
    },
    redirects: rec.redirects.map((r: any) => ({
      url: r.url,
      method: r.method,
      status: r.response && r.response.status,
      location: r.response && r.response.headers && r.response.headers.Location,
      startedAt: r.startedAt,
      durationMs: r.durationMs
    })),
    startedAt: rec.startedAt || null,
    finishedAt: rec.finishedAt || null,
    monotonicTimestamp: rec.timestamp
  };
}

function matchStatusSpec(spec: string | string[], code: number | null | undefined): boolean {
  if (code == null) return false;
  const list = Array.isArray(spec) ? spec : String(spec).split(',');
  for (const raw of list) {
    const s = String(raw).trim().toLowerCase();
    if (!s) continue;
    if (s === String(code)) return true;
    const xx = s.match(/^([1-5])xx$/);
    if (xx && Math.floor(code / 100) === Number(xx[1])) return true;
    const range = s.match(/^(\d+)\s*-\s*(\d+)$/);
    if (range && code >= Number(range[1]) && code <= Number(range[2])) return true;
  }
  return false;
}

function globToRegExp(glob: string, flags = 'i'): RegExp {
  let out = '^';
  for (const ch of String(glob)) {
    if (ch === '*') out += '.*';
    else if (ch === '?') out += '.';
    else out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(out + '$', flags);
}

function matchUrlPattern(url: string, pattern: string): boolean {
  if (pattern == null || pattern === '' || pattern === '*') return true;
  const s = String(pattern);
  if (s.startsWith('regex:')) {
    try {
      return new RegExp(s.slice(6), 'i').test(url);
    } catch {
      return false;
    }
  }
  if (s.length > 2 && s.startsWith('/') && s.lastIndexOf('/') > 0) {
    const last = s.lastIndexOf('/');
    try {
      return new RegExp(s.slice(1, last), s.slice(last + 1) || 'i').test(url);
    } catch {
      return false;
    }
  }
  if (s.includes('*') || s.includes('?')) return globToRegExp(s, 'i').test(url);
  return url.includes(s);
}

function filterNetwork(c: Client, url: URL): { list: any[]; tabId: number | null } {
  const tabId = tabIdParam(url);
  const types = parseList(url.searchParams.get('type')).map((s) => s.toLowerCase());
  const methods = parseList(url.searchParams.get('method')).map((s) => s.toUpperCase());
  const status = url.searchParams.get('status');
  const urlFilter = url.searchParams.get('url');
  const since = numParam(url.searchParams.get('since'), null);
  const order = (url.searchParams.get('order') || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';

  let list = [...c.network.values()].filter((r) => r.url);
  if (tabId != null) list = list.filter((r) => r.tabId === tabId);
  if (types.length) {
    list = list.filter((r) => {
      const t = String(r.resourceType || (r.response && r.response.resourceType) || '').toLowerCase();
      return types.includes(t);
    });
  }
  if (methods.length) {
    list = list.filter((r) => methods.includes(String(r.method || '').toUpperCase()));
  }
  if (status) list = list.filter((r) => matchStatusSpec(status, networkSummary(r).status));
  if (urlFilter) list = list.filter((r) => matchUrlPattern(r.url || '', urlFilter));
  if (since != null) list = list.filter((r) => (r.startedAt || 0) >= since);

  list.sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  if (order === 'desc') list.reverse();
  return { list, tabId };
}

function findNetwork(c: Client, requestId: string, tabId: number | null): { rec?: any; error?: PickError } {
  const matches = [...c.network.values()].filter(
    (r) => r.requestId === requestId && (tabId == null || r.tabId === tabId)
  );
  if (matches.length === 1) return { rec: matches[0] };
  if (matches.length > 1) {
    return {
      error: {
        status: 409,
        body: {
          ok: false,
          code: 'AMBIGUOUS_REQUEST',
          error: 'multiple tabs have the same requestId; specify tabId',
          tabs: matches.map((r) => r.tabId)
        }
      }
    };
  }
  return {
    error: {
      status: 404,
      body: { ok: false, code: 'REQUEST_NOT_FOUND', error: `request not found: ${requestId}` }
    }
  };
}

async function fetchNetworkBody(c: Client, rec: any, which: 'request' | 'response'): Promise<any> {
  if (which === 'request') {
    try {
      return await sendToClient(c, {
        cmd: 'cdp',
        tabId: rec.tabId,
        method: 'Network.getRequestPostData',
        params: { requestId: rec.requestId }
      });
    } catch (e) {
      if (rec.postData) return { postData: rec.postData };
      throw e;
    }
  }

  return await sendToClient(c, {
    cmd: 'cdp',
    tabId: rec.tabId,
    method: 'Network.getResponseBody',
    params: { requestId: rec.requestId }
  });
}

// ---- HAR ------------------------------------------------------------------
function headerArray(obj: any): Array<{ name: string; value: string }> {
  return Object.entries(obj || {}).map(([name, value]) => ({
    name,
    value: Array.isArray(value) ? value.join(', ') : String(value)
  }));
}

function headersSize(obj: any): number {
  const arr = headerArray(obj);
  if (!arr.length) return 0;
  return arr.reduce(
    (n, h) => n + Buffer.byteLength(h.name) + 2 + Buffer.byteLength(h.value) + 2,
    2
  );
}

function parseRequestCookies(value: any): any[] {
  if (!value) return [];
  return String(value)
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((pair) => {
      const i = pair.indexOf('=');
      return i < 0
        ? { name: pair, value: '' }
        : { name: pair.slice(0, i), value: pair.slice(i + 1) };
    });
}

function parseResponseCookies(value: any): any[] {
  if (!value) return [];
  const values = Array.isArray(value) ? value : [value];
  const out: any[] = [];
  for (const v of values) {
    const parts = String(v).split(';').map((s) => s.trim());
    const [nv, ...attrs] = parts;
    const i = nv.indexOf('=');
    const c: any = { name: i < 0 ? nv : nv.slice(0, i), value: i < 0 ? '' : nv.slice(i + 1) };
    for (const a of attrs) {
      const [k, ...rest] = a.split('=');
      const key = k.toLowerCase();
      const val = rest.join('=');
      if (key === 'path') c.path = val;
      else if (key === 'domain') c.domain = val;
      else if (key === 'expires') c.expires = val;
      else if (key === 'httponly') c.httpOnly = true;
      else if (key === 'secure') c.secure = true;
    }
    out.push(c);
  }
  return out;
}

function queryString(url: string): Array<{ name: string; value: string }> {
  try {
    return [...new URL(url).searchParams].map(([name, value]) => ({ name, value }));
  } catch {
    return [];
  }
}

function timingDelta(start: number | undefined | null, end: number | undefined | null): number {
  if (start == null || end == null || start < 0 || end < 0) return -1;
  return Math.round((end - start) * 1000);
}

function harTimings(timing: any, total: number): any {
  const t = timing || {};
  const base = t.requestTime;

  let blocked = -1;
  if (base != null && base >= 0) {
    if (t.proxyStart != null && t.proxyStart >= 0) {
      blocked = Math.round((t.proxyStart - base) * 1000);
    } else if (t.dnsStart != null && t.dnsStart >= 0) {
      blocked = Math.round((t.dnsStart - base) * 1000);
    } else if (t.connectStart != null && t.connectStart >= 0) {
      blocked = Math.round((t.connectStart - base) * 1000);
    } else if (t.sendStart != null && t.sendStart >= 0) {
      blocked = Math.round((t.sendStart - base) * 1000);
    } else {
      blocked = 0;
    }
  }

  return {
    blocked: blocked >= 0 ? blocked : -1,
    dns: timingDelta(t.dnsStart, t.dnsEnd),
    connect: timingDelta(t.connectStart, t.connectEnd),
    send: timingDelta(t.sendStart, t.sendEnd),
    wait: timingDelta(t.sendEnd, t.receiveHeadersStart),
    receive: timingDelta(t.receiveHeadersStart, t.receiveHeadersEnd),
    ssl: timingDelta(t.sslStart, t.sslEnd),
    _total: total
  };
}

function redirectRecord(rec: any, rd: any): any {
  return {
    ...rec,
    url: rd.url,
    method: rd.method,
    requestHeaders: rd.requestHeaders,
    requestExtraHeaders: {},
    postData: rd.postData,
    response: rd.response,
    responseExtraHeaders: {},
    responseStatusCode: rd.response && rd.response.status,
    startedAt: rd.startedAt,
    finishedAt: rd.finishedAt,
    durationMs: rd.durationMs,
    encodedDataLength: 0,
    finished: true,
    redirects: []
  };
}

async function harEntry(c: Client, rec: any, includeBodies: boolean): Promise<any> {
  const resp = rec.response || {};
  const reqHeaders = { ...(rec.requestHeaders || {}), ...(rec.requestExtraHeaders || {}) };
  const resHeaders = { ...(resp.headers || {}), ...(rec.responseExtraHeaders || {}) };

  let body: any = null;
  let bodyError: string | null = null;
  if (includeBodies) {
    try {
      body = await fetchNetworkBody(c, rec, 'response');
    } catch (e) {
      bodyError = String((e && (e as Error).message) || e);
    }
  }

  const started = rec.startedAt || Date.now();
  const duration =
    rec.durationMs != null
      ? rec.durationMs
      : rec.finishedAt
        ? Math.max(0, rec.finishedAt - started)
        : Math.max(0, Date.now() - started);
  const status = resp.status != null ? resp.status : rec.responseStatusCode;

  const content: any = {
    size:
      body && body.body != null
        ? Buffer.byteLength(body.body, body.base64Encoded ? 'base64' : 'utf8')
        : rec.encodedDataLength != null
          ? rec.encodedDataLength
          : 0,
    mimeType: resp.mimeType || ''
  };
  if (body && body.body != null) {
    content.text = body.body;
    if (body.base64Encoded) content.encoding = 'base64';
  }
  if (bodyError) content._error = bodyError;

  return {
    pageref: `page_${rec.tabId}`,
    startedDateTime: new Date(started).toISOString(),
    time: Math.max(0, duration),
    request: {
      method: rec.method || 'GET',
      url: rec.url || '',
      httpVersion: resp.protocol || 'HTTP/1.1',
      cookies: parseRequestCookies(reqHeaders.Cookie || reqHeaders.cookie),
      headers: headerArray(reqHeaders),
      queryString: queryString(rec.url || ''),
      postData: rec.postData
        ? {
            mimeType: reqHeaders['Content-Type'] || reqHeaders['content-type'] || '',
            text: rec.postData
          }
        : undefined,
      headersSize: headersSize(reqHeaders),
      bodySize: rec.postData ? Buffer.byteLength(rec.postData) : -1
    },
    response: {
      status: status != null ? status : 0,
      statusText: resp.statusText || '',
      httpVersion: resp.protocol || 'HTTP/1.1',
      cookies: parseResponseCookies(resHeaders['Set-Cookie'] || resHeaders['set-cookie']),
      headers: headerArray(resHeaders),
      content,
      redirectURL: resHeaders.Location || resHeaders.location || '',
      headersSize: headersSize(resHeaders),
      bodySize:
        rec.encodedDataLength != null
          ? rec.encodedDataLength
          : resp.encodedDataLength != null
            ? resp.encodedDataLength
            : -1,
      _error: rec.failed ? rec.errorText || 'failed' : undefined
    },
    cache: rec.fromCache ? { afterRequest: { hitCount: 1, comment: 'served from cache' } } : {},
    timings: harTimings(resp.timing, duration),
    serverIPAddress: resp.remoteIPAddress || undefined,
    connection: resp.connectionId != null ? String(resp.connectionId) : undefined,
    _resourceType: rec.resourceType || undefined,
    _tabId: rec.tabId
  };
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

async function buildHar(
  c: Client,
  opts: { tabId: number | null; since: number | null; includeBodies: boolean }
): Promise<any> {
  let recs = [...c.network.values()].filter((r) => r.url);
  if (opts.tabId != null) recs = recs.filter((r) => r.tabId === opts.tabId);
  if (opts.since != null) recs = recs.filter((r) => (r.startedAt || 0) >= opts.since!);
  recs.sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));

  const groups = await mapLimit(recs, 5, async (rec) => {
    const out: any[] = [];
    for (const rd of rec.redirects || []) {
      out.push(await harEntry(c, redirectRecord(rec, rd), false));
    }
    out.push(await harEntry(c, rec, opts.includeBodies));
    return out;
  });

  const entries = groups.flat();
  entries.sort((a, b) => a.startedDateTime.localeCompare(b.startedDateTime));

  const tabIds = [...new Set(recs.map((r) => r.tabId))];
  const pages = tabIds.map((id) => {
    const first = recs.find((r) => r.tabId === id);
    return {
      id: `page_${id}`,
      startedDateTime: new Date(first ? first.startedAt || Date.now() : Date.now()).toISOString(),
      title: first ? first.url || '' : '',
      pageTimings: {
        onContentLoad: -1,
        onLoad: -1
      }
    };
  });

  return {
    log: {
      version: '1.2',
      creator: { name: 'chrome-bridge', version: SERVER_VERSION },
      pages,
      entries,
      _chromeBridge: {
        clientId: c.clientId,
        name: c.name,
        generatedAt: new Date().toISOString(),
        entryCount: entries.length
      }
    }
  };
}

// ---- Console 模型 ---------------------------------------------------------
function remoteText(o: any): string {
  if (!o) return '';
  if (o.value !== undefined) return typeof o.value === 'string' ? o.value : JSON.stringify(o.value);
  if (o.unserializableValue !== undefined) return String(o.unserializableValue);
  if (o.description !== undefined) return String(o.description);
  if (o.preview && o.preview.description) return String(o.preview.description);
  return o.type || '';
}

function addConsole(c: Client, ev: any): void {
  const p = ev.params || {};
  let entry: any = null;

  if (ev.method === 'Runtime.consoleAPICalled') {
    const frame =
      p.stackTrace && Array.isArray(p.stackTrace.callFrames) ? p.stackTrace.callFrames[0] : null;
    entry = {
      tabId: ev.tabId,
      level: p.type || 'log',
      text: (p.args || []).map(remoteText).join(' '),
      url: frame ? frame.url : '',
      line: frame ? frame.lineNumber : null,
      source: 'console',
      ts: p.timestamp ? p.timestamp * 1000 : ev.ts
    };
  } else if (ev.method === 'Runtime.exceptionThrown') {
    const d = p.exceptionDetails || {};
    entry = {
      tabId: ev.tabId,
      level: 'error',
      text: (d.exception && (d.exception.description || d.exception.value)) || d.text || 'Exception',
      url: d.url || '',
      line: d.lineNumber != null ? d.lineNumber : null,
      source: 'exception',
      ts: ev.ts
    };
  } else if (ev.method === 'Log.entryAdded') {
    const e = p.entry || {};
    entry = {
      tabId: ev.tabId,
      level: e.level || 'info',
      text: e.text || '',
      url: e.url || '',
      line: e.lineNumber != null ? e.lineNumber : null,
      source: e.source || 'log',
      ts: e.timestamp ? e.timestamp * 1000 : ev.ts
    };
  }

  if (!entry) return;
  entry.seq = ++c.consoleSeq;
  c.console.push(entry);
  while (c.console.length > CONSOLE_LIMIT) c.console.shift();
}

function filterConsole(c: Client, url: URL): any[] {
  const tabId = tabIdParam(url);
  const levels = parseList(url.searchParams.get('level')).map((s) => s.toLowerCase());
  const since = numParam(url.searchParams.get('since'), null);
  const limit = clamp(numParam(url.searchParams.get('limit'), 200) as number, 1, 1000);
  const order = (url.searchParams.get('order') || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';

  let list = c.console;
  if (tabId != null) list = list.filter((e) => e.tabId === tabId);
  if (levels.length) list = list.filter((e) => levels.includes(String(e.level).toLowerCase()));
  if (since != null) list = list.filter((e) => e.seq > since);
  if (order === 'asc') return list.slice(0, limit);
  return list.slice(-limit).reverse();
}

// ---- 拦截日志 -------------------------------------------------------------
function pushInterceptLog(c: Client, m: any): void {
  const entry = {
    seq: ++c.interceptSeq,
    ts: m.ts || Date.now(),
    tabId: m.tabId != null ? m.tabId : null,
    ruleId: m.ruleId || null,
    action: m.action || '',
    matched: !!m.matched,
    url: m.url || '',
    method: m.method || '',
    stage: m.stage || '',
    status: m.status != null ? m.status : null,
    error: m.error || ''
  };
  c.interceptLog.push(entry);
  while (c.interceptLog.length > INTERCEPT_LOG_LIMIT) c.interceptLog.shift();
}

function filterInterceptLog(c: Client, url: URL): any[] {
  const tabId = tabIdParam(url);
  const since = numParam(url.searchParams.get('since'), null);
  const limit = clamp(numParam(url.searchParams.get('limit'), 200) as number, 1, 1000);
  const order = (url.searchParams.get('order') || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';

  let list = c.interceptLog;
  if (tabId != null) list = list.filter((e) => e.tabId === tabId);
  if (since != null) list = list.filter((e) => e.seq > since);
  if (order === 'asc') return list.slice(0, limit);
  return list.slice(-limit).reverse();
}

// ---- Dialog 日志 ----------------------------------------------------------
function pushDialogLog(c: Client, m: any): void {
  const entry = {
    seq: ++c.dialogSeq,
    ts: m.ts || Date.now(),
    tabId: m.tabId != null ? m.tabId : null,
    accepted: !!m.accepted,
    type: m.dialogType || '',
    message: m.message || '',
    url: m.url || '',
    error: m.error || ''
  };
  c.dialogLog.push(entry);
  while (c.dialogLog.length > DIALOG_LOG_LIMIT) c.dialogLog.shift();
}

function filterDialogLog(c: Client, url: URL): any[] {
  const tabId = tabIdParam(url);
  const since = numParam(url.searchParams.get('since'), null);
  const limit = clamp(numParam(url.searchParams.get('limit'), 200) as number, 1, 1000);
  const order = (url.searchParams.get('order') || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';

  let list = c.dialogLog;
  if (tabId != null) list = list.filter((e) => e.tabId === tabId);
  if (since != null) list = list.filter((e) => e.seq > since);
  if (order === 'asc') return list.slice(0, limit);
  return list.slice(-limit).reverse();
}

// ---- Tracing --------------------------------------------------------------
const TRACE_DEFAULT_CATEGORIES = [
  'devtools.timeline',
  'toplevel',
  'v8',
  'blink',
  'cc',
  'gpu'
];

function normalizeCategories(v: any): string[] {
  const raw = Array.isArray(v) ? v.join(',') : String(v || '');
  const list = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length ? [...new Set(list)] : [...TRACE_DEFAULT_CATEGORIES];
}

function tracePublic(st: TraceState): Record<string, unknown> {
  return {
    tabId: st.tabId,
    status: st.status,
    startedAt: st.startedAt,
    completedAt: (st as any).completedAt || null,
    categories: st.categories,
    out: st.out,
    hasStream: !!st.stream,
    bytes: st.bytes != null ? st.bytes : null,
    dataLossOccurred: !!st.dataLossOccurred,
    error: st.error || null
  };
}

function onTraceComplete(c: Client, ev: any): void {
  const st = c.trace.get(ev.tabId);
  if (!st) return;
  const p = ev.params || {};
  st.stream = p.stream;
  st.dataLossOccurred = !!p.dataLossOccurred;
  st.status = 'complete';
  for (const waiter of st.waiters.splice(0)) waiter();
}

function waitForTrace(st: TraceState, timeoutMs: number): Promise<void> {
  if (st.stream) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const done = (err?: Error): void => {
      clearTimeout(timer);
      st.waiters = st.waiters.filter((w) => w !== done);
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => {
      done(new Error('timeout waiting for Tracing.tracingComplete'));
    }, timeoutMs);
    st.waiters.push(done);
  });
}

async function startTrace(c: Client, opts: any): Promise<any> {
  const tabId = Number(opts.tabId);
  if (!Number.isFinite(tabId)) throw new Error('trace start requires tabId');

  const existing = c.trace.get(tabId);
  if (existing && existing.status !== 'done' && existing.status !== 'error') {
    throw new Error('a trace is already running for this tab');
  }

  const categories = normalizeCategories(opts.categories);
  const out = path.resolve(
    String(opts.out || path.join(process.cwd(), `trace-${tabId}-${Date.now()}.json`))
  );
  fs.mkdirSync(path.dirname(out), { recursive: true });

  await sendToClient(
    c,
    {
      cmd: 'cdp',
      tabId,
      method: 'Tracing.start',
      params: {
        transferMode: 'ReturnAsStream',
        traceConfig: {
          recordMode: 'recordAsMuchAsPossible',
          includedCategories: categories
        }
      }
    },
    15000
  );

  const st: TraceState = {
    tabId,
    status: 'recording',
    startedAt: Date.now(),
    categories,
    out,
    waiters: []
  };
  c.trace.set(tabId, st);
  return tracePublic(st);
}

async function stopTrace(c: Client, opts: any): Promise<any> {
  const tabId = Number(opts.tabId);
  if (!Number.isFinite(tabId)) throw new Error('trace stop requires tabId');
  const st = c.trace.get(tabId);
  if (!st) throw new Error('no trace running for this tab');
  if (st.status === 'done') return tracePublic(st);

  const timeout = clamp(Number(opts.timeout || 30000), 1000, 120000);

  if (st.status === 'recording') {
    await sendToClient(c, { cmd: 'cdp', tabId, method: 'Tracing.end' }, 15000);
    await waitForTrace(st, timeout);
  }

  if (!st.stream) throw new Error(st.error || 'trace stream missing');

  st.status = 'reading';
  const fd = fs.openSync(st.out, 'w');
  let offset = 0;
  let bytes = 0;

  try {
    while (true) {
      const r = await sendToClient(
        c,
        {
          cmd: 'cdp',
          tabId,
          method: 'IO.read',
          params: { handle: st.stream, offset, size: 1024 * 1024 }
        },
        30000
      );
      const data = r && r.data != null ? String(r.data) : '';
      if (data) {
        const buf = r.base64Encoded === false ? Buffer.from(data, 'utf8') : Buffer.from(data, 'base64');
        fs.writeSync(fd, buf);
        offset += buf.length;
        bytes += buf.length;
      }
      if (!r || r.eof || !data) break;
    }
  } finally {
    fs.closeSync(fd);
  }

  try {
    await sendToClient(
      c,
      { cmd: 'cdp', tabId, method: 'IO.close', params: { handle: st.stream } },
      5000
    );
  } catch {
    /* 忽略 */
  }

  st.status = 'done';
  st.bytes = bytes;
  (st as any).completedAt = Date.now();
  st.stream = undefined;
  return tracePublic(st);
}

async function cancelTrace(c: Client, opts: any): Promise<any> {
  const tabId = Number(opts.tabId);
  const st = Number.isFinite(tabId) ? c.trace.get(tabId) : undefined;
  if (!st) return { cancelled: false };

  if (st.status === 'recording') {
    try {
      await sendToClient(c, { cmd: 'cdp', tabId, method: 'Tracing.end' }, 10000);
    } catch {
      /* 忽略 */
    }
  }
  if (st.stream) {
    try {
      await sendToClient(c, { cmd: 'cdp', tabId, method: 'IO.close', params: { handle: st.stream } }, 5000);
    } catch {
      /* 忽略 */
    }
  }

  st.status = 'error';
  st.error = 'cancelled';
  for (const waiter of st.waiters.splice(0)) waiter(new Error('trace cancelled'));
  c.trace.delete(tabId);
  return { cancelled: true };
}

function readBody(req: http.IncomingMessage, limit = 1e7): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += String(chunk);
      if (body.length > limit) req.destroy();
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function processEvent(c: Client, ev: any): void {
  const m = ev.method;
  if (ev.tabId != null && m.startsWith('Network.')) processNetworkEvent(c, ev);
  if (m === 'Runtime.consoleAPICalled' || m === 'Runtime.exceptionThrown' || m === 'Log.entryAdded') {
    addConsole(c, ev);
  }
  if (m === 'Tracing.tracingComplete' && ev.tabId != null) onTraceComplete(c, ev);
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
  const pathname = url.pathname;

  if (pathname === '/health') {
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

  if (pathname === '/browsers' && req.method === 'GET') {
    const list = activeClients().map(publicClient);
    return json(res, 200, { ok: true, count: list.length, browsers: list });
  }

  if (pathname === '/env' && req.method === 'GET') {
    const picked = pickClient(url.searchParams.get('browser'));
    if (picked.error) return json(res, picked.error.status, picked.error.body);
    const client = picked.client as Client;
    sendToClient(client, { cmd: 'env' }, 15000)
      .then((result) => json(res, 200, { ok: true, browser: publicClient(client), result }))
      .catch((e) => json(res, 500, { ok: false, error: String((e && e.message) || e) }));
    return;
  }

  // ---- 事件 ----
  if (pathname === '/events/cursor' && req.method === 'GET') {
    const picked = pickClient(url.searchParams.get('browser'));
    if (picked.error) return json(res, picked.error.status, picked.error.body);
    const c = picked.client as Client;
    return json(res, 200, {
      ok: true,
      browser: publicClient(c),
      cursor: c.eventSeq,
      dropped: c.droppedEvents
    });
  }

  if (pathname === '/events' && req.method === 'GET') {
    const picked = pickClient(url.searchParams.get('browser'));
    if (picked.error) return json(res, picked.error.status, picked.error.body);
    const c = picked.client as Client;
    const sinceRaw = url.searchParams.get('since');
    const since = sinceRaw == null || sinceRaw === '' ? null : Number(sinceRaw);
    const limit = clamp(numParam(url.searchParams.get('limit'), 100) as number, 1, 1000);
    const methods = parseMethods(url.searchParams.get('method'));
    const tabId = tabIdParam(url);
    const events = filterEvents(c, { tabId, methods, since, limit, tail: since == null });
    return json(res, 200, {
      ok: true,
      browser: publicClient(c),
      events,
      next: events.length ? events[events.length - 1].seq : c.eventSeq,
      dropped: c.droppedEvents
    });
  }

  if (pathname === '/events/wait' && req.method === 'GET') {
    const picked = pickClient(url.searchParams.get('browser'));
    if (picked.error) return json(res, picked.error.status, picked.error.body);
    const c = picked.client as Client;
    const sinceRaw = url.searchParams.get('since');
    let since = sinceRaw == null || sinceRaw === '' ? c.eventSeq : Number(sinceRaw);
    if (!Number.isFinite(since)) since = c.eventSeq;
    const timeout = clamp(numParam(url.searchParams.get('timeout'), 30000) as number, 100, 60000);
    const methods = parseMethods(url.searchParams.get('method'));
    const tabId = tabIdParam(url);
    const deadline = Date.now() + timeout;

    (async () => {
      while (true) {
        const events = filterEvents(c, { tabId, methods, since, limit: 1000, tail: false });
        if (events.length) {
          return json(res, 200, {
            ok: true,
            browser: publicClient(c),
            events,
            next: events[events.length - 1].seq,
            timeout: false
          });
        }
        if (!isOpen(c.ws)) {
          return json(res, 503, {
            ok: false,
            code: 'BROWSER_DISCONNECTED',
            error: 'browser disconnected while waiting'
          });
        }
        if (Date.now() >= deadline) {
          return json(res, 200, {
            ok: true,
            browser: publicClient(c),
            events: [],
            next: c.eventSeq,
            timeout: true
          });
        }
        await sleep(100);
      }
    })();
    return;
  }

  // ---- Network ----
  if (pathname === '/network/requests' && req.method === 'GET') {
    const picked = pickClient(url.searchParams.get('browser'));
    if (picked.error) return json(res, picked.error.status, picked.error.body);
    const { list } = filterNetwork(picked.client as Client, url);
    const limit = clamp(numParam(url.searchParams.get('limit'), 100) as number, 1, 1000);
    const offset = Math.max(0, numParam(url.searchParams.get('offset'), 0) as number);
    return json(res, 200, {
      ok: true,
      browser: publicClient(picked.client as Client),
      total: list.length,
      offset,
      limit,
      requests: list.slice(offset, offset + limit).map(networkSummary)
    });
  }

  if (pathname.startsWith('/network/requests/') && req.method === 'GET') {
    const picked = pickClient(url.searchParams.get('browser'));
    if (picked.error) return json(res, picked.error.status, picked.error.body);
    const requestId = decodeURIComponent(pathname.slice('/network/requests/'.length));
    const tabId = tabIdParam(url);
    const found = findNetwork(picked.client as Client, requestId, tabId);
    if (found.error) return json(res, found.error.status, found.error.body);
    return json(res, 200, {
      ok: true,
      browser: publicClient(picked.client as Client),
      request: networkDetail(found.rec)
    });
  }

  if (pathname === '/network/body' && req.method === 'GET') {
    const picked = pickClient(url.searchParams.get('browser'));
    if (picked.error) return json(res, picked.error.status, picked.error.body);
    const requestId = url.searchParams.get('requestId') || '';
    const which = (url.searchParams.get('which') || 'response').toLowerCase();
    const tabId = tabIdParam(url);
    const found = findNetwork(picked.client as Client, requestId, tabId);
    if (found.error) return json(res, found.error.status, found.error.body);

    fetchNetworkBody(picked.client as Client, found.rec, which === 'request' ? 'request' : 'response')
      .then((result) =>
        json(res, 200, {
          ok: true,
          browser: publicClient(picked.client as Client),
          requestId,
          which,
          result
        })
      )
      .catch((e) => json(res, 500, { ok: false, error: String((e && e.message) || e) }));
    return;
  }

  if (pathname === '/network/har' && req.method === 'GET') {
    const picked = pickClient(url.searchParams.get('browser'));
    if (picked.error) return json(res, picked.error.status, picked.error.body);
    const tabId = tabIdParam(url);
    const since = numParam(url.searchParams.get('since'), null);
    const includeBodies = boolParam(url.searchParams.get('includeBodies'), false);

    buildHar(picked.client as Client, { tabId, since, includeBodies })
      .then((har) => json(res, 200, { ok: true, browser: publicClient(picked.client as Client), har }))
      .catch((e) => json(res, 500, { ok: false, error: String((e && e.message) || e) }));
    return;
  }

  if (pathname === '/network/clear' && req.method === 'POST') {
    const picked = pickClient(url.searchParams.get('browser'));
    if (picked.error) return json(res, picked.error.status, picked.error.body);
    const tabId = tabIdParam(url);
    const c = picked.client as Client;
    let cleared = 0;
    for (const [key, rec] of c.network) {
      if (tabId == null || rec.tabId === tabId) {
        c.network.delete(key);
        cleared += 1;
      }
    }
    c.networkOrder = c.networkOrder.filter((k) => c.network.has(k));
    return json(res, 200, { ok: true, cleared });
  }

  // ---- Tracing ----
  if (pathname === '/trace/start' && req.method === 'POST') {
    (async () => {
      try {
        const body = JSON.parse((await readBody(req)) || '{}');
        const picked = pickClient(body.browser);
        if (picked.error) return json(res, picked.error.status, picked.error.body);
        const trace = await startTrace(picked.client as Client, body);
        json(res, 200, { ok: true, browser: publicClient(picked.client as Client), trace });
      } catch (e) {
        json(res, 500, { ok: false, error: String((e && (e as Error).message) || e) });
      }
    })();
    return;
  }

  if (pathname === '/trace/stop' && req.method === 'POST') {
    (async () => {
      try {
        const body = JSON.parse((await readBody(req)) || '{}');
        const picked = pickClient(body.browser);
        if (picked.error) return json(res, picked.error.status, picked.error.body);
        const trace = await stopTrace(picked.client as Client, body);
        json(res, 200, { ok: true, browser: publicClient(picked.client as Client), trace });
      } catch (e) {
        json(res, 500, { ok: false, error: String((e && (e as Error).message) || e) });
      }
    })();
    return;
  }

  if (pathname === '/trace/status' && req.method === 'GET') {
    const picked = pickClient(url.searchParams.get('browser'));
    if (picked.error) return json(res, picked.error.status, picked.error.body);
    const tabId = tabIdParam(url);
    const c = picked.client as Client;
    const st = tabId != null ? c.trace.get(tabId) : undefined;
    return json(res, 200, {
      ok: true,
      browser: publicClient(c),
      trace: st ? tracePublic(st) : null
    });
  }

  if (pathname === '/trace/cancel' && req.method === 'POST') {
    (async () => {
      try {
        const body = JSON.parse((await readBody(req)) || '{}');
        const picked = pickClient(body.browser);
        if (picked.error) return json(res, picked.error.status, picked.error.body);
        const result = await cancelTrace(picked.client as Client, body);
        json(res, 200, { ok: true, browser: publicClient(picked.client as Client), result });
      } catch (e) {
        json(res, 500, { ok: false, error: String((e && (e as Error).message) || e) });
      }
    })();
    return;
  }

  // ---- Console ----
  if (pathname === '/console' && req.method === 'GET') {
    const picked = pickClient(url.searchParams.get('browser'));
    if (picked.error) return json(res, picked.error.status, picked.error.body);
    const c = picked.client as Client;
    return json(res, 200, {
      ok: true,
      browser: publicClient(c),
      total: c.console.length,
      entries: filterConsole(c, url)
    });
  }

  if (pathname === '/console/clear' && req.method === 'POST') {
    const picked = pickClient(url.searchParams.get('browser'));
    if (picked.error) return json(res, picked.error.status, picked.error.body);
    const c = picked.client as Client;
    const n = c.console.length;
    c.console = [];
    return json(res, 200, { ok: true, cleared: n });
  }

  // ---- 拦截日志 ----
  if (pathname === '/intercept/log' && req.method === 'GET') {
    const picked = pickClient(url.searchParams.get('browser'));
    if (picked.error) return json(res, picked.error.status, picked.error.body);
    const c = picked.client as Client;
    return json(res, 200, {
      ok: true,
      browser: publicClient(c),
      total: c.interceptLog.length,
      entries: filterInterceptLog(c, url)
    });
  }

  if (pathname === '/intercept/log/clear' && req.method === 'POST') {
    const picked = pickClient(url.searchParams.get('browser'));
    if (picked.error) return json(res, picked.error.status, picked.error.body);
    const c = picked.client as Client;
    const n = c.interceptLog.length;
    c.interceptLog = [];
    return json(res, 200, { ok: true, cleared: n });
  }

  // ---- Dialog 日志 ----
  if (pathname === '/dialog/log' && req.method === 'GET') {
    const picked = pickClient(url.searchParams.get('browser'));
    if (picked.error) return json(res, picked.error.status, picked.error.body);
    const c = picked.client as Client;
    return json(res, 200, {
      ok: true,
      browser: publicClient(c),
      total: c.dialogLog.length,
      entries: filterDialogLog(c, url)
    });
  }

  if (pathname === '/dialog/log/clear' && req.method === 'POST') {
    const picked = pickClient(url.searchParams.get('browser'));
    if (picked.error) return json(res, picked.error.status, picked.error.body);
    const c = picked.client as Client;
    const n = c.dialogLog.length;
    c.dialogLog = [];
    return json(res, 200, { ok: true, cleared: n });
  }

  // ---- 命令 ----
  if (pathname === '/cmd' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += String(chunk);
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

      const selector =
        msg.browser != null ? msg.browser : msg.clientId != null ? msg.clientId : msg.target;
      const picked = pickClient(selector);
      if (picked.error) return json(res, picked.error.status, picked.error.body);

      const target = picked.client as Client;
      const timeout = Number(msg.timeout) > 0 ? Number(msg.timeout) : CMD_TIMEOUT;

      delete msg.browser;
      delete msg.clientId;
      delete msg.target;
      delete msg.timeout;
      delete msg.id;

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

// ---- WebSocket 通道 -------------------------------------------------------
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
    legacyTimer: null,
    events: [],
    eventSeq: 0,
    eventBytes: 0,
    droppedEvents: 0,
    network: new Map(),
    networkOrder: [],
    console: [],
    consoleSeq: 0,
    interceptLog: [],
    interceptSeq: 0,
    trace: new Map(),
    dialogLog: [],
    dialogSeq: 0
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

    if (m.type === 'event') {
      pushEvent(c, {
        tabId: m.tabId,
        sessionId: m.sessionId,
        method: m.method,
        params: m.params,
        ts: m.ts
      });
      return;
    }

    if (m.type === 'intercept-log') {
      pushInterceptLog(c, m);
      return;
    }

    if (m.type === 'dialog-log') {
      pushDialogLog(c, m);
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
    rejectTraces(c, 'browser disconnected');

    if (c.clientId && clients.get(c.clientId) === c) {
      clients.delete(c.clientId);
      console.log(`[bridge] browser disconnected: ${c.name || c.clientId}`);
    } else if (c.provisionalKey && clients.get(c.provisionalKey) === c) {
      clients.delete(c.provisionalKey);
      console.log(`[bridge] socket disconnected (${c.provisionalKey})`);
    }
  });

  ws.on('error', () => {
    /* 忽略底层 socket 错误 */
  });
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
  console.log('[bridge] multi-browser + CDP event stream enabled');
});
