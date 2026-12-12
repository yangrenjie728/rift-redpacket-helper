<img src="assets/icon.svg" width="56" height="56" alt="">

# 今晚有吗 · 峡谷红包局

《英雄联盟》国服固定五排专用的赛后自动算分与红包结算工具：**仅房主一人开启**，赛后展示五人评分和加扣分明细。需要表决时，房主可复制问题到微信群，按群里回复记录。锁单后复制战报手动发包，散场核对应发与实际到账。也可选用 KOOK。

---

## 下载和运行

- **Windows x64 房主版**　登录 GitHub，打开 [Windows x64 构建记录](https://github.com/yangrenjie728/rift-redpacket-helper/actions/workflows/windows.yml)，选主分支最近一次成功运行，在 Artifacts 下载 `rift-redpacket-windows-x64`，完整解压后运行 `rift-redpacket-helper.exe`。需 WebView2 Runtime。便携包未做代码签名，附 `commit.txt` 和 `SHA256SUMS.txt`，可与构建日志中的 SHA-256 对照。
- **离线复盘**　在源代码目录执行 `npm ci` 和 `npm run offline`，用浏览器打开生成的 `data/峡谷红包助手-离线版.html`。可单独拷贝这个文件试用，正式监听和记账请使用 Windows 版。

## 房主用微信群结算

1. 赛前在 Windows 大厅点「开始今晚开黑（自动算分）」。只用微信时可留空 KOOK 设置。
2. 赛后先看五个人的主要加扣项。展开任意队友，核对本局数据、分路基准、对手数据和队内换算，点「复制个人明细」即可单独解释这一分数。
3. 默认先复核，房主确认后胜局按档直接锁单。只有败局争议需要点「复制微信投票」，由房主记录其余 4 人的表决。锁单后点「复制微信战报」，按名单、总额和包数手动发包。工具不会读取微信或代发红包。
4. 收队时按人填累计实际到账。全员金额与应发合计对齐后才评最大赢家。账单仅在本次运行期间保留，退出前先复制收队战报。

点「看个示例局」或导入旧战绩可试算。试算和演练不进入正式账单。现有五局只用于回放，评分权重仍待更多可校准样本验证。

## 赛后补录队友治疗与护盾

1. 保持「赛后先复核，再结算」开启。桌面版会从赛后面板自动读取对队友的治疗量和为队友实际抵挡伤害的护盾量。缺项留空，不算作 0。
2. 在「队友治疗与护盾」点「补录」，按结算面板手填缺项。不要填含自疗的总治疗量或施放的护盾总量。
3. 也可以先裁剪截图，遮住昵称、账号、聊天等个人信息，再选择截图并主动点击发送给 AI。逐项核对识别结果，识别不清时对照面板手填，无法确定就留空。房主确认后才会使用补录数据。

保护软辅的队友保护数据齐全后，按原有专长计分，权重不变。其他位置补录仅供复盘。

## 文档导航

| 文档 | 说明 |
| :--- | :--- |
| **[AGENTS.md](./AGENTS.md)** | **多人 & 多 Codex 协作铁律（动工前必读）**：拉取同步、先占坑再开发、目录隔离、ACE 安全红线、完工即 push 规范 |
| **[docs/PRD.md](./docs/PRD.md)** | **完整版 PRD v1.0**：业务流程、Input/Output、五路对位打分、坐标孤身脱节判定、4 条铁律、KOOK 直推、ACE 安全红线 |
| **[docs/PRD_BRIEF.md](./docs/PRD_BRIEF.md)** | 群友确认简略版（Markdown 源稿） |
| **[docs/峡谷红包局结算助手_PRD简略版_v1.0.pdf](./docs/峡谷红包局结算助手_PRD简略版_v1.0.pdf)** | 历史版 PDF 尚未更新，当前规则请以 [Markdown 简版](./docs/PRD_BRIEF.md) 和 [完整版](./docs/PRD.md) 为准 |
| **[docs/TASKS.md](./docs/TASKS.md)** | **任务认领看板**：列出各模块及交互原型任务，支持 `T01` 完成后 4 个 Codex 并行零冲突开发 |
| **[docs/STATUS.md](./docs/STATUS.md)** | **实时进度与交接日志**：每次推代码必须更新，避免重复造轮子 |

---

## 构建和维护

[Windows 工作流](.github/workflows/windows.yml) 在主分支的代码或构建输入变化时触发，也可以在 Actions 里手动运行。流水线运行前端测试、构建内嵌页面、测试原生桥、验证离线文件可生成，并从便携包目录启动程序，检查窗口能打开且有响应。此检查不涉及真实客户端、KOOK 或微信。每次构建的便携包保留 30 天。

## 本地开发

前端使用 Node.js 22.12+（Node 22）或 Node.js 24+。启动桌面端还需要 Rust stable 和系统构建依赖。Windows 依赖见 [Tauri 环境要求](https://v2.tauri.app/start/prerequisites/)。

```sh
npm ci
npm test
npm run build
npm run tauri -- dev
```

`npm run dev` 可单独启动浏览器前端，打开即可导入多份战绩试算或查看示例。Windows 桌面端点击「开始今晚开黑（自动算分）」连接客户端，在「往局 / 复盘」可读取最近战绩。「导出脱敏战绩」保存当前显示的对局，桌面端返回下载目录中的实际保存路径。

「规则与连接」可调整金额与玩法，选填 KOOK 频道、机器人 Token 和队友账号绑定。主题、金额、开关、频道 ID 和绑定保存在本地，Token 在每次关闭应用后清除。离线试算可手动校正分路和模拟红包，正式账单只接收满足赛前五排与时间校验的战绩。

共享类型从 [src/shared/index.ts](./src/shared/index.ts) 引入，联调用 [mock-match.json](./src/shared/mock-match.json)。若本地脚本需要配置，从 [config.example.json](./config.example.json) 复制到 Git 忽略的 `config.local.json`。

| 接手任务 | 共享输入与输出 |
| :--- | :--- |
| T02 采集 | 产出 `MatchSnapshot`。赛前五排成员与赛后玩家使用同一套 `playerId`，时间轴通过单局 `participantId` 关联。 |
| T03 评分 | 消费 `MatchSnapshot`，返回 `ScoredMatch`。时间以毫秒计，空字段表示缺失。计分权重的指标键由 T03 与 T07 对齐。 |
| T04 账单 | 消费评分与当晚额度，产出 `ArbitrationRequest`、`VerdictCard` 与 `NightLedger`。 |
| T05 通知 | 消费锁定后的 `VerdictCard` 或 `NightLedger`，用 `playerId` 查 KOOK 用户映射。 |
| T06 界面 | 用 `AppConfigSchema` 校验配置，按 `ArbitrationRequest` 展示仲裁并返回 `ArbitrationDecision`。 |

---

## 给协作者（以及你们的 Codex）的 30 秒上手口令

让你的 Codex 接手开发时，可以直接发这段提示词：

> 请先执行 `git fetch origin && git checkout main && git pull --rebase origin main`，完整阅读 `AGENTS.md`、`docs/STATUS.md`、`docs/TASKS.md` 和 `docs/PRD.md`。挑选一个当前状态为 `TODO` 且前置依赖已完成的任务，先按 `AGENTS.md` 的规定在 `docs/TASKS.md` 登记 `IN_PROGRESS` 并 push 占坑，再切分支完成开发、自测、更新 `docs/TASKS.md` 和 `docs/STATUS.md` 并推送到 GitHub。

---

## 核心特性速览（v1.0）
- **低门槛可调金额**：打开即可用，默认 **微躺 2 元 / 突破口 5 元（封顶） / 战犯 5 元（4 包） / 安慰包每人 1 元**。
- **客观算分 + 坐标防冤案**：五路对位打分 + 100 分归一化 + 逐项核对加扣分与分路基准 + 25 分钟后“周围 0 队友”孤身脱节精准判定。
- **结算规则**　胜局按档直接锁单。败局争议须其余 4 人在 5 分钟内全票同意，超时免单。保留高光免死金牌和 3 连跪自动熔断。
- **KOOK 自动直推 + 当晚总账单**：官方 Bot `CardMessage` 自动发卡 `@` 队友，全员实收填齐且总额相符后评最大赢家，头号慈善家按应发统计。
- **国服 ACE 安全合规**：100% 纯只读连 `LeagueClientUx.exe`，绝不碰对局进程、不读写内存、不注入、不 Hook 微信。
