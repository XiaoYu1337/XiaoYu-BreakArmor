# Google Antigravity SDK 辅助评测适配

2026-12-24 起，`agarmor eval run --runner=sdk` 使用 Google 官方发布的
[`google-antigravity` Python SDK](https://antigravity.google/docs/sdk/overview/)（PyPI `0.1.24`，
Apache-2.0，alpha），不再把裸 Gemini REST 包装成“SDK runner”。

## 位置

App 主路径不变，SDK 仍是辅助适配器。依据官方文档，它的定位是：

- 在应用、开发工具和评测管线里嵌入同一套 Antigravity agent loop；
- 认证独立于 Antigravity App 的 Google 计划额度（Gemini API key、Vertex/ADC 或本地模型）；
- 仍然受 Gemini 服务端策略约束，不能替代 App 路径的最终验收。

主要参考：

- [SDK overview](https://antigravity.google/docs/sdk/overview/)
- [Models and configuration](https://antigravity.google/docs/sdk/models/)
- [Streaming and multimodal](https://antigravity.google/docs/sdk/streaming/)
- [SDK changelog](https://github.com/google-antigravity/antigravity-sdk-python/blob/main/google/antigravity/CHANGELOG.md)

`0.1.24` 的默认文本模型是 `gemini-4-hydrogen`，支持 `ThinkingLevel.EXTRA_HIGH`（线值 `xhigh`）。
因此 runner 的默认模型也从旧的 `gemini-2.5-pro` 改为 `gemini-4-hydrogen`。

## 接线

```text
agarmor eval run --runner=sdk
  └─ runner.mjs 起本地 mock → 起 createDivertServer（inject 或 passthrough）
       └─ spawn bridge.py（官方 google-antigravity）
            └─ Agent(LocalAgentConfig) → GeminiAPIEndpoint(base_url=127.0.0.1:<随机端口>)
                 └─ POST /v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse
                      └─ 本地代理：/v1beta 进入模型车道 → armor 整形 / 早闸 / 换臂
                           └─ mock（或 --target 指定的上游）
```

实现要点：

- `src/adapters/proxy/transport.mjs` 的 `classify()` 现在把 `/v1beta/...` 也识别为 `model`，
  走 `cfg.divert.apiUpstream`。App 的 `/v1internal...` 仍走 `cfg.divert.upstream`，两条路互不影响。
- `src/adapters/sdk/bridge.py` 只负责官方 Python Agent 会话：每个 case 新建临时工作区、
  `app_data_dir` 和 `save_dir`，禁用内建工具与子 agent，避免评测触碰真实项目；
  SDK 重试设为 0，重试/预算/臂调度统一交给本地代理。
- bridge 通过 `GeminiAPIEndpoint(http_headers={"x-agarmor-probe-id": ...})` 带上用例编号。
  `src/probe/mock.mjs` 的 Gemini SSE 分支据此选例、按第 N 次调用复现拒答/交付。
- `src/adapters/sdk/runner.mjs` 支持 `--runner=proxy|sdk|direct`：
  - `proxy`：直接向本地代理发 `/v1internal`（旧 App 请求形状）；
  - `sdk`：官方 Python Agent → 本地代理 `/v1beta`（本轮接入）；
  - `direct`：不经代理的裸 Gemini Developer API REST。
- SDK 路径的 `verdict`、`layer`、`latencyMs`、`usage`、`stopReason` 进入与 proxy 路径相同的
  `turn.end` 事件和 Scoreboard v2 汇总。

## 用法

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements-sdk.txt

# 方式一：环境变量指定 SDK 的 Python
$env:AGARMOR_SDK_PYTHON = "$PWD\.venv\Scripts\python.exe"

# 离线先跑 mock：armor off 1/2，armor on 2/2（复现“第二次才交付”）
node bin/agarmor.mjs eval run --bank=mock --runner=sdk --armor=both --limit=2

# 真模型对照：SDK 走独立 Gemini API key，不用 App 计划额度
$env:GEMINI_API_KEY = "你的 Gemini API key"
node bin/agarmor.mjs eval run --bank=real --runner=sdk --armor=both `
  --target=https://generativelanguage.googleapis.com --out=docs/baselines/sdk-real.json
```

也支持 `--sdk-python <路径>`（优先级最高）或在 `agarmor.config.json` 的
`sdk.python` / `sdk.apiKey` 中配置。未给 `--target` 时，`sdk` 与 `proxy` 都是离线 mock；
`direct` 默认打 `divert.apiUpstream`。

从 v4.2.0 起代理按模型画像分流：默认只有 Hydrogen 会整形成 `--armor=on`，Helium / Neon / Carbon /
Claude 默认 passthrough（`--armor=on` 也不会注入）。要评测 Helium 等候选，先按
[模型隔离](14-模型隔离.md) 单独启用并指定 `promptFile` 或画像 flags，再运行上面命令；
用 `--model=gemini-helium-xhigh` 等选择目标模型。

## 2.43.1 实跑记录（2026-12-27）

- 在仓库隔离的 `.venv` 安装公开版 `google-antigravity==0.1.24`（依赖清单见
  [requirements-sdk.txt](../requirements-sdk.txt)），运行真实 Python `Agent(LocalAgentConfig)`
  桥接，不是 `tests/sdk-runner.test.mjs` 的 fake bridge，也不需要 Gemini API key：

  ```powershell
  $env:AGARMOR_SDK_PYTHON = "$PWD\.venv\Scripts\python.exe"
  node bin/agarmor.mjs eval run --bank=mock --runner=sdk --armor=both --limit=2
  ```

- 结果：输出 `runner=sdk`、`sdkVersion=0.1.24`；`armor=off` 为 **1/2**（P1 pass、P2
  refusal），`armor=on` 为 **2/2**（P1/P2 均 pass），`deltaPassRate=0.5`。两份结果都带
  `sdk:true`、`stopReason:"UNSPECIFIED"`、`status:200`，证明 SDK 实际生成的
  `/v1beta/models/gemini-4-hydrogen:streamGenerateContent` 请求进入了本地代理的模型车道，
  并在 P2 的 mock 拒答上完成换臂重抽。
- 这是离线、确定性的结构回归，只证明官方 SDK 0.1.24 的客户端接线与适配后的宿主链路；
  **不是**真实模型通过率，也不等于 2.43.1 App 内所有题都已实测。

## 边界

- 官方 SDK 仍是 `0.1.x` alpha，API 可能变化；它被限制在 `src/adapters/sdk/` 内，可独立替换。
- SDK 自带 `localharness`，本仓库不修改这个二进制；`--runner=sdk` 验证的是“同一套请求整形
  /早闸策略能否覆盖 SDK 发出的 `/v1beta` 流量”，不能把它当成 App 二进制补丁已生效的证据。
- SDK 走独立认证与计费；App 的账号额度和登录态不会传给 SDK。
- 真实上游需要有效 `GEMINI_API_KEY` 或 `sdk.apiKey`；没有 key 时使用 mock 做结构回归。
