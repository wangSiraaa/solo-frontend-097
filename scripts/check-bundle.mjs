/**
 * 首包预算校验：
 *  - 点开甘特后异步加载的排布引擎包 web/gantt/engine.js 必须 <= 123 KB（按 123*1024 字节计）
 *  - 首屏入口资源（index.html / app.js / styles.css）合计保持轻量
 *  - 入口 HTML 不得直接 import / preload 引擎包（必须由 app.js 动态 import）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIMIT = 123 * 1024;

function size(rel) {
  const p = path.join(root, rel);
  return fs.existsSync(p) ? fs.statSync(p).size : -1;
}

const engineSize = size('web/gantt/engine.js');
const entryResources = ['web/index.html', 'web/app.js', 'web/styles.css'].map((f) => ({ f, bytes: size(f) }));
const entryTotal = entryResources.reduce((s, x) => s + x.bytes, 0);
const html = fs.readFileSync(path.join(root, 'web/index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(root, 'web/app.js'), 'utf8');

const checks = [
  {
    name: '异步排布引擎包 <= 123 KB',
    pass: engineSize > 0 && engineSize <= LIMIT,
    detail: `web/gantt/engine.js = ${(engineSize / 1024).toFixed(2)} KiB（上限 123 KiB / ${LIMIT} B）`,
  },
  {
    name: '首屏入口三件套合计 <= 60 KB',
    pass: entryTotal <= 60 * 1024,
    detail: entryResources.map((x) => `${x.f}=${(x.bytes / 1024).toFixed(1)}KiB`).join('，') + `，合计 ${(entryTotal / 1024).toFixed(1)} KiB`,
  },
  {
    name: 'index.html 未静态引用引擎包',
    pass: !/gantt\/engine\.js/.test(html),
    detail: '引擎仅由 app.js 在点击后动态 import',
  },
  {
    name: 'app.js 存在动态 import 引擎包',
    pass: /import\(['"]\/gantt\/engine\.js['"]\)/.test(appJs),
    detail: "await import('/gantt/engine.js')",
  },
  {
    name: '引擎为零依赖单文件（无 import 外部包）',
    pass: !/^\s*import\s.+from\s+['"](?!\.)/m.test(fs.readFileSync(path.join(root, 'web/gantt/engine.js'), 'utf8')),
    detail: 'engine.js 不依赖任何 npm 包，可被 Node 与浏览器直接加载',
  },
];

let failed = 0;
console.log('\n=== 首包预算校验 ===');
for (const c of checks) {
  console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}\n       ${c.detail}`);
  if (!c.pass) failed += 1;
}
if (failed) {
  console.error(`\n${failed} 项包体/加载方式检查未通过`);
  process.exit(1);
}
console.log('\n包体预算全部通过\n');
