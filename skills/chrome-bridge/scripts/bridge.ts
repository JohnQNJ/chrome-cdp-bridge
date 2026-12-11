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
import { spawn, spawnSync, execSync } from 'node:child_process';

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
  started: boolean;
  health: Health;
  dir: string;
  pid?: number;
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

function installDeps(dir: string): void {
  if (fs.existsSync(path.join(dir, 'node_modules', 'ws'))) return;

  console.error('[chrome-bridge] 首次运行，正在安装依赖 ws ...');
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const r = spawnSync(npm, ['install', '--omit=dev', '--no-audit', '--no-fund'], {
    cwd: dir,
    stdio: 'inherit',
    shell: process.platform === 'win32'
  });
  if (r.status !== 0) {
    throw new Error('npm install 失败，请手动在 scripts 目录运行 npm install');
  }
}

async function startServer(dir: string): Promise<ServerInfo> {
  installDeps(dir);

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
    if (h) return { started: true, health: h, pid: child.pid, dir };
  }

  throw new Error(`桥接服务启动失败，请查看 ${path.join(logs, 'server.err.log')}`);
}

async function ensureServer(): Promise<ServerInfo> {
  const dir = findBridgeDir();
  if (!dir) {
    throw new Error(
      '找不到 chrome-bridge 服务端（server.js）。请先运行 npm run build，或设置 CHROME_BRIDGE_DIR。'
    );
  }

  let h = await health();

  // 旧版服务只返回 extensionConnected，没有 browsers 数组。
  if (h && !Array.isArray(h.browsers)) {
    const pid = findPidOnPort(PORT);
    if (pid) {
      console.error(`[chrome-bridge] 检测到旧版桥接服务 (PID ${pid})，正在重启 ...`);
      await stopPid(pid);
    }
    h = null;
  }

  if (h) return { started: false, health: h, dir };
  return await startServer(dir);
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
  const srv = await ensureServer();
  const h = await waitForReady(srv.health, srv);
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
  const booleans = new Set(['json', 'full', 'open', 'no-await', 'full-page', 'bypass-cache']);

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
  node bridge.js ensure [--browser <sel>] [--json] [--full] [--open]
  node bridge.js status [--json]
  node bridge.js env [--browser <sel>] [--json] [--full]
  node bridge.js tabs [--browser <sel>] [--query <json|@file>] [--json]
  node bridge.js cdp --tab <id> --method <method> [--params <json|@file>] [--browser <sel>]
  node bridge.js eval --tab <id> --expression "<js>" [--browser <sel>] [--no-await]
  node bridge.js navigate --tab <id> --url <url> [--browser <sel>]
  node bridge.js reload --tab <id> [--bypass-cache] [--browser <sel>]
  node bridge.js screenshot --tab <id> [--file out.png] [--full-page] [--browser <sel>]
  node bridge.js send '<json body>' | send --body-file <file>

浏览器选择器 <sel>：clientId、名称（如 Edge / "Chrome #2"）或序号（1、2）。
多浏览器同时在线时必须指定 --browser。

JSON 参数也可以写成 --query-file/--params-file <file>，或用 @file 从文件读取。
`;

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const command = opts._[0] || 'ensure';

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
