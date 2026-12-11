/**
 * OC CDP Bridge · 扩展后台 Service Worker
 * ---------------------------------------------------------------------------
 * 1. 连接本地桥接服务并上报浏览器身份（clientId + 环境）。
 * 2. 执行 CDP 命令，并把 chrome.debugger 事件转发给桥接服务。
 * 3. 在扩展侧执行 Fetch 拦截规则（block / mock / redirect / 改请求）。
 * 4. 工具栏角标显示连接状态。
 *
 * MV3 Service Worker 会被 Chrome 挂起，用 alarms 定期唤醒重连。
 * ---------------------------------------------------------------------------
 */

const WS_URL = 'ws://127.0.0.1:8765/ws';
const CLIENT_ID_KEY = 'ocBridgeClientId';

const IGNORED_EVENTS = new Set([
  'Network.dataReceived',
  'Network.webSocketFrameReceived',
  'Network.webSocketFrameSent',
  'Network.webSocketFrameError',
  'Network.resourceChangedPriority',
  'Page.screencastFrame',
  'Tracing.dataCollected'
]);

interface BridgeState {
  connected: boolean;
  bridgeUrl: string;
  connectedAt: number | null;
  lastCmd: string | null;
  lastAt: number | null;
  commands: number;
  lastError: string | null;
  clientId: string | null;
  name: string | null;
  info: any | null;
}

interface InterceptState {
  rules: any[];
}

let ws: WebSocket | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

const state: BridgeState = {
  connected: false,
  bridgeUrl: WS_URL,
  connectedAt: null,
  lastCmd: null,
  lastAt: null,
  commands: 0,
  lastError: null,
  clientId: null,
  name: null,
  info: null
};

const intercepts = new Map<number, InterceptState>();
let ruleSeq = 0;

interface AutoDialog {
  accept: boolean;
  promptText?: string;
}

// tabId -> 自动处理弹窗的规则
const autoDialogs = new Map<number, AutoDialog>();

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function sendToBridge(obj: unknown): void {
  try {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
  } catch {
    /* 忽略 */
  }
}

function renderBadge(): void {
  if (state.connected) {
    chrome.action.setBadgeBackgroundColor({ color: '#22c55e' });
    chrome.action.setBadgeText({ text: ' ' });
    chrome.action.setTitle({
      title: 'OC CDP Bridge · 已连接' + (state.name ? ' · ' + state.name : '')
    });
  } else {
    chrome.action.setBadgeBackgroundColor({ color: '#9ca3af' });
    chrome.action.setBadgeText({ text: ' ' });
    chrome.action.setTitle({ title: 'OC CDP Bridge · 未连接（点击查看）' });
  }
}

function scheduleReconnect(): void {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    connect();
  }, 1500);
}

async function getClientId(): Promise<string> {
  try {
    const got = await chrome.storage.local.get(CLIENT_ID_KEY);
    if (got && got[CLIENT_ID_KEY]) return String(got[CLIENT_ID_KEY]);
  } catch {
    /* storage 不可用时退化为临时 ID */
  }

  const id =
    self.crypto && typeof self.crypto.randomUUID === 'function'
      ? self.crypto.randomUUID()
      : 'b-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);

  try {
    await chrome.storage.local.set({ [CLIENT_ID_KEY]: id });
  } catch {
    /* 忽略 */
  }
  return id;
}

function detectBrowser(ua: string): { browser: string; browserVersion: string } {
  const uaData = (navigator as any).userAgentData;
  const brands: Array<{ brand: string }> = (uaData && uaData.brands) || [];
  const brandNames = brands.map((b) => b.brand).join(' ');

  const rules: Array<{ name: string; test: RegExp; version: RegExp }> = [
    { name: 'Edge', test: /Microsoft Edge/i, version: /Edg\/([\d.]+)/ },
    { name: 'Brave', test: /Brave/i, version: /Chrome\/([\d.]+)/ },
    { name: 'Opera', test: /Opera|OPR\//i, version: /OPR\/([\d.]+)/ },
    { name: 'Vivaldi', test: /Vivaldi/i, version: /Vivaldi\/([\d.]+)/ },
    { name: 'Arc', test: /Arc\//i, version: /Chrome\/([\d.]+)/ },
    { name: 'Chrome', test: /Google Chrome/i, version: /Chrome\/([\d.]+)/ },
    { name: 'Chromium', test: /Chromium/i, version: /Chromium\/([\d.]+)/ }
  ];

  for (const r of rules) {
    if (r.test.test(brandNames) || r.test.test(ua)) {
      const m = ua.match(r.version);
      return { browser: r.name, browserVersion: m ? m[1] : '' };
    }
  }

  return {
    browser: 'Chromium',
    browserVersion: (ua.match(/Chrome\/([\d.]+)/) || [])[1] || ''
  };
}

async function collectInfo(): Promise<any> {
  let platform: { os?: string; arch?: string } = {};
  try {
    platform = await chrome.runtime.getPlatformInfo();
  } catch {
    /* 忽略 */
  }

  const ua = navigator.userAgent || '';
  const { browser, browserVersion } = detectBrowser(ua);
  const manifest = chrome.runtime.getManifest();
  const osName = platform.os || '';
  const arch = platform.arch || '';

  let timezone = '';
  try {
    timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch {
    /* 忽略 */
  }

  return {
    clientId: state.clientId || null,
    browser,
    browserVersion,
    os: osName,
    arch,
    platform: [osName, arch].filter(Boolean).join('-') || 'unknown',
    userAgent: ua,
    language: navigator.language || '',
    languages: Array.isArray(navigator.languages) ? navigator.languages.slice() : [],
    timezone,
    extensionVersion: manifest.version || '',
    extensionId: chrome.runtime.id || '',
    name:
      [browser, String(browserVersion).split('.')[0]].filter(Boolean).join(' ') +
      (osName ? ' · ' + osName : '')
  };
}

function summarizeTab(t: chrome.tabs.Tab): any {
  return {
    id: t.id,
    windowId: t.windowId,
    index: t.index,
    active: !!t.active,
    pinned: !!t.pinned,
    status: t.status || null,
    title: t.title || '',
    url: t.url || '',
    audible: !!t.audible,
    discarded: !!t.discarded
  };
}

function connect(): void {
  if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;

  try {
    ws = new WebSocket(WS_URL);
  } catch {
    scheduleReconnect();
    return;
  }

  const sock = ws;

  sock.onopen = async () => {
    if (sock !== ws) return;
    state.connected = true;
    state.connectedAt = Date.now();
    state.lastError = null;
    renderBadge();
    console.log('[oc-bridge] connected');

    try {
      if (!state.clientId) state.clientId = await getClientId();
      const info = await collectInfo();
      state.info = info;
      state.name = info.name;

      if (sock === ws && sock.readyState === 1) {
        sock.send(
          JSON.stringify({ type: 'register', clientId: state.clientId, name: info.name, info })
        );
      }
    } catch (e) {
      state.lastError = String((e && (e as Error).message) || e);
    }
  };

  sock.onclose = () => {
    if (ws !== sock) return;
    ws = null;
    state.connected = false;
    renderBadge();
    scheduleReconnect();
  };

  sock.onerror = () => {
    try {
      sock.close();
    } catch {
      /* ignore */
    }
  };

  sock.onmessage = async (ev: MessageEvent) => {
    let m: any;
    try {
      m = JSON.parse(ev.data as string);
    } catch {
      return;
    }
    if (!m || typeof m !== 'object') return;

    if (m.type === 'registered') {
      if (m.name) state.name = m.name;
      if (m.clientId) state.clientId = m.clientId;
      return;
    }
    if (m.type === 'pong') return;
    if (m.id == null) return;

    let reply: any;
    try {
      const result = await handle(m);
      reply = { id: m.id, ok: true, result };
    } catch (e) {
      const err = String((e && (e as Error).message) || e);
      state.lastError = err;
      reply = { id: m.id, ok: false, error: err };
    }

    state.commands += 1;
    state.lastCmd = m.cmd;
    state.lastAt = Date.now();

    try {
      if (sock.readyState === 1) sock.send(JSON.stringify(reply));
    } catch {
      /* 忽略 */
    }
  };
}

// ---- CDP 事件转发 ---------------------------------------------------------
chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId == null) return;
  const tabId = source.tabId;

  if (!IGNORED_EVENTS.has(method)) {
    sendToBridge({
      type: 'event',
      tabId,
      sessionId: source.sessionId,
      method,
      params,
      ts: Date.now()
    });
  }

  if (method === 'Fetch.requestPaused') {
    handleFetchPaused(tabId, params).catch((e) => {
      state.lastError = String((e && (e as Error).message) || e);
    });
  } else if (method === 'Fetch.authRequired') {
    try {
      chrome.debugger
        .sendCommand(
          { tabId },
          'Fetch.continueWithAuth',
          { requestId: (params as any).requestId, authChallengeResponse: { response: 'Default' } }
        )
        .catch(() => {});
    } catch {
      /* 忽略 */
    }
  } else if (method === 'Page.javascriptDialogOpening') {
    const rule = autoDialogs.get(tabId);
    if (rule) {
      const p = params as any;
      sendCmd(tabId, 'Page.handleJavaScriptDialog', {
        accept: !!rule.accept,
        promptText: rule.promptText
      })
        .then(() => {
          sendToBridge({
            type: 'dialog-log',
            tabId,
            accepted: !!rule.accept,
            dialogType: p.type || '',
            message: p.message || '',
            url: p.url || '',
            ts: Date.now()
          });
        })
        .catch((e) => {
          sendToBridge({
            type: 'dialog-log',
            tabId,
            accepted: false,
            dialogType: p.type || '',
            message: p.message || '',
            url: p.url || '',
            error: String((e && (e as Error).message) || e),
            ts: Date.now()
          });
        });
    }
  }
});

// ---- 拦截规则 -------------------------------------------------------------
function headersToArray(headers: any): Array<{ name: string; value: string }> | undefined {
  if (!headers) return undefined;
  if (Array.isArray(headers)) {
    return headers.map((h) => ({ name: String(h.name), value: String(h.value) }));
  }
  return Object.entries(headers).map(([name, value]) => ({
    name,
    value: Array.isArray(value) ? value.join(', ') : String(value)
  }));
}

function headersToObject(headers: any): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (Array.isArray(headers)) {
    for (const h of headers) out[String(h.name)] = String(h.value);
  } else {
    for (const [k, v] of Object.entries(headers)) out[String(k)] = String(v);
  }
  return out;
}

function findHeader(headers: any, name: string): string {
  const target = String(name).toLowerCase();
  if (Array.isArray(headers)) {
    const h = headers.find((x) => String(x.name).toLowerCase() === target);
    return h ? String(h.value) : '';
  }
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() === target) return String(v);
  }
  return '';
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

function matchPattern(value: any, pattern: any): boolean {
  if (pattern == null || pattern === '' || pattern === '*') return true;
  const text = String(value == null ? '' : value);

  if (typeof pattern === 'object') {
    if (pattern.exact != null) return text === String(pattern.exact);
    if (pattern.contains != null) return text.includes(String(pattern.contains));
    if (pattern.regex != null) {
      try {
        return new RegExp(String(pattern.regex), pattern.flags || 'i').test(text);
      } catch {
        return false;
      }
    }
    if (pattern.glob != null) {
      try {
        return globToRegExp(pattern.glob, 'i').test(text);
      } catch {
        return false;
      }
    }
    return true;
  }

  const s = String(pattern);
  if (s.startsWith('regex:')) {
    try {
      return new RegExp(s.slice(6), 'i').test(text);
    } catch {
      return false;
    }
  }
  if (s.length > 2 && s.startsWith('/') && s.lastIndexOf('/') > 0) {
    const last = s.lastIndexOf('/');
    try {
      return new RegExp(s.slice(1, last), s.slice(last + 1) || 'i').test(text);
    } catch {
      return false;
    }
  }
  if (s.includes('*') || s.includes('?')) {
    try {
      return globToRegExp(s, 'i').test(text);
    } catch {
      return false;
    }
  }
  return text === s || text.includes(s);
}

function matchStatusSpec(spec: any, code: number | null | undefined): boolean {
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

function matchHeaders(headers: any, spec: any): boolean {
  if (!spec) return true;
  const list = Array.isArray(spec)
    ? spec
    : Object.entries(spec).map(([name, value]) => ({ name, value }));

  for (const item of list) {
    const name = item.name;
    const pattern = item.value != null ? item.value : '*';
    if (!matchPattern(findHeader(headers, name), pattern)) return false;
  }
  return true;
}

function stageOfRule(rule: any): string {
  const s = String((rule.match && rule.match.stage) || 'Request').toLowerCase();
  if (s === 'response') return 'Response';
  if (s === '*' || s === 'any') return '*';
  return 'Request';
}

function matchRule(rule: any, ev: any, stage: string): boolean {
  if (!rule || rule.enabled === false) return false;
  if (rule.times != null && Number(rule.times) <= 0) return false;

  const rstage = stageOfRule(rule);
  if (rstage !== '*' && rstage !== stage) return false;

  const match = rule.match || {};
  const request = ev.request || {};

  if (match.url != null && !matchPattern(request.url || '', match.url)) return false;
  if (match.urlPattern != null && !matchPattern(request.url || '', match.urlPattern)) return false;

  if (match.method != null && match.method !== '*') {
    const methods = Array.isArray(match.method) ? match.method : [match.method];
    if (!methods.some((m: any) => String(m).toUpperCase() === String(request.method || '').toUpperCase())) {
      return false;
    }
  }

  if (match.resourceType != null && match.resourceType !== '*') {
    const types = Array.isArray(match.resourceType) ? match.resourceType : [match.resourceType];
    if (!types.some((t: any) => String(t).toLowerCase() === String(ev.resourceType || '').toLowerCase())) {
      return false;
    }
  }

  if (match.status != null && !matchStatusSpec(match.status, ev.responseStatusCode)) return false;

  if (match.requestHeaders && !matchHeaders(request.headers, match.requestHeaders)) return false;
  if (match.responseHeaders && !matchHeaders(ev.responseHeaders, match.responseHeaders)) return false;

  const postData = request.postData;
  if (match.postData != null && !matchPattern(postData == null ? '' : postData, match.postData)) {
    return false;
  }
  if (match.requestBody != null && !matchPattern(postData == null ? '' : postData, match.requestBody)) {
    return false;
  }

  return true;
}

function toBase64(text: any): string {
  const bytes = new TextEncoder().encode(String(text));
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)));
  }
  return btoa(bin);
}

async function sendCmd(tabId: number, method: string, params?: any): Promise<any> {
  return chrome.debugger.sendCommand({ tabId }, method, params || {});
}

async function continuePaused(tabId: number, ev: any, stage: string, rule?: any): Promise<any> {
  rule = rule || {};
  let headers: Array<{ name: string; value: string }> | undefined;

  if (rule.headers) {
    headers = headersToArray(rule.headers);
  } else if (rule.addHeaders || rule.removeHeaders) {
    const base = headersToObject(stage === 'Response' ? ev.responseHeaders : ev.request.headers);
    if (rule.addHeaders) {
      for (const [k, v] of Object.entries(rule.addHeaders)) base[k] = String(v);
    }
    if (Array.isArray(rule.removeHeaders)) {
      for (const k of rule.removeHeaders) {
        for (const key of Object.keys(base)) {
          if (key.toLowerCase() === String(k).toLowerCase()) delete base[key];
        }
      }
    }
    headers = headersToArray(base);
  }

  if (stage === 'Response') {
    const params: any = { requestId: ev.requestId };
    if (rule.status != null) params.responseCode = Number(rule.status);
    if (rule.statusText) params.responsePhrase = String(rule.statusText);
    if (headers) params.responseHeaders = headers;

    try {
      return await sendCmd(tabId, 'Fetch.continueResponse', params);
    } catch {
      return await sendCmd(tabId, 'Fetch.continueRequest', { requestId: ev.requestId });
    }
  }

  const params: any = { requestId: ev.requestId };
  if (rule.url) params.url = String(rule.url);
  if (rule.method) params.method = String(rule.method);
  if (headers) params.headers = headers;
  if (rule.postData != null) params.postData = toBase64(rule.postData);
  else if (rule.postDataBase64 != null) params.postData = String(rule.postDataBase64);
  return sendCmd(tabId, 'Fetch.continueRequest', params);
}

async function fulfillPaused(tabId: number, ev: any, rule: any): Promise<any> {
  const headers: Record<string, string> = { ...(rule.headers || {}) };
  const status = Number(rule.status != null ? rule.status : 200);
  const body =
    rule.bodyBase64 != null
      ? String(rule.bodyBase64)
      : toBase64(rule.body == null ? '' : rule.body);

  if (rule.body != null && !headers['Content-Type'] && !headers['content-type']) {
    headers['Content-Type'] = rule.contentType || 'text/plain; charset=utf-8';
  }

  return sendCmd(tabId, 'Fetch.fulfillRequest', {
    requestId: ev.requestId,
    responseCode: status,
    responsePhrase: rule.statusText ? String(rule.statusText) : undefined,
    responseHeaders: headersToArray(headers),
    body
  });
}

async function applyRule(tabId: number, ev: any, stage: string, rule: any): Promise<any> {
  if (rule.delayMs) {
    await sleep(Math.max(0, Math.min(120000, Number(rule.delayMs) || 0)));
  }

  const action = String(rule.action || 'continue').toLowerCase();

  if (action === 'block' || action === 'fail' || action === 'abort') {
    return sendCmd(tabId, 'Fetch.failRequest', {
      requestId: ev.requestId,
      errorReason: rule.errorReason || 'BlockedByClient'
    });
  }

  if (action === 'mock' || action === 'fulfill' || action === 'respond') {
    return fulfillPaused(tabId, ev, rule);
  }

  if (action === 'redirect') {
    const location = rule.location || rule.url || '';
    const headers = { ...(rule.headers || {}), Location: location };
    return fulfillPaused(tabId, ev, {
      ...rule,
      status: rule.status != null ? rule.status : 302,
      statusText: rule.statusText || 'Found',
      headers,
      body: rule.body == null ? '' : rule.body
    });
  }

  return continuePaused(tabId, ev, stage, rule);
}

async function handleFetchPaused(tabId: number, ev: any): Promise<void> {
  const stage =
    ev.responseStatusCode != null || ev.responseErrorReason != null ? 'Response' : 'Request';
  const st = intercepts.get(tabId);
  const rules = st
    ? st.rules
        .filter((r) => r.enabled !== false)
        .sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0))
    : [];

  const rule = rules.find((r) => matchRule(r, ev, stage));

  if (!rule) {
    try {
      await continuePaused(tabId, ev, stage, {});
    } catch {
      /* 页面可能已关闭 */
    }
    return;
  }

  const url = (ev.request && ev.request.url) || '';
  const method = (ev.request && ev.request.method) || '';

  try {
    await applyRule(tabId, ev, stage, rule);
    if (rule.times != null) {
      rule.times = Number(rule.times) - 1;
      if (rule.times <= 0) rule.enabled = false;
    }
    sendToBridge({
      type: 'intercept-log',
      tabId,
      ruleId: rule.id || null,
      action: rule.action || 'continue',
      matched: true,
      url,
      method,
      stage,
      status:
        ev.responseStatusCode != null ? ev.responseStatusCode : rule.status != null ? rule.status : null,
      ts: Date.now()
    });
  } catch (e) {
    const err = String((e && (e as Error).message) || e);
    state.lastError = err;
    sendToBridge({
      type: 'intercept-log',
      tabId,
      ruleId: rule.id || null,
      action: rule.action || 'continue',
      matched: true,
      url,
      method,
      stage,
      status: ev.responseStatusCode != null ? ev.responseStatusCode : null,
      error: err,
      ts: Date.now()
    });
    try {
      await continuePaused(tabId, ev, stage, {});
    } catch {
      /* 忽略 */
    }
  }
}

function normalizeRule(raw: any): any {
  const rule = JSON.parse(JSON.stringify(raw || {}));
  if (!rule.id) rule.id = `r-${Date.now().toString(36)}-${++ruleSeq}`;
  if (rule.enabled == null) rule.enabled = true;
  if (rule.priority == null) rule.priority = 0;
  if (!rule.match) rule.match = {};
  if (!rule.action) rule.action = 'continue';
  const a = String(rule.action).toLowerCase();
  if (a === 'fulfill' || a === 'respond' || a === 'mock') rule.action = 'mock';
  else if (a === 'fail' || a === 'abort' || a === 'block') rule.action = 'block';
  else if (a === 'pass' || a === 'allow' || a === 'continue') rule.action = 'continue';
  else if (a === 'redirect') rule.action = 'redirect';
  else if (a === 'delay') rule.action = 'delay';
  return rule;
}

async function applyFetch(tabId: number): Promise<{ enabled: boolean; patterns: any[] }> {
  await ensureAttached(tabId);

  try {
    await sendCmd(tabId, 'Fetch.disable');
  } catch {
    /* 可能本来就没启用 */
  }

  const st = intercepts.get(tabId);
  const rules = st ? st.rules.filter((r) => r.enabled !== false) : [];

  if (!rules.length) {
    intercepts.delete(tabId);
    return { enabled: false, patterns: [] };
  }

  const stages = new Set(rules.map((r) => stageOfRule(r)));
  const patterns: any[] = [];
  if (stages.has('Request') || stages.has('*')) {
    patterns.push({ urlPattern: '*', requestStage: 'Request' });
  }
  if (stages.has('Response') || stages.has('*')) {
    patterns.push({ urlPattern: '*', requestStage: 'Response' });
  }
  if (!patterns.length) patterns.push({ urlPattern: '*', requestStage: 'Request' });

  await sendCmd(tabId, 'Fetch.enable', { patterns });
  return { enabled: true, patterns };
}

async function handleIntercept(m: any): Promise<any> {  const tabId = Number(m.tabId);
  if (!Number.isFinite(tabId)) throw new Error('intercept requires tabId');

  const op = String(m.op || 'list').toLowerCase();

  if (op === 'list') {
    const st = intercepts.get(tabId);
    return {
      tabId,
      enabled: !!(st && st.rules.some((r) => r.enabled !== false)),
      rules: st ? st.rules : []
    };
  }

  if (op === 'clear') {
    intercepts.delete(tabId);
    const applied = await applyFetch(tabId);
    return { tabId, enabled: applied.enabled, patterns: applied.patterns, rules: [] };
  }

  let st = intercepts.get(tabId);
  if (!st) {
    st = { rules: [] };
    intercepts.set(tabId, st);
  }

  if (op === 'set') {
    const arr = Array.isArray(m.rules) ? m.rules : m.rule ? [m.rule] : [];
    st.rules = arr.map(normalizeRule);
  } else if (op === 'add') {
    const arr = Array.isArray(m.rules) ? m.rules : m.rule ? [m.rule] : [];
    st.rules.push(...arr.map(normalizeRule));
  } else if (op === 'remove') {
    const ids = new Set(
      (Array.isArray(m.ids) ? m.ids : m.id != null ? [m.id] : []).map(String)
    );
    st.rules = st.rules.filter((r) => !ids.has(String(r.id)));
  } else {
    throw new Error('unknown intercept op: ' + op);
  }

  const applied = await applyFetch(tabId);
  if (!st.rules.length) intercepts.delete(tabId);
  return { tabId, enabled: applied.enabled, patterns: applied.patterns, rules: st.rules };
}

async function handleDialog(m: any): Promise<any> {
  const tabId = Number(m.tabId);
  if (!Number.isFinite(tabId)) throw new Error('dialog requires tabId');

  const op = String(m.op || 'list').toLowerCase();

  if (op === 'list') {
    return { tabId, auto: autoDialogs.get(tabId) || null };
  }

  if (op === 'clear') {
    autoDialogs.delete(tabId);
    return { tabId, auto: null };
  }

  if (op === 'set') {
    const rule: AutoDialog = {
      accept: !!m.accept,
      promptText: m.promptText != null ? String(m.promptText) : ''
    };
    autoDialogs.set(tabId, rule);
    await ensureAttached(tabId);
    await sendCmd(tabId, 'Page.enable');
    return { tabId, auto: rule };
  }

  if (op === 'accept' || op === 'dismiss' || op === 'handle') {
    const accept = op === 'accept' || (op === 'handle' && m.accept !== false);
    await ensureAttached(tabId);
    try {
      await sendCmd(tabId, 'Page.enable');
    } catch {
      /* 已 enable 或页面不支持 */
    }
    await sendCmd(tabId, 'Page.handleJavaScriptDialog', {
      accept,
      promptText: m.promptText != null ? String(m.promptText) : undefined
    });
    return { tabId, accepted: accept };
  }

  throw new Error('unknown dialog op: ' + op);
}

// ---- 基础 CDP 封装 --------------------------------------------------------
async function ensureAttached(tabId: number): Promise<void> {
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    const s = String((e && (e as Error).message) || e);
    if (!/Already attached/i.test(s)) throw e;
  }
}

async function evalInTab(tabId: number, expression: string, awaitPromise: boolean): Promise<any> {
  await ensureAttached(tabId);

  const r: any = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
    expression,
    awaitPromise: !!awaitPromise,
    returnByValue: true,
    userGesture: true
  });

  if (r && r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error(
      d.exception ? d.exception.description || d.exception.value : d.text || 'eval exception'
    );
  }

  return r && r.result ? r.result.value : null;
}

async function getEnv(): Promise<any> {
  const [tabs, windows] = await Promise.all([
    chrome.tabs.query({}),
    chrome.windows.getAll({ populate: false })
  ]);

  const activeTab = tabs.find((t) => t.active) || null;

  return {
    clientId: state.clientId,
    name: state.name,
    info: state.info || (await collectInfo()),
    bridge: {
      url: WS_URL,
      connected: state.connected,
      connectedAt: state.connectedAt,
      commands: state.commands
    },
    windows: windows.map((w) => ({
      id: w.id,
      focused: !!w.focused,
      type: w.type,
      state: w.state,
      left: w.left,
      top: w.top,
      width: w.width,
      height: w.height
    })),
    activeTab: activeTab ? summarizeTab(activeTab) : null,
    tabCount: tabs.length,
    tabs: tabs.map(summarizeTab)
  };
}

async function handle(m: any): Promise<any> {
  switch (m.cmd) {
    case 'ping':
      return 'pong';

    case 'status':
      return {
        ...state,
        interceptRules: [...intercepts.values()].reduce((n, s) => n + s.rules.length, 0),
        autoDialogTabs: autoDialogs.size,
        badgeText: await chrome.action.getBadgeText({})
      };

    case 'info':
      return await collectInfo();

    case 'env':
      return await getEnv();

    case 'tabs':
      return await chrome.tabs.query(m.query || {});

    case 'attach':
      await ensureAttached(m.tabId);
      return true;

    case 'detach': {
      intercepts.delete(m.tabId);
      autoDialogs.delete(m.tabId);
      try {
        await sendCmd(m.tabId, 'Fetch.disable');
      } catch {
        /* 忽略 */
      }
      try {
        await chrome.debugger.detach({ tabId: m.tabId });
      } catch {
        /* 忽略 */
      }
      return true;
    }

    case 'cdp':
      await ensureAttached(m.tabId);
      return await chrome.debugger.sendCommand({ tabId: m.tabId }, m.method, m.params || {});

    case 'eval':
      return await evalInTab(m.tabId, m.expression, m.awaitPromise !== false);

    case 'reload':
      await chrome.tabs.reload(m.tabId, m.bypassCache ? { bypassCache: true } : {});
      return true;

    case 'navigate':
      return await evalInTab(m.tabId, `location.href=${JSON.stringify(m.url)}`, false);

    case 'activate':
      await chrome.tabs.update(m.tabId, { active: true });
      if (m.windowId != null) await chrome.windows.update(m.windowId, { focused: true });
      return true;

    case 'intercept':
      return await handleIntercept(m);

    case 'dialog':
      return await handleDialog(m);

    default:
      throw new Error('unknown cmd: ' + m.cmd);
  }
}

chrome.runtime.onMessage.addListener((msg: any, _sender, sendResponse) => {
  if (msg && msg.type === 'status') {
    sendResponse({ ...state });
    return true;
  }

  if (msg && msg.type === 'reconnect') {
    try {
      if (ws) ws.close();
    } catch {
      /* ignore */
    }
    ws = null;
    connect();
    sendResponse({ ok: true });
    return true;
  }
  return false;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  intercepts.delete(tabId);
  autoDialogs.delete(tabId);
});

connect();
renderBadge();

chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(() => {
  connect();
  renderBadge();
});

chrome.alarms.create('oc-bridge-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'oc-bridge-keepalive') connect();
});
