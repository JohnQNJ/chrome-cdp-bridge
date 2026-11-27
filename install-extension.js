#!/usr/bin/env node
/**
 * install-extension.js · 一键启动 Chrome 并加载本扩展
 * ---------------------------------------------------------------------------
 * 为什么需要“脚本安装”：
 *   Chrome 不允许第三方程序静默把扩展装进用户正在使用的默认配置。
 *   但 Chrome 仍然支持启动参数 `--load-extension=<扩展目录>`，
 *   在「独立配置目录」下启动时可以把扩展直接加载进来。
 *
 * 本脚本做三件事：
 *   1. 检查并（必要时）后台启动桥接服务 server.js
 *   2. 用独立配置目录 .chrome-profile 启动 Chrome，并加载 extension/
 *   3. 轮询 /health，确认扩展确实连上了桥接服务
 *
 * 用法：
 *   node install-extension.js
 *   node install-extension.js --url=https://www.bilibili.com
 *   node install-extension.js --profile=./my-profile --chrome="C:\path\to\chrome.exe"
 *   node install-extension.js --no-bridge          # 不自动启动桥接服务
 *
 * 说明：
 *   - 独立配置目录是全新的 Chrome 环境，首次需要重新登录网站。
 *   - 每次运行本脚本都会带上 --load-extension，因此扩展始终可用。
 *
 * ⚠️ 重要（2026 年实测，Chrome 158）：
 *   Google 官方（branded）Chrome 从 137 起移除了 --load-extension，
 *   传入后会被忽略，仅在日志里打印：
 *     "--load-extension is not allowed in Google Chrome, ignoring"
 *   因此本脚本只在 Chromium / Chrome for Testing 上真正生效。
 *   在官方 Chrome 上请改用 chrome://extensions 手动「加载已解压的扩展程序」，
 *   或使用企业策略 ExtensionSettings 强制安装。
 * ---------------------------------------------------------------------------
 */

'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');

// ---- 常量 -----------------------------------------------------------------
const ROOT = __dirname;                                   // 项目根目录
const EXT_DIR = path.join(ROOT, 'extension');             // 扩展目录
const DEFAULT_PROFILE = path.join(ROOT, '.chrome-profile'); // 默认独立配置目录
const BRIDGE_HOST = '127.0.0.1';
const BRIDGE_PORT = Number(process.env.BRIDGE_PORT || 8765);

// ---- 小工具 ---------------------------------------------------------------

/** 等待指定毫秒 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 打印帮助 */
function printHelp() {
  console.log(`
用法: node install-extension.js [选项]

选项:
  --profile=<目录>   指定 Chrome 配置目录（默认 ./.chrome-profile）
  --chrome=<路径>    指定 chrome.exe 路径（默认自动查找）
  --url=<地址>       启动后打开的页面（默认 about:blank）
  --no-bridge        不自动启动桥接服务
  --wait=<秒>        等待扩展连接的超时时间（默认 20 秒）
  -h, --help         显示本帮助
`);
}

/**
 * 解析命令行参数。
 * 支持 --key=value 形式，简单直观，无需额外依赖。
 */
function parseArgs(argv) {
  const out = {
    profile: DEFAULT_PROFILE,
    url: 'about:blank',
    chrome: null,
    bridge: true,
    wait: 20
  };

  for (const a of argv.slice(2)) {
    if (a === '-h' || a === '--help') { printHelp(); process.exit(0); }
    else if (a.startsWith('--profile=')) out.profile = path.resolve(a.slice('--profile='.length));
    else if (a.startsWith('--chrome=')) out.chrome = a.slice('--chrome='.length);
    else if (a.startsWith('--url=')) out.url = a.slice('--url='.length);
    else if (a.startsWith('--wait=')) out.wait = Number(a.slice('--wait='.length));
    else if (a === '--no-bridge') out.bridge = false;
    else {
      console.warn(`[warn] 忽略未知参数: ${a}`);
    }
  }
  return out;
}

/**
 * 查找 Chrome 可执行文件。
 * 优先使用用户显式传入的路径，否则按平台常见位置依次探测。
 */
function findChrome(explicit) {
  if (explicit) {
    if (fs.existsSync(explicit)) return explicit;
    throw new Error(`指定的 Chrome 不存在: ${explicit}`);
  }

  const env = process.env;
  const candidates = [];

  if (process.platform === 'win32') {
    candidates.push(
      path.join(env['ProgramFiles'] || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(env['LOCALAPPDATA'] || '', 'Google\\Chrome\\Application\\chrome.exe')
    );
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser'
    );
  }

  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }

  throw new Error('未找到 Chrome，请用 --chrome=<路径> 指定');
}

/**
 * 请求桥接服务的 /health。
 * 服务未启动时返回 null（而不是抛错），方便调用方判断。
 */
function health() {
  return new Promise((resolve) => {
    const req = http.get(
      { host: BRIDGE_HOST, port: BRIDGE_PORT, path: '/health', timeout: 1500 },
      (res) => {
        let body = '';
        res.on('data', (d) => { body += d; });
        res.on('end', () => {
          try { resolve(JSON.parse(body)); } catch { resolve(null); }
        });
      }
    );
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

/**
 * 以独立进程后台启动桥接服务。
 * 用 detached + unref，使其不随本脚本退出而结束。
 * 标准输出/错误追加写入 server.log / server.err.log。
 */
function startBridge() {
  const out = fs.openSync(path.join(ROOT, 'server.log'), 'a');
  const err = fs.openSync(path.join(ROOT, 'server.err.log'), 'a');

  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    detached: true,
    stdio: ['ignore', out, err]
  });
  child.unref();
}

// ---- 主流程 ---------------------------------------------------------------
(async () => {
  const opts = parseArgs(process.argv);

  // 0. 基本校验
  if (!fs.existsSync(path.join(EXT_DIR, 'manifest.json'))) {
    throw new Error(`扩展目录无效（缺少 manifest.json）: ${EXT_DIR}`);
  }
  const chrome = findChrome(opts.chrome);

  // 1. 确保桥接服务在运行
  if (opts.bridge) {
    let h = await health();
    if (h) {
      console.log('[1/3] 桥接服务已在运行');
    } else {
      console.log('[1/3] 启动桥接服务...');
      startBridge();
    }

    // 最多等 6 秒，确认端口可用
    for (let i = 0; i < 20 && !h; i++) {
      await sleep(300);
      h = await health();
    }
    if (!h) throw new Error('桥接服务启动失败，请查看 server.err.log');
  } else {
    console.log('[1/3] 跳过桥接服务启动（--no-bridge）');
  }

  // 2. 启动 Chrome（独立配置 + 加载扩展）
  fs.mkdirSync(opts.profile, { recursive: true });
  console.log(`[2/3] 启动 Chrome`);
  console.log(`      可执行文件: ${chrome}`);
  console.log(`      配置目录  : ${opts.profile}`);
  console.log(`      扩展目录  : ${EXT_DIR}`);

  const chromeArgs = [
    `--user-data-dir=${opts.profile}`,   // 独立配置，避免与日常 Chrome 冲突
    `--load-extension=${EXT_DIR}`,       // 关键：启动时加载扩展
    '--no-first-run',                    // 跳过首次运行引导
    '--no-default-browser-check',        // 跳过“设为默认浏览器”提示
    opts.url                             // 启动后打开的页面
  ];

  const child = spawn(chrome, chromeArgs, { detached: true, stdio: 'ignore' });
  child.unref();

  // 3. 轮询确认扩展连上桥接服务
  console.log('[3/3] 等待扩展连接...');
  const deadline = Date.now() + opts.wait * 1000;
  let connected = false;

  while (Date.now() < deadline) {
    const h = await health();
    if (h && h.extensionConnected) { connected = true; break; }
    await sleep(500);
  }

  if (connected) {
    console.log('✅ 扩展已加载并成功连接桥接服务');
    process.exit(0);
  } else {
    console.error('⚠️ 等待超时：扩展未连接。');
    console.error('   排查：打开 chrome://extensions 确认扩展已启用；查看 server.log / server.err.log');
    process.exit(1);
  }
})().catch((e) => {
  console.error('❌ ' + (e && e.message ? e.message : e));
  process.exit(1);
});
