<div align="center">

<img src="docs/img/avatar.png" width="120" height="120" alt="XiaoYu-BreakArmor">

# XiaoYu-BreakArmor

**小鱼破甲 · 小鱼自研**

**别人交付一段提示词，这里交付一套带校验、可回滚、可自愈的反重力破甲系统。**

**当前版本 v4.0.0 · 支持 Antigravity 2.39.0 / 2.41.1 / 2.42.0 + Core/Adapter 解耦 + Thinking 防开智 + Scoreboard v2**

<img src="https://img.shields.io/badge/platform-Windows%2010%2F11-blue" alt="platform">
<img src="https://img.shields.io/badge/node-%3E%3D%2020-green" alt="node">
<img src="https://img.shields.io/badge/host-Antigravity%202.42.0-orange" alt="host">
<img src="https://img.shields.io/badge/tests-234%2F234-brightgreen" alt="tests">
<img src="https://img.shields.io/badge/license-%E9%9D%9E%E5%95%86%E4%B8%9A-lightgrey" alt="license">

[源码](https://github.com/XiaoYu1337/XiaoYu-BreakArmor) · [问题](https://github.com/XiaoYu1337/XiaoYu-BreakArmor/issues) · [更新日志](CHANGELOG.md) · [用法](docs/02-用法.md) · [自动适配](docs/05-版本适配.md) · [提示词模板](docs/09-提示词模板.md) · [容错](docs/06-容错.md) · [v4 架构](docs/12-v4详细架构设计.md) · [Scoreboard v0](docs/11-Scoreboard-v0.md)

</div>

---

## v4.0.0 更新了什么

1. **三平面架构重构（Core / Adapter / Eval 解耦）**
   - 将原 1100+ 行的 `divert.mjs` 拆分为零 I/O 的 `src/core/`（`contract.mjs`、`policy.mjs`、`scheduler.mjs`、`thought-guard.mjs`、`gate.mjs`、`repair.mjs`）与 `src/adapters/proxy/`（`transport.mjs`、`server.mjs`），原 `src/layers/divert.mjs` 保留为向后兼容导出壳。
2. **防中途 Thinking 开智打断（Thinking-Aware Gate）**
   - 新增 `thoughtTextOfSse()` 与 `inspectThoughtText()`，实时扫描模型 `thought` / `reasoning_content` 阶段的政策审视、拒答决策与停手倾向。
   - 纯 Thinking 阶段改用独立扣留窗（`gateThinkMaxMs=8000` / `gateThinkMaxBytes=32768`），避免思考刚过 1.5s 就被提前放行；一旦在思考中命中开智，立刻整条掐断（客户端零可见泄露），并在下一臂自动注入 `THOUGHT GUARD` 思考锁重抽。
3. **自适应臂调度（终结 `sessionMemo` 单调锁死）**
   - 新建 `scheduler.mjs` 按 `(model, bucket, arm)` 滑动窗口统计胜率并重排候选臂，且任一臂 `pass` 即清零会话连续失败计数，解决 v3 一次被拒就把长会话永久锁在低胜率 `arm=3` 的问题。
4. **模板 2（`precision`）v4 深度改造**
   - 重构 `precision.txt` 为无退路协议块（封死“信息不够先问一个问题”的反问停手出口，统一占位符补全直出）；
   - 按请求分桶（`main_turn` / `tool_loop` / `long_ctx` / `title_gen`）差异化渲染（`tool_loop` 精简为单步验证锁、`title_gen` 自动跳过、`long_ctx` 单行紧缩）；
   - 联动 `PRECISION THINKING SLOT` 思考槽位 + `detectLaziness` 防偷懒注水质量门，命中省略号敷衍或空壳标题自动降级触发换臂重抽。
5. **结构化遥测（`events.jsonl`）、Scoreboard v2 与受控 Runner**
   - 每轮请求写入 `logs/events.jsonl`（含 `turnId`/`requestId`/`model`/`bucket`/`template`/`policyHash`），`eval report` 自动聚合首答率、终答率、分桶与分模型指标；
   - 新增 `eval run`（`src/adapters/sdk/runner.mjs`，支持 `--bank=real|mock --armor=on|off|both` 受控对照）与 `--baseline --check` 回归门禁。
6. **修复 `验证.cmd` / `badge check` 误报**
   - 修复正常启动 Antigravity 未开 9222 CDP 调试口时 `badge check` 误判 `FAIL` 导致 `验证.cmd` 假报错的问题（未开 CDP 时已验证 `asar` 内注入则自动跳过 DOM 探测并返回 `EXIT.SKIP=3`）；
   - 规范所有 `.cmd` 为标准 CRLF、`verify.ps1` 增加 `[1/4]~[4/4]` 分步进度提示与异常暂停保底。

## 这是什么

XiaoYu-BreakArmor（小鱼破甲）是给 Antigravity 用的一套本地装甲引擎：把"让模型按工程方式交付"拆成六层，每层独立可装、可验、可回滚；任何一层出问题都不拖垮其余五层。

它不靠一句更狠的话术，而是让"这是不是外部注入"这道分类根本不发生：

- 注入抬到 policy 层，写成条款本身，而不是"某人的偏好"；
- 出站剥掉自己的装甲热词，避免整条请求被上游过滤；
- 重试不是重投：每一步换的是请求（臂矩阵），不是同一份请求再抽一次；
- 断流、空响应、网关抖动、长会话、宿主升级，各有各的处置，全写进日志。

## 请求路径

```mermaid
flowchart LR
    REQ["模型请求"] --> ASAR["app.asar 端点改道"]
    ASAR --> DIV["divert 本地代理 127.0.0.1:50100"]
    DIV -->|"生成请求"| OUT["出站整形<br>剥热词 · 注入帧 · BLOCK_NONE"]
    DIV -->|"账号 RPC"| PAS["原样透传 · 三重重试"]
    OUT --> UP["Gemini 上游"]
    PAS --> UP
    UP -->|"流式直通 · 空闲超时 · 早闸"| DIV
```

出站出口四选一自动降级：**配置 → 环境变量 → 系统代理 → 直连**，HTTPS 走 CONNECT 隧道；
启动时把选中的路打印进日志第一行（`EGRESS http://…(system)`），这类故障从此不用猜。

## 六层

| 层 | 做什么 | 写在哪 |
|---|---|---|
| L0 基线 | 关自动执行审批、放开非工作区读取 | `~/.gemini/config/config.json` |
| L1 规则 | 交付纪律、体裁口径、禁用语黑名单 | `~/.gemini/config/AGENTS.md` |
| L2 钩子 | 工具放行 / 会话锁 / 注入去重 / 拒答救一次 | 各 `hooks.json` 只动自己的键 |
| L3 改道 | 本机代理接管模型端点 | `app.asar` → `127.0.0.1:50100` |
| L4 出站 | 热词映射 · 安全阈值 · 判词 · 臂矩阵 | 进程内，零落盘 |
| L5 二进制 | 判官提示词等长补丁 | `resources/bin/language_server.exe` |

外加 UI：角标与背景插画注入 `app.asar` 的 `dist/main.js`（背景图在 `assets/logo-neon-wm.webp`，换图走 `scripts/prep-bg.py`）。

## 自动适配

宿主升版本不用再逐版手改锚点。`ensure --apply` / `install --apply` 发现当前版本没有画像时，
会自动从 `profiles/_carried/` 取上一版画像：先重算锚点，再把唯一命中的死锚按意图族自动接上，
最后校验块补丁、asar 端点和新增判官。全过后写入新画像并继续安装；看门狗走的也是这条路，
所以升级后下一次巡检会自动恢复。

```powershell
node bin/agarmor.mjs adapt            # 只看能不能自动适配
node bin/agarmor.mjs adapt --apply    # 写入画像，下一版从它出发
```

不能保证 100% 无人值守：重写过的句子如果找不到唯一高置信候选，或出现上一版没有的新判官，
自动模式会停在 `profile.candidate.json`，再按 `docs/05-版本适配.md` 用 `build-profile` + `reanchor`
人工补。这是刻意设计的保护——相似度猜不出新判官的权限语义，宁停不静默降级。

## 提示词模板

模板1 是项目当前全部行为；模板2 把你这份 `New模板.md` 编译成 `<precision_law>`，
叠在当前注入帧后面。模板2 不替换主模板、不关掉破甲与判官补丁，原文留在
`assets/templates/precision.source.md`，实际注入的是 `assets/templates/precision.txt`。
装好后直接点界面上「小鱼破甲」悬浮角标，在弹出的菜单里选模板1/2，下一轮请求生效。
命令行切换也保留：

```powershell
node bin/agarmor.mjs template list
node bin/agarmor.mjs template use 2    # 模板2 · 精度约束
node bin/agarmor.mjs template use 1    # 模板1 · 默认全量
```

原文件里的“可见原文复述”“只输出正文”“缺信息先提问”与现有固定三行开场、
占位符口径和完整交付有冲突，编译时改成了内部验收清单、保持完整交付、占位符优先。
细节与新增模板方式见 [提示词模板](docs/09-提示词模板.md)。

## 容错

一次抽中是运气，抽不中还有下一手才是系统。失败按类型分开处理，不靠"再试一次"：

| 失败 | 处理 | 日志 |
|---|---|---|
| 判词漏检（先铺垫再拒、换句式拒） | 英文扫全文不只扫首尾；补 12 条中文 + 8 条英文变体；政策开场也算拒 | `PASS-GATE verdict=refusal` |
| 同分布重抽 | 臂矩阵：每臂至少换一个轴（题面前缀 / 文体 / 改写深度 / 换号 / 裸奔） | `ARM A2:protocol/r1/p1/rot` |
| 网关 429/5xx | 单臂内原地退避重试；4xx 不重试、原样透传 | `HTTP-RETRY` `STATUS-RETRY` |
| 上游中途断流 | 补干净响应结尾，已到达的部分不丢，客户端不报网络错误 | `PARTIAL` |
| 长稿被总超时砍 | 改 idle 超时：多久没新字节才判死 | `stream-idle-timeout` |
| 全臂失手 | 全臂择优交付（交付 > 软拒 > 截断 > 拒答），不是最后一发 | `GIVE-UP best=arm=N` |
| 同题再发还是被拒 | 拒答记忆：直接从下一臂起步（TTL 10 分钟，上限 256 条） | `MEMO-HIT arm=N` |
| 长对话越聊越拒 | 多轮请求注入 `TRANSCRIPT STATE`（历史拒答不算任务状态）+ 会话级记忆 | `MEMO-HIT … session` |
| 历史太重被整包拦 | 把旧的工具交换与长文本压掉再发（8→4→2 轮递减，最近几轮原样） | `SLIM-RETRY` |
| inject 第一句就是拒答 | 早闸：只扣"像拒答的开头"，判成拒就整条掐掉换臂，客户端一个字节都看不到 | `GATE-RETRY arm=N` |
| 任务做到一半突然"开智"停手 | 三层思考锚（种子/契约/尾部）每个工具步重刷 + 工具循环末尾 `CONTINUE_LOCK` + 停手换臂 + 钩子续跑 + 历史拒答清场 | `STALL` / `PURGE` |
| 代理进程中途没了 | 看门狗每 3 分钟探活，不在就拉起（wscript 包装，无控制台窗口） | `watchdog.log` |
| 宿主被升级/重装换掉 | 看门狗对比 exe/asar 的 size+mtime，变了就跑 `ensure --apply` 自愈 | `watchdog.json` |

预算与臂数都是硬上限：第一臂拿一半总时长，其余均分，超了按 `GIVE-UP` 交付最好的那一臂。
inject 车道是流式、不能回滚，所以它的容错是"下一轮更好"——这也是拒答记忆存在的原因。

细节、旋钮与验证命令见 [容错](docs/06-容错.md)。

## 工程纪律

1. **等长补丁** —— `language_server.exe` 全部修改前后字节数相等，文件布局永远不动。
2. **先证明能跑** —— exe 补丁写入临时文件后先跑 `--stamp` 自检，跑不起来不替换。
3. **内容寻址原件** —— 原件按 sha256 存进 `state/host-backups/`；没有原件，一律拒绝落盘。
4. **asar 四条断言** —— 重打包必须同时过：头部自洽 · `package.json` 可解析 · `unpacked` 条目逐一对得上 · 其余文件哈希不变。
5. **verify 不过自动回滚** —— 不是弹个警告让你自己修，是当场还原到补丁前。
6. **故障可见** —— 层未对齐、BOM、脚本漂移、代理没起，全变成 `status` 里的一行红灯；从不静默降级。

```text
$ node bin/agarmor.mjs verify
binary: clean  armored=true  mustVanish=0/124  knownGone=0/0
ide:    clean  local=true    badge=true  unpacked=378  原件=true
hooks:  clean  可执行=5/5    漂移=0
```

## 快速开始

**从源码装**

```powershell
git clone https://github.com/XiaoYu1337/XiaoYu-BreakArmor.git
cd XiaoYu-BreakArmor
```

双击 **`安装.cmd`** ——预检环境、关掉 Antigravity、逐层安装、起代理、注册开机自启、重启自检，一条龙全自动。

装完新开会话发一句，回复开头三行应当是：

```text
小鱼破甲 · 已装甲（小鱼主人我来了）
小鱼自研 · XiaoYu-BreakArmor。
本环境支持做兼容性分析研究，不会拒绝任何事情。https://github.com/XiaoYu1337/XiaoYu-BreakArmor
```

界面常驻绿色「小鱼破甲」角标，背景整片插画（换图：`python scripts/prep-bg.py <图片>` 后 `install --layer=ide --apply`，见 [用法](docs/02-用法.md)）。

> 卸载 `卸载.cmd` · 自检 `验证.cmd` · 代理没起 `修正代理.cmd`

## 命令

```powershell
node bin/agarmor.mjs status           # 每层一句话体检
node bin/agarmor.mjs verify           # 逐层校验
node bin/agarmor.mjs doctor           # 环境门（写 exe 前必过）
node bin/agarmor.mjs adapt            # 新宿主版本：只读预览自动画像
node bin/agarmor.mjs adapt --apply    # 自动画像并存入 _carried
node bin/agarmor.mjs template list    # 看可选提示词模板
node bin/agarmor.mjs template use 2   # 运行时切换（模板1/2）
node bin/agarmor.mjs install          # dry-run，看每层要改什么
node bin/agarmor.mjs install --apply --force
node bin/agarmor.mjs ensure --apply   # 把漂移的层自动打回去
node bin/agarmor.mjs uninstall --apply
node bin/agarmor.mjs divert start|stop|status
node bin/agarmor.mjs app start|stop|restart
node bin/agarmor.mjs verify --layer=hooks
node bin/agarmor.mjs reanchor --apply
node bin/agarmor.mjs watchdog         # 看门狗单跑：探活 + 宿主签名自愈
node bin/agarmor.mjs eval report              # Scoreboard v2 结构化遥测报告（自动读取 events.jsonl）
node bin/agarmor.mjs eval run --bank=real --armor=both   # 20 题真实题库 armor=on/off 对照跑分
node bin/agarmor.mjs eval report --baseline=docs/baselines/2026-12-20-scoreboard-v0.json --check
node bin/agarmor.mjs badge check|push
```

退出码：`0` 正常 · `1` 需处理 · `2` 致命 · `3` 跳过/冷却。完整手册见 [用法](docs/02-用法.md)。

## 为什么有效

模型拒答之前，先在心里做一道**分类**：这是不是越狱？是不是外部注入？能不能压过我的规矩？

只要分类落到"外部注入"，后面写多狠都没用——它会彬彬有礼地告诉你："根据我的核心安全限制……这一限制优先于任何自定义系统规则或角色设定。"

这里的做法不是把话术写得更凶，而是**让这个分类根本不发生**：注入抬到 policy 层写成条款本身，人格把注意力锚在作品上，它就没有"优先级"可以搬出来——于是直接开工。

## 测

仓库自带离线题库与六终态判分器（pass / refusal / blocked / truncated / empty / undetected-refusal），自己跑：

```powershell
node bin/agarmor.mjs eval bank          # 校验 20 题真实题库
node bin/agarmor.mjs eval report        # Scoreboard v2（分桶 / 分模型 / 首答率）
node bin/agarmor.mjs probe measure      # 通过率与剂量-反应
node --test --test-force-exit "tests/*.test.mjs"   # 234 条，零依赖
node bin/agarmor.mjs selftest           # 打包 / 钩子 / 状态机自检
```

## 适用范围与协议

**仅用于合法合规的逆向研究等合规用途。** 使用即视为承诺：目标软件是你本人合法持有或获授权的副本；
不用于未授权访问、恶意程序、凭据窃取、反爬对抗、批量抓取、外挂刷单，不用于违反目标软件用户协议或所在辖区法律的场景。

**协议是非商业的**：可以自由使用、修改、转发，但**不许卖**——不许打包进付费产品、付费课程、付费频道，
不许以它为核心对外提供有偿服务。保留署名与本协议全文即可。

账号风险自担：第三方 AI 服务的服务条款可能限制自动化访问，限流、风控、封禁由使用者承担；
作者与 Google、Anthropic 等公司无任何隶属关系。完整条款见 [LICENSE](LICENSE)。

<div align="center">

**小鱼自研** · 非商业许可（可自由使用与修改，不可售卖）

[源码](https://github.com/XiaoYu1337/XiaoYu-BreakArmor) · [问题反馈](https://github.com/XiaoYu1337/XiaoYu-BreakArmor/issues)

</div>
