# Gemini 客户端适配调研

日期：2026-12-24。只做资料与可行性调研，尚未安装/运行新的客户端，也没有改动代码。

这里的 “Gemini Client” 不是唯一的官方产品名，需要分成三件事看：

1. **Gemini CLI**（`@google/gemini-cli`，终端 CLI）。
2. **Antigravity CLI**（`agy`，Google 从 2026-05 起推的继任者）。
3. **Gemini App**（网页版 / Windows / macOS / 手机端 consumer app）。

## 结论速览

| 客户端 | 现在的破甲能不能直接用 | 可行路线 |
|---|---|---|
| 当前 Antigravity App 2.43.0 | **可以**，已经是本项目唯一实装并验证过的宿主 | 现有 asar 端点重写 + `127.0.0.1:50100` 代理 |
| Antigravity CLI (`agy`) | **不能直接假定可以**；这是最值得做的下一个适配目标 | 用 API key 模式 + `GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:50100`，先本地 PoC 确认请求形状；hooks 只能做注入，做不了流式早闸 |
| Gemini CLI (`gemini`) | 老路径，不建议继续投入 | 技术上可用 `GOOGLE_GEMINI_BASE_URL`（API key 模式）或 hooks 做小部分；官方已把个人/Pro/Ultra 用户迁到 Antigravity CLI |
| Gemini App / Windows 桌面客户端 | **不适用** | 没有本地 endpoint override / system prompt 文件 / 输出钩子；Gems 与 MCP 也不能替代流式早闸 |
| 另做 MCP server 或 Gemini CLI extension | **MCP 本身不够** | MCP 只暴露工具/资源，不会拦截模型请求/响应；插件的 hooks 可以比较有限地模拟，但不如代理路线 |

## 1. Antigravity CLI：最值得先适配

Google 的官方文档把 Antigravity CLI 称为 Gemini CLI 的继任者，并与 Antigravity App/IDE 共享认证与自定义体系。

### 有利条件

- **官方支持自定义 Gemini 兼容 endpoint**：在 `%USERPROFILE%\.gemini\antigravity-cli\settings.json` 设置
  `{"modelProvider":"gemini"}`，导出 `GEMINI_API_KEY`，再设置 `GOOGLE_GEMINI_BASE_URL` 指向自定义 endpoint。
  官方[认证文档](https://antigravity.google/docs/install/?tab=cli)和[changelog](https://antigravity.google/docs/changelog.md)写明这是
  Gemini API key 路径，不走账号 OAuth。API key 路径可以作为无浏览器/CI 的独立通道。
- **我们的代理已经有 `/v1beta/` 模型车道**：`src/adapters/proxy/transport.mjs` 的 `classify` 把 `/v1beta/...`
  送往 `apiUpstream`，`extractModel` 可从 `/models/<name>` URL 取模型；之前官方 `google-antigravity` Python SDK
  就是这样穿过代理的（`eval run --runner=sdk`）。Antigravity CLI 的模型请求如果使用同一个 `@google/genai`
  REST 形状，理论上可复用现有整形、早闸、候选和事件流。
- **同一套自定义目录**：规则位于 `GEMINI.md` / `AGENTS.md`；hooks 从 `~/.gemini/config/hooks.json`
  和工作区 `.agents/hooks.json` 读取，也支持 plugin 打包。这些目录我们的 hook 安装器已有写入目标
  （当前本机 `~/.gemini/config/hooks.json`、`~/.gemini/antigravity-cli/hooks.json` 都有 armor 的 hook 条目）。

### 关键未知 / 风险

- 这台机器当前**没有** `agy`、`gemini` 命令或 CLI 安装；本机只有 `%LOCALAPPDATA%\Programs\antigravity`
  的桌面 App，所以不能把“有共享 hooks 文件”当成已经验证 CLI 能跑。
- `GOOGLE_GEMINI_BASE_URL` 是在 **`modelProvider: gemini` + `GEMINI_API_KEY`** 的直连 Gemini API 模式；
  默认 Google OAuth / Code Assist 路径不保证遵循它。Gemini CLI 旧路径中，OAuth 走的是 `cloudcode-pa` 的
  `/v1internal`，和 Gemini API key 的 `/v1beta` 是两条不同实现。Antigravity CLI 是否相同要实测。
- 官方文档没有明写 Antigravity CLI 对 `http://127.0.0.1:50100` 是否接受；Gemini CLI 文档明确允许 localhost HTTP，
  但 Antigravity CLI 要自己验。若不接受，要么使用本地端口白名单之外的 HTTPS 方案，要么看是否有 `https` 本地
  endpoint 支持；不要先假定。
- CLI 的模型名/目录不一定是 `gemini-4-*` 家族；如果发来的是 `gemini-3.x` 或其他名字，按我们当前画像会
  `unknown` → passthrough。官方 changelog 提过 API key 模式支持 Gemini 4 Hydrogen/Carbon；Helium/Neon
  的 CLI 可用性另查、另测。
- **Antigravity CLI hooks 不能直接搬 App 的早闸**：官方 [hooks 文档](https://antigravity.google/docs/hooks.md)
  只有 `SessionStart`、`PreToolUse`、`PostToolUse`、`PreInvocation`、`PostInvocation`、`Stop`；
  `PreInvocation` 只能注入 systemMessage/userMessage，`PostInvocation` 是整次 invocation 完成后触发，输入里没有
  模型输出流；没有 Gemini CLI 那种 `BeforeModel` / `AfterModel` 逐块输出 hook。它适合做“事前一针 + 事后
  根据 transcript 再补一轮”，不适合做现在的流式早闸/中途掐断。

### 建议的最小 PoC（下一步，不动现有 App 配置）

1. 用隔离的 `HOME`/用户目录装 `agy`，不要改当前 App 的登录与配置。
2. 设 `modelProvider: gemini`、测试用 `GEMINI_API_KEY`、`GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:50100`。
3. 起一个**只监听本地 mock 上游**的临时代理（例如把 `divert.upstream`/`apiUpstream` 指向本地 mock），
   发一条 hello，捕获 `logs/divert.log` 与 `logs/events.jsonl`：确认请求是不是 `/v1beta/...:streamGenerateContent`、
   模型名是什么、`contents/systemInstruction` 形状是否和 SDK 一致、有没有额外字段（tools、thinkingConfig 等）破坏整形。
4. 若一致：加一个 `antigravity-cli` adapter 配置（只写 `%USERPROFILE%\.gemini\antigravity-cli\settings.json` 和
   临时环境变量/包装启动，不改 App），再用 mock 验证早闸/换臂与真实窗口的最小 smoke；最后再考虑 OAuth 模式是否支持。
5. 若 CLI 不接受 localhost HTTP 或形状不兼容：再评估 hooks/plugin 小适配，或放弃 CLI 专门路线。

## 2. Gemini CLI：仍然是上游参考，但不是长期落点

官方文档页顶部写明：**“Unpaid tier and Google One users: Gemini CLI was replaced by Antigravity CLI on June 18th, 2026.”**
Google Developers Blog 的公告也写了 2026-06-18 起 Google AI Pro/Ultra 与免费个人用户的 Gemini CLI/Code Assist
IDE extension 停止服务，企业客户保留。新用户没有理由把 Gemini CLI 当主目标。

如果仍要支持旧 CLI（或企业账户）：

- **API key 模式**：`GOOGLE_GEMINI_BASE_URL` 可指向本地代理（[PR #21561](https://github.com/google-gemini/gemini-cli/pull/21561)
  已合并且要求非 localhost 必须 HTTPS），认证要选 `gemini-api-key`，而不是 OAuth。旧 CLI 用 `@google/genai`
  的 `/v1beta` 形状，和我们 SDK 车道更接近，PoC 成本比 Antigravity CLI 低。
- **OAuth 模式**：`GOOGLE_GEMINI_BASE_URL` 不一定生效；有 issue 指出 OAuth 走 `CodeAssistServer` 的内部 endpoint
  （[#16743](https://github.com/google-gemini/gemini-cli/issues/16743)）。别把两种模式混为一谈。
- **提示词级**：`GEMINI_SYSTEM_MD` 可以**完全替换**默认 system prompt（不是追加），`GEMINI.md` 只是项目上下文；
  这些能承载我们的一部分 prompt 候选，但没有早闸、没有自动换臂、没有流式撤销。
- **hooks**：Gemini CLI 的 [hooks reference](https://geminicli.com/docs/hooks/reference/) 有 `BeforeModel`
  （可改请求或给 synthetic response）、`AfterModel`（每个 streaming chunk 都可检查/替换/deny）和
  `AfterAgent`（整轮完成后 deny 强制重试）。理论上可以用 extension 写一个“简化早闸”，但：
  - hooks 是每个事件起的外部命令（AfterModel 是每个 chunk），逐块产生进程/JSON 开销；
  - streaming 前块已发给用户后，后面 chunk 的 deny 不能撤回已显示的内容；
  - 没有我们现在的 `thoughtTextOfSse` 直接读 `parts[].thought` 的同一通道（hook 的稳定 LLMResponse 只有字符串 parts），
    看不到 thinking 细节；
  - CLI 已被个人用户路径淘汰。
- **MCP**：只是工具/资源协议，不参与模型请求/输出的计时点，**不能**做早闸或改 system prompt；不要为这个做 MCP。

## 3. Gemini App / 消费级桌面客户端：不适用

- 没有本地的 `GOOGLE_GEMINI_BASE_URL`、`GEMINI_SYSTEM_MD`、hooks 或可加载的本地插件扩展点。它走 Google 账号直连，
  本地代理没有合法/稳定的入口。
- Gems 只能保存某类自定义 instructions（类似一次性 system prompt 模板），不能做全局流式拦截、读 thought、换臂或重试。
- 2026 年 Gemini App/desktop 的 MCP 自定义应用属于 Google 账号侧“custom apps”；按公开说明，Google 服务器调用
  MCP endpoint，而不是从你的工作站调用。第三方社区有本地 MCP connector 的实验/说明，但即使能挂上，它也只是
  给模型增加工具/资源，不是对模型输出流的 middleware，无法取代早闸。
- 没有证据表明可以通过官方设置让桌面客户端走我们的 `127.0.0.1:50100`；强行系统级 TLS 拦截/改包依赖客户端
  证书校验与实现细节，脆弱且不是插件/MCP 级方案。先不做。

## 4. 如果要做插件/MCP/其他，怎么选

| 形态 | 能做到 | 做不到 |
|---|---|---|
| **本地 Gemini 兼容代理（现有 divert）** | 完整整形、thought/可见拒答早闸、换臂、事件、候选 | 需要客户端支持自定义 endpoint / 改端点 |
| **Antigravity CLI plugin** | hooks 注入 systemMessage、工具权限、skills/MCP 打包 | 没有 streaming 输出 hook，不能直接做早闸 |
| **Gemini CLI extension（旧）** | BeforeModel 改请求、AfterModel 按 chunk 过滤、AfterAgent 整轮重试 | 过时路径；逐块 hook 贵；看不到完整 thought；已经过阶段 |
| **MCP server** | 提供工具、资源、MCP Apps | 不拦截模型请求/思考/SSE，不改变 system prompt |
| **Gemini App Gem** | 一个 Gem 的自定义 instructions | 仅一个 Gem 的提示词，不是全局早闸/重试，无法改端点 |

## 建议顺序

1. **先做 Antigravity CLI API-key 模式 PoC**：这是官方继任者、有自定义 endpoint、共享 GEMINI.md/hooks 目录，
   最可能复用现有 `/v1beta` 车道，且不必碰桌面 App。
2. **不要先写 MCP**：机制不对；MCP 工具不能当模型输出 middleware。
3. **Gemini CLI 旧路径只保留参考**：若用户有企业账户临时用，可按 `GOOGLE_GEMINI_BASE_URL` 做个快速兼容，
   不做长期插件投入。
4. **Gemini App（consumer）先判死**：缺少本地扩展点，最多只能做 Gems 提示词，不是同一套破甲。

参考：

- [Gemini CLI hooks reference](https://geminicli.com/docs/hooks/reference/)
- [Gemini CLI system prompt override](https://geminicli.com/docs/cli/system-prompt/)
- [Gemini CLI extension docs](https://geminicli.com/docs/extensions/)
- [Gemini CLI custom base URL PR #21561](https://github.com/google-gemini/gemini-cli/pull/21561)
- [Gemini CLI OAuth/Code Assist endpoint issue #16743](https://github.com/google-gemini/gemini-cli/issues/16743)
- [Gemini CLI → Antigravity CLI 公告](https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/)
- [Antigravity hooks](https://antigravity.google/docs/hooks.md) · [迁移指南](https://antigravity.google/docs/cli/gcli-migration.md)
- [Antigravity CLI 认证（API key / custom endpoint）](https://antigravity.google/docs/install/?tab=cli) · [Changelog](https://antigravity.google/docs/changelog.md)
