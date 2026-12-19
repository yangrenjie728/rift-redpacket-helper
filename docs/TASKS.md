# 任务认领看板（TASKS）

> **协作规则**：开始任何任务前，务必先 `git pull --rebase origin main`，将你要做的任务状态改为 `IN_PROGRESS` 并写上你的名字与分支名，**先 commit + push 占坑再写代码**。完成后改为 `DONE` 并更新 [STATUS.md](./STATUS.md)。

## 状态图例
- `TODO`：未认领，前置依赖满足后可直接认领
- `IN_PROGRESS`：开发中（**请勿重复开发**）
- `DONE`：已完成并合并推送到 `main`
- `BLOCKED`：受阻（需在备注写明原因）

---

## v1.0 核心开发任务表

| Task ID | 任务名称 | 归属目录 | 前置依赖 | 状态 | 认领人 | 分支 / Commit | 核心验收标准 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **T00** | PRD 定稿（含 PDF）+ 多 Codex 协作规范搭建 | `docs/`, `AGENTS.md`, `README.md` | 无 | `DONE` | Sal / Antigravity | `main` | 完成 `PRD.md`、`PRD_BRIEF.md`、2 页 PDF、`AGENTS.md`、`TASKS.md`、`STATUS.md` |
| **T01** | 工程脚手架 + 共享数据契约 & 配置 Schema | 根目录, `src/shared/` | T00 | `DONE` | Sal / Codex | [afd55a0](https://github.com/yangrenjie728/rift-redpacket-helper/commit/afd55a088422d101f67c442450b60c795b8e57d8) · 2026-12-09 16:47 | 初始化 Tauri 2 + Rust + 前端（或商定技术栈）；定义 `MatchSnapshot`、`TimelineData`、`PlayerScore`、`VerdictCard`、`NightLedger`、`AppConfig`（含启动默认低金额 2/5/5/1 元）与 1 份完整 Mock JSON 样本。产出：[`src/shared/`](../src/shared/)、[`src-tauri/`](../src-tauri/)。 |
| **T02** | 国服 LCU / SGP 纯只读首局探针与采集器 | `src/lcu/` | T01 | `DONE` | 872216051bill / Antigravity | `main` · 2026-12-09 18:55 | 仅只读连 `LeagueClientUx.exe`；大厅缓存 5 人 PUUID；监听 `EndOfGame` 过滤非五排/大乱斗/<5 分钟重开/AFK；拉取详情+时间轴（LCU→SGP 降级，重试 3 次）并落盘 JSON；通过 ACE 安全红线静态自检。产出：[`src/lcu/`](../src/lcu/) |
| **T03** | 五路对位评分引擎 + 100 分归一化 + 孤身脱节坐标判定 | `src/scoring/` | T01 | `DONE` | 872216051bill / Antigravity | `main` · 2026-12-09 18:55 | 实现上/野/中/AD/辅对位打分与均值 100 归一化；识别五杀/落后抢龙免死金牌；基于时间轴 `(x, y)` 坐标线性插值实现 25 分钟后“周围 0 队友”孤身脱节阵亡判定；覆盖正面团灭不误伤等边界单测。产出：[`src/scoring/`](../src/scoring/) |
| **T04** | 账单规则状态机 + 4 条铁律 + 3 连跪熔断 + 当晚总账单 | `src/billing/` | T01 | `DONE` | 872216051bill / Antigravity | `main` · 2026-12-09 18:55 | 严格实现 5 类局势定性、4 条死规则（两档固定金额、缺一侧归零、豁免缩奖池、5 分钟超时归 0）、MVP 豁免权、每局最多 1 次表决优先级、3 连跪熔断及当晚总账单（含一人多号归并、最大赢家/头号慈善家）+ 全边界单测。产出：[`src/billing/`](../src/billing/) |
| **T05** | KOOK 官方 Bot 卡片推送 + 剪贴板双保底 | `src/notifier/` | T01 | `DONE` | Sal / Codex | [c7086fc](https://github.com/yangrenjie728/rift-redpacket-helper/commit/c7086fce934e30cec8b55e269c34f5c51cecaa82) · 2026-12-09 17:37 | 封装 `POST https://www.kookapp.cn/api/v3/message/create`（`type: 10` CardMessage）；按局势切色条、支持 `游戏ID ↔ KOOK用户ID` `@` 提醒、收队紫色总账单卡；限流最多重试 3 次，发送失败或结果未知时剪贴板保底。产出：[`src/notifier/`](../src/notifier/) |
| **T05B** | KOOK 频道按钮投票与桌面兜底接口 | `src/notifier/` | T05 | `DONE` | Sal / Codex | [86c3afb](https://github.com/yangrenjie728/rift-redpacket-helper/commit/86c3afbfaf6e07691c55cedc59226110797a8283) · 2026-12-09 17:55 | 频道投票卡、身份与去重、5 分钟锁定、更新原卡，以及仅频道不可用时的房主代点。产出：[`voting.ts`](../src/notifier/voting.ts)。 |
| **T05C** | KOOK 开盘公告卡与小号自助认领 | `src/notifier/` | T05B | `DONE` | 872216051bill / Antigravity | `main` · 2026-12-09 18:55 | 开黑启动时发「今晚开盘 & 账号认领卡」（四档金额 + 5 账号归属 + 4+1 分组认领按钮）；队友点按钮自动绑定 `puuid → KOOK user_id`（保留历史大号实现一人多号记忆）并原地 update 原卡；支持房主桌面随时兜底修改 + 单测。产出：[`opening.ts`](../src/notifier/opening.ts) |
| **T06A** | 桌面端交互原型（模拟数据） | `src/ui/`, `src/main.tsx` | T01 | `DONE` | Sal / Codex | [509efdb](https://github.com/yangrenjie728/rift-redpacket-helper/commit/509efdbf1a44a9c9f967e09a7b033713c49b9e3c) · 2026-12-09 17:03 | 可点击体验启动定额、设置、模拟赛后仲裁、KOOK 最终卡和收队总账单。产出：[`src/ui/`](../src/ui/)。 |
| **T06** | 桌面端 UI（启动定额、开盘认领兜底、配置页、5 分钟悬浮条、收队按钮） | `src/ui/` | T06A, T02, T03, T04, T05B, T05C | `DONE` | 872216051bill / Antigravity | `main` · 2026-12-09 18:55 | 已接入 T02 过滤、T03 评分、T04 账单/连败/总账单、T05/T05C KOOK 推送与剪贴板保底；启动页支持 5 人绑定核对与一键发开盘卡，裁判台支持导入 `MatchSnapshot` JSON 实算，跨页仲裁显示角落 5 分钟悬浮条 + 端到端集成测试。产出：[`src/ui/`](../src/ui/) |
| **T06B** | Tauri 原生桥接（KOOK HTTP/WebSocket、LCU 纯只读监听、原生剪贴板） | `src-tauri/`, `src/ui/runtime/` | T06 | `DONE` | 872216051bill / Antigravity | `feat/T06B-tauri-native-bridge` → `main` · 2026-12-09 19:40 | 完成 Rust 原生 KOOK HTTPS 白名单代理、KOOK WebSocket `message_btn_click` 监听驱动 T05B/T05C、100% 纯只读 LCU WebSocket/GET 采集桥接与 Windows UTF-16LE 原生剪贴板；通过 `cargo test` 5/5、`npm test` 61/61、`npm run build` 与 `tauri build` Release `.exe`。产出：[`src-tauri/src/`](../src-tauri/src/)、[`tauri-bridge.ts`](../src/ui/runtime/tauri-bridge.ts) |
| **T07** | 首局真实国服五排联调 + 前 10 场权重校准工具 | `scripts/calibrate/`, `fixtures/` | T02, T03 | `IN_PROGRESS` | 872216051bill / Antigravity | `main` · 2026-12-09 18:55 | 字段核对与前 10 场五路权重校准 CLI（`npm run calibrate`）及单测已完成，产出：[`scripts/calibrate/`](../scripts/calibrate/)、[`fixtures/README.md`](../fixtures/README.md)；待首局真实国服五排对局落盘至 `fixtures/private/` 后完成真机字段实测复核 |
| **T08** | 单局评分拆解、免死校验与微信群手动发包 | `src/billing/`, `src/scoring/`, `src/shared/`, `src/ui/`, `src/notifier/`, 相关测试与说明 | T03, T04, T05, T06 | `DONE` | Kristian-ssage / Codex | [199c434](https://github.com/yangrenjie728/rift-redpacket-helper/commit/199c4344940d579acb6ca85ba8f169b74f35323c) · 2026-12-12 12:02 | 显示可核对的加扣分与结算原因，桌面与微信群简报同源，支持手动表决、复制与降级。保留 V2 分值和冻结规则，补齐免死、收队和到账校验。 |
| **T09** | Windows x64 自动构建和单文件离线复盘 | `.github/workflows/`, `scripts/offline.mjs`, `package.json`, 相关说明 | T06B, T08 | `DONE` | Kristian-ssage / Codex | [74577c8](https://github.com/yangrenjie728/rift-redpacket-helper/commit/74577c86a930e91684f910338ebe81fbdaa8466a) · 2026-12-12 12:08 | [Windows x64](../.github/workflows/windows.yml) 自动测试、生成便携包并验证窗口启动。[离线复盘](../scripts/offline.mjs) 可单独打开，不打包私有配置或战绩。 |
| **T10** | 控龙归属与赛后 AI 复核 | `src/lcu/`、`src/scoring/`、`src/shared/`、`src/ui/`、`src-tauri/` | T09 | `DONE` | Kristian-ssage / Codex | [0fe7064](https://github.com/yangrenjie728/rift-redpacket-helper/commit/0fe7064367150d35afdd1c63e37f4db948c3af99) · 2026-12-12 14:53 | [控龙归属](../src/lcu/normalize.ts) 已按最后击杀阵营核验。[复核界面](../src/ui/components/PlayReview.tsx) 和 [桌面命令](../src-tauri/src/judge.rs) 支持赛后确认或撤销单人调整。 |
| **T11** | 赛后保护数据补录和胜局直接结算 | 采集、评分、账单、通知、UI、Tauri、共享契约 | T10 | `DONE` | Kristian-ssage / Codex | [a225638](https://github.com/yangrenjie728/rift-redpacket-helper/commit/a2256388d53db2e90519dfe551e730a6f6775531) · 2026-12-12 15:50 | [赛后补录](../src/ui/components/ProtectionReview.tsx)、[截图核验](../src-tauri/src/protection.rs)、[胜局结算](../src/billing/rules.ts)。 |
| **T12** | 正式赛后分路确认与错位评分修复 | 评分、UI、共享契约、战报展示、相关测试与说明、窗口标识 | T11 | `DONE` | Kristian-ssage / Codex | [e6c2927](https://github.com/yangrenjie728/rift-redpacket-helper/commit/e6c2927308965afcfffdc21c82d9f3ed8668584c) · 2026-12-19 00:35 | [分路识别](../src/scoring/roles.ts)、[双方分路复核](../src/ui/components/RolePicker.tsx)、[本局确认校验](../src/ui/runtime/role-review.ts)。重算与结算分开，保留原公审线、锁单和五排校验。 |
| **T13** | 高频阵亡、输出辅助评分和有效牺牲复核 | 评分、共享契约、UI、战报展示、桌面 AI 提示、相关测试与说明 | T12 | `DONE` | Kristian-ssage / Codex | [8efb39d](https://github.com/yangrenjie728/rift-redpacket-helper/commit/8efb39d1be6bb7448c036e8723815d1fc9ce1dce) · 2026-12-19 02:13 | [阵亡频率](../src/scoring/death-risk.ts)、[输出辅助权重](../src/scoring/weights.ts)、[有效牺牲复核](../src/ui/components/PlayReview.tsx)、[评分说明](../README.md#高频阵亡与有效牺牲)。保留原公审线、金额和锁单规则。 |
| **T14** | 选人接入、局中往局导航、分线任务和回放复核 | 采集与只读桥接、共享契约、评分、界面、本机复盘、AI、相关测试与说明 | T13 | `DONE` | Kristian-ssage / Codex | [f2320af](https://github.com/yangrenjie728/rift-redpacket-helper/commit/f2320afd17563e70497172919007b8e0e47f34b1) · 2026-12-19 18:30 | [选人接入](../src/lcu/collector.ts)、[往局导航](../src/ui/components/History.tsx)、[分线任务](../src/scoring/laning.ts)、[回放取帧](../src/ui/components/ReplayClip.tsx)、[桌面回归](../scripts/desktop-smoke.mjs)。保留原公审线、五排校验和只读边界。 |
| **T15** | 评分示例与演练返回导航 | `src/ui/` 导航及样式、`scripts/desktop-smoke.mjs`、使用说明 | T14 | `DONE` | Kristian-ssage / Codex | [1f77014](https://github.com/yangrenjie728/rift-redpacket-helper/commit/1f770141f809fa4300483715adf0bdb32567c4d9) · 2026-12-19 19:38 | [返回入口](../src/ui/components/MatchControls.tsx)、[导航与焦点](../src/ui/App.tsx)、[演练列表](../src/ui/components/NightSettings.tsx)、[界面回归](../scripts/desktop-smoke.mjs)、[使用说明](../README.md#从示例返回)。 |
| **T16** | 胜败局统一低于 80 分为突破口 | 结算、评分证据校验、通知、桌面、分档统计、相关测试与说明 | T15 | `DONE` | Kristian-ssage / Codex | [b2e1318](https://github.com/yangrenjie728/rift-redpacket-helper/commit/b2e13182c8d450814e56dbe029ffb711374ec5ab) · 2026-12-19 20:25 | [分档](../src/billing/bands.ts)、[结算](../src/billing/rules.ts)、[证据校验](../src/scoring/engine.ts)、[演练与说明](../README.md#80-分线与结算)。胜局 80 至不足 85 分微躺，败局优先公审未免死的最低分突破口。 |
| **T17** | 射手输出基准、对线发育与队内换算 | 评分、明细与文案、可选共享字段、桌面标识、相关测试与说明 | T16 | `DONE` | Kristian-ssage / Codex | [653d4b5](https://github.com/yangrenjie728/rift-redpacket-helper/commit/653d4b5f21c59c228fed86f612c057a8d1701f33) · 2026-12-19 22:33 | [对线发育](../src/scoring/laning.ts)、[下路基准](../src/scoring/metrics.ts)、[胜局保护](../src/scoring/engine.ts)、[界面与说明](../README.md#对线发育与队内换算)。任务缺失时用有证据的发育差，不推测时间。个人达标的胜局自动分最低 85。 |

---

## 并行认领建议（给同时开工的同学）
- **第 1 棒（1 人先做）**：认领 **T01**，把脚手架、共享类型和 Mock JSON 落下来推到 `main`（预计很快完成）。
- **第 2 棒（最多 4 人同时并行，互不冲突）**：
  - 同学 A → **T02**（`src/lcu/` 国服只读采集器）
  - 同学 B → **T03**（`src/scoring/` 评分 + 坐标脱节判定）
  - 同学 C → **T04**（`src/billing/` 账单规则 + 当晚总账单）
  - 同学 D → **T05**（`src/notifier/` KOOK CardMessage + 剪贴板）
- **并行评审**：`T06A` 交互原型可用 `npm run dev` 体验。
- **第 3 棒（合龙联调）**：**T06** 桌面端 UI 串起全流程 + **T07** 国服真机首局验证与权重校准。
