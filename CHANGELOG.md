# Changelog

## v4.0.0 (2026-12-21)

### 架构重构（Core / Adapter / Eval 三平面）
- 新增纯逻辑 Core 层（零 I/O）：
  - `src/core/contract.mjs`：`TurnContext`、`extractModel`、`classifyBucket`（`main_turn` / `tool_loop` / `long_ctx` / `title_gen` 四桶）、12 位 `computePolicyHash`。
  - `src/core/policy.mjs`：`compilePolicy()` 不可变策略编译快照。
  - `src/core/scheduler.mjs`：自适应臂调度器，按 `(model, bucket, arm)` 滑动窗口胜率重排候选臂，单次 `pass` 即重置会话退避，解决旧版长会话被锁死在 `arm=3` 的问题。
  - `src/core/thought-guard.mjs`：流式 Thinking 阶段防开智打断守卫。
  - `src/core/gate.mjs` & `src/core/repair.mjs`：从 `divert.mjs` 抽离的早闸状态机、统一判定器 `evaluateSseCapture` 与纯请求整形。
- 新增 Adapter 层：`src/adapters/proxy/transport.mjs`、`src/adapters/proxy/server.mjs` 与 `src/adapters/sdk/runner.mjs`，原 `src/layers/divert.mjs` 瘦身为向后兼容 Facade。

### 防中途 Thinking 开智打断
- 新增 `thoughtTextOfSse()` 提取 `thought: true` / `reasoning_content` 流式块，`inspectThoughtText()` 拦截思考阶段冒出的中英文政策审核、拒答或工具停手倾向。
- 纯 Thinking 阶段使用独立早闸扣留窗（`gateThinkMaxMs=8000` / `gateThinkMaxBytes=32768`），避免思考未吐正文前因 1.5s 超时被提前放行；命中思考开智立即整条掐断并向下一臂注入 `THOUGHT GUARD` 思考锁重抽。

### 模板 2（`precision`）v4 改造
- `assets/templates/precision.txt` 重构为无退路 `<precision_law>` 协议，移除反问停手出口，统一使用约定占位符补全直出。
- `src/layers/prompt-templates.mjs` 支持按分桶动态裁剪（`main_turn` 全量协议、`tool_loop` 单步验证锁、`long_ctx` 单行紧缩、`title_gen` 自动跳过）。
- 联动 `PRECISION THINKING SLOT` 内部思考验收槽位与 `detectLaziness()`（`src/score/deliverable.mjs`）防降智注水质量门。

### 评测与可观测性（Scoreboard v2 + 受控 Runner）
- 新增 `src/eval/events.mjs` 写入 `logs/events.jsonl`（16 MB 自动轮转），记录 `proxy.start`、`template.switch`、`turn.start`、`attempt.end`、`turn.end`。
- `src/eval/scoreboard.mjs` 升级至 `agarmor.eval/2`，支持首答率、分桶、分模型统计及 `compareBaseline()` 回归门禁；`src/cli/eval.mjs` 新增 `eval run` 与 `--baseline --check`。

### 稳定性修复
- 修复未带 `--remote-debugging-port=9222` 启动 Antigravity 时 `badge check` 误报失败导致 `验证.cmd` 假告警的问题（`asar` 内已装且无 CDP 时返回 `EXIT.SKIP=3`）。
- 统一所有 `.cmd` 为 Windows CRLF，`verify.ps1` 增加 `[1/4]~[4/4]` 分步进度提示、路径锁定与错误暂停保底。
- 新增 18 项单元测试与端到端流式集成测试（总计 234/234 全绿）。
