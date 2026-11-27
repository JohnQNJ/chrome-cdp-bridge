/**
 * OC CDP Bridge · 扩展后台 Service Worker
 * ---------------------------------------------------------------------------
 * 职责：
 *   1. 主动连接本地桥接服务（ws://127.0.0.1:8765/ws）。
 *   2. 收到命令后，通过 chrome.debugger 在目标标签页执行 CDP 命令。
 *   3. 把连接状态显示在工具栏图标上（绿点=已连接，灰点=未连接）。
 *   4. 响应弹窗（popup）的状态查询与重连请求。
 *
 * 注意：MV3 的 Service Worker 会被 Chrome 挂起，因此用 alarms 定期唤醒重连。
 * ---------------------------------------------------------------------------
 */

// 本地桥接服务地址（与服务端 server.js 保持一致）
const WS_URL = 'ws://127.0.0.1:8765/ws';

let ws = null;          // 当前 WebSocket 实例
let retryTimer = null;  // 重连定时器，避免重复排队

// 供弹窗展示的运行时状态
const state = {
  connected: false,     // 是否已连上桥接服务
  bridgeUrl: WS_URL,    // 桥接地址
  connectedAt: null,    // 本次连接建立时间（毫秒时间戳）
  lastCmd: null,        // 最近一条命令名
  lastAt: null,         // 最近一条命令执行时间
  commands: 0,          // 已处理命令总数
  lastError: null       // 最近一次错误信息
};

/**
 * 根据连接状态刷新工具栏角标。
 * 用「空格文本 + 背景色」实现一个纯色小圆点：
 *   已连接 -> 绿色；未连接 -> 灰色。
 */
function renderBadge() {
  if (state.connected) {
    chrome.action.setBadgeBackgroundColor({ color: '#22c55e' }); // 绿色
    chrome.action.setBadgeText({ text: ' ' });                   // 空格 = 只显示色块
    chrome.action.setTitle({ title: 'OC CDP Bridge · 已连接' });
  } else {
    chrome.action.setBadgeBackgroundColor({ color: '#9ca3af' }); // 灰色
    chrome.action.setBadgeText({ text: ' ' });
    chrome.action.setTitle({ title: 'OC CDP Bridge · 未连接（点击查看）' });
  }
}

/**
 * 安排一次延迟重连（1.5 秒后）。
 * 若已有待执行的重连则跳过，避免堆积多个定时器。
 */
function scheduleReconnect() {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    connect();
  }, 1500);
}

/**
 * 建立到桥接服务的 WebSocket 连接，并注册各类事件回调。
 * 若已处于连接中/已连接状态则直接返回。
 */
function connect() {
  if (ws && (ws.readyState === 0 || ws.readyState === 1)) return; // 0=CONNECTING, 1=OPEN

  try {
    ws = new WebSocket(WS_URL);
  } catch {
    scheduleReconnect();
    return;
  }

  // 连接成功：更新状态 + 绿点
  ws.onopen = () => {
    state.connected = true;
    state.connectedAt = Date.now();
    state.lastError = null;
    renderBadge();
    console.log('[oc-bridge] connected');
  };

  // 连接关闭：清空引用 + 灰点 + 自动重连
  ws.onclose = () => {
    ws = null;
    state.connected = false;
    renderBadge();
    scheduleReconnect();
  };

  // 底层错误：主动关闭，交给 onclose 统一处理重连
  ws.onerror = () => { try { ws.close(); } catch {} };

  // 收到命令：执行并回包
  ws.onmessage = async (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }

    let reply;
    try {
      const result = await handle(m);
      reply = { id: m.id, ok: true, result };
    } catch (e) {
      const err = String((e && e.message) || e);
      state.lastError = err;
      reply = { id: m.id, ok: false, error: err };
    }

    // 更新统计信息（供弹窗显示）
    state.commands += 1;
    state.lastCmd = m.cmd;
    state.lastAt = Date.now();

    // 回包给桥接服务
    try {
      if (ws && ws.readyState === 1) ws.send(JSON.stringify(reply));
    } catch {}
  };
}

/**
 * 确保调试器已附着到指定标签页。
 * 如果之前已经附着，chrome.debugger.attach 会抛 “Already attached”，此处忽略。
 * @param {number} tabId
 */
async function ensureAttached(tabId) {
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    const s = String((e && e.message) || e);
    if (!/Already attached/i.test(s)) throw e;
  }
}

/**
 * 在标签页中执行一段 JS，并返回结果。
 * 内部使用 CDP 的 Runtime.evaluate。
 * @param {number} tabId
 * @param {string} expression  要执行的 JS 源码
 * @param {boolean} awaitPromise 是否等待 Promise 完成（默认 true）
 */
async function evalInTab(tabId, expression, awaitPromise) {
  await ensureAttached(tabId);

  const r = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
    expression,
    awaitPromise: !!awaitPromise,
    returnByValue: true,  // 结果按值返回，便于 JSON 序列化
    userGesture: true     // 视为用户手势，部分交互需要
  });

  // 页面内抛异常时，CDP 不会 reject，而是返回 exceptionDetails
  if (r && r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error(d.exception ? (d.exception.description || d.exception.value) : (d.text || 'eval exception'));
  }

  return r && r.result ? r.result.value : null;
}

/**
 * 命令分发器：根据 m.cmd 执行对应操作。
 * 支持的命令见 README 的「命令参考」。
 * @param {object} m 形如 { cmd, tabId?, ... }
 */
async function handle(m) {
  switch (m.cmd) {
    // 心跳
    case 'ping':
      return 'pong';

    // 查询当前状态（含角标文本）
    case 'status':
      return { ...state, badgeText: await chrome.action.getBadgeText({}) };

    // 列出标签页，query 语法同 chrome.tabs.query
    case 'tabs':
      return await chrome.tabs.query(m.query || {});

    // 手动附着调试器
    case 'attach':
      await ensureAttached(m.tabId);
      return true;

    // 手动断开调试器
    case 'detach':
      try { await chrome.debugger.detach({ tabId: m.tabId }); } catch {}
      return true;

    // 执行任意 CDP 命令
    case 'cdp':
      await ensureAttached(m.tabId);
      return await chrome.debugger.sendCommand({ tabId: m.tabId }, m.method, m.params || {});

    // 在页面中执行 JS
    case 'eval':
      return await evalInTab(m.tabId, m.expression, m.awaitPromise !== false);

    // 导航到指定 URL
    case 'navigate':
      return await evalInTab(m.tabId, `location.href=${JSON.stringify(m.url)}`, false);

    // 激活标签页（可选同时聚焦所在窗口）
    case 'activate':
      await chrome.tabs.update(m.tabId, { active: true });
      if (m.windowId != null) await chrome.windows.update(m.windowId, { focused: true });
      return true;

    default:
      throw new Error('unknown cmd: ' + m.cmd);
  }
}

// ---- 弹窗 <-> 后台 通信 ---------------------------------------------------
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  // 弹窗查询状态
  if (msg && msg.type === 'status') {
    sendResponse({ ...state });
    return true; // 保持消息通道开启（同步返回也建议置 true）
  }

  // 弹窗点击“重新连接”
  if (msg && msg.type === 'reconnect') {
    try { if (ws) ws.close(); } catch {}
    ws = null;
    connect();
    sendResponse({ ok: true });
    return true;
  }
});

// ---- 启动与生命周期 -------------------------------------------------------
connect();       // Service Worker 每次唤醒都尝试连接
renderBadge();   // 立即渲染一次初始角标

// 浏览器启动时重连
chrome.runtime.onStartup.addListener(connect);

// 扩展安装/更新时重连并刷新角标
chrome.runtime.onInstalled.addListener(() => {
  connect();
  renderBadge();
});

// 每 30 秒唤醒一次，防止 Service Worker 休眠后与桥接服务失联
chrome.alarms.create('oc-bridge-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'oc-bridge-keepalive') connect();
});
