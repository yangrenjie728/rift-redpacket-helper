# 项目进度与交接日志（STATUS）

> **强制规范**：每次合并/推送代码到 GitHub 后，**必须在最顶部追加一条交接记录**，让下一位同学的 Codex 拉取代码后 10 秒看懂现状，避免重复工作。

---

## 当前全局状态总览
- T17 上单、中单、AD 可以点[对线发育](../README.md#对线发育与队内换算)查看双方差距。胜局个人达标时自动分最低 85，仍保留自动分均值 100、收付线与已锁账单。
- T16 胜败局统一按最终分低于 80 分判定突破口。胜局 80 分至不足 85 分仍为微躺，收款需超过 115 分。见 [80 分线与结算](../README.md#80-分线与结算)。
- T15 已支持[从示例返回](../README.md#从示例返回)。从「高级与演练」打开时保留设置输入和列表位置，从首页打开时回首页。
- T14 支持选人时接入、局中查看本机往局、点左上角回首页。赛后可核对[分线任务](../README.md#分线任务与对线复核)，用[录像关键帧复核操作](../README.md#用录像请-ai-判分)。
- T13 让高频阵亡逐步扣分、限制自动分，调整输出辅助专长。在「AI 判分」可补充具体行为和收益，采纳后另行加减。见 [规则和示例](../README.md#高频阵亡与有效牺牲)。
- T12 支持在「当前对局」核对双方分路并重算。原有公审线、金额、评分权重和赛前五排校验不变。使用入口见 [README](../README.md#赛后确认或调整分路)。
- T11 按房主要求移除 MVP 豁免，调整配置与仲裁契约，兼容旧设置。`PlayerScore.protection` 标明治疗、护盾、合计和是否含补录。保留固定金额、高光免死、败局仲裁与五排校验。
- T10 桌面复核功能已通过本机验证。为展示房主确认的个人评分修正，`PlayerScore` 增加了可选的 `review` 字段（分值和理由）。采集快照不变，导入文件里的修正不会生效。
- **当前阶段**：T00～T06B、T08～T17 已完成。Windows 房主可在赛后核对分路和保护数据、选用 AI 判分、复制微信投票与战报、手动记账。T07 仍需国服真机核对和有效校准样本。
- **最新可用文档**：
  - 完整版 PRD：[docs/PRD.md](./PRD.md)
  - 群友确认版 PRD（Markdown）：[docs/PRD_BRIEF.md](./PRD_BRIEF.md)
  - 历史版 PRD（PDF 留档，当前分档请看 Markdown）：[docs/峡谷红包局结算助手_PRD简略版_v1.0.pdf](./峡谷红包局结算助手_PRD简略版_v1.0.pdf)
- **待实测**：本地脱敏回放仅用于回归。请继续采集带赛前五排证据的战绩和房主反馈用于 T07 校准。

---

## 交接日志（按时间倒序，最新写在最上面）

### [2026-12-19 22:33] Kristian-ssage / Codex — T17 对线评分与胜局保护

- [653d4b5](https://github.com/yangrenjie728/rift-redpacket-helper/commit/653d4b5f21c59c228fed86f612c057a8d1701f33) 在 `src/scoring/` 增加同帧对位发育比较。上单、中单和 AD 的发育差由原基础项分配权重，不再重复比较对手经济和经验。按时长、射手职责调整转化参考值，下路使用双人路经验基准。缺少双方任务时间就跳过任务项。
- `engine.ts` 调整胜局两两换算的弱势系数。个人达标者的自动分最低 85，五人合计 500，复核另算。可选的 `PlayerScore.projection.winFloor` 提示胜局保护。桌面 `LaneReview`、`ScoreDetails` 展示算分依据，AI 提示避免重复加扣。旧快照、分档和投票规则保持兼容。
- Windows 本机通过 `npm ci`、`npm test` 222/222、`npm run build`、`npm run test:ui`、KOOK 离线预览、`cargo test --locked` 19/19、Tauri Release 和原生 Release 测试 19/19。独立 WebView2 配置实测示例返回、脱敏导入、对线明细和取消补录。离线页面验证 360 至 1240 像素五种宽度。GNU 链接器仍有资源清单合并警告，窗口启动正常。
- 本地 10 份脱敏回放逐个遮挡对线字段，共 600 次。44 次停止计费，其余 556 次的付款、收款或公审结果与完整数据一致。未提交对局样本，未改写账单或发送群消息。T07 后续请按英雄职责、时长与双方真实位置收集独立反馈。部分客户端只提供终局物品编号，无法还原完成时间。

### [2026-12-19 21:47] Kristian-ssage / Codex — T17 已认领

- 在 `feat/T17-lane-balance` 核对短局射手输出基准、对线发育和队内换算。保留 80、85、115 分档、四条结算规则、高频阵亡限制、只读边界和 T07 的独立任务。
- 共享契约预告。评分明细可能需要在 `src/shared/` 增加可选的对线发育或换算说明，供桌面与战报展示。沿用现有原始快照，旧数据缺少分线任务时间时不推测完成时刻。

### [2026-12-19 20:25] Kristian-ssage / Codex — T16 胜败局统一 80 分线

- [b2e1318](https://github.com/yangrenjie728/rift-redpacket-helper/commit/b2e13182c8d450814e56dbe029ffb711374ec5ab) 在 `src/billing/bands.ts` 集中分档。胜局 79.9 分为突破口，80.0 至 84.9 分为微躺，超过 115 分可抢。败局只优先公审未免死且低于 80 分的最低分队友。投票期限、全票要求、金额、缺一侧免单、高光免死和熔断沿用原规则。
- `src/scoring/engine.ts` 同步缺项上下界检查。评分公式不变。桌面设置、复核提示、演练、微信和 KOOK 共用新分档。校准报告用 `below80` 取代 `below70`，不改拟合方式。
- Windows 本机 `npm ci`、`npm test` 218/218、`npm run build`、`npm run test:ui`、离线 KOOK 预览、校准演示、`cargo test --locked` 19/19、Tauri Release 与原生 Release 测试 19/19 均通过。独立 WebView2 窗口实测规则、两档金额、模拟全票与撤销、尽力局和返回。另核对四种宽度的离线页面。GNU 链接器仍提示资源清单合并警告，窗口正常启动。
- 仅用本机脱敏样本逐局回归，未写入真实账单或发送消息。T07 后续建议分别统计进入公审、实际全票与胜局收付双方齐全的次数，继续核对真实五排样本。

### [2026-12-19 19:38] Kristian-ssage / Codex — T15 评分示例和演练返回入口

- [1f77014](https://github.com/yangrenjie728/rift-redpacket-helper/commit/1f770141f809fa4300483715adf0bdb32567c4d9) 修改 `src/ui/App.tsx`、`components/NightSettings.tsx`、`components/MatchControls.tsx` 和 `styles.css`。示例页顶部保留返回按钮，区分首页和「高级与演练」两个入口。返回后恢复焦点，保留展开的演练列表和当次未保存的设置。Esc 退出示例时避开输入、视频和对话框。正式评分、账单和机器人逻辑不变。
- `scripts/desktop-smoke.mjs` 增加七个演练、页底返回、设置草稿、键盘操作和待复核场景。本机 `npm test` 217/217、`npm run build`、`npm run test:ui`、离线 HTML、`cargo test --locked` 19/19、`npm run tauri -- build --no-bundle -- --locked` 和 Release 原生测试 19/19 通过。另用独立 WebView2 配置实测全部入口，离线版检查 360 至 1240 像素五种宽度。
- 设置草稿只在本次示例往返中保留。实测未发送 KOOK 消息，未改动真实对局或结算。建议后续继续 T07 国服验证，保持复核、演练和正式账单隔离。

### [2026-12-19 18:30] Kristian-ssage / Codex — T14 选人接入、往局导航和对线复核

- [f2320af](https://github.com/yangrenjie728/rift-redpacket-helper/commit/f2320afd17563e70497172919007b8e0e47f34b1) 在 `src-tauri/src/lcu.rs` 订阅后读取一次当前阶段，推送优先。选人时 `src/lcu/collector.ts` 支持从组队成员列表核实五排，赛后对延迟的面板和详情有限重试。未核实名单不记账，对局中停止读取。
- `src/ui/App.tsx`、`History.tsx`、`runtime/local-history.ts` 让局中可以回首页、看上一局与往局。连续收到的有效战绩排队复核。Windows 默认保留最多 10 局脱敏原始战绩，可停用和清除。重启只供试算，账单和调整仍限本次运行。
- `src/shared/` 增加可选的任务时间和对线证据。`src/lcu/role-quests.ts`、`src/scoring/laning.ts`、`LaneReview.tsx` 仅比较同位置双方可核对的完成时间。物品变化等房主核对。10、14 分钟发育差、阵亡时点和技能伤害来源供复核，不能单独认定责任。保留原公审线、金额、阵亡限制和锁单规则。
- `ReplayClip.tsx` 与 `src-tauri/src/judge.rs` 支持房主主动选择赛后片段、对齐时钟、遮挡并同意后提交 1 至 4 张静帧。无自动下载和录屏，调整由房主采纳，每人全局最多 ±15 分。
- 本机 Windows GNU 工具链通过 `npm ci`、`npm test` 217/217、`npm run build`、`npm run test:ui`、`cargo test --locked` 19/19、`npm run tauri -- build --no-bundle -- --locked`、Release 原生测试 19/19 和离线 HTML 构建。模拟桥接覆盖选人、连续两局、局中导航、复核、锁单与缓存。用独立 WebView2 配置实测回首页、任务补录撤销和合成 WebM 截帧移除。五局本机脱敏回归缺少双方任务时间，25 个自动分与上版一致。
- 待联调。未连接真实国服对局，未向外发送画面或调用真实判分。建议 T07 先核实国服选人阶段的组队名单与任务完成事件，对照同版本回放验证时间，再评估任务权重。未提交个人样本。

### [2026-12-19 17:04] Kristian-ssage / Codex — T14 已认领

- 在 `feat/T14-lane-history` 处理选人阶段接入、局中本地往局和首页导航、分线任务与赛后录像复核。保留只读、赛前五排、账单档位和公审线。T07 继续独立进行。
- 共享契约预告。计划在 `src/shared/` 给赛后数据与评分增加可选的分线任务时间、来源及对线证据字段，供采集、脱敏导出、评分和复核共用。旧文件缺项时不推断完成时间。局中只读本地缓存，不接触游戏进程。

### [2026-12-19 02:13] Kristian-ssage / Codex — T13 高频阵亡和输出辅助评分复核

- [8efb39d](https://github.com/yangrenjie728/rift-redpacket-helper/commit/8efb39d1be6bb7448c036e8723815d1fc9ce1dce) 在 `src/scoring/death-risk.ts`、`engine.ts` 按职责和实际时长处理高频阵亡。队内换算前扣分并限制两两比较中的加分，证据上下界采用相同规则。普通职责每 10 分钟超过 3 次起扣、达到 4 次时自动分最高 115，三类前排分别为 3.5、4.5。短局至少按 20 分钟折算。输出辅助的两项伤害合计占基础权重 9.8%。
- `PlayerScore.deathRisk` 为可选字段。评分明细、微信、KOOK 说明频繁阵亡和上限，分路未确认时隐藏估分。桌面 `PlayReview.tsx` 优先选择触及限制的队友，`play-context.ts` 与 `src-tauri/src/judge.rs` 引导只评补充的具体操作及影响。采纳的 ±15 分在自动分后独立应用。保留败局公审线、免死、五排校验和锁单规则。
- Windows 本机通过 `npm ci`、`npm test` 202/202（含 ACE）、`npm run build`、`cargo test --locked` 与带 custom-protocol 的 Release 测试各 16/16、`npm run tauri -- build --no-bundle -- --locked`、`node scripts/offline.mjs`。GNU 链接阶段仍有资源清单警告，已生成 EXE 和同目录 WebView2Loader.dll。
- 以合成数据和模拟桌面桥接验证个人明细、复核采纳与撤销、换路、补录、分路不全、锁单去重与离线试算。另在本机回放 6 局脱敏战绩，检查顺序打乱和换路恢复。未提交样本、代办结算或对外发送战报。未调用真实 AI 判分服务。
- 下一步优先做 T07。当前频率阈值和专长比例仍需更多房主核实过职责和团战收益的样本校准。时间轴无法单独证明牺牲是否有效，不根据阵亡与资源事件的先后关系自动归责。

### [2026-12-19 01:52] Kristian-ssage / Codex — T13 已认领

- 在 `feat/T13-death-review` 处理高频阵亡与输出辅助加分偏高，保留 70 分公审线和已有五排、免死及 AI 复核限制。T07 校准工具不改。
- 共享契约预告。为让明细、战报和人工复核能解释自动评分，拟给 `PlayerScore` 增加可选的阵亡频率及自动分限制说明。旧数据兼容，不改采集快照。

### [2026-12-19 00:35] Kristian-ssage / Codex — T12 正式分路复核与上中错位修复

- [e6c2927](https://github.com/yangrenjie728/rift-redpacket-helper/commit/e6c2927308965afcfffdc21c82d9f3ed8668584c) 在 `src/scoring/roles.ts` 用已有赛后时间轴第 2 至 10 分钟的有效位置、野怪和补刀数据检查历史标签。评分、辅助保护与复盘共用分路结果。明确的客户端位置优先，房主可手动更正。两队位置冲突时通过 `VerdictCard.roleConflict` 隐藏估分，`ScoredMatch.roleNotice` 说明分路来源。
- `src/ui/App.tsx` 和 `RolePicker.tsx` 在正式复核页调整双方分路。同队可互换，重算保留保护补录，实际换路会清除已采纳的 AI 调整。仅当前核实过的快照可用，未确认评分前不发战报。只读查看保护数据不再阻塞确认。
- Windows 本机通过 `npm ci`、`npm test` 194/194（含 ACE 静态检查）、`npm run build`、`cargo test --locked` 和带 custom-protocol 的 Release 测试各 16/16、`npm run tauri -- build --no-bundle -- --locked`、`node scripts/offline.mjs`。GNU 链接阶段有已有的资源清单警告，生成了 EXE 和 WebView2Loader.dll。
- 使用合成赛后数据与模拟桌面桥接实测换路、补录、AI 调整失效、未确认不记账、锁单去重、关闭常规复核仍核对异常分路和无法确认时的 0 元分支。另回放了本地五份脱敏战绩。未代替房主结算或向外发送真实战报。
- 下一步优先推进 T07，收集赛前已核实且房主确认过双方实际分路的样本，重点核对前期换线和游走。已锁账单与原始导出不回写，弱证据仍需人工核对。请在下一局开始前完成上局复核。

### [2026-12-19 00:04] Kristian-ssage / Codex — T12 已认领

- 在 `feat/T12-lane-review` 处理赛后分路确认、时间轴辅助识别与评分重算。保持结算线、五排核验和原始采集快照不变。T07 继续独立进行。
- 共享契约预告。为避免将分路冲突时的估分作为正式结果展示，计划给 `VerdictCard` 增加可选的 `roleConflict`，给 `ScoredMatch` 增加可选的 `roleNotice` 说明分路来源。影响仅限评分、卡片说明与战报展示，旧记录仍可读取。

### [2026-12-12 15:50] Kristian-ssage / Codex — T11 赛后保护数据与胜局结算

- [a225638](https://github.com/yangrenjie728/rift-redpacket-helper/commit/a2256388d53db2e90519dfe551e730a6f6775531) · 复用原有赛后只读请求。同局、同队、身份唯一且指标明确时补齐缺值。保护合计不会拆分或重复计入，自疗、总治疗和自我减伤不代填。
- 桌面「队友治疗与护盾」支持手填、选图或粘贴。拖框遮挡后主动发送预览给 Codex，识别结果先填入草稿。只有房主确认后才重算，锁单前可撤销。截图和补录不写入原始采集快照，复盘试算不改变账单。
- 全场都缺数据时，需补齐本局所有保护软辅才使用保护专长。双方都有软辅时要核对两人。原始面板单边缺项仍做完整性校验，其他分路不增加额外权重。AI 仅评价新补充的保护时机和效果。
- 取消胜局 MVP 指定免单及对应投票。启用赛后复核时，确认后才锁单。败局仍由其余四人表决，超时按 0 元，高光免死及三连跪熔断保留。
- Windows 本机 `npm ci`、`npm test` 187/187、`npm run build`、`cargo test --locked` 16/16、离线版生成和 Tauri Release 构建通过。合成战绩验证补录、撤销、胜局直接锁单与重复上报。桌面真实 Codex 调用只用了虚构截图。
- 下一步请在 T07 核对国服下一局即时结算面板是否真实提供队友字段。未验证真实新局的服务端字段覆盖率及 KOOK 消息投递。旧 PDF 仅留档，规则以本次 Markdown 为准。

### [2026-12-12 14:53] Kristian-ssage / Codex — T10 控龙归属与桌面 AI 复核

- 基于 `main` 的 `342f4d8` 开发，功能提交 [0fe7064](https://github.com/yangrenjie728/rift-redpacket-helper/commit/0fe7064367150d35afdd1c63e37f4db948c3af99)。`src/lcu/normalize.ts` 按能核实的最后击杀者及阵营筛选史诗野怪助攻。无法确认身份、阵营冲突或抢龙证据不足时保留原校验。旧导出缺少时间轴时需要重读客户端。
- 桌面默认打开「赛后先复核，再结算」，可以在首页或规则页关闭。赛后在「AI 判分」选人，填写时间、操作与影响，点击「请 AI 判分」。普通影响建议 1～3 分，关键团 4～7 分，决定性影响 8～10 分。每人每局采用最后一次确认的净修正，上限 ±15 分。先做 V2 自动评分与队内换算，再加个人修正并复核证据上下界，不重分配队友分数。
- 首次确认结算才启动仲裁或锁单。上一局需在下一局开始前确认。示例和复盘只做试算，分路校正清空试算修正。复核状态仅保留在当次会话内，原始补充不会写入导出文件或群消息。既有四条结算规则不变。
- 仅按下判分按钮时通过本机已登录的 Codex CLI 在线请求，使用只读临时会话。需要网络、账户和可用额度。只传英雄、分路、胜负、时长、KDA、总伤害、自动分、本人事件与资源摘要以及清理后的补充文本。请仅使用英雄名，不要填写个人信息或密钥。模型无法从时间轴独立确认关键技能命中、精确团战输出或主观意图。
- 本机 `npm test` 175/175、`cargo test --locked` 12/12，前端构建、单文件离线版生成和 Windows GNU Release 通过。两场历史胜局本机复算均通过证据检查。合成正式局验证采纳、撤销、确认记账和重复上报，桌面示例调用 Codex 成功。未用真实对局请求模型，未实测真实新局推送。
- 后续优先在 T07 的国服五排实测中验证赛后确认、仲裁时限与锁单，继续核对缺失时间轴和分路冲突。

### [2026-12-12 12:08] Kristian-ssage / Codex — T09 Windows 便携包与离线复盘交付

- [74577c8](https://github.com/yangrenjie728/rift-redpacket-helper/commit/74577c86a930e91684f910338ebe81fbdaa8466a) 新增 [Windows 工作流](../.github/workflows/windows.yml) 和[离线生成脚本](../scripts/offline.mjs)。[首轮构建](https://github.com/yangrenjie728/rift-redpacket-helper/actions/runs/48928609880) 已完成，前端 167/167、Rust 10/10。Windows x64 从便携目录启动，主窗口「今晚有吗 · 峡谷红包局」打开且有响应。
- [本轮便携包](https://github.com/yangrenjie728/rift-redpacket-helper/actions/runs/48928609880/artifacts/16596578221) 保留 30 天，包含 x64 GUI 程序、提交号与校验清单。已下载并比对归档与程序 SHA-256。程序未签名，SHA-256 为 `159c2b83fd751f82d3ed6461ee98dc8ecf43f5908a74c9af711804b7e07906ec`。下载及重建见 [README](../README.md)。
- `npm run offline` 生成 `data/峡谷红包助手-离线版.html`。Chrome 断网打开示例，五人逐项合计等于终分。文件模式导入五局到首个结果 29 ms，切换明细 100 帧中 95% 的帧间隔不超过 17.5 ms，本机抽测无超过 50 ms 的帧。另通过桌面桥模拟两局结算。
- 下一步优先 T07。真实国服五排监听、Windows 实际剪贴板粘贴至微信、原生导出及 KOOK 回调仍待实机联调。当前构建日志含既有 rustls ring provider 弃用警告，未影响启动。

### [2026-12-12 12:02] Kristian-ssage / Codex — T08 单局评分与微信战报

- 共享契约（11:48 已预告）：为让逐项加扣分能加回最终分，在 `src/shared/settlement.ts` 的 `PlayerScore` 增加可选 `projection`，记录 V2 各项折算系数、分路校准与队内参照。可选的 `ScoreDimension.referenceValue` 保留换回面板单位的分路基准。由评分引擎写入，界面和通知共用。既有分值、账单阈值与 MatchSnapshot 不变。旧记录与手工演练无拆分数据时仅展示已有信息。
- [199c434](https://github.com/yangrenjie728/rift-redpacket-helper/commit/199c4344940d579acb6ca85ba8f169b74f35323c) 新增 `src/scoring/explain.ts`、`src/ui/components/ScoreDetails.tsx`、`src/notifier/wechat.ts`。每个人能追溯分路基准、对位差、缺项与队内换算，逐项相加等于最终分。只列主要加扣项的短报与个人明细同源。
- 修复同名候选人、零元豁免、安慰包高光免死与四人投票资格。收队按分核账，未锁单或金额冲突时拦截分享。示例和离线复盘不入账。
- `npm test` 167/167、`npm run build`、KOOK 本地预览均通过。五局私有样本与基线分值和应发结果相同。Chrome 360～1440 px、深浅色、减弱动效、剪贴板失败回退通过。模拟桌面桥两局覆盖同名豁免、4/4 投票、锁单复制和到账校验。未连接真实微信、KOOK 或国服客户端。
- 接手优先继续 T07 真机联调。`npm run calibrate` 五局可回放，校准及留出均为 0，保留现有权重。

### [2026-12-12 04:00] Kristian-ssage / Antigravity — 国服五局实测修复、原生脱敏导出与「今晚有吗」前端彻底重构

- **完成内容**：
  - **国服只读采集链与 Rust/Tauri 2 权限加固（[`src/lcu/`](../src/lcu/)、[`src-tauri/src/lcu.rs`](../src-tauri/src/lcu.rs)、[`src-tauri/capabilities/default.json`](../src-tauri/capabilities/default.json)）**：
    - 在 TS 与 Rust 只读 GET 白名单新增 `/lol-match-history/v1/game-timelines/` 并优先请求该路径、回退旧路径及 SGP；多路径发现残缺主时间轴事件（如五杀）与回退帧时自动合并去重，纯残缺时间轴保留事件并阻断计费。
    - 补齐 Tauri 2.13 主窗口 `main` 显式事件权限（`core:event:allow-listen`、`core:event:allow-unlisten`）；Rust 侧通过 `tokio::sync::watch` + `tokio::select!` 在进入 `InProgress/GameStart/Reconnect` 或断线/停止时即时取消在途 HTTP `.send()` 与 `.json()` Future，守死局中零请求 ACE 红线。
    - 修复 watcher 首发 `Lobby` 竞态、赛前各阶段复核五人名单（收到空名单/不满 5 人即时撤销核验、离队 `None` 清空开盘名单）、赛后重试退避期间切回大厅保持上一局核验批次，以及 `listRecentMatches` 按 `ourPuuid` 双向唯一匹配胜负。
  - **分路解析、面板结构性降级与离线复盘解耦（[`src/scoring/`](../src/scoring/)、[`src/billing/rules.ts`](../src/billing/rules.ts)、[`src/ui/runtime/session.ts`](../src/ui/runtime/session.ts)）**：
    - 泛化独立辅助识别（支持已有 AD 时识别青钢影/潘森/萨勒芬妮等辅助），对旧版接口三人同标打野或 15 投全空分路显式标为「分路待确认」绝不误发公审；所有离线复盘开放「校正分路试算」且严格隔离于正式账单与投票。
    - 落地「实战可用优先」策略：对原生实时核实局或离线试算，当 10 人共同缺失时间轴或治疗/护盾可选组时按结算面板出分出账并温和注明未含项；任何 10 人核心基础字段缺失、单边治疗/护盾缺失或外部导入件仍 100% 严拦为 0 元。
    - 历史复盘展示完整 V2 参考裁决与模拟红包（含模拟 MVP 豁免 / 全票通过预览），明确解释「缺收款侧归零」等规则原因，显著标明「离线试算 · 不计入本晚」。
  - **Windows 原生按局脱敏导出与校准核验（[`src-tauri/src/export.rs`](../src-tauri/src/export.rs)、[`src/ui/runtime/match-files.ts`](../src/ui/runtime/match-files.ts)、[`scripts/calibrate/calibrate.ts`](../scripts/calibrate/calibrate.ts)）**：
    - 新增零新依赖 Rust 命令 `save_anonymized_json`：校验 JSON、严格清洗文件名防穿越与 Windows 保留字、写入系统「下载/峡谷红包局/」、排他递增防覆盖并逐字节回读校验后返回真实路径；按当前查看局精准绑定快照导出，支持多选与拖拽批量导入（`tauri.conf.json` 已配 `dragDropEnabled: false`）。
    - 校准 CLI 支持递归扫描、`读取 / 可复盘 / 正式拟合 / 留出` 四项分列统计，以及基于 `verified-captures.json` SHA-256 摘要的本地实盘核验清单（外部自报件无法冒充拟合样本，已核实面板局 CLI 回放与实时金额严格一致）。
  - **「今晚有吗」零学习成本前端彻底重构（[`src/ui/`](../src/ui/)、[`index.html`](../index.html)、[`src-tauri/tauri.conf.json`](../src-tauri/tauri.conf.json)）**：
    - 取消阻塞式启动页、三栏开发者控制台、首屏 6 张假演练卡、重复记分榜与开发者术语；改为浅色默认 + 自动/手动深色的单主栏消费级界面，顶部极简三段切换（`当前对局` · `今晚账单` · `规则与连接`），往局与多文件导入收进右侧抽屉，高级与演练默认折叠。
    - 修复 KOOK 开盘卡与收队总账跨小号/换 Token 重复发卡、绑定 KOOK 后改到账重复相加、非法到账草稿与发送不一致等全部审查问题；窗口 `minWidth` 下调至 `420`，统一苹果级克制动效并完整支持 `prefers-reduced-motion`。
- **验证结果**：
  - 单元与回归测试：**147 / 147 全部通过**（含 70/70 核心字段攻防、单边治疗护盾拦截、残缺主时间轴与回退帧五杀合并、开盘/总账防重、改绑到账、双向唯一胜负、SHA-256 校准核验、Tauri 权限与 ACE 静态审计）；
  - `tsc --noEmit`、`vite build`、`kook:preview` 与 Rust 5 份源码 ACE 禁用词检查全部通过；
  - 5 局本地私密实测样本回放确认：`读取 5 / 可复盘 5 / 拟合 0 / 留出 0`，第 1/3/5 局逐人分数准确（第 3 局清楚解释最高 114.8 缺收款侧归零，第 5 局参考奖池 ¥4 / 豁免 1 人 ¥2），第 2/4 局不误判公审且支持校正分路试算；
  - 本机真实浏览器 45 步实测通过：0 控制台报错，1440px / 430px（浅/深）/ 360px 全部 0px 横向溢出。
- **待 Windows 真机验证项（T07 仍保持 IN_PROGRESS）**：
  - macOS 本机无 Rust 工具链，Windows 侧拉取最新 `main` 后需执行 `npm ci && npm test && cargo test --manifest-path src-tauri/Cargo.toml --locked && npm run tauri -- build --no-bundle -- --locked`；
  - 用新版 `.exe` 实测真实国服开黑采集（含 `/game-timelines/` 响应、原生下载目录落盘与事件监听、KOOK 频道回调）。

### [2026-12-11 18:50] Kristian-ssage / Antigravity — 完成评分系统 V2 公平性、证据门禁、白盒展示与校准改造（分支 `feat/scoring-v2-fairness`）
- **完成内容**：
  - **融合版 V2 评分与静态英雄子职业模板（[`src/scoring/`](../src/scoring/)）**：保留 PRD 冻结的队内均分 100（总分 500）、`>115 / 85~115 / 70~84 / <70` 四档、四条防扯皮死规则与 3 连跪熔断；改用 72% 局内标准化绝对表现 + 28% 限幅对位修正 + 28% 静态公开英雄子职业专长（辅助拆分硬辅/软辅统一保护总量 `allyProtection`/输出辅，兼容 Data Dragon 数字 ID，严禁赛后挑最高分模板）；消除顺风辅助参团率倒挂与跨类型互扣，胜局启用及格保护、败局保证 `0/12` 真战犯可击穿 `<70`；保留 V1 仅作离线回放对照（正式实时与补录硬锁 V2）。
  - **纯只读 LCU 字段补强与计费证据门禁（[`src/lcu/`](../src/lcu/)、[`src/scoring/timeline.ts`](../src/scoring/timeline.ts)）**：100% 遵守 ACE 纯只读红线，从现有详情补充提取 `damageSelfMitigated`、`damageDealtToObjectives`、排眼/真眼、补刀/野怪、等级、黑屏时长与同帧血量存活证据，补齐时间轴史诗参与与可交叉验证的 K/D/A 回填、按 PUUID 唯一核验 `participantId` 与无歧义分路消解；缺项保持中性不补权，经保守可达上下界与待核抢龙免死复算后，凡缺项或分路/身份冲突会改写收付款或公审的局自动锁为「证据不足 · 0 元复盘」。
  - **白盒可解释性与桌面/投票硬伤修复（[`src/notifier/`](../src/notifier/)、[`src/billing/`](../src/billing/)、[`src/ui/`](../src/ui/)）**：KOOK 最终判决书、待投票卡、纯文本与桌面 `TicketCard` 四处同源展示五人评分与核心加扣分依据，裁判台支持点击选手展开维度明细与点选历史局双向切换；修复频道在线投票时房主/设置页可绕过接管、MVP 豁免局多余映射限制、跨局豁免选择残留、真实玩家全显示“上单”、超长昵称超限、`anonymizeMatchSnapshot` 漏脱敏 `premadePlayerIds` 及 `challenges` 嵌套字段、以及历史/演练复盘污染本晚账单与连败等问题。
  - **双版校准 CLI 重写（[`scripts/calibrate/calibrate.ts`](../scripts/calibrate/calibrate.ts)）**：修复原等比乘权重数学空转 Bug，支持 `v1 vs v2` 逐局账单翻转对照、逐字段双边覆盖率、4 小时跨午夜会话连败分段、复用正式五排过滤、前 10 场拟合 + 留出校验、固定同位耦合提示与盲填体感一致率统计。
- **变更文件**：`src/shared/`、`src/lcu/`（新增 `anonymize.ts`）、`src/scoring/`（新增 `archetypes.ts`、`engine-v1.ts`、`metrics.ts`、`roles.ts`）、`src/billing/`、`src/notifier/`、`src/ui/`、`scripts/calibrate/`、`config.example.json`、`fixtures/README.md`、`docs/STATUS.md`；**未改动 `src-tauri/` 与 `docs/TASKS.md` 中 `T07` 状态**。
- **验证结果**：
  - 单元与回归测试：**121 / 121 全部通过**（含 ACE 安全红线静态自检、硬辅/软辅/输出辅/保 KDA/缺项上下界/抢龙免死待核/频道投票守卫/复盘隔离/脱敏往返等全套回归）；
  - `tsc --noEmit` 与 `vite build` 零报错通过；
  - `calibrate` 演练对照与 `kook:preview`（1,092 字符）均通过；
  - 真实浏览器（1440px 与 430px 窄屏）完成启动定额、JSON 导入复盘、V2 白盒展开/收起、演练仲裁隔离与 `prefers-reduced-motion` 实测，0 控制台报错。
- **合入后 Windows 真机收尾步骤（T07）**：
  1. 合入本 PR 后在 Windows 开黑机执行 `git pull origin main`；
  2. 因 `.exe` 构建产物不入库，执行 `npm ci && npm run tauri -- build --no-bundle -- --locked` 重新打包新版 `rift-redpacket-helper.exe`（`src-tauri/` 未变动）；
  3. 用新版 `.exe` 实测真实国服五排（或直接通过「读取客户端历史对局」导出脱敏 JSON 至 `fixtures/private/`），运行 `npm run calibrate` 完成 T07 真机字段覆盖、KOOK 实发回调与前 10 场盲填校准后再标 `T07` 为 `DONE`。

### [2026-12-10 11:05] Sal / Antigravity — 补齐「纯只读历史对局拉取 + 脱敏 JSON 导出」功能
- **完成内容**：
  - 在 [`src/lcu/collector.ts`](../src/lcu/collector.ts) 新增纯只读 `listRecentMatches(limit)`（拉取最近最多 20 场历史对局摘要）与 `collectHistoricalMatch(gameId, { ourPuuid, assumeFiveStack })`（支持房主从历史列表手动选定五排局实算，同时仍严格保留召唤师峡谷经典模式、≥5 分钟、AFK 过滤，100% 复用既有 LCU GET 白名单）。
  - 在 [`src/ui/App.tsx`](../src/ui/App.tsx) 与 [`src/ui/components/VerdictDesk.tsx`](../src/ui/components/VerdictDesk.tsx) 裁判台新增「读取客户端历史对局」按钮、历史对局下拉选择 +「载入该历史五排实算」及「导出脱敏 JSON（供 T07 校准）」按钮，方便 Windows 端直接拉取既往五排战绩完成实算、KOOK 推送与 `T07` 校准。
  - 在 [`src/lcu/lcu.test.ts`](../src/lcu/lcu.test.ts) 新增历史对局拉取、手动确认五排与大乱斗过滤回归单测。
- **变更文件**：`src/lcu/collector.ts`、`src/lcu/index.ts`、`src/lcu/lcu.test.ts`、`src/ui/App.tsx`、`src/ui/components/VerdictDesk.tsx`、`docs/STATUS.md`。
- **验证结果**：`npm test` **62 / 62 全部通过**（含 ACE 安全红线静态自检），`npm run build` 零错误通过。
- **建议下一棒接手**：在 Windows 机拉取最新 `main` 重新打包 `.exe` 后，不用现凑五排，直接点「读取客户端历史对局」选以前打过的五排局即可实测全流程并导出脱敏 JSON 到 `fixtures/private/` 完成 `T07` 校准。

### [2026-12-09 19:40] 872216051bill / Antigravity — 完成 `T06B`：Tauri 原生桥接（KOOK HTTP/WebSocket、LCU 纯只读监听、原生剪贴板）与 Release 打包
- **完成内容**：
  - **KOOK 原生 HTTP & WebSocket 网关（[`src-tauri/src/kook.rs`](../src-tauri/src/kook.rs)）**：
    - `kook_post_json` 严格白名单校验（仅放行官方 `message/create` 与 `message/update`），禁用重定向、不泄露 Bot Token，绕开 WebView CSP/CORS 限制（保持 `tauri.conf.json` 严格 CSP 不放宽）。
    - `kook_ws_start` / `kook_ws_stop` 连接官方 WebSocket 网关（30 秒心跳保活），实时筛选 `s:0 / d.extra.type = message_btn_click` 通过 `kook-button-click` 推给前端驱动 `T05B`（5 分钟频道投票 + 断线自动切房主兜底）与 `T05C`（开盘小号自助认领 + 原地 update 原卡）。
  - **国服 LCU 100% 纯只读原生监听（[`src-tauri/src/lcu.rs`](../src-tauri/src/lcu.rs)）**：
    - `lcu_discover` 仅通过只读 CIM 查询 `LeagueClientUx.exe` 启动参数（检测 WeGame 权限拦截并提示管理员运行）；`lcu_get_json` 强制白名单路径 + 硬编码 `GET`；`lcu_watcher_start` 通过 LCU 本地 WebSocket 仅订阅 `OnJsonApiEvent_lol-gameflow_v1_gameflow-phase`，实现**对局进行中零 HTTP 轮询**。
  - **Windows 原生剪贴板（[`src-tauri/src/clipboard.rs`](../src-tauri/src/clipboard.rs)）**：UTF-16LE + BOM 写入 `clip.exe`（`CREATE_NO_WINDOW` 无黑框，保留中文）。
  - **前端 IPC 接线（[`src/ui/runtime/tauri-bridge.ts`](../src/ui/runtime/tauri-bridge.ts)、[`src/ui/runtime/session.ts`](../src/ui/runtime/session.ts)、[`src/ui/App.tsx`](../src/ui/App.tsx)）**：桌面端自动启用原生 KOOK 通道、实时 WebSocket 按钮联动、顶部「开启国服只读监听」与原生剪贴板；纯浏览器 `npm run dev` 保持零报错降级兼容。
- **变更文件**：
  - `src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`、`src-tauri/tauri.conf.json`、`src-tauri/src/main.rs`、`src-tauri/src/kook.rs`、`src-tauri/src/lcu.rs`、`src-tauri/src/clipboard.rs`
  - `src/ui/runtime/tauri-bridge.ts`、`src/ui/runtime/tauri-bridge.test.ts`、`src/ui/runtime/session.ts`、`src/ui/App.tsx`、`package.json`、`package-lock.json`
  - `docs/TASKS.md`、`docs/STATUS.md`
- **验证结果**：
  - `cargo test`：**5 / 5 全部通过**（含 KOOK URL 白名单、按钮事件过滤、LCU 只读白名单、gameflow WS 解析与 Rust 源码 ACE 安全红线静态自检）。
  - `npm test`：**61 / 61 全部通过**（含新增原生桥接联调单测）。
  - `npm run build`：`tsc --noEmit && vite build` 零错误通过。
  - `npm run tauri -- build --no-bundle -- --locked`：Windows Release 打包成功，生成 `rift-redpacket-helper.exe`（26.69 MB）与 `WebView2Loader.dll`。
- **建议下一棒接手**：
  - 直接双击 `rift-redpacket-helper.exe`（与同目录 `WebView2Loader.dll` 一起）在国服五排开黑实测：配置 KOOK Bot Token/频道、点击「开启国服只读监听」、发开盘卡、实测赛后自动采集与频道按钮投票；
  - 将首局脱敏对局 JSON 落盘至 `fixtures/private/` 并跑 `npm run calibrate` 完成 `T07` 实机核对与权重微调。

### [2026-12-09 19:30] 872216051bill / Antigravity — 完成 Windows Tauri Release 打包验证 & 阶段交接
- **完成内容**：
  - 在 Windows 本机完成 Rust `1.100.1`（`stable-x86_64-pc-windows-gnu`）+ WinLibs MinGW-w64 环境配置，并验证 Tauri 2 Windows Release 编译打包一次通过。
  - 验证生成产物 `src-tauri/target/release/rift-redpacket-helper.exe`（20.35 MB）与同目录 `WebView2Loader.dll`（157 KB），`objdump -p` 核对无额外 MinGW 运行时 DLL 依赖（构建产物在 `.gitignore` 中未入库）。
- **变更文件**：
  - `docs/STATUS.md`（更新最新交接进度与下一棒清晰收尾清单）
- **验证结果**：
  - `npm test`：59/59 全部通过；
  - `npm run build`：`tsc --noEmit && vite build` 通过；
  - `npm run tauri -- build --no-bundle -- --locked`：Windows Release 编译打包成功，工作区保持干净。
- **注意点 / 待下一棒收尾**：
  - 当前 `src-tauri/tauri.conf.json` 的 `csp` 仅开放 `'self' ipc: http://ipc.localhost`，且 `src-tauri/src/main.rs` 尚为最小窗口启动壳；因此在 `.exe` 窗口内直接由浏览器 `fetch` 访问 KOOK 会受 CSP 限制。
  - 需优先在 `src-tauri/` 侧补齐原生桥接命令与事件转发，再将 `src/ui/runtime/session.ts` 中的 `fetch` / 剪贴板 / 事件监听切到 Tauri IPC。
- **建议下一棒接手（按优先级）**：
  1. **`src-tauri/` 原生桥接（最高优先）**：实现 Tauri 原生 KOOK HTTP 代理、KOOK WebSocket 网关监听（将 `message_btn_click` 推送给前端驱动 `T05B` 投票与 `T05C` 开盘认领）、以及 100% 纯只读 LCU 监听桥接（严守 `AGENTS.md` ACE 红线，仅连 `LeagueClientUx.exe` 且仅 GET），并接入 `src/ui/` 后重新验证 `npm test` 与 `npm run tauri -- build --no-bundle -- --locked`。
  2. **`T07` 首局真机国服五排校准**：开黑实机落盘脱敏 JSON 至 `fixtures/private/`，跑 `npm run calibrate` 核对 `teamPosition`、`challenges` 与时间轴坐标精度并收口 `T07`。

### [2026-12-09 18:55] 872216051bill / Antigravity — 完成 `T02` / `T03` / `T04` / `T05C` / `T06` 全模块实现与 `T07` 校准工具
- **完成内容**：
  - **`T03` 五路对位评分引擎（[`src/scoring/`](../src/scoring/)）**：实现上/野/中/AD/辅对位加权打分与均值严格 100 归一化（含离群值软限幅防塌缩）、五杀与经济落后抢大龙/远古龙免死金牌检测、25 分钟后基于时间轴相邻帧 `(x, y)` 线性插值的“周围 0 存活队友”孤身脱节阵亡判定（防正面团灭与开团误伤）。
  - **`T04` 账单状态机与当晚总账单（[`src/billing/`](../src/billing/)）**：严格落地 5 类局势定性、4 条防扯皮死规则（固定两档、缺一侧归零、豁免直接缩奖池、5 分钟超时归 0）、高光免死金牌保护、败局 `<70` 突破口优先于孤身脱节铁律、3 连跪熔断自动切和平模式及赢 1 局恢复、当晚总账单（支持 `puuid → KOOK user_id` 一人多号归并、全员录入到账后评选并列最大赢家）。
  - **`T05C` KOOK 开盘公告卡与小号自助认领（[`src/notifier/opening.ts`](../src/notifier/opening.ts)）**：实现四档金额 + 5 人归属开盘卡（4+1 自动分 `action-group`）、队友点按钮自助认领并保留历史大小号映射（一人多号记忆）+ 原地 `message/update` 原卡 + 房主桌面兜底改绑。
  - **`T02` 国服 LCU / SGP 纯只读探针与采集器（[`src/lcu/`](../src/lcu/)）**：实现白名单纯 `GET` 只读采集器、大厅 5 人 PUUID 缓存、`EndOfGame` 过滤（非召唤师峡谷/大乱斗/<5 分钟重开/非五排/AFK 人工协商）、LCU→SGP 字段补齐降级、时间轴 3 次重试降级、Windows `LeagueClientUx.exe` 只读命令行/lockfile 探测（含 WeGame 权限拦截提示）以及 ACE 反作弊红线静态自检单测。
  - **`T06` 桌面端 UI 正式模块接线（[`src/ui/`](../src/ui/)）**：通过 [`src/ui/runtime/session.ts`](../src/ui/runtime/session.ts) 接入真实 `T02/T03/T04/T05/T05C` 管道；启动页新增 5 人账号绑定核对与一键发 KOOK 开盘卡；裁判台支持导入 `MatchSnapshot` JSON 实算并追踪真实连败计数；跨页仲裁显示桌面角落 5 分钟迷你悬浮条（普通 DOM 浮层，非游戏内 Overlay）；收队页支持一键推送紫色总账单卡或自动剪贴板保底。
  - **`T07` 校准与字段核对 CLI（[`scripts/calibrate/calibrate.ts`](../scripts/calibrate/calibrate.ts)）**：实现 `npm run calibrate`，检查 `teamPosition`、`challenges` 与时间轴坐标范围，并统计前 10 场五路均分与给出权重微调建议。
- **变更文件**：
  - `src/scoring/`（`weights.ts`、`timeline.ts`、`engine.ts`、`index.ts`、`scoring.test.ts`）
  - `src/billing/`（`rules.ts`、`ledger.ts`、`index.ts`、`billing.test.ts`）
  - `src/notifier/`（`opening.ts`、`opening.test.ts`、`index.ts`）
  - `src/lcu/`（`filter.ts`、`normalize.ts`、`collector.ts`、`windows-probe.ts`、`index.ts`、`lcu.test.ts`）
  - `src/ui/`（`runtime/session.ts`、`runtime/session.test.ts`、`App.tsx`、`components/*.tsx`、`styles.css`）
  - `scripts/calibrate/`（`calibrate.ts`、`calibrate.test.ts`）、`fixtures/README.md`、`package.json`、`docs/TASKS.md`、`docs/STATUS.md`
- **验证结果**：
  - `npm test`：**59 / 59 全部通过**（含新增 26 项评分、账单、开盘认领、LCU/ACE 自检、校准与端到端联调测试）。
  - `npm run build`：`tsc --noEmit && vite build` 零错误通过，浏览器产物未引入任何 Node 依赖。
  - `npm run calibrate`：对默认样本完成字段核对与五路均分输出。
- **注意点 / 待真机收尾**：
  - 未修改 `src/shared/` 既有共享契约，完全向下兼容。
  - 本机无 Rust/Cargo 工具链，未执行 `tauri build`；真实国服五排首局对局 JSON 落盘与 KOOK WebSocket 原生网关事件桥接（Tauri 侧）待真机开黑环境实测收尾。
- **建议下一棒接手**：
  - 在国服客户端大厅开启时，用 `src/lcu/windows-probe.ts` 采集首局真实五排 JSON 落盘至 `fixtures/private/` 并运行 `npm run calibrate` 完成 `T07` 实机复核；
  - 在装有 Rust 工具链的环境中将 `windows-probe` 与 KOOK WebSocket 网关桥接到 `src-tauri/` 完成 Windows 桌面安装包打包。

### [2026-12-09 18:29] Sal / Antigravity — 完成 KOOK 真实频道 4 类卡片实发联调 & 阶段交接
- **完成内容**：
  - 使用本地 `config.local.json`（已 `.gitignore`，未入库）向真实 KOOK 频道实发验证了 4 类卡片：**单局最终判决书卡**、**今晚开盘 & 小号自助认领卡**、**战犯公审 5 分钟投票按钮卡**、**紫色收队总账单卡**，4 张全部 HTTP 200 / `code=0` 一次送达，卡片样式与按钮渲染已实机确认。
  - 注意：`POST /api/v3/message/create` 的 `target_id` 必须是**文字频道 ID**（不能填服务器 Guild ID）；单个 `action-group` 最多放 4 个按钮（5 人认领按钮需分 2 组）。
- **验证结果**：`npm test` 33/33 通过，`npm run build` 通过；真实 KOOK 频道 4 类 `CardMessage` 全部实发成功（按钮实时回调需待 `T06` 接入 KOOK WebSocket）。
- **安全核对**：仓库工作区干净，`config.local.json` 严格被 `.gitignore` 忽略，无任何 Token 或敏感信息提交。
- **建议下一位同学/Agent 优先接手（均可直接并行，互不冲突）**：
  - **`T02`**（`src/lcu/`）：国服 LCU / SGP 纯只读首局探针与采集器（严格遵守 `AGENTS.md` 的 ACE 红线）
  - **`T03`**（`src/scoring/`）：五路对位评分 + 100 分归一化 + 孤身脱节坐标判定
  - **`T04`**（`src/billing/`）：账单规则状态机 + 4 条铁律（超时 5 分钟）+ 3 连跪熔断 + 当晚总账单
  - **`T05C`**（`src/notifier/`）：KOOK 开盘公告卡与小号自助认领（`puuid → KOOK user_id` 一人多号记忆 + 原地更新原卡）

### [2026-12-09 18:06] Sal / Antigravity — 新增「KOOK 开盘公告 & 小号自助认领卡」规则与 `T05C` 任务
- **完成内容**：
  - 确定账号打通方案：底层按 `puuid → KOOK user_id` 持久化，支持**一人多号**（大号小号自动记忆、总账单合并）。
  - 每次开黑启动确认金额后，机器人向 KOOK 发送交互式**【今晚开盘 & 小号认领卡】**：老号自动带出，换小号的队友直接在 KOOK 点对应游戏名按钮自助认领并原地更新原卡；房主桌面端保留随时修改兜底。
  - 在 `docs/TASKS.md` 新增 `T05C`（KOOK 开盘公告卡与小号自助认领），同步更新 `T06` 依赖与验收标准、完整 PRD 及 2 页简略版 PDF。
- **变更文件**：`docs/PRD.md`、`docs/PRD_BRIEF.md`、`docs/峡谷红包局结算助手_PRD简略版_v1.0.pdf`、`docs/TASKS.md`、`docs/STATUS.md`。
- **建议下一棒接手**：`T02` / `T03` / `T04` / `T05C` 均可独立并行认领。

### [2026-12-09 18:00] Sal / Antigravity — 调整投票与仲裁窗口为 5 分钟
- **完成内容**：将 KOOK 频道按钮投票与桌面端仲裁倒计时窗口统一从 `30 秒` 调整为 `5 分钟`（`VOTING_WINDOW_MS = 300_000`），桌面端倒计时显示同步改为 `MM:SS`（`05:00` 起）与进度条上限 `300`，并同步更新 PRD、简略版 PDF、任务看板和协作规范。
- **变更文件**：`src/notifier/voting.ts`、`src/notifier/voting.test.ts`、`src/notifier/README.md`、`src/ui/App.tsx`、`src/ui/components/VerdictDesk.tsx`、`src/ui/components/StartupPanel.tsx`、`src/ui/mock/adapter.ts`、`docs/PRD.md`、`docs/PRD_BRIEF.md`、`docs/峡谷红包局结算助手_PRD简略版_v1.0.pdf`、`docs/TASKS.md`、`AGENTS.md`、`README.md`。
- **验证结果**：`npm test` 33/33 全部通过，`npm run build` 前端构建通过，Chromium 投票预览冒烟验证通过。
- **建议下一棒接手**：继续推进 `T02`（国服采集）、`T03`（评分与孤身脱节判定）、`T04`（账单规则状态机）或 `T06`（正式桌面接线），涉及仲裁超时均以 **5 分钟（`300_000 ms`）** 为准。

### [2026-12-09 17:55] Sal / Codex — 完成 `T05B`：KOOK 频道投票与房主兜底
- **完成内容**：频道按钮、投票资格、每人一票、30 秒锁定及原卡更新。频道投票不可用时，房主可在原截止时间内代点。晚到回执和迟到点击无法重开投票或改动锁定结果。
- **变更位置**：[`src/notifier/voting.ts`](../src/notifier/voting.ts)、[`src/notifier/cards.ts`](../src/notifier/cards.ts)、[`docs/PRD.md`](./PRD.md)。实现提交 [86c3afb](https://github.com/yangrenjie728/rift-redpacket-helper/commit/86c3afbfaf6e07691c55cedc59226110797a8283)。
- **验证结果**：33 项测试通过，前端构建通过。浏览器用模拟事件点通 4 票同意、免单与断线后房主代点。未发真实频道消息。
- **待联调**：T06 负责接入 KOOK WebSocket、原生 HTTP、结算及房主弹窗。复用一局对应的 `VotingSession`，用同一截止时间倒计时，只在确认待投票卡未发布时调用 T05 发送最终卡。详见 [通知模块说明](../src/notifier/README.md)。

### [2026-12-09 17:37] Sal / Codex — 完成 `T05`：KOOK 卡片通知
- **完成内容**：从锁定账单生成单局 CardMessage 和紫色收队卡。支持定向 @ 付款人、免单出卡和剪贴板保底。KOOK 限流时按响应头退避，送达不明时保留纯文本，避免盲目重发。单实例内按频道和局号或场次合并重复触发。
- **变更位置**：[`src/notifier/`](../src/notifier/)、[`package.json`](../package.json)。实现提交 [c7086fc](https://github.com/yangrenjie728/rift-redpacket-helper/commit/c7086fce934e30cec8b55e269c34f5c51cecaa82)。运行 `npm run kook:preview` 可离线检查消息。
- **验证结果**：19 项测试通过，含 16 项通知模块测试。前端构建和浏览器目标导入检查通过。CLI 用模拟传输确认 POST、消息 ID 与脱敏输出，未访问真实 KOOK 频道。
- **待联调**：`T06` 复用同一通知器，锁单后调用 `notifyVerdict`，收队时调用 `notifyNightLedger`。注入原生网络和剪贴板，Windows 真机与真实频道投递待验证。重启后需依赖持久化发送状态处理重复触发，接口说明见 [通知模块 README](../src/notifier/README.md)。

### [2026-12-09 17:03] Sal / Codex — 完成 `T06A`：桌面端交互原型
- **体验入口**：`npm ci` 后运行 `npm run dev`。确认今晚金额后，可选择模拟免单、双核带飞、功过相抵、战犯公审等赛况，体验 30 秒仲裁、唯一最终卡和收队总账单。
- **变更位置**：[`src/ui/`](../src/ui/) 和 [`src/main.tsx`](../src/main.tsx)，模拟数据集中在 [`adapter.ts`](../src/ui/mock/adapter.ts)。实现提交 [509efdb](https://github.com/yangrenjie728/rift-redpacket-helper/commit/509efdbf1a44a9c9f967e09a7b033713c49b9e3c)。
- **验证结果**：3 项共享测试、前端构建、macOS arm64 Tauri 调试编译通过。Chromium 点击核对了改价、MVP 豁免、四票通过、超时免单、账单合计及窄屏导航，演示无外部请求。
- **待联调**：`T06` 正式接入 `T02`～`T05` 的采集、评分、账单与推送。仲裁当前画在页面内，赛后独立桌面小窗口留待正式接线。KOOK 卡片和到账录入为演示。熔断使用预设赛况，功过相抵的安慰包暂按其余四人各发给当事人演示，具体规则由 `T04` 确认。

### [2026-12-09 16:47] Sal / Codex — 完成 `T01`：桌面工程脚手架与共享契约
- **完成内容**：Tauri 2 + Rust + React + TypeScript，锁定前端与 Rust 依赖。定义对局、时间轴、评分、仲裁、最终卡和当晚账单的共享类型，校验启动默认金额 2 / 5 / 5 / 1 元与三个开关，提供一场双方各五路的纯模拟对局。
- **变更位置**：[`src/shared/`](../src/shared/)、[`src-tauri/`](../src-tauri/)、[`config.example.json`](../config.example.json)、[`README.md`](../README.md)。实现提交 [afd55a0](https://github.com/yangrenjie728/rift-redpacket-helper/commit/afd55a088422d101f67c442450b60c795b8e57d8)。
- **验证结果**：`npm test` 3 项通过，`npm run build` 通过，macOS arm64 执行 `npm run tauri -- build --debug --no-bundle -- --locked` 成功。
- **待联调**：当前应用进入工程启动页。Windows 真机、真实五排字段和 KOOK 通道尚待对应模块测试。模拟时间轴仅覆盖样例事件，不能用于验证国服采样频率或位置精度。当晚账单结构区分应发与实际抢包到账，缺少实际到账数据时无法据此排出真实赢家。
- **下一步**：各自认领 `T02`（采集）、`T03`（评分）、`T04`（账单）或 `T05`（KOOK 推送），共享输入输出见 [README](../README.md#本地开发)。

### [2026-12-07 17:23] Sal / Antigravity — 完成 `T00`：PRD 定稿与多人 Codex 协作体系搭建
- **完成内容**：
  - 产出完整版 [docs/PRD.md](./PRD.md) 与群友确认版 [docs/PRD_BRIEF.md](./PRD_BRIEF.md)、[docs/峡谷红包局结算助手_PRD简略版_v1.0.pdf](./峡谷红包局结算助手_PRD简略版_v1.0.pdf)。
  - 将原先规划在 v1.1 的 3 项特性（时间轴坐标“孤身脱节阵亡”判定、前 10 场五路权重校准、散场“当晚总账单”一键汇总）正式并入 v1.0。
  - 明确每次启动工具先确认本晚金额，默认低门槛预填：**微躺 2 元 / 突破口 5 元（封顶） / 战犯赎罪 5 元（4 包） / 安慰包每人 1 元（共 4 元）**。
  - 明确默认输出渠道为 **KOOK 官方 Bot API（`POST /api/v3/message/create`，CardMessage `type: 10`）** + 剪贴板双保底，并写明国服 **ACE 反作弊纯只读安全红线**。
  - 建立 `AGENTS.md`（5 步防重复开发铁律）、`docs/TASKS.md`（可并行模块看板）与本交接日志。
- **变更文件**：
  - `AGENTS.md`
  - `README.md`
  - `docs/PRD.md`
  - `docs/PRD_BRIEF.md`
  - `docs/峡谷红包局结算助手_PRD简略版_v1.0.pdf`
  - `docs/TASKS.md`
  - `docs/STATUS.md`
- **验证结果**：PDF 经视觉检查确认 2 页 A4 无截断、数值前后一致。
- **建议下一棒接手**：
  - 优先认领 **`T01`（工程脚手架 + 共享数据契约 & Mock JSON）**；
  - `T01` 合并到 `main` 后，其余同学即可同时并行认领 `T02`（国服 LCU/SGP 采集）、`T03`（评分+脱节判定）、`T04`（账单规则+总账单）、`T05`（KOOK 推送）。

---

<!-- 新交接记录模板（复制粘贴到最顶部使用）：
### [YYYY-MM-DD HH:MM] 你的名字 / Codex — 完成 `TXX`：简短标题
- **完成内容**：
  - ...
- **变更文件**：
  - `src/...`
- **验证结果**：
  - 运行 `...`，全部通过（X passed）
- **注意点 / 接口变更**：
  - 无 / ...
- **建议下一棒接手**：
  - ...
-->
