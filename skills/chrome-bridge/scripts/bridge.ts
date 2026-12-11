/**
 * chrome-bridge CLI
 * ---------------------------------------------------------------------------
 * 给 Agent 用的命令行入口：
 *   ensure / status / env / tabs / cdp / eval / navigate / reload / screenshot / send
 *
 * 只依赖 Node 内置模块（Node 18+ 自带 fetch）。
 * 服务端 server.js 与本文件位于同一目录（构建产物 output/skills/chrome-bridge/scripts）。
 * ---------------------------------------------------------------------------
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { spawn, execSync } from 'node:child_process';

const PORT = Number(process.env.BRIDGE_PORT || 8765);
const HOST = '127.0.0.1';
const BASE = `http://${HOST}:${PORT}`;
const TOKEN = process.env.BRIDGE_TOKEN || '';
const DEFAULT_TIMEOUT = 25000;

// ---- 类型 -----------------------------------------------------------------

interface Opts {
  _: string[];
  [key: string]: any;
}

interface HealthBrowser {
  clientId?: string | null;
  name?: string | null;
  browser?: string | null;
  browserVersion?: string | null;
  os?: string | null;
  arch?: string | null;
  connectedForMs?: number;
  commands?: number;
  registered?: boolean;
  [key: string]: any;
}

interface Health {
  ok: boolean;
  count?: number;
  browsers?: HealthBrowser[];
  server?: Record<string, any>;
  [key: string]: any;
}

interface ServerInfo {
  running: boolean;
  started: boolean;
  health?: Health;
  dir: string;
  pid?: number;
  outdated?: boolean;
}

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function truncate(s: unknown, n: number): string {
  const text = String(s == null ? '' : s);
  return text.length > n ? text.slice(0, n - 1) + '…' : text;
}

function parseJsonLoose(raw: unknown): any {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return {};

  try {
    return JSON.parse(text);
  } catch {
    /* 继续尝试宽松解析 */
  }

  const fixed = text
    .replace(/([{,]\s*)([A-Za-z_$][\w$.-]*)\s*:/g, '$1"$2":')
    .replace(/:\s*([A-Za-z_$][\w$./-]*)(?=\s*[,}])/g, (_m, v: string) => {
      if (/^(true|false|null|undefined)$/.test(v)) return ': ' + v;
      if (/^-?\d+(\.\d+)?$/.test(v)) return ': ' + v;
      return ': "' + v + '"';
    })
    .replace(/'([^'\\]*)'/g, '"$1"');

  try {
    return JSON.parse(fixed);
  } catch (e) {
    throw new Error(`JSON 解析失败：${(e as Error).message}\n输入：${text}`);
  }
}

function readFileArg(f: unknown, label: string): string {
  if (f === '-') return fs.readFileSync(0, 'utf8');
  if (f === true || f == null || f === '') {
    throw new Error(`缺少 ${label} 的文件路径（用 - 表示从 stdin 读取）`);
  }
  return fs.readFileSync(String(f), 'utf8');
}

function loadJson(opts: Opts, inlineKey: string, fileKey: string): any {
  if (opts[fileKey]) {
    return parseJsonLoose(readFileArg(opts[fileKey], `--${fileKey}`));
  }
  if (opts[inlineKey] == null || opts[inlineKey] === true) return undefined;
  let raw = opts[inlineKey] === '-' ? fs.readFileSync(0, 'utf8') : String(opts[inlineKey]);
  if (raw.startsWith('@')) raw = fs.readFileSync(raw.slice(1), 'utf8');
  return parseJsonLoose(raw);
}

function fmtDuration(ms: number | null | undefined): string {
  if (!ms || ms < 0) return '-';
  const s = Math.floor(ms / 1000);
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm ' + (s % 60) + 's';
  const h = Math.floor(m / 60);
  return h + 'h ' + (m % 60) + 'm';
}

function fmtBytes(n: number | null | undefined): string {
  if (n == null) return '-';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / (1024 * 1024)).toFixed(1) + ' MB';
}

/**
 * 智能体的工作输出目录：默认是当前工作目录下的 chrome-bridge-artifacts。
 * 可用 CHROME_BRIDGE_OUT_DIR 覆盖，或用 --out 指定单个文件。
 */
function outputDir(): string {
  const dir =
    process.env.CHROME_BRIDGE_OUT_DIR ||
    path.join(process.cwd(), 'chrome-bridge-artifacts');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function artifactPath(opts: Opts, defaultName: string): string {
  const p =
    opts.out && opts.out !== true
      ? path.resolve(String(opts.out))
      : path.join(outputDir(), defaultName);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  return p;
}

interface DevicePreset {
  name: string;
  width: number;
  height: number;
  dpr: number;
  mobile: boolean;
  touch: boolean;
  ua: string;
}

const DEVICE_PRESETS: Record<string, DevicePreset> = {
  'iphone-15': {
    name: 'iPhone 15',
    width: 393,
    height: 852,
    dpr: 3,
    mobile: true,
    touch: true,
    ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
  },
  'iphone-se': {
    name: 'iPhone SE',
    width: 375,
    height: 667,
    dpr: 2,
    mobile: true,
    touch: true,
    ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
  },
  'pixel-7': {
    name: 'Pixel 7',
    width: 412,
    height: 915,
    dpr: 2.625,
    mobile: true,
    touch: true,
    ua: 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36'
  },
  'galaxy-s23': {
    name: 'Galaxy S23',
    width: 360,
    height: 780,
    dpr: 3,
    mobile: true,
    touch: true,
    ua: 'Mozilla/5.0 (Linux; Android 13; SM-S911B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36'
  },
  'ipad-mini': {
    name: 'iPad mini',
    width: 744,
    height: 1133,
    dpr: 2,
    mobile: true,
    touch: true,
    ua: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
  },
  'desktop-1280': {
    name: 'Desktop 1280x720',
    width: 1280,
    height: 720,
    dpr: 1,
    mobile: false,
    touch: false,
    ua: ''
  },
  'desktop-1920': {
    name: 'Desktop 1920x1080',
    width: 1920,
    height: 1080,
    dpr: 1,
    mobile: false,
    touch: false,
    ua: ''
  },
  'macbook-1440': {
    name: 'MacBook 1440x900 @2x',
    width: 1440,
    height: 900,
    dpr: 2,
    mobile: false,
    touch: false,
    ua: ''
  }
};

const TRACE_PRESETS: Record<string, string[]> = {
  minimal: ['devtools.timeline', 'toplevel'],
  default: ['devtools.timeline', 'toplevel', 'v8', 'blink', 'cc', 'gpu'],
  full: [
    'devtools.timeline',
    'toplevel',
    'v8',
    'blink',
    'cc',
    'gpu',
    'netlog',
    'latencyInfo',
    'blink.user_timing',
    'disabled-by-default-v8.cpu_profiler',
    'disabled-by-default-devtools.timeline',
    'disabled-by-default-devtools.timeline.frame'
  ],
  screenshots: [
    'devtools.timeline',
    'toplevel',
    'v8',
    'blink',
    'cc',
    'gpu',
    'disabled-by-default-devtools.screenshot'
  ]
};

function findDevicePreset(raw: string): DevicePreset | null {
  const key = String(raw || '').trim().toLowerCase().replace(/\s+/g, '-');
  if (DEVICE_PRESETS[key]) return DEVICE_PRESETS[key];
  for (const [k, v] of Object.entries(DEVICE_PRESETS)) {
    if (v.name.toLowerCase() === String(raw).toLowerCase()) return v;
    if (k === key) return v;
  }
  return null;
}

/**
 * 日志目录：写到用户可写位置，避免往 skill 安装目录里写文件。
 */
function logDir(): string {
  const base =
    process.env.LOCALAPPDATA ||
    process.env.XDG_STATE_HOME ||
    path.join(os.homedir(), '.local', 'state');
  const dir = path.join(base, 'chrome-bridge');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * 判断某个目录是否是可运行的桥接目录（含编译后的 server.js）。
 */
function isBridgeDir(p: string): boolean {
  return fs.existsSync(path.join(p, 'server.js'));
}

/**
 * 定位服务端目录。
 * 构建产物里 bridge.js 与 server.js 同目录，因此优先 __dirname。
 */
function findBridgeDir(): string | null {
  const envDir = process.env.CHROME_BRIDGE_DIR;
  if (envDir) {
    const p = path.resolve(envDir);
    if (isBridgeDir(p)) return p;
  }

  if (isBridgeDir(__dirname)) return __dirname;

  let dir = __dirname;
  for (let i = 0; i < 6; i++) {
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;

    if (isBridgeDir(dir)) return dir;

    const nested = path.join(dir, 'skills', 'chrome-bridge', 'scripts');
    if (isBridgeDir(nested)) return nested;
  }
  return null;
}

/**
 * 定位浏览器扩展目录，用于「未检测到浏览器」时的指引。
 * 依次尝试：环境变量 → 产物布局(output/extension) → 源码目录(chrome-bridge-extension)。
 */
function resolveExtensionDir(): string | null {
  const env = process.env.CHROME_BRIDGE_EXTENSION_DIR;
  if (env && fs.existsSync(path.join(env, 'manifest.json'))) return path.resolve(env);

  const candidates = [
    path.join(__dirname, '..', '..', '..', 'extension'),
    path.join(__dirname, '..', '..', '..', 'chrome-bridge-extension'),
    path.join(__dirname, '..', '..', '..', '..', 'chrome-bridge-extension')
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'manifest.json'))) return path.resolve(c);
  }
  return null;
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

async function request(
  method: string,
  pathname: string,
  body?: unknown,
  timeoutMs = 5000
): Promise<{ status: number; data: any }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (TOKEN) headers['X-Bridge-Token'] = TOKEN;

    const res = await fetch(BASE + pathname, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal
    });
    const text = await res.text();
    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
    return { status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

async function health(timeoutMs = 1500): Promise<Health | null> {
  try {
    const r = await request('GET', '/health', undefined, timeoutMs);
    return r.data && r.data.ok ? (r.data as Health) : null;
  } catch {
    return null;
  }
}

async function cmd(body: any, timeoutMs = DEFAULT_TIMEOUT): Promise<any> {
  const r = await request('POST', '/cmd', body, timeoutMs + 3000);
  if (!r.data || r.data.ok !== true) {
    const d = r.data || {};
    const err: any = new Error(d.error || d.code || `HTTP ${r.status}`);
    err.status = r.status;
    err.data = d;
    throw err;
  }
  return r.data;
}

async function get(pathname: string, timeoutMs = 10000): Promise<any> {
  const r = await request('GET', pathname, undefined, timeoutMs);
  if (!r.data || r.data.ok !== true) {
    const d = r.data || {};
    const err: any = new Error(d.error || d.code || `HTTP ${r.status}`);
    err.status = r.status;
    err.data = d;
    throw err;
  }
  return r.data;
}

async function post(pathname: string, body: any, timeoutMs = 30000): Promise<any> {
  const r = await request('POST', pathname, body, timeoutMs);
  if (!r.data || r.data.ok !== true) {
    const d = r.data || {};
    const err: any = new Error(d.error || d.code || `HTTP ${r.status}`);
    err.status = r.status;
    err.data = d;
    throw err;
  }
  return r.data;
}

async function sendCdp(
  tabId: number,
  method: string,
  params: any = {},
  browser?: unknown
): Promise<any> {
  return cmd({ cmd: 'cdp', tabId, method, params, browser });
}

function qs(params: Record<string, any>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v == null || v === '' || v === false) continue;
    u.set(k, String(v));
  }
  const s = u.toString();
  return s ? '?' + s : '';
}

// ---------------------------------------------------------------------------
// 启动 / 重启桥接服务
// ---------------------------------------------------------------------------

function findPidOnPort(port: number): number | null {
  try {
    if (process.platform === 'win32') {
      const out = execSync('netstat -ano -p tcp', { encoding: 'utf8' });
      const line = out
        .split(/\r?\n/)
        .find((l) => l.includes(`:${port}`) && /LISTENING/i.test(l));
      if (line) return Number(line.trim().split(/\s+/).pop());
    } else {
      const out = execSync(`lsof -ti tcp:${port}`, { encoding: 'utf8' }).trim();
      if (out) return Number(out.split(/\s+/)[0]);
    }
  } catch {
    /* 忽略 */
  }
  return null;
}

async function stopPid(pid: number | null): Promise<boolean> {
  if (!pid) return false;
  try {
    process.kill(pid);
  } catch {
    /* 忽略 */
  }
  for (let i = 0; i < 12; i++) {
    await sleep(250);
    if (!(await health(500))) return true;
  }
  try {
    if (process.platform === 'win32') execSync(`taskkill /PID ${pid} /F`);
    else process.kill(pid, 'SIGKILL');
  } catch {
    /* 忽略 */
  }
  await sleep(500);
  return !(await health(500));
}

async function startServer(dir: string): Promise<ServerInfo> {
  const logs = logDir();
  const outFd = fs.openSync(path.join(logs, 'server.log'), 'a');
  const errFd = fs.openSync(path.join(logs, 'server.err.log'), 'a');

  const child = spawn(process.execPath, ['server.js'], {
    cwd: dir,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', outFd, errFd],
    env: { ...process.env, BRIDGE_PORT: String(PORT) }
  });
  child.unref();

  for (let i = 0; i < 40; i++) {
    await sleep(250);
    const h = await health(800);
    if (h) return { running: true, started: true, health: h, pid: child.pid, dir };
  }

  throw new Error(`桥接服务启动失败，请查看 ${path.join(logs, 'server.err.log')}`);
}

async function ensureServer(opts: Opts): Promise<ServerInfo> {
  const dir = findBridgeDir();
  if (!dir) {
    throw new Error(
      '找不到 chrome-bridge 服务端（server.js）。请先运行 npm run build，或设置 CHROME_BRIDGE_DIR。'
    );
  }

  // 默认不自动启动：让调用方（Agent）自己前台启动 node server.js，
  // 这样 Agent 框架能感知到这个长期运行的进程。
  const autostart = !!(opts.autostart || opts.background);
  let h = await health();

  // 旧版服务只返回 extensionConnected，没有 browsers 数组。
  if (h && !Array.isArray(h.browsers)) {
    if (!autostart) {
      return { running: true, started: false, outdated: true, health: h, dir };
    }
    const pid = findPidOnPort(PORT);
    if (pid) {
      console.error(`[chrome-bridge] 检测到旧版桥接服务 (PID ${pid})，正在重启 ...`);
      await stopPid(pid);
    }
    h = null;
  }

  if (h) return { running: true, started: false, health: h, dir };
  if (autostart) return await startServer(dir);

  // 未运行且未要求自启：交回调用方处理
  return { running: false, started: false, dir };
}

// ---------------------------------------------------------------------------
// 输出格式化
// ---------------------------------------------------------------------------

function formatBrowserList(browsers: HealthBrowser[]): string {
  return browsers
    .map((b, i) => {
      const bits = [
        `${i + 1}. ${b.name || b.clientId || '未注册浏览器'}`,
        `clientId=${b.clientId || '?'}`,
        b.browser ? `${b.browser} ${b.browserVersion || ''}`.trim() : '',
        b.os ? `${b.os}/${b.arch || '?'}` : '',
        `connected ${fmtDuration(b.connectedForMs)}`
      ].filter(Boolean);
      return '  ' + bits.join('  ');
    })
    .join('\n');
}

function formatEnv(entry: any, opts: any = {}): string {
  const maxTabs = opts.full ? 200 : 20;
  const b = entry.browser || {};
  const env = entry.env || {};
  const info = env.info || b;

  const lines: string[] = [];
  lines.push(`### ${b.name || info.name || b.clientId || '未注册浏览器'}`);
  lines.push(`- clientId: \`${b.clientId}\``);
  lines.push(`- browser: ${info.browser || '?'} ${info.browserVersion || ''}`.trim());
  lines.push(`- platform: ${info.platform || info.os || '?'} (${info.arch || '?'})`);
  lines.push(`- language: ${info.language || '?'}   timezone: ${info.timezone || '?'}`);
  lines.push(`- extension: ${info.extensionVersion || '?'}`);
  if (env.windows) lines.push(`- windows: ${env.windows.length}`);
  if (env.tabCount != null) lines.push(`- tabs: ${env.tabCount}`);
  if (env.legacy) {
    lines.push('- legacy extension: 请在 chrome://extensions 重新加载扩展，以获取完整信息');
  }

  if (env.activeTab) {
    lines.push(
      `- active tab: [${env.activeTab.id}] ${truncate(env.activeTab.title || '(no title)', 70)}`
    );
    lines.push(`  ${truncate(env.activeTab.url || '', 160)}`);
  }

  if (entry.error) {
    lines.push(`- env error: ${entry.error}`);
  } else if (Array.isArray(env.tabs) && env.tabs.length) {
    lines.push('- open tabs:');
    for (const t of env.tabs.slice(0, maxTabs)) {
      lines.push(
        `  - [${t.id}]${t.active ? ' *' : '  '}${t.discarded ? ' [discarded]' : ''} ${truncate(t.title || '(no title)', 70)}`
      );
      lines.push(`        ${truncate(t.url || '', 150)}`);
    }
    if (env.tabs.length > maxTabs) {
      lines.push(`  - ... 还有 ${env.tabs.length - maxTabs} 个标签页（用 --full 查看）`);
    }
  }

  return lines.join('\n');
}

/**
 * 服务未运行时的提示：不再后台自启，而是给出一条可直接执行的启动命令，
 * 让调用方（Agent）在前台/后台进程中启动，框架即可感知该长期进程。
 */
function printNotRunning(dir: string): void {
  console.log(`[chrome-bridge] 桥接服务未运行：${BASE}`);
  console.log('');
  console.log('请在单独的终端 / 后台进程中启动它（便于 Agent 框架感知服务进程）：');
  console.log('');
  console.log(`  cd "${dir}"`);
  console.log('  node server.js');
  console.log('');
  console.log('启动后再执行一次 ensure 检测：');
  console.log(`  node "${__filename}" ensure`);
  console.log('');
  console.log('若仍希望 ensure 自己后台启动，加 --autostart');
}

function printNoBrowser(_serverInfo: ServerInfo, _dir: string): void {
  const extensionDir = resolveExtensionDir();

  console.log(`[chrome-bridge] 桥接服务运行中：${BASE}`);
  console.log('');
  console.log('未检测到已连接的浏览器。');
  console.log('');
  console.log('请在任意一个 Chromium 浏览器（Chrome / Edge / Brave / Opera / Vivaldi）中完成：');
  console.log('');
  console.log('  A. 首次使用：安装扩展');
  console.log('     1) 打开 chrome://extensions');
  console.log('     2) 打开右上角「开发者模式」');
  console.log('     3) 点击「加载已解压的扩展程序」，选择目录：');
  console.log(`        ${extensionDir || '（未找到 output/extension，可用 CHROME_BRIDGE_EXTENSION_DIR 指定）'}`);
  console.log('');
  console.log('  B. 扩展已经安装：打开浏览器');
  console.log('     - 启动浏览器后，扩展会自动连接');
  console.log('     - 或点击工具栏「OC CDP Bridge」图标，再点「重新连接」');
  console.log('');
  console.log('  C. 让脚本尝试打开扩展管理页');
  console.log(`     node "${__filename}" ensure --open`);
  console.log('');
  console.log(`健康检查：${BASE}/health`);
  console.log('连接成功后，重新运行 ensure 即可获取浏览器环境。');
}

function tryOpenExtensions(): void {
  const url = 'chrome://extensions/';
  try {
    if (process.platform === 'win32') {
      const candidates = [
        path.join(process.env.PROGRAMFILES || '', 'Google/Chrome/Application/chrome.exe'),
        path.join(process.env['PROGRAMFILES(X86)'] || '', 'Google/Chrome/Application/chrome.exe'),
        path.join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
        path.join(process.env.PROGRAMFILES || '', 'Microsoft/Edge/Application/msedge.exe'),
        path.join(process.env['PROGRAMFILES(X86)'] || '', 'Microsoft/Edge/Application/msedge.exe')
      ].filter((p) => p && fs.existsSync(p));

      const exe = candidates[0];
      if (exe) {
        spawn(exe, [url], { detached: true, stdio: 'ignore' }).unref();
        console.log(`[chrome-bridge] 已尝试打开：${exe} ${url}`);
        return;
      }
      spawn('cmd.exe', ['/c', 'start', '', 'chrome', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', ['-a', 'Google Chrome', url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('google-chrome', [url], { detached: true, stdio: 'ignore' }).unref();
    }
    console.log('[chrome-bridge] 已尝试打开 chrome://extensions/');
  } catch (e) {
    console.error('[chrome-bridge] 自动打开失败：' + String((e && (e as Error).message) || e));
  }
}

// ---------------------------------------------------------------------------
// 命令实现
// ---------------------------------------------------------------------------

async function waitForReady(h: Health, srv: ServerInfo): Promise<Health> {
  const deadline = Date.now() + (srv.started ? 7000 : 2500);
  let cur = h;

  while (Date.now() < deadline) {
    const list = Array.isArray(cur.browsers) ? cur.browsers : [];
    const pending = list.filter((b) => b.registered === false);

    if (list.length > 0 && pending.length === 0) return cur;

    await sleep(300);
    const nh = await health(1000);
    if (nh) cur = nh;
  }

  return cur;
}

async function cmdEnsure(opts: Opts): Promise<void> {
  const srv = await ensureServer(opts);

  // 默认不自启：立即返回，让 Agent 自己前台启动 node server.js
  if (!srv.running) {
    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            ok: false,
            code: 'SERVER_NOT_RUNNING',
            bridge: { url: BASE, running: false },
            start: {
              cwd: srv.dir,
              command: 'node server.js',
              then: `node "${__filename}" ensure`
            }
          },
          null,
          2
        )
      );
    } else {
      printNotRunning(srv.dir);
    }
    process.exitCode = 5;
    return;
  }

  if (srv.outdated) {
    console.error('[chrome-bridge] 正在运行的是旧版桥接服务，请先停止它再重新启动。');
    console.error('  可加 --autostart 让 ensure 自动重启为新版。');
    process.exitCode = 5;
    return;
  }

  const h = await waitForReady(srv.health as Health, srv);
  srv.health = h;
  let browsers: HealthBrowser[] = Array.isArray(h.browsers) ? h.browsers : [];

  if (opts.browser) {
    const picked = pickBrowser(browsers, String(opts.browser));
    if (!picked) {
      console.error(`[chrome-bridge] 找不到浏览器：${opts.browser}`);
      if (browsers.length) console.error(formatBrowserList(browsers));
      process.exitCode = 4;
      return;
    }
    browsers = [picked];
  }

  if (browsers.length === 0) {
    if (opts.open) tryOpenExtensions();
    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            ok: false,
            code: 'NO_BROWSER',
            bridge: { url: BASE, started: srv.started, health: h },
            browsers: []
          },
          null,
          2
        )
      );
    } else {
      printNoBrowser(srv, srv.dir);
    }
    process.exitCode = 2;
    return;
  }

  const results: any[] = [];
  for (const b of browsers) {
    try {
      const r = await cmd({ cmd: 'env', browser: b.clientId }, 20000);
      results.push({ browser: r.browser || b, env: r.result });
    } catch (e) {
      try {
        const t = await cmd({ cmd: 'tabs', browser: b.clientId }, 15000);
        const tabs = t.result || [];
        results.push({
          browser: t.browser || b,
          env: {
            info: b,
            tabs,
            tabCount: tabs.length,
            activeTab: tabs.find((x: any) => x.active) || null,
            legacy: true
          }
        });
      } catch (e2) {
        results.push({ browser: b, env: null, error: String((e2 && (e2 as Error).message) || e2) });
      }
    }
  }

  if (opts.json) {
    console.log(
      JSON.stringify(
        { ok: true, bridge: { url: BASE, started: srv.started, health: h }, browsers: results },
        null,
        2
      )
    );
    return;
  }

  const s = h.server || {};
  console.log(
    `[chrome-bridge] 桥接服务${srv.started ? '已启动' : '运行中'}：${BASE}` +
      (s.version ? ` (v${s.version})` : '')
  );
  console.log(`已连接浏览器：${results.length}`);
  console.log('');
  for (let i = 0; i < results.length; i++) {
    if (i > 0) console.log('');
    console.log(formatEnv(results[i], opts));
  }
  console.log('');
  console.log('提示：后续命令请用 --browser <clientId|名称|序号> 指定目标浏览器。');
}

async function cmdStatus(opts: Opts): Promise<void> {
  const h = await health(2000);
  if (!h) {
    console.error(`[chrome-bridge] 桥接服务未运行：${BASE}`);
    console.error(`运行 node "${__filename}" ensure 可自动启动。`);
    process.exitCode = 2;
    return;
  }

  const browsers: HealthBrowser[] = Array.isArray(h.browsers) ? h.browsers : [];

  if (opts.json) {
    console.log(JSON.stringify(h, null, 2));
    return;
  }

  const s = h.server || {};
  console.log(
    `[chrome-bridge] ${BASE} · v${s.version || '?'} · up ${fmtDuration(s.uptimeMs)}`
  );
  console.log(`已连接浏览器：${browsers.length}`);
  if (browsers.length) console.log(formatBrowserList(browsers));
}

function pickBrowser(browsers: HealthBrowser[], selector: string): HealthBrowser | null {
  const raw = String(selector).trim();

  if (/^\d+$/.test(raw)) {
    const idx = Number(raw);
    if (idx >= 1 && idx <= browsers.length) return browsers[idx - 1];
  }

  let hit = browsers.find((b) => b.clientId === raw);
  if (!hit) hit = browsers.find((b) => (b.name || '').toLowerCase() === raw.toLowerCase());
  if (hit) return hit;

  const lower = raw.toLowerCase();
  const fuzzy = browsers.filter(
    (b) =>
      (b.clientId || '').toLowerCase().includes(lower) ||
      (b.name || '').toLowerCase().includes(lower) ||
      (b.browser || '').toLowerCase().includes(lower)
  );
  return fuzzy.length === 1 ? fuzzy[0] : null;
}

function requireOpt(opts: Opts, key: string, usage: string): boolean {
  if (opts[key] == null || opts[key] === true || opts[key] === '') {
    console.error(`缺少参数 --${key}\n用法：${usage}`);
    process.exitCode = 3;
    return false;
  }
  return true;
}

async function cmdEnv(opts: Opts): Promise<void> {
  const body: any = { cmd: 'env' };
  if (opts.browser) body.browser = opts.browser;

  let r: any;
  try {
    r = await cmd(body, 20000);
  } catch (e) {
    if (!/unknown cmd/i.test(String((e && (e as Error).message) || e))) throw e;
    const t = await cmd(opts.browser ? { cmd: 'tabs', browser: opts.browser } : { cmd: 'tabs' }, 15000);
    const tabs = t.result || [];
    r = {
      browser: t.browser,
      result: {
        info: t.browser,
        tabs,
        tabCount: tabs.length,
        activeTab: tabs.find((x: any) => x.active) || null,
        legacy: true
      }
    };
  }

  if (opts.json) {
    console.log(JSON.stringify(r, null, 2));
    return;
  }
  console.log(formatEnv({ browser: r.browser, env: r.result }, opts));
}

async function cmdTabs(opts: Opts): Promise<void> {
  const body: any = { cmd: 'tabs' };
  if (opts.browser) body.browser = opts.browser;
  const query = loadJson(opts, 'query', 'query-file');
  if (query !== undefined) body.query = query;

  const r = await cmd(body, 15000);
  if (opts.json) {
    console.log(JSON.stringify(r, null, 2));
    return;
  }

  const tabs = r.result || [];
  console.log(`浏览器：${r.browser.name || r.browser.clientId} · ${tabs.length} 个标签页`);
  for (const t of tabs) {
    console.log(
      `[${t.id}]${t.active ? ' *' : '  '}${t.discarded ? ' [discarded]' : ''} ${truncate(t.title || '(no title)', 70)}`
    );
    console.log(`      ${truncate(t.url || '', 150)}`);
  }
}

async function cmdCdp(opts: Opts): Promise<void> {
  if (!requireOpt(opts, 'tab', 'cdp --browser <sel> --tab <id> --method <method> [--params <json>]')) return;
  if (!requireOpt(opts, 'method', 'cdp --browser <sel> --tab <id> --method <method> [--params <json>]')) return;

  const body: any = {
    cmd: 'cdp',
    tabId: Number(opts.tab),
    method: String(opts.method),
    params: loadJson(opts, 'params', 'params-file') || {}
  };
  if (opts.browser) body.browser = opts.browser;

  const r = await cmd(body, opts.timeout ? Number(opts.timeout) : DEFAULT_TIMEOUT);
  printResult(r, opts);
}

async function cmdEval(opts: Opts): Promise<void> {
  if (!requireOpt(opts, 'tab', 'eval --browser <sel> --tab <id> --expression "<js>"')) return;

  let expression = opts.expression;
  if (opts['expression-file']) {
    expression = readFileArg(opts['expression-file'], '--expression-file');
  }
  if (expression == null || expression === true) {
    console.error('缺少参数 --expression 或 --expression-file');
    process.exitCode = 3;
    return;
  }

  const body: any = {
    cmd: 'eval',
    tabId: Number(opts.tab),
    expression: String(expression),
    awaitPromise: !opts['no-await']
  };
  if (opts.browser) body.browser = opts.browser;

  const r = await cmd(body, opts.timeout ? Number(opts.timeout) : DEFAULT_TIMEOUT);
  printResult(r, opts);
}

async function cmdNavigate(opts: Opts): Promise<void> {
  if (!requireOpt(opts, 'tab', 'navigate --browser <sel> --tab <id> --url <url>')) return;
  if (!requireOpt(opts, 'url', 'navigate --browser <sel> --tab <id> --url <url>')) return;

  const body: any = { cmd: 'navigate', tabId: Number(opts.tab), url: String(opts.url) };
  if (opts.browser) body.browser = opts.browser;

  const r = await cmd(body, 15000);
  printResult(r, opts);
}

async function cmdReload(opts: Opts): Promise<void> {
  if (!requireOpt(opts, 'tab', 'reload --browser <sel> --tab <id> [--bypass-cache]')) return;

  const body: any = {
    cmd: 'reload',
    tabId: Number(opts.tab),
    bypassCache: !!opts['bypass-cache']
  };
  if (opts.browser) body.browser = opts.browser;

  const r = await cmd(body, 15000);
  printResult(r, opts);
}

async function cmdScreenshot(opts: Opts): Promise<void> {
  if (!requireOpt(opts, 'tab', 'screenshot --browser <sel> --tab <id> [--file out.png]')) return;

  const format = String(opts.format || 'png').toLowerCase() === 'jpeg' ? 'jpeg' : 'png';

  const body: any = {
    cmd: 'cdp',
    tabId: Number(opts.tab),
    method: 'Page.captureScreenshot',
    params: {
      format,
      fromSurface: true,
      captureBeyondViewport: !!opts['full-page']
    }
  };
  if (opts.browser) body.browser = opts.browser;

  const r = await cmd(body, 30000);
  const data = r.result && r.result.data;
  if (!data) throw new Error('截图失败：扩展没有返回 data');

  const defaultName = `screenshot-${Date.now()}.${format === 'jpeg' ? 'jpg' : 'png'}`;
  const file = path.resolve(opts.file && opts.file !== true ? String(opts.file) : defaultName);
  fs.writeFileSync(file, Buffer.from(data, 'base64'));

  if (opts.json) {
    console.log(JSON.stringify({ ok: true, file, bytes: fs.statSync(file).size, browser: r.browser }, null, 2));
    return;
  }
  console.log(`截图已保存：${file} (${fs.statSync(file).size} bytes)`);
  console.log(`浏览器：${r.browser.name || r.browser.clientId}`);
}

async function cmdSend(opts: Opts): Promise<void> {
  let raw: unknown = opts._[1];
  if (opts['body-file']) {
    raw = readFileArg(opts['body-file'], '--body-file');
  }
  if (!raw) {
    console.error("用法：send '<json>' 或 send --body-file <file>");
    process.exitCode = 3;
    return;
  }
  const body = parseJsonLoose(raw);
  const r = await cmd(body, opts.timeout ? Number(opts.timeout) : DEFAULT_TIMEOUT);
  printResult(r, opts);
}

function formatEvent(ev: any): string {
  const p = ev.params || {};
  let detail = '';
  switch (ev.method) {
    case 'Network.requestWillBeSent':
      detail = `${p.request?.method || ''} ${p.request?.url || ''}`;
      break;
    case 'Network.responseReceived':
      detail = `${p.response?.status ?? ''} ${p.response?.url || ''}`;
      break;
    case 'Network.loadingFinished':
      detail = `requestId=${p.requestId || ''} ${fmtBytes(p.encodedDataLength)}`;
      break;
    case 'Runtime.consoleAPICalled':
      detail = `[${p.type}] ${(p.args || [])
        .map((a: any) => a.value ?? a.description ?? '')
        .join(' ')}`;
      break;
    case 'Runtime.exceptionThrown':
      detail = `${p.exceptionDetails?.text || ''} ${
        p.exceptionDetails?.exception?.description || ''
      }`;
      break;
    case 'Log.entryAdded':
      detail = `[${p.entry?.level || ''}] ${p.entry?.text || ''}`;
      break;
    case 'Fetch.requestPaused':
      detail = `${p.request?.method || ''} ${p.request?.url || ''}${
        p.responseStatusCode ? ' status=' + p.responseStatusCode : ''
      }`;
      break;
    default:
      detail = truncate(JSON.stringify(p), 200);
  }
  return `#${ev.seq} tab=${ev.tabId ?? '-'} ${ev.method} ${detail}`.trim();
}

const NETWORK_ENABLE_PARAMS = {
  maxTotalBufferSize: 100_000_000,
  maxResourceBufferSize: 50_000_000,
  maxPostDataSize: 10_000_000
};

async function enableNetwork(tabId: number | string | undefined, browser: unknown): Promise<any> {
  return cmd({
    cmd: 'cdp',
    tabId: Number(tabId),
    method: 'Network.enable',
    params: NETWORK_ENABLE_PARAMS,
    browser
  });
}

async function cmdEvents(opts: Opts): Promise<void> {
  const limit = Number(opts.limit || 100);
  const base = {
    browser: opts.browser,
    tabId: opts.tab,
    method: opts.method,
    limit
  };

  if (opts.follow) {
    let cursor = opts.since != null ? Number(opts.since) : undefined;
    if (cursor == null) {
      const c = await get('/events/cursor' + qs({ browser: opts.browser }));
      cursor = c.cursor;
    }
    console.log(`[chrome-bridge] 从 cursor ${cursor} 开始跟随事件，Ctrl+C 退出`);
    while (true) {
      const r = await get('/events' + qs({ ...base, since: cursor }));
      for (const ev of r.events) console.log(formatEvent(ev));
      cursor = r.next;
      await sleep(800);
    }
  }

  const r = await get('/events' + qs({ ...base, since: opts.since }));
  if (opts.json) {
    console.log(JSON.stringify(r, null, 2));
    return;
  }
  console.log(
    `浏览器：${r.browser.name || r.browser.clientId} · ${r.events.length} 条事件 · next=${r.next}` +
      (r.dropped ? ` · dropped=${r.dropped}` : '')
  );
  for (const ev of r.events) console.log(formatEvent(ev));
}

async function cmdWaitEvent(opts: Opts): Promise<void> {
  if (!requireOpt(opts, 'method', 'wait-event --method <CDP method> [--tab] [--timeout]')) return;

  let since = opts.since != null ? Number(opts.since) : undefined;
  if (since == null) {
    const c = await get('/events/cursor' + qs({ browser: opts.browser }));
    since = c.cursor;
  }

  const timeout = Number(opts.timeout || 30000);
  const r = await get(
    '/events/wait' +
      qs({
        browser: opts.browser,
        tabId: opts.tab,
        method: opts.method,
        since,
        timeout
      }),
    timeout + 5000
  );

  if (opts.json) {
    console.log(JSON.stringify(r, null, 2));
    return;
  }
  if (r.timeout) {
    console.error(`等待超时：${opts.method}`);
    process.exitCode = 1;
    return;
  }
  for (const ev of r.events) console.log(formatEvent(ev));
}

async function cmdNetworkStart(opts: Opts): Promise<void> {
  if (!requireOpt(opts, 'tab', 'network start --tab <id> [--browser]')) return;
  const r = await enableNetwork(opts.tab, opts.browser);
  console.log(`Network 已开启：${r.browser.name || r.browser.clientId} · tab ${opts.tab}`);
}

async function cmdNetworkStop(opts: Opts): Promise<void> {
  if (!requireOpt(opts, 'tab', 'network stop --tab <id> [--browser]')) return;
  const r = await cmd({
    cmd: 'cdp',
    tabId: Number(opts.tab),
    method: 'Network.disable',
    browser: opts.browser
  });
  console.log(`Network 已关闭：${r.browser.name || r.browser.clientId} · tab ${opts.tab}`);
}

async function cmdNetworkList(opts: Opts): Promise<void> {
  const r = await get(
    '/network/requests' +
      qs({
        browser: opts.browser,
        tabId: opts.tab,
        type: opts.type,
        method: opts.method,
        status: opts.status,
        url: opts.url,
        since: opts.since,
        limit: opts.limit || 100,
        offset: opts.offset,
        order: opts.order
      })
  );

  if (opts.json) {
    console.log(JSON.stringify(r, null, 2));
    return;
  }

  console.log(
    `浏览器：${r.browser.name || r.browser.clientId} · 共 ${r.total} 条，显示 ${r.requests.length} 条`
  );
  for (const req of r.requests) {
    const status = req.status != null ? req.status : '...';
    const dur = req.durationMs != null ? Math.round(req.durationMs) + 'ms' : '-';
    console.log(
      `[${req.id}] ${status} ${req.method} ${req.type || '-'} ${dur} ${fmtBytes(req.size)} ${truncate(
        req.url,
        180
      )}`
    );
  }
}

async function cmdNetworkDetail(opts: Opts): Promise<void> {
  if (!requireOpt(opts, 'request', 'network detail --request <id> [--tab] [--browser]')) return;

  const r = await get(
    '/network/requests/' +
      encodeURIComponent(String(opts.request)) +
      qs({ browser: opts.browser, tabId: opts.tab })
  );

  if (opts.json) {
    console.log(JSON.stringify(r, null, 2));
    return;
  }
  console.log(JSON.stringify(r.request, null, 2));
}

async function cmdNetworkBody(opts: Opts): Promise<void> {
  if (!requireOpt(opts, 'request', 'network body --request <id> [--which response|request]')) return;

  const which = String(opts.which || 'response').toLowerCase() === 'request' ? 'request' : 'response';
  const r = await get(
    '/network/body' +
      qs({
        browser: opts.browser,
        tabId: opts.tab,
        requestId: opts.request,
        which
      }),
    30000
  );

  if (opts.json) {
    console.log(JSON.stringify(r, null, 2));
    return;
  }

  const result = r.result || {};
  const text = result.body != null ? result.body : result.postData;
  if (opts.out || (result.base64Encoded && text != null)) {
    const file = artifactPath(opts, `network-body-${Date.now()}.bin`);
    fs.writeFileSync(file, Buffer.from(text || '', result.base64Encoded ? 'base64' : 'utf8'));
    console.log(`已保存：${file} (${fs.statSync(file).size} bytes)`);
    return;
  }
  if (text != null) {
    console.log(String(text));
    return;
  }
  console.log(JSON.stringify(result, null, 2));
}

async function cmdNetworkHar(opts: Opts): Promise<void> {
  const duration = Number(opts.duration || 0);
  const tabId = opts.tab;

  if (duration > 0) {
    if (!tabId) {
      console.error('network har --duration 需要 --tab <id>');
      process.exitCode = 3;
      return;
    }
    await enableNetwork(tabId, opts.browser);
    console.error(`正在录制网络 ${duration}s ...`);
    await sleep(duration * 1000);
    await cmd({
      cmd: 'cdp',
      tabId: Number(tabId),
      method: 'Network.disable',
      browser: opts.browser
    });
  }

  const includeBodies = !opts['no-bodies'];
  const r = await get(
    '/network/har' +
      qs({
        browser: opts.browser,
        tabId,
        includeBodies,
        since: opts.since
      }),
    120000
  );

  const entries = r.har?.log?.entries?.length || 0;
  const file = artifactPath(opts, `network-${Date.now()}.har`);
  fs.writeFileSync(file, JSON.stringify(r.har, null, 2));

  if (opts.json) {
    console.log(JSON.stringify({ ok: true, file, entries, browser: r.browser }, null, 2));
    return;
  }
  console.log(`HAR 已保存：${file} (${entries} 条请求，bodies=${includeBodies ? 'on' : 'off'})`);
}

async function cmdNetworkClear(opts: Opts): Promise<void> {
  const r = await request(
    'POST',
    '/network/clear' + qs({ browser: opts.browser, tabId: opts.tab }),
    undefined,
    15000
  );
  if (!r.data || r.data.ok !== true) throw new Error(r.data?.error || `HTTP ${r.status}`);
  console.log(`已清空 ${r.data.cleared} 条网络记录`);
}

async function cmdConsole(opts: Opts): Promise<void> {
  const duration = Number(opts.duration || 0);
  let enabled = false;

  if (duration > 0) {
    if (!opts.tab) {
      console.error('console --duration 需要 --tab <id>');
      process.exitCode = 3;
      return;
    }
    await cmd({
      cmd: 'cdp',
      tabId: Number(opts.tab),
      method: 'Runtime.enable',
      browser: opts.browser
    });
    await cmd({
      cmd: 'cdp',
      tabId: Number(opts.tab),
      method: 'Log.enable',
      browser: opts.browser
    });
    enabled = true;
    console.error(`正在收集控制台日志 ${duration}s ...`);
    await sleep(duration * 1000);
  }

  const r = await get(
    '/console' +
      qs({
        browser: opts.browser,
        tabId: opts.tab,
        level: opts.level,
        since: opts.since,
        limit: opts.limit || 200,
        order: opts.order || 'asc'
      }),
    30000
  );

  if (opts.out) {
    const file = artifactPath(opts, `console-${Date.now()}.json`);
    fs.writeFileSync(file, JSON.stringify(r.entries, null, 2));
    if (opts.json) console.error(`控制台日志已保存：${file}`);
    else console.log(`控制台日志已保存：${file}`);
  }

  if (opts.json) {
    console.log(JSON.stringify(r, null, 2));
  } else {
    for (const e of r.entries) {
      const time = new Date(e.ts).toLocaleTimeString();
      const loc = e.url ? ` (${e.url}${e.line != null ? ':' + e.line : ''})` : '';
      console.log(`${time} ${String(e.level).toUpperCase()} [tab ${e.tabId}] ${e.text}${loc}`);
    }
  }

  if (enabled && !opts.keep) {
    try {
      await cmd({
        cmd: 'cdp',
        tabId: Number(opts.tab),
        method: 'Runtime.disable',
        browser: opts.browser
      });
    } catch {
      /* 忽略 */
    }
    try {
      await cmd({
        cmd: 'cdp',
        tabId: Number(opts.tab),
        method: 'Log.disable',
        browser: opts.browser
      });
    } catch {
      /* 忽略 */
    }
  }
}

async function cmdPerf(opts: Opts): Promise<void> {
  const sub = String(opts._[1] || 'metrics').toLowerCase();
  if (sub !== 'metrics') {
    console.error(`未知 perf 子命令：${sub}（目前支持 metrics）`);
    process.exitCode = 3;
    return;
  }
  if (!requireOpt(opts, 'tab', 'perf metrics --tab <id> [--watch 5] [--interval 1000]')) return;

  await cmd({
    cmd: 'cdp',
    tabId: Number(opts.tab),
    method: 'Performance.enable',
    browser: opts.browser
  });

  const count = Math.max(1, Number(opts.watch || 1));
  const interval = Math.max(100, Number(opts.interval || 1000));
  const samples: any[] = [];

  for (let i = 0; i < count; i++) {
    const r = await cmd({
      cmd: 'cdp',
      tabId: Number(opts.tab),
      method: 'Performance.getMetrics',
      browser: opts.browser
    });
    const metrics: Record<string, number> = {};
    for (const m of r.result?.metrics || []) metrics[m.name] = m.value;
    samples.push(metrics);
    if (i < count - 1) await sleep(interval);
  }

  if (opts.json) {
    console.log(JSON.stringify(samples, null, 2));
    return;
  }

  for (let i = 0; i < samples.length; i++) {
    if (samples.length > 1) console.log(`--- sample ${i + 1} ---`);
    for (const name of Object.keys(samples[i]).sort()) {
      const v = samples[i][name];
      const shown = /size|bytes|heap/i.test(name) ? `${fmtBytes(v)} (${v})` : String(v);
      console.log(`${name.padEnd(32)} ${shown}`);
    }
  }
}

async function cmdIntercept(opts: Opts): Promise<void> {
  const sub = String(opts._[1] || 'list').toLowerCase();

  if (sub === 'log') {
    const r = await get(
      '/intercept/log' +
        qs({
          browser: opts.browser,
          tabId: opts.tab,
          since: opts.since,
          limit: opts.limit || 200,
          order: opts.order || 'asc'
        }),
      15000
    );
    if (opts.out) {
      const file = artifactPath(opts, `intercept-${Date.now()}.json`);
      fs.writeFileSync(file, JSON.stringify(r.entries, null, 2));
      if (opts.json) console.error(`拦截日志已保存：${file}`);
      else console.log(`拦截日志已保存：${file}`);
    }
    if (opts.json) {
      console.log(JSON.stringify(r, null, 2));
      return;
    }
    for (const e of r.entries) {
      console.log(
        `#${e.seq} tab=${e.tabId ?? '-'} ${e.stage} ${e.action} rule=${e.ruleId || '-'} ` +
          `status=${e.status ?? '-'} ${e.method} ${truncate(e.url, 160)}` +
          (e.error ? ` error=${e.error}` : '')
      );
    }
    return;
  }

  if (!requireOpt(opts, 'tab', 'intercept <add|set|remove|list|clear> --tab <id>')) return;

  const tabId = Number(opts.tab);
  const base: any = { cmd: 'intercept', tabId, browser: opts.browser };

  if (sub === 'list') {
    const r = await cmd({ ...base, op: 'list' });
    if (opts.json) {
      console.log(JSON.stringify(r, null, 2));
      return;
    }
    console.log(
      `tab ${tabId} · ${r.result.enabled ? 'enabled' : 'disabled'} · ${r.result.rules.length} 条规则`
    );
    console.log(JSON.stringify(r.result.rules, null, 2));
    return;
  }

  if (sub === 'clear') {
    const r = await cmd({ ...base, op: 'clear' });
    if (opts.json) {
      console.log(JSON.stringify(r, null, 2));
      return;
    }
    console.log(`已清空 tab ${tabId} 的拦截规则`);
    return;
  }

  if (sub === 'remove') {
    if (!requireOpt(opts, 'id', 'intercept remove --tab <id> --id <ruleId>')) return;
    const r = await cmd({ ...base, op: 'remove', id: String(opts.id) });
    if (opts.json) {
      console.log(JSON.stringify(r, null, 2));
      return;
    }
    console.log(`剩余 ${r.result.rules.length} 条规则`);
    console.log(JSON.stringify(r.result.rules, null, 2));
    return;
  }

  if (sub === 'add' || sub === 'set') {
    const rule = loadJson(opts, 'rule', 'rule-file');
    if (rule === undefined) {
      console.error('缺少 --rule <json> 或 --rule-file <file>');
      process.exitCode = 3;
      return;
    }
    const rules = Array.isArray(rule) ? rule : [rule];
    const r = await cmd({ ...base, op: sub === 'add' ? 'add' : 'set', rules });
    if (opts.json) {
      console.log(JSON.stringify(r, null, 2));
      return;
    }
    console.log(
      `tab ${tabId} · ${r.result.enabled ? 'enabled' : 'disabled'} · ${r.result.rules.length} 条规则`
    );
    console.log(JSON.stringify(r.result.rules, null, 2));
    return;
  }

  console.error(`未知 intercept 子命令：${sub}`);
  process.exitCode = 3;
}

async function resetEmulation(tabId: number, browser: unknown, _full: boolean): Promise<string[]> {
  const errors: string[] = [];
  const attempts: Array<[string, any]> = [
    ['Emulation.clearDeviceMetricsOverride', {}],
    ['Emulation.setTouchEmulationEnabled', { enabled: false }],
    ['Emulation.setUserAgentOverride', { userAgent: '' }]
  ];
  for (const [method, params] of attempts) {
    try {
      await sendCdp(tabId, method, params, browser);
    } catch (e) {
      errors.push(`${method}: ${String((e && (e as Error).message) || e)}`);
    }
  }
  return errors;
}

async function cmdViewport(opts: Opts): Promise<void> {
  if (!requireOpt(opts, 'tab', 'viewport --tab <id> [--width 1280] [--height 720] [--dpr 1] [--mobile] [--touch] [--ua <ua>]')) {
    return;
  }
  const tabId = Number(opts.tab);
  const sub = String(opts._[1] || 'set').toLowerCase();

  if (sub === 'reset') {
    const errors = await resetEmulation(tabId, opts.browser, false);
    if (opts.json) {
      console.log(JSON.stringify({ ok: errors.length === 0, tabId, errors }, null, 2));
    } else {
      console.log(`已清除 tab ${tabId} 的视口模拟${errors.length ? '（部分命令失败）' : ''}`);
      for (const err of errors) console.error('  ' + err);
    }
    return;
  }

  const width = Number(opts.width || 1280);
  const height = Number(opts.height || 720);
  const dpr = Number(opts.dpr || 1);
  const mobile = !!opts.mobile;
  const touch = !!opts.touch || mobile;
  const metrics = {
    width,
    height,
    deviceScaleFactor: dpr,
    mobile,
    screenWidth: Number(opts['screen-width'] || width),
    screenHeight: Number(opts['screen-height'] || height)
  };

  await sendCdp(tabId, 'Emulation.setDeviceMetricsOverride', metrics, opts.browser);
  if (touch) {
    await sendCdp(
      tabId,
      'Emulation.setTouchEmulationEnabled',
      { enabled: true, maxTouchPoints: 5 },
      opts.browser
    );
  }
  if (opts.ua) {
    await sendCdp(
      tabId,
      'Emulation.setUserAgentOverride',
      { userAgent: String(opts.ua) },
      opts.browser
    );
  }

  if (opts.json) {
    console.log(JSON.stringify({ ok: true, tabId, metrics, touch, ua: opts.ua || null }, null, 2));
    return;
  }
  console.log(`视口已设置：${width}x${height} @${dpr}x${mobile ? ' mobile' : ''}${touch ? ' touch' : ''}`);
  console.log('截图分辨率会随 DPR 变化；用 viewport reset 恢复。');
}

async function cmdDevice(opts: Opts): Promise<void> {
  const sub = String(opts._[1] || '').toLowerCase();

  if (sub === 'list' || (!opts.preset && sub === '')) {
    if (opts.json) {
      console.log(JSON.stringify(DEVICE_PRESETS, null, 2));
      return;
    }
    console.log('可用设备预设：');
    for (const [key, v] of Object.entries(DEVICE_PRESETS)) {
      console.log(
        `  ${key.padEnd(14)} ${v.name.padEnd(20)} ${v.width}x${v.height} @${v.dpr}x${
          v.mobile ? ' mobile' : ''
        }`
      );
    }
    return;
  }

  if (!requireOpt(opts, 'tab', 'device --tab <id> --preset <name> | device reset --tab <id> | device list')) {
    return;
  }
  const tabId = Number(opts.tab);

  if (sub === 'reset') {
    const errors = await resetEmulation(tabId, opts.browser, true);
    if (opts.json) {
      console.log(JSON.stringify({ ok: errors.length === 0, tabId, errors }, null, 2));
    } else {
      console.log(`已清除 tab ${tabId} 的设备模拟${errors.length ? '（部分命令失败）' : ''}`);
      for (const err of errors) console.error('  ' + err);
    }
    return;
  }

  const raw = String(opts.preset || sub || '');
  const preset = findDevicePreset(raw);
  if (!preset) {
    throw new Error(`未知设备预设：${raw}（用 device list 查看）`);
  }

  const width = Number(opts.width || preset.width);
  const height = Number(opts.height || preset.height);
  const dpr = Number(opts.dpr || preset.dpr);
  const mobile = opts.mobile != null ? !!opts.mobile : preset.mobile;
  const touch = opts.touch != null ? !!opts.touch : preset.touch;
  const ua = opts.ua != null ? String(opts.ua) : preset.ua;

  await sendCdp(
    tabId,
    'Emulation.setDeviceMetricsOverride',
    {
      width,
      height,
      deviceScaleFactor: dpr,
      mobile,
      screenWidth: width,
      screenHeight: height
    },
    opts.browser
  );
  if (touch) {
    await sendCdp(
      tabId,
      'Emulation.setTouchEmulationEnabled',
      { enabled: true, maxTouchPoints: 5 },
      opts.browser
    );
  }
  if (ua) {
    await sendCdp(tabId, 'Emulation.setUserAgentOverride', { userAgent: ua }, opts.browser);
  }

  if (opts.json) {
    console.log(
      JSON.stringify(
        { ok: true, tabId, preset: raw, width, height, dpr, mobile, touch, ua },
        null,
        2
      )
    );
    return;
  }
  console.log(`已模拟：${preset.name} · ${width}x${height} @${dpr}x${mobile ? ' mobile' : ''}`);
  console.log('用 device reset 恢复。');
}

function traceCategories(opts: Opts): string[] {
  let cats: string[];
  if (opts.categories) {
    cats = String(opts.categories)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  } else {
    const preset = String(opts.preset || 'default').toLowerCase();
    cats = [...(TRACE_PRESETS[preset] || TRACE_PRESETS.default)];
  }
  if (opts.screenshots && !cats.includes('disabled-by-default-devtools.screenshot')) {
    cats.push('disabled-by-default-devtools.screenshot');
  }
  return [...new Set(cats)];
}

async function cmdTrace(opts: Opts): Promise<void> {
  const sub = String(opts._[1] || '').toLowerCase();

  if (['start', 'stop', 'status', 'cancel'].includes(sub)) {
    if (!requireOpt(opts, 'tab', 'trace start|stop|status|cancel --tab <id> [--browser]')) return;
    const tabId = Number(opts.tab);

    if (sub === 'start') {
      const out = artifactPath(opts, `trace-${Date.now()}.json`);
      const r = await post(
        '/trace/start',
        { browser: opts.browser, tabId, out, categories: traceCategories(opts) },
        20000
      );
      if (opts.json) {
        console.log(JSON.stringify(r, null, 2));
        return;
      }
      console.log(`Trace 已开始：tab ${tabId} · ${r.trace.categories.length} 个 categories`);
      console.log(`输出：${r.trace.out}`);
      return;
    }

    if (sub === 'stop') {
      const timeout = Number(opts.timeout || 30000);
      const r = await post('/trace/stop', { browser: opts.browser, tabId, timeout }, timeout + 10000);
      if (opts.json) {
        console.log(JSON.stringify(r, null, 2));
        return;
      }
      console.log(`Trace 已保存：${r.trace.out} (${fmtBytes(r.trace.bytes)})`);
      console.log('可用 Perfetto UI (https://ui.perfetto.dev) 或 chrome://tracing 打开。');
      return;
    }

    if (sub === 'status') {
      const r = await get('/trace/status' + qs({ browser: opts.browser, tabId }));
      if (opts.json) {
        console.log(JSON.stringify(r, null, 2));
        return;
      }
      console.log(JSON.stringify(r.trace, null, 2));
      return;
    }

    const r = await post('/trace/cancel', { browser: opts.browser, tabId }, 20000);
    if (opts.json) {
      console.log(JSON.stringify(r, null, 2));
      return;
    }
    console.log(r.result.cancelled ? `已取消 tab ${tabId} 的 trace` : '没有正在进行的 trace');
    return;
  }

  // 一次性：trace --tab 123 --duration 5
  if (!requireOpt(opts, 'tab', 'trace --tab <id> [--duration 5] [--preset default|full|minimal] [--out trace.json]')) {
    return;
  }
  const tabId = Number(opts.tab);
  const duration = Math.max(1, Number(opts.duration || 5));
  const timeout = Number(opts.timeout || 30000);
  const out = artifactPath(opts, `trace-${Date.now()}.json`);
  const cats = traceCategories(opts);

  const start = await post('/trace/start', { browser: opts.browser, tabId, out, categories: cats }, 20000);
  console.error(`正在录制 trace ${duration}s ...`);
  await sleep(duration * 1000);

  let stop: any;
  try {
    stop = await post('/trace/stop', { browser: opts.browser, tabId, timeout }, timeout + 10000);
  } catch (e) {
    try {
      await post('/trace/cancel', { browser: opts.browser, tabId }, 10000);
    } catch {
      /* 忽略 */
    }
    throw e;
  }

  if (opts.json) {
    console.log(JSON.stringify({ ok: true, start, stop }, null, 2));
    return;
  }
  console.log(`Trace 已保存：${stop.trace.out} (${fmtBytes(stop.trace.bytes)})`);
  console.log('可用 Perfetto UI (https://ui.perfetto.dev) 或 chrome://tracing 打开。');
}

async function cmdDialog(opts: Opts): Promise<void> {
  const sub = String(opts._[1] || 'list').toLowerCase();

  if (sub === 'log') {
    const r = await get(
      '/dialog/log' +
        qs({
          browser: opts.browser,
          tabId: opts.tab,
          since: opts.since,
          limit: opts.limit || 200,
          order: opts.order || 'asc'
        }),
      15000
    );
    if (opts.out) {
      const file = artifactPath(opts, `dialog-${Date.now()}.json`);
      fs.writeFileSync(file, JSON.stringify(r.entries, null, 2));
      if (opts.json) console.error(`弹窗日志已保存：${file}`);
      else console.log(`弹窗日志已保存：${file}`);
    }
    if (opts.json) {
      console.log(JSON.stringify(r, null, 2));
      return;
    }
    for (const e of r.entries) {
      console.log(
        `#${e.seq} tab=${e.tabId ?? '-'} ${e.accepted ? 'accepted' : 'dismissed'} ` +
          `${e.type || 'dialog'} ${e.message || ''}` +
          (e.error ? ` error=${e.error}` : '')
      );
    }
    return;
  }

  if (!requireOpt(opts, 'tab', 'dialog accept|dismiss|set|clear|list --tab <id>')) return;
  const tabId = Number(opts.tab);
  const base: any = { cmd: 'dialog', tabId, browser: opts.browser };

  if (sub === 'list') {
    const r = await cmd({ ...base, op: 'list' });
    if (opts.json) {
      console.log(JSON.stringify(r, null, 2));
      return;
    }
    console.log(JSON.stringify(r.result, null, 2));
    return;
  }

  if (sub === 'clear') {
    const r = await cmd({ ...base, op: 'clear' });
    if (opts.json) {
      console.log(JSON.stringify(r, null, 2));
      return;
    }
    console.log(`已清除 tab ${tabId} 的自动弹窗规则`);
    return;
  }

  if (sub === 'set') {
    const accept = opts.dismiss ? false : true;
    const r = await cmd({
      ...base,
      op: 'set',
      accept,
      promptText: opts.text != null ? String(opts.text) : ''
    });
    if (opts.json) {
      console.log(JSON.stringify(r, null, 2));
      return;
    }
    console.log(
      `tab ${tabId} 自动弹窗：${r.result.auto.accept ? 'accept' : 'dismiss'}` +
        (r.result.auto.promptText ? ` · prompt="${r.result.auto.promptText}"` : '')
    );
    return;
  }

  if (sub === 'accept' || sub === 'dismiss') {
    const accept = sub === 'accept';
    const r = await sendCdp(
      tabId,
      'Page.handleJavaScriptDialog',
      {
        accept,
        promptText: opts.text != null ? String(opts.text) : undefined
      },
      opts.browser
    );
    if (opts.json) {
      console.log(JSON.stringify(r, null, 2));
      return;
    }
    console.log(`已${accept ? '接受' : '取消'}当前弹窗`);
    return;
  }

  console.error(`未知 dialog 子命令：${sub}`);
  process.exitCode = 3;
}

function printResult(r: any, opts: Opts): void {
  if (opts.json) {
    console.log(JSON.stringify(r, null, 2));
    return;
  }
  console.log(`浏览器：${r.browser.name || r.browser.clientId} (${r.browser.clientId})`);
  console.log(JSON.stringify(r.result, null, 2));
}

// ---------------------------------------------------------------------------
// 参数解析与入口
// ---------------------------------------------------------------------------

function parseArgs(argv: string[]): Opts {
  const opts: Opts = { _: [] };
  const booleans = new Set([
    'json',
    'full',
    'open',
    'no-await',
    'full-page',
    'bypass-cache',
    'follow',
    'no-bodies',
    'include-bodies',
    'keep',
    'help',
    'screenshots',
    'mobile',
    'touch',
    'accept',
    'dismiss',
    'autostart',
    'background'
  ]);

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      opts._.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const key = a.slice(2);
      if (booleans.has(key)) {
        opts[key] = true;
        continue;
      }
      const next = argv[i + 1];
      if (next == null || next.startsWith('--')) {
        opts[key] = true;
      } else {
        opts[key] = next;
        i++;
      }
    } else {
      opts._.push(a);
    }
  }
  return opts;
}

const USAGE = `chrome-bridge CLI

用法：
  node bridge.js ensure [--browser <sel>] [--json] [--full] [--open] [--autostart]
  node bridge.js status [--json]
  node bridge.js env [--browser <sel>] [--json] [--full]
  node bridge.js tabs [--browser <sel>] [--query <json|@file>] [--json]
  node bridge.js cdp --tab <id> --method <method> [--params <json|@file>] [--browser <sel>]
  node bridge.js eval --tab <id> --expression "<js>" [--browser <sel>] [--no-await]
  node bridge.js navigate --tab <id> --url <url> [--browser <sel>]
  node bridge.js reload --tab <id> [--bypass-cache] [--browser <sel>]
  node bridge.js screenshot --tab <id> [--file out.png] [--full-page] [--browser <sel>]
  node bridge.js send '<json body>' | send --body-file <file>

  node bridge.js events [--browser <sel>] [--tab <id>] [--method <m>] [--since <seq>] [--limit 100] [--follow] [--json]
  node bridge.js wait-event --method <m> [--browser <sel>] [--tab <id>] [--timeout 30000] [--since <seq>]
  node bridge.js network start|stop --tab <id> [--browser <sel>]
  node bridge.js network list [--browser <sel>] [--tab <id>] [--type xhr,fetch] [--method GET] [--status 2xx,400-499] [--url <pattern>] [--limit 100] [--json]
  node bridge.js network detail --request <id> [--browser <sel>] [--tab <id>] [--json]
  node bridge.js network body --request <id> [--which response|request] [--out <file>] [--browser <sel>] [--tab <id>]
  node bridge.js network har [--duration 10] [--no-bodies] [--out <file>] [--browser <sel>] [--tab <id>]
  node bridge.js network clear [--browser <sel>] [--tab <id>]
  node bridge.js console [--duration 3] [--browser <sel>] [--tab <id>] [--level error] [--out <file>] [--keep] [--json]
  node bridge.js perf metrics --tab <id> [--watch 5] [--interval 1000] [--browser <sel>] [--json]
  node bridge.js intercept add|set --tab <id> --rule <json|@file|-> [--rule-file <file>] [--browser <sel>]
  node bridge.js intercept remove --tab <id> --id <ruleId> [--browser <sel>]
  node bridge.js intercept list|clear --tab <id> [--browser <sel>] [--json]
  node bridge.js intercept log [--browser <sel>] [--tab <id>] [--since <seq>] [--limit 200] [--out <file>] [--json]

  node bridge.js viewport --tab <id> [--width 1280] [--height 720] [--dpr 1] [--mobile] [--touch] [--ua <ua>] [--browser <sel>]
  node bridge.js viewport reset --tab <id> [--browser <sel>]
  node bridge.js device list [--json]
  node bridge.js device --tab <id> --preset <iphone-15|pixel-7|ipad-mini|desktop-1280|...> [--browser <sel>]
  node bridge.js device reset --tab <id> [--browser <sel>]

  node bridge.js trace --tab <id> [--duration 5] [--preset default|full|minimal|screenshots] [--screenshots] [--categories <a,b>] [--out trace.json] [--browser <sel>]
  node bridge.js trace start|stop|status|cancel --tab <id> [--browser <sel>]

  node bridge.js dialog accept|dismiss --tab <id> [--text <prompt>] [--browser <sel>]
  node bridge.js dialog set --tab <id> [--accept|--dismiss] [--text <prompt>] [--browser <sel>]
  node bridge.js dialog list|clear --tab <id> [--browser <sel>] [--json]
  node bridge.js dialog log [--browser <sel>] [--tab <id>] [--since <seq>] [--limit 200] [--out <file>] [--json]

浏览器选择器 <sel>：clientId、名称（如 Edge / "Chrome #2"）或序号（1、2）。
多浏览器同时在线时必须指定 --browser。

JSON 参数也可以写成 --query-file/--params-file/--rule-file <file>，或用 @file 从文件读取。
录制产物默认写到当前工作目录的 chrome-bridge-artifacts/，可用 CHROME_BRIDGE_OUT_DIR 或 --out 覆盖。
`;

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const command = opts._[0] || 'ensure';

  if (opts.help) {
    console.log(USAGE);
    return;
  }

  try {
    switch (command) {
      case 'ensure': await cmdEnsure(opts); break;
      case 'status': await cmdStatus(opts); break;
      case 'env': await cmdEnv(opts); break;
      case 'tabs': await cmdTabs(opts); break;
      case 'cdp': await cmdCdp(opts); break;
      case 'eval': await cmdEval(opts); break;
      case 'navigate': await cmdNavigate(opts); break;
      case 'reload': await cmdReload(opts); break;
      case 'screenshot': await cmdScreenshot(opts); break;
      case 'send': await cmdSend(opts); break;
      case 'events': await cmdEvents(opts); break;
      case 'wait-event': await cmdWaitEvent(opts); break;
      case 'network': {
        const sub = String(opts._[1] || 'list').toLowerCase();
        if (sub === 'start') await cmdNetworkStart(opts);
        else if (sub === 'stop') await cmdNetworkStop(opts);
        else if (sub === 'list') await cmdNetworkList(opts);
        else if (sub === 'detail') await cmdNetworkDetail(opts);
        else if (sub === 'body') await cmdNetworkBody(opts);
        else if (sub === 'har') await cmdNetworkHar(opts);
        else if (sub === 'clear') await cmdNetworkClear(opts);
        else {
          console.error(`未知 network 子命令：${sub}`);
          process.exitCode = 3;
        }
        break;
      }
      case 'console': await cmdConsole(opts); break;
      case 'perf': await cmdPerf(opts); break;
      case 'intercept': await cmdIntercept(opts); break;
      case 'viewport': await cmdViewport(opts); break;
      case 'device': await cmdDevice(opts); break;
      case 'trace': await cmdTrace(opts); break;
      case 'dialog': await cmdDialog(opts); break;
      case 'help':
      case '--help':
      case '-h':
        console.log(USAGE);
        break;
      default:
        console.error(`未知命令：${command}\n`);
        console.log(USAGE);
        process.exitCode = 3;
    }
  } catch (e) {
    const err: any = e || {};
    console.error(`[chrome-bridge] ${err.message || err}`);

    if (err.data && Array.isArray(err.data.browsers) && err.data.browsers.length) {
      console.error('当前已连接：');
      console.error(formatBrowserList(err.data.browsers));
      console.error('请加 --browser <clientId|名称|序号> 指定目标。');
    }
    process.exitCode = 1;
  }
}

main();
