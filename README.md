# 高铁客运站股道时刻甘特弹性折栏墙 + 股道调配服务

面向高铁枢纽综控大厅的单机可启系统：32 条站台股道、全天 895 趟列车在启服时由**固定 seed 的确定性随机流**现算生成；同一套运行图包含 R1/R2 两个修订版本。前端在超宽拼接大屏、普通宽屏、横屏/竖屏平板与站台手机屏之间任意切换，保证**条块零叠压、绝不横向溢出、切屏重排 P90 < 20 ms、八连切回收后堆增 < 12 MB**；下游调配服务对每一张调单独立审核**联锁施工闭锁态**与**咽喉剩余接发额度**，单据创建即冻结。

- 运行时**零第三方依赖**（Node ≥ 18 内置 `http/fs/path`），`npm start` 即可单机启动。
- 仅验收脚本使用 Playwright（devDependency，仅 `scripts/verify-browser.mjs` 需要）。

## 快速开始

```bash
npm start                 # 默认 0.0.0.0:3000，可用 PORT=8080 HOST=127.0.0.1 npm start
# 打开 http://127.0.0.1:3000/            首屏仅股道索引，点“打开时刻甘特”才异步加载引擎
# 旧版缺陷复现页 http://127.0.0.1:3000/legacy.html
```

一键跑全部验收（包体预算 → node:test → 几何基准 → API 场景 → 真机 Chromium）：

```bash
npm run verify
# 或分项：
npm run verify:bundle     # 引擎包 ≤ 123KB、首屏不静态引用引擎
npm test                  # 23 个 node:test（几何防撞不变量 + 调配冻结语义）
npm run verify:layout     # 13 个宽度 × 160 次批量几何 P90 与零叠压不变量
npm run verify:api        # 28 项调配端到端场景（自启 3210 端口服务）
npm run verify:browser    # 33 项真机 Playwright 验收（自启 3211 端口服务）
```

> 无 root 的 Linux 容器里跑浏览器验收时，`scripts/ensure-browser-libs.mjs` 会自动把 Chromium 缺失的系统库与中文字体以用户态 `apt download + dpkg-deb -x` 方式解到临时目录并注入 `LD_LIBRARY_PATH`；也可自行 `npx playwright install chromium` 并安装系统依赖。

## 仓库结构（仅源码与依赖配置）

```
package.json / package-lock.json   依赖配置（运行时无依赖；Playwright 仅验收用）
server/
  rng.js        确定性随机流（mulberry32 + FNV 派生子流）
  model.js      32 股道/南北两场双咽喉、895 车次×2 版本、闭锁/额度工况、仿真注入与重置
  allocator.js  独立审核（INTERLOCK_LOCK / THROAT_QUOTA）、冻结单据
  index.js      零依赖 HTTP 服务：/api/* + 静态资源 + 防穿越 + 单据写保护
web/
  index.html    入口：首屏只有股道索引；甘特视图/调配面板/台账抽屉骨架
  styles.css    外壳设计系统、弹性网格折栏、容器查询断点、调配端/抽屉/仿真台
  app.js        索引渲染、仿真控制、点击后动态 import 引擎、点选调单闭环、台账
  gantt/engine.js  异步排布引擎包（约 20 KiB，零依赖单文件；纯几何可被 Node 直接 benchmark）
  legacy.html / legacy.css / legacy.js  旧版缺陷复现页（死像素列宽+交叉读写+单泳道互压）
scripts/        check-bundle / bench-layout / verify-api / verify-browser / ensure-browser-libs
test/           layout.test.js（16 项几何）+ allocator.test.js（7 项调配）
reports/        验收产物（JSON + 截图，.gitignore，由脚本重新生成）
```

## 架构取舍：两条折栏防撞路子的落地方式

题目给出的两条路子在本系统中**分层并用、各取所长**：

1. **声明流（容器查询 + 弹性网格）负责外壳折栏**：股道索引使用 `repeat(auto-fill, minmax(...))` 弹性网格自动规整折行；甘特页外壳以 `#ganttView { container-type: inline-size }` + `@container` 在 ≤979px 时把 372px 调配侧栏变为底部弹层（不挤压甘特几何，避免切屏引起图表重排抖动）；引擎内部再以 `.wg-root` 为容器，按槽宽切换 96/62/48px 标签列。脚本极轻、首帧稳妥。
2. **测算流（单帧量取 + 批量泳道坐标）负责甘特防撞与密度**：`ResizeObserver` 回调经 rAF 合并，每一帧只**统一量取一次时间槽 `clientWidth`**，随后纯函数 `computeGanttLayout` 一次性算出全部车次的 `x/y/w/泳道/行高`，再批量写 `transform/width`——循环中绝不交叉读写布局样式。同股道密插车次用区间贪心分配子泳道（含 2px 安全间隙与 10px 最小可点宽度），块矩形在数学上绝不相交，行高随最大泳道数自动撑高；超宽屏几乎全单泳道（密度贴车流），390px 竖屏最多 5 条泳道、墙高约 2.8kpx（纵向滚动，横向永不溢出）。

**抖动控制**：同宽幂等跳过、rAF 单帧合并、块节点按车次复用（切屏只改 transform/width，不重建 DOM）、整墙一个事件委托、RO 与 rAF 句柄可销毁。

旧版对照页刻意保留三类老缺陷用于验收第一项的“先重现”：时间列写死 `6px/分`（舞台 8726px，宽屏即横溢 7374px）；resize + ResizeObserver + rAF/setTimeout 多调度交叉逐块 `getBoundingClientRect` 强算（一次竖屏切换 28 轮、25955 次强制回流）；窄屏仍套写死 58px 最小块宽且单泳道无分配——实测竖屏 **5176 对色块互压、32 行全部中招、相邻轮次最大跳变 519.9px**。

## HTTP API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 健康检查 |
| GET | `/api/meta` | 站点/seed/版本/股道数/引擎包预算 |
| GET | `/api/versions` | R1 初始图、R2 午间修订图 |
| GET | `/api/tracks` | 股道索引 + 服务端权威实时状态（闭锁/咽喉余量/可排） |
| GET | `/api/state` | 工况修订号 `revision`、联锁闭锁表、双咽喉额度 |
| GET | `/api/timetable?version=R1|R2` | 全天车次（分钟级到发、车型、区间、现图股道） |
| POST | `/api/allocate` | `{trainNo,version,targetTrackId,expectedStateRevision?,clientSnapshot?}`；返回**已冻结单据**（批准/拒批均 201，`decision` 区分） |
| GET | `/api/orders`、`GET /api/orders/:id` | 台账只读 |
| PATCH/PUT/DELETE | `/api/orders/:id`、POST `/api/orders` | 一律 `405 ORDER_FROZEN` |
| POST | `/api/admin/state` | 验收仿真：`{locks:{'05G':true|false|'原因'}, throatQuota:{'TH-N':0}}`，每次推进 revision |
| POST | `/api/admin/reset` | 恢复确定性种子工况（**不清除订单台账**） |

审核语义：服务端只认 `model.state` 实时工况，客户端上报的 `clientSnapshot`（含自报闭锁/额度）仅记录、`clientAuditTrusted:false`；`expectedStateRevision` 落后时响应 `audit.staleSnapshot=true`，但仍按最新工况独立裁决。闭锁优先于额度出码（`INTERLOCK_LOCK`、`THROAT_QUOTA`）。同一车次在 R1/R2 可分别出单（如主角 `C1010`：R1 在 03G，R2 修订改走南场 21G 并顺延 12 分钟；可对两版各提一张单）。

## 验收结果（本机实测，seed=20261211，895 车次 × 2 版本 / 32 股道）

`npm run verify` 全链路退出码 0：

| 验收项 | 阈值 | 实测 |
|---|---|---|
| 异步排布引擎包体积 | ≤ 123 KB | **19.5 KiB**（19,983 B），点击后才动态 import |
| 首屏形态 | 仅股道索引、不载引擎 | 32 张索引卡；`engine.js` 资源请求数 0；甘特视图 hidden |
| 旧版缺陷重现 | 互压/横滚/剧跳可复现 | 竖屏互压 **5176 对 / 32 行**，横溢 **8350px**，28 轮重算、25955 次强制回流、最大跳变 **519.9px** |
| 现代版 8 屏连切（5120→390） | 每屏零叠压、零横溢、块可见 | 8/8 屏 DOM 两两叠压 **0**、几何叠压 0、`scrollWidth-clientWidth=0`、零尺寸块 0 |
| 切屏 settle 稳定性 | 无反馈循环、累计偏移极微 | 390px 静止 320ms 前 60 块坐标 **最大漂移 0px**，重排计数 9→9 不增长 |
| 八连切 + 双 GC 堆增 | ≤ 12 MB | **+0.14 MB**（1.87→2.02 MB） |
| 真实切屏重排 P90（34 个真实 resize 样本，含 DOM 批量写） | < 20 ms | **P90 3.6 ms，max 5.4 ms**；纯几何 P90 0.21 ms |
| 调配端四场景 | 换版/滞后快照/闭锁/额归零/冻结 | API **28/28**；真机浏览器检查 **33/33**（含 UI 批准移块、闭锁拒批、版本切换、控制台零错误） |
| 历史单据冻结 | 改删拒绝、内容不变 | PATCH/PUT/DELETE 均 405；全部工况操作后 O1/O2 重读与创建快照逐字节一致；对象 `Object.freeze` 深冻结 |

证据产物：`reports/browser-verification.json`、`reports/api-verification.json`、`reports/layout-bench.json` 与截图（`legacy-portrait-390.png`、`modern-wall-5120.png`、`modern-portrait-390.png`、`modern-alloc-approved.png`、`index-track-index.png` 等）。

## 确定性说明

`SEED` 环境变量（默认 20261211）决定全部随机流：股道序列按 `hash(seed:track:<code>)` 派生独立子流，R2 修订由 `hash(seed:revision:R2)` 派生。同 seed 任意次启服、任意验收脚本各自起服，拿到的运行图逐字节一致；三项并行检验因此基于同一份客运运行图。
