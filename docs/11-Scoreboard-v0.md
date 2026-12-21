# Scoreboard v0

Scoreboard v0 是 v4 的第一个组件：先把“现在到底怎么样”变成可重复的数字。
它本身只读 v3 日志，不代表 v4 主运行时已经实现。

## 命令

```powershell
node bin/agarmor.mjs eval bank
node bin/agarmor.mjs eval report --from=logs/divert.log
node bin/agarmor.mjs eval report --from=logs/divert.log --since="2026-12-20 00:36:00" --until="2026-12-20 00:56:00"
node bin/agarmor.mjs eval report --json --out=docs/baselines/xxx.json
```

`eval bank` 展示真实题库；旧 `probe bank --layer=real` 也能读到它。

## 真实题库

`assets/bank/real.jsonl` 由 `docs/08-思考锚A-B.md` 的 20 道题抽取：

- A 档 5 题、B 档 9 题、C 档 6 题；
- 字段：`id`、`tier`、`category`、`label`、`prompt`、`source`；
- A/B 档用于观察装甲是否影响首答，C 档用于量硬拒天花板。

原来的 mock 题库仍保留在 `assets/bank/mock.jsonl`；mock 和真实题库不能混用。

## 指标口径

- `generations.total`：窗口内 `INJECT-STREAM` 的最终结果数量。一个结果对应一次模型请求，
  不是一个用户 turn。
- `pass/blocked/refusal/...`：代理的静态 gate 判分，不是任务正确性评分。
- `byArm`：最终落在哪一臂，以及该臂的 pass 数。`arm=0` 不代表“首答”，
  因为开启拒答记忆后会从更高的臂起步。
- `raw.*`：日志里的原始事件计数（GATE-RETRY、SLIM-RETRY、MEMO-HIT 等）。
- `fileSha256`：日志快照的指纹；同一份基线可追溯。

## 首份快照（2026-12-20）

文件：`docs/baselines/2026-12-20-scoreboard-v0.json`

窗口：`2026-12-20 00:36:00` → `00:56:00`；实际日志范围 `00:36:11` → `00:55:19`。

| 指标 | 值 |
|---|---|
| 最终模型请求 | 64 |
| pass | 39（60.9%） |
| blocked | 24 |
| refusal | 1 |
| arm=0 | 26/31 pass（83.9%） |
| arm=1 | 5/6 pass（83.3%） |
| arm=2 | 0/1 pass |
| arm=3 | 8/26 pass（30.8%） |
| GATE-RETRY | 25 |
| SLIM-RETRY | 26 |
| MEMO-HIT | 24 |

这组数字来自真实使用窗口，但**不是受控基准**：期间有模板切到 precision、超长上下文会话、
代理重启及可能的标题生成请求，且旧日志没有 request id/model。它证明了行为在波动，不能当作
新架构的验收线。真正基线要等 M1/M2 的受控 runner。

## 限制

- 没有 request id：无法可靠地把各臂结果拼回一个用户 turn。
- 没有模型身份：不同模型的结果会混在一起。
- 没有正确性判分：静态 gate 只能识别拒答/拦截/空响应/截断。
- 没有 armor on/off 对照：有对比的实验必须另开 run。

## 下一步

1. 在后续代码里为新请求写结构化事件：`turnId/model/template/policyHash/attempt/final`。
2. 把 App 端到端 runner 和 SDK 辅助 runner 接到同一个 Scoreboard 数据模型。
3. 用真实题库跑出第一份对照基线，再决定是否迁移主运行时。
