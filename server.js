/**
 * chrome-cdp-bridge · 本地桥接服务
 * ---------------------------------------------------------------------------
 * 作用：
 *   在「外部控制方（Agent / 脚本）」和「Chrome 扩展」之间做中转。
 *
 *   Agent  --HTTP-->  本服务  --WebSocket-->  Chrome 扩展  --chrome.debugger-->  标签页
 *
 * 为什么需要它：
 *   新版 Chrome（136+）默认禁止在默认用户配置上开启 --remote-debugging-port，
 *   扩展也没有任何 API 能监听 TCP 端口。因此改用 chrome.debugger 扩展作为
 *   “内应”，再由本服务把 HTTP 请求翻译成 WebSocket 消息发给扩展。
 *
 * 安全：
 *   仅监听 127.0.0.1（本机），不对外网开放。
 *   可选设置环境变量 BRIDGE_TOKEN，设置后所有 /cmd 请求必须带 X-Bridge-Token 头。
 * ---------------------------------------------------------------------------
 */

const http = require('http');
const { WebSocketServer } = require('ws');

// ---- 基础配置 -------------------------------------------------------------
const PORT = 8765;            // HTTP / WebSocket 共用端口
const HOST = '127.0.0.1';     // 只绑定本机回环地址
const TOKEN = process.env.BRIDGE_TOKEN || ''; // 可选访问令牌，空字符串表示不校验

// ---- 运行时状态 -----------------------------------------------------------
let extSocket = null;         // 当前已连接的扩展 WebSocket（同一时间只保留一个）
let seq = 0;                  // 自增请求 ID，用于把「响应」和「请求」配对
const pending = new Map();    // id -> { resolve, reject }，等待扩展回包的请求

/**
 * 统一的 JSON 响应工具。
 * @param {http.ServerResponse} res
 * @param {number} code HTTP 状态码
 * @param {object} obj  要序列化的对象
 */
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

// ---- HTTP 控制接口 --------------------------------------------------------
const server = http.createServer((req, res) => {
  // 允许浏览器页面（扩展/本地页面）跨域调用
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Bridge-Token');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');

  // 预检请求直接放行
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  // 解析请求路径（只关心 pathname）
  const url = new URL(req.url, `http://${HOST}:${PORT}`);

  // GET /health —— 健康检查：服务是否在跑、扩展是否已连上
  if (url.pathname === '/health') {
    return json(res, 200, {
      ok: true,
      extensionConnected: !!(extSocket && extSocket.readyState === 1) // 1 = OPEN
    });
  }

  // 若配置了令牌，则 /cmd 必须携带正确的 X-Bridge-Token
  if (TOKEN && req.headers['x-bridge-token'] !== TOKEN) {
    return json(res, 401, { ok: false, error: 'bad token' });
  }

  // POST /cmd —— 核心接口：把一条命令转发给扩展执行
  if (url.pathname === '/cmd' && req.method === 'POST') {
    let body = '';
    // 收集请求体，超过 10MB 直接断开，防止内存被打爆
    req.on('data', (c) => { body += c; if (body.length > 1e7) req.destroy(); });
    req.on('end', async () => {
      let msg;
      try { msg = JSON.parse(body || '{}'); }
      catch { return json(res, 400, { ok: false, error: 'bad json' }); }

      try {
        // 转发给扩展并等待结果（20 秒超时）
        const result = await sendToExtension(msg);
        json(res, 200, { ok: true, result });
      } catch (e) {
        json(res, 500, { ok: false, error: String((e && e.message) || e) });
      }
    });
    return;
  }

  // 其他路径一律 404
  json(res, 404, { ok: false, error: 'not found' });
});

// ---- WebSocket 通道（扩展主动连进来）--------------------------------------
// 扩展连接 ws://127.0.0.1:8765/ws
const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws) => {
  extSocket = ws;
  console.log('[bridge] extension connected');

  // 扩展回包：{ id, ok, result | error }
  ws.on('message', (data) => {
    let m;
    try { m = JSON.parse(data.toString()); } catch { return; }

    // 根据 id 找到等待中的 Promise，并结算它
    if (m && m.id != null && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id);
      pending.delete(m.id);
      if (m.ok) resolve(m.result);
      else reject(new Error(m.error || 'extension error'));
    }
  });

  // 扩展断开时清空引用，后续请求会得到“未连接”错误
  ws.on('close', () => {
    if (extSocket === ws) {
      extSocket = null;
      console.log('[bridge] extension disconnected');
    }
  });

  // 忽略底层 socket 错误，避免进程因未捕获异常退出
  ws.on('error', () => {});
});

/**
 * 把一条命令发给扩展，并等待它的响应。
 * @param {object} msg 形如 { cmd, tabId?, ... }
 * @returns {Promise<any>} 扩展返回的 result
 */
function sendToExtension(msg) {
  return new Promise((resolve, reject) => {
    // 扩展没连上时直接失败，提示用户去加载扩展
    if (!extSocket || extSocket.readyState !== 1) {
      return reject(new Error('extension not connected (load it in chrome://extensions)'));
    }

    const id = ++seq;
    pending.set(id, { resolve, reject });
    extSocket.send(JSON.stringify({ id, ...msg }));

    // 超时保护：20 秒没回包就 reject，并清理 pending
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error('timeout after 20s'));
      }
    }, 20000);
  });
}

// ---- 启动 -----------------------------------------------------------------
server.listen(PORT, HOST, () => {
  console.log(`[bridge] listening on http://${HOST}:${PORT}`);
  console.log('[bridge] waiting for extension to connect at ws://' + HOST + ':' + PORT + '/ws');
});
