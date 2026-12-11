/**
 * OC CDP Bridge · 扩展后台 Service Worker
 * ---------------------------------------------------------------------------
 * 职责：
 *   1. 主动连接本地桥接服务（ws://127.0.0.1:8765/ws）。
 *   2. 连接后上报「我是哪个浏览器」（clientId + 浏览器环境）。
 *   3. 收到命令后，通过 chrome.debugger 在目标标签页执行 CDP 命令。
 *   4. 把连接状态显示在工具栏图标上（绿点=已连接，灰点=未连接）。
 *   5. 响应弹窗（popup）的状态查询与重连请求。
 *
 * 注意：MV3 的 Service Worker 会被 Chrome 挂起，因此用 alarms 定期唤醒重连。
 * ---------------------------------------------------------------------------
 */

const WS_URL = 'ws://127.0.0.1:8765/ws';
const CLIENT_ID_KEY = 'ocBridgeClientId';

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
    try { sock.close(); } catch { /* ignore */ }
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
      return { ...state, badgeText: await chrome.action.getBadgeText({}) };

    case 'info':
      return await collectInfo();

    case 'env':
      return await getEnv();

    case 'tabs':
      return await chrome.tabs.query(m.query || {});

    case 'attach':
      await ensureAttached(m.tabId);
      return true;

    case 'detach':
      try { await chrome.debugger.detach({ tabId: m.tabId }); } catch { /* ignore */ }
      return true;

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
    try { if (ws) ws.close(); } catch { /* ignore */ }
    ws = null;
    connect();
    sendResponse({ ok: true });
    return true;
  }
  return false;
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
