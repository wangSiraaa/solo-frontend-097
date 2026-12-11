/**
 * 无 root 环境下为 Playwright Chromium 补齐系统共享库：
 * 优先复用已解压的本地库前缀；否则用 apt-get download-only + dpkg-deb -x
 * 把依赖解到 os.tmpdir()/hsr-browserlibs/root，并返回 LD_LIBRARY_PATH。
 * 有系统级 Chromium 依赖时本函数直接快速返回，不产生任何下载。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PACKAGES = [
  'libnss3', 'libnspr4', 'libatk1.0-0', 'libatk-bridge2.0-0', 'libatspi2.0-0',
  'libcups2', 'libdrm2', 'libxkbcommon0', 'libxcomposite1', 'libxdamage1',
  'libxfixes3', 'libxrandr2', 'libgbm1', 'libasound2', 'libx11-xcb1', 'libxcb1',
  'libxext6', 'libxrender1', 'libxtst6', 'libxi6', 'libxss1', 'libxinerama1',
  'libxcursor1', 'libdbus-1-3', 'libglib2.0-0', 'libexpat1', 'libfontconfig1',
  'libcairo2', 'libpango-1.0-0', 'libpangocairo-1.0-0', 'libgtk-3-0',
];

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} 失败（exit=${r.status}）`);
}

function chromeWorks(chromePath, libPath) {
  const r = spawnSync(chromePath, ['--version'], {
    env: { ...process.env, LD_LIBRARY_PATH: libPath || process.env.LD_LIBRARY_PATH || '' },
    encoding: 'utf8',
  });
  return r.status === 0 && /Chromium/i.test(r.stdout || r.stderr || '');
}

/**
 * 确保浏览器有中文字体（无 CJK 字体时截图/部分文本渲染为豆腐块）。
 * 优先使用系统/用户字体；缺失时用户态下载 fonts-wqy-zenhei 并装入 ~/.local/share/fonts。
 * 失败不阻断验收（DOM 文本与几何断言不依赖字形）。
 */
export function ensureCjkFonts() {
  const home = process.env.HOME || os.homedir();
  const userFontDir = path.join(home, '.local', 'share', 'fonts');
  const hasUserCjk = fs.existsSync(userFontDir) &&
    fs.readdirSync(userFontDir).some((f) => /wqy|noto.*cjk|source.*han|simhei|simsun/i.test(f));
  const fc = spawnSync('fc-list', [':lang=zh', 'family'], { encoding: 'utf8' });
  const hasSystemCjk = fc.status === 0 && /WenQuanYi|Noto (Sans|Serif) CJK|Source Han|SimHei|SimSun/i.test(fc.stdout || '');
  if (hasUserCjk || hasSystemCjk) return true;

  try {
    const base = path.join(os.tmpdir(), 'hsr-browserlibs');
    const lists = path.join(base, 'apt', 'lists');
    const cache = path.join(base, 'apt', 'cache');
    const archives = path.join(cache, 'archives');
    fs.mkdirSync(path.join(lists, 'partial'), { recursive: true });
    fs.mkdirSync(path.join(archives, 'partial'), { recursive: true });
    fs.mkdirSync(userFontDir, { recursive: true });
    const aptOpts = [
      '-o', `Dir::State::Lists=${lists}`,
      '-o', `Dir::Cache=${cache}`,
      '-o', `Dir::Cache::Archives=${archives}`,
      '-o', 'Debug::NoLocking=true',
    ];
    console.log('[browser-fonts] 未检测到中文字体，下载 fonts-wqy-zenhei 到用户字体目录…');
    run('apt-get', ['update', ...aptOpts]);
    run('apt-get', ['install', '--download-only', '-y', '--no-install-recommends', ...aptOpts, 'fonts-wqy-zenhei']);
    for (const deb of fs.readdirSync(archives).filter((f) => /wqy-zenhei/.test(f))) {
      const extractRoot = path.join(base, 'fontroot');
      fs.mkdirSync(extractRoot, { recursive: true });
      run('dpkg-deb', ['-x', path.join(archives, deb), extractRoot]);
      const fontFiles = [];
      const walk = (d) => {
        for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, ent.name);
          if (ent.isDirectory()) walk(p);
          else if (/\.(ttc|ttf|otf)$/i.test(ent.name)) fontFiles.push(p);
        }
      };
      walk(extractRoot);
      for (const f of fontFiles) fs.copyFileSync(f, path.join(userFontDir, path.basename(f)));
    }
    spawnSync('fc-cache', ['-f', userFontDir], { stdio: 'ignore' });
    return true;
  } catch (err) {
    console.warn('[browser-fonts] 中文字体准备失败（不影响数值验收）：', err.message);
    return false;
  }
}

export function ensureBrowserLibraries(chromePath) {
  const triplet = process.arch === 'arm64' ? 'aarch64-linux-gnu' : 'x86_64-linux-gnu';
  const base = path.join(os.tmpdir(), 'hsr-browserlibs');
  const root = path.join(base, 'root');
  const candidates = [
    '/tmp/browserlibs/root/usr/lib/aarch64-linux-gnu',
    '/tmp/browserlibs/root/usr/lib/x86_64-linux-gnu',
    '/tmp/browserlibs/root/lib/aarch64-linux-gnu',
    '/tmp/browserlibs/root/lib/x86_64-linux-gnu',
    path.join(root, 'usr/lib', triplet),
    path.join(root, 'lib', triplet),
  ];
  const existing = candidates.filter((d) => fs.existsSync(d));
  const libPath = existing.join(':');
  if (chromeWorks(chromePath, libPath)) return libPath;

  // 本地前缀不可用：下载并解压（Debian/Ubuntu apt 源；无需 root）
  const lists = path.join(base, 'apt', 'lists');
  const cache = path.join(base, 'apt', 'cache');
  const archives = path.join(cache, 'archives');
  fs.mkdirSync(path.join(lists, 'partial'), { recursive: true });
  fs.mkdirSync(path.join(archives, 'partial'), { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  const aptOpts = [
    '-o', `Dir::State::Lists=${lists}`,
    '-o', `Dir::Cache=${cache}`,
    '-o', `Dir::Cache::Archives=${archives}`,
    '-o', 'Debug::NoLocking=true',
  ];
  console.log('[browser-libs] 正在更新 apt 索引并下载 Chromium 依赖（用户态解压）…');
  run('apt-get', ['update', ...aptOpts]);
  run('apt-get', ['install', '--download-only', '-y', '--no-install-recommends', ...aptOpts, ...PACKAGES]);
  const debs = fs.readdirSync(archives).filter((f) => f.endsWith('.deb'));
  for (const deb of debs) run('dpkg-deb', ['-x', path.join(archives, deb), root]);
  const dirs = candidates.filter((d) => fs.existsSync(d));
  const resolved = dirs.join(':');
  if (!chromeWorks(chromePath, resolved)) {
    throw new Error('Chromium 依赖库准备后仍无法启动；请在有 root 的环境执行 `npx playwright install-deps chromium`');
  }
  return resolved;
}
