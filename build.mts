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
 *   node build.mts            生产构建（压缩、去注释）
 *   node build.mts --dev      开发构建（不压缩、含 sourcemap）
 *   node build.mts --link     只重建 .opencode/skills 的目录联接
 *   node build.mts --clean    只清空 output/
 *
 * 依赖：esbuild（转译 + 压缩）、Node 内置 fs/path/child_process。
 * ---------------------------------------------------------------------------
 */

import { build } from 'esbuild';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(ROOT, 'output');

const SRC_EXT = path.join(ROOT, 'chrome-bridge-extension');
const SRC_SKILL = path.join(ROOT, 'skills', 'chrome-bridge');

const OUT_EXT = path.join(OUT, 'extension');
const OUT_SKILL = path.join(OUT, 'skills', 'chrome-bridge');
const OUT_SCRIPTS = path.join(OUT_SKILL, 'scripts');

const dev = process.argv.includes('--dev');
const linkOnly = process.argv.includes('--link');
const cleanOnly = process.argv.includes('--clean');

// ---------------------------------------------------------------------------
// 文件工具
// ---------------------------------------------------------------------------

function rmrf(p: string): void {
  fs.rmSync(p, { recursive: true, force: true });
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

  // 1. 清空并准备输出目录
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

  // 7. 输出摘要
  console.log('[build] 完成：');
  console.log(`  ${path.relative(ROOT, path.join(OUT_EXT, 'background.js'))}`);
  console.log(`  ${path.relative(ROOT, path.join(OUT_EXT, 'popup.js'))}`);
  console.log(`  ${path.relative(ROOT, path.join(OUT_SCRIPTS, 'server.js'))}`);
  console.log(`  ${path.relative(ROOT, path.join(OUT_SCRIPTS, 'bridge.js'))}`);
  console.log(`  ${path.relative(ROOT, path.join(OUT_SCRIPTS, 'node_modules', 'ws'))}/`);
  if (dev) console.log('[build] dev 模式：未压缩、含 sourcemap');
}

main().catch((e: unknown) => {
  const msg = e instanceof Error ? e.message : String(e);
  console.error('[build] 失败：' + msg);
  process.exit(1);
});
