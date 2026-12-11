/**
 * build.mts · 构建脚本
 * ---------------------------------------------------------------------------
 * 把 TypeScript 源码编译成「生产环境用的紧凑 JS（无注释）」，输出到 output/：
 *
 *   output/
 *   ├── extension/                 浏览器扩展（background.js / popup.js / 静态资源）
 *   └── skills/chrome-bridge/      Agent skill（SKILL.md + scripts + vendored ws）
 *
 * 用法：
 *   node build.mts            生产构建（压缩、去注释，并打包 zip）
 *   node build.mts --dev      开发构建（不压缩、含 sourcemap）
 *   node build.mts --link     只重建 .opencode/skills 的目录联接
 *   node build.mts --clean    只清空 output/
 *
 * 产物：
 *   output/extension/                  浏览器扩展
 *   output/skills/chrome-bridge/       Agent skill
 *   output/chrome-bridge-extension.zip 扩展压缩包（Releases 用）
 *   output/chrome-bridge-skills.zip    技能压缩包（Releases 用）
 *
 * 依赖：esbuild（转译 + 压缩）、adm-zip（打包）、Node 内置 fs/path/child_process。
 * ---------------------------------------------------------------------------
 */

import { build } from 'esbuild';
import AdmZip from 'adm-zip';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(ROOT, 'output');

const SRC_EXT = path.join(ROOT, 'chrome-bridge-extension');
const SRC_SKILL = path.join(ROOT, 'skills', 'chrome-bridge');

const OUT_EXT = path.join(OUT, 'extension');
const OUT_SKILL = path.join(OUT, 'skills', 'chrome-bridge');
const OUT_SCRIPTS = path.join(OUT_SKILL, 'scripts');

const ZIP_EXT = path.join(OUT, 'chrome-bridge-extension.zip');
const ZIP_SKILL = path.join(OUT, 'chrome-bridge-skills.zip');

const dev = process.argv.includes('--dev');
const linkOnly = process.argv.includes('--link');
const cleanOnly = process.argv.includes('--clean');

// ---------------------------------------------------------------------------
// 文件工具
// ---------------------------------------------------------------------------

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function rmrf(p: string): void {
  let last: unknown;
  // Windows 上进程刚退出时目录句柄可能还未释放，重试几次
  for (let i = 0; i < 6; i++) {
    try {
      fs.rmSync(p, { recursive: true, force: true });
      return;
    } catch (e) {
      last = e;
      sleepSync(250);
    }
  }
  throw last;
}

function ensureDir(p: string): void {
  fs.mkdirSync(p, { recursive: true });
}

function copyFile(src: string, dest: string): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function copyDir(src: string, dest: string): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, { recursive: true });
}

/**
 * 构建前停掉正在运行的桥接服务。
 * 服务是用 cwd=output/skills/chrome-bridge/scripts 启动的，Windows 会锁定该目录，
 * 不先停掉就无法清理 output。
 */
function stopBridgeIfRunning(): void {
  const port = Number(process.env.BRIDGE_PORT || 8765);
  let pid: number | null = null;
  try {
    if (process.platform === 'win32') {
      const out = execSync('netstat -ano -p tcp', { encoding: 'utf8' });
      const line = out
        .split(/\r?\n/)
        .find((l) => l.includes(`:${port}`) && /LISTENING/i.test(l));
      if (line) pid = Number(line.trim().split(/\s+/).pop());
    } else {
      const out = execSync(`lsof -ti tcp:${port}`, { encoding: 'utf8' }).trim();
      if (out) pid = Number(out.split(/\s+/)[0]);
    }
  } catch {
    /* 忽略 */
  }

  if (!pid) return;
  try {
    console.log(`[build] 停止占用 ${port} 的桥接服务 (PID ${pid})`);
    if (process.platform === 'win32') execSync(`taskkill /PID ${pid} /F`, { stdio: 'ignore' });
    else process.kill(pid, 'SIGKILL');
  } catch {
    /* 进程可能刚好退出 */
  }
}

/**
 * 把一个目录打包成 zip，压缩包内保留一个顶层目录名。
 * 例如 zipFolder(output/extension, x.zip, 'chrome-bridge-extension')
 * 解压后得到 chrome-bridge-extension/manifest.json ...
 */
function zipFolder(srcDir: string, zipPath: string, rootName: string): void {
  const zip = new AdmZip();
  zip.addLocalFolder(srcDir, rootName);
  zip.writeZip(zipPath);
}

/**
 * 把 .opencode/skills/chrome-bridge 指向构建产物，避免维护两份副本。
 * Windows 用目录联接（junction，无需管理员），其他平台用符号链接。
 */
function linkSkill(): void {
  // 默认指向工作区根目录的 .opencode/skills，可用 CHROME_BRIDGE_SKILLS_DIR 覆盖
  const skillsDir = process.env.CHROME_BRIDGE_SKILLS_DIR
    ? path.resolve(process.env.CHROME_BRIDGE_SKILLS_DIR)
    : path.join(ROOT, '..', '.opencode', 'skills');
  const link = path.join(skillsDir, 'chrome-bridge');
  ensureDir(skillsDir);

  // 只移除链接本身，避免误删链接指向的构建产物
  if (fs.existsSync(link)) {
    if (process.platform === 'win32') {
      try {
        execFileSync('cmd.exe', ['/c', 'rmdir', link], { stdio: 'ignore' });
      } catch {
        rmrf(link); // 真实目录（旧副本）
      }
    } else {
      rmrf(link);
    }
  }

  if (process.platform === 'win32') {
    execFileSync('cmd.exe', ['/c', 'mklink', '/J', link, OUT_SKILL], { stdio: 'inherit' });
  } else {
    fs.symlinkSync(OUT_SKILL, link, 'dir');
  }
  console.log(`[link] ${link} -> ${OUT_SKILL}`);
}

// ---------------------------------------------------------------------------
// 构建
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  if (cleanOnly) {
    rmrf(OUT);
    console.log(`[clean] ${OUT}`);
    return;
  }

  if (linkOnly) {
    linkSkill();
    return;
  }

  // 1. 停掉占用 output 的服务，再清空并准备输出目录
  stopBridgeIfRunning();
  rmrf(OUT);
  ensureDir(OUT_EXT);
  ensureDir(OUT_SCRIPTS);

  // 2. 公共编译选项：生产模式压缩、去注释；dev 模式保留 sourcemap
  const common = {
    minify: !dev,
    sourcemap: (dev ? 'inline' : false) as 'inline' | false,
    legalComments: 'none' as const,
    logLevel: 'warning' as const
  };

  // 3. 并行编译四个入口
  await Promise.all([
    // 扩展：打包成单文件经典脚本，Chrome 直接加载
    build({
      entryPoints: [path.join(SRC_EXT, 'background.ts')],
      outfile: path.join(OUT_EXT, 'background.js'),
      bundle: true,
      platform: 'browser',
      format: 'iife',
      target: ['chrome110'],
      ...common
    }),
    build({
      entryPoints: [path.join(SRC_EXT, 'popup.ts')],
      outfile: path.join(OUT_EXT, 'popup.js'),
      bundle: true,
      platform: 'browser',
      format: 'iife',
      target: ['chrome110'],
      ...common
    }),

    // 服务端 / CLI：CommonJS，ws 作为外部依赖（由下方 vendor）
    build({
      entryPoints: [path.join(SRC_SKILL, 'scripts', 'server.ts')],
      outfile: path.join(OUT_SCRIPTS, 'server.js'),
      bundle: false,
      platform: 'node',
      format: 'cjs',
      target: ['node18'],
      ...common
    }),
    build({
      entryPoints: [path.join(SRC_SKILL, 'scripts', 'bridge.ts')],
      outfile: path.join(OUT_SCRIPTS, 'bridge.js'),
      bundle: false,
      platform: 'node',
      format: 'cjs',
      target: ['node18'],
      ...common
    })
  ]);

  // 4. 复制静态资源
  copyFile(path.join(SRC_EXT, 'manifest.json'), path.join(OUT_EXT, 'manifest.json'));
  copyFile(path.join(SRC_EXT, 'popup.html'), path.join(OUT_EXT, 'popup.html'));

  copyFile(path.join(SRC_SKILL, 'SKILL.md'), path.join(OUT_SKILL, 'SKILL.md'));
  copyDir(path.join(SRC_SKILL, 'references'), path.join(OUT_SKILL, 'references'));
  copyFile(
    path.join(SRC_SKILL, 'scripts', 'package.json'),
    path.join(OUT_SCRIPTS, 'package.json')
  );

  // 5. vendor ws（1B）：离线也能启动服务
  const wsSrc = path.join(ROOT, 'node_modules', 'ws');
  if (!fs.existsSync(wsSrc)) {
    throw new Error('node_modules/ws 不存在，请先运行 npm install');
  }
  copyDir(wsSrc, path.join(OUT_SCRIPTS, 'node_modules', 'ws'));

  // 6. 重建 .opencode/skills 联接
  linkSkill();

  // 7. 打包两个压缩包（用于 GitHub Releases）
  zipFolder(OUT_EXT, ZIP_EXT, 'chrome-bridge-extension');
  zipFolder(OUT_SKILL, ZIP_SKILL, 'chrome-bridge');

  // 8. 输出摘要
  console.log('[build] 完成：');
  console.log(`  ${path.relative(ROOT, path.join(OUT_EXT, 'background.js'))}`);
  console.log(`  ${path.relative(ROOT, path.join(OUT_EXT, 'popup.js'))}`);
  console.log(`  ${path.relative(ROOT, path.join(OUT_SCRIPTS, 'server.js'))}`);
  console.log(`  ${path.relative(ROOT, path.join(OUT_SCRIPTS, 'bridge.js'))}`);
  console.log(`  ${path.relative(ROOT, path.join(OUT_SCRIPTS, 'node_modules', 'ws'))}/`);
  for (const z of [ZIP_EXT, ZIP_SKILL]) {
    console.log(`  ${path.relative(ROOT, z)} (${(fs.statSync(z).size / 1024).toFixed(1)} KB)`);
  }
  if (dev) console.log('[build] dev 模式：未压缩、含 sourcemap');
}

main().catch((e: unknown) => {
  const msg = e instanceof Error ? e.message : String(e);
  console.error('[build] 失败：' + msg);
  process.exit(1);
});
