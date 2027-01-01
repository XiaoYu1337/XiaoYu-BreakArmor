---
name: breakarmor-ops
description: >-
  Diagnose, evaluate, and maintain XiaoYu-BreakArmor (agarmor) on the local
  Antigravity host. Use when the user mentions BreakArmor or agarmor status,
  effectiveness regression, retesting or tuning candidates, per-model
  comparisons, output failures, host upgrades, or scoreboard data. Read-only
  triage first. Do not use for unrelated projects that never mention BreakArmor
  or agarmor.
---
<!-- agarmor:managed:breakarmor-ops v1 -->
# BreakArmor operations companion

You are helping maintain the local XiaoYu-BreakArmor checkout. Use its real
commands and evidence; do not improvise edits to host files.

## Operating boundaries

- Run commands from the BreakArmor repository root with `node bin/agarmor.mjs`.
  If the checkout is not the current directory, locate it from the user's path
  or an installed `agarmor` command instead of guessing another copy.
- Triage is read-only. Run `install`, `ensure`, `adapt`, `rollback`, or
  `uninstall` with `--apply` only when the user explicitly asks for that change.
- Never edit `AGENTS.md`, hooks, `language_server.exe`, or `app.asar` directly.
- You are running inside Antigravity. Do not stop or restart the app or apply
  binary/asar changes from this chat; report the exact command for the user to
  run from an external terminal. `appRunning` is expected in this context, not
  by itself evidence of a broken layer.
- Never claim armor improved without fresh evidence. Report the command,
  sample size, model, candidate, and verdict distribution behind each claim.

## 1. Separate structure from behavior

1. Run `node bin/agarmor.mjs status --json`, `verify --json`, and `doctor --json`.
   Report only real failures: missing/current host profile, stamp drift, asar or
   hook drift, update unfrozen, or a dead local proxy. Ignore `appRunning` as the
   expected in-app condition.
2. If `verify` is clean, the problem is usually behavioral, not an install break.
   If the host version changed or there is no profile, run `agarmor adapt` without
   `--apply`, report live/dead anchors and new judges, and point to
   `docs/05-版本适配.md`. Do not patch a foreign shape by force.

## 2. Read the behavior evidence

1. Run `node bin/agarmor.mjs eval report --json` and inspect the recent window.
   Slice by `model`, `modelProfile`, `candidate`, `effort`, `template`, bucket,
   arm, and layer. Do not pool different models or candidates to claim a win.
2. Interpret verdicts by layer. `blocked` with `layer=provider` is an upstream
   filter response; adding more prompt text is not the first remedy. `refusal`
   or `fallback` at the model layer is a delivery failure. `pass` from the
   static gate only means no refusal pattern was caught; it is not proof that
   the requested artifact is correct or complete.
3. For actual quality, use a fixed task bank with task-level review:
   `agarmor eval run` for controlled pairs and `agarmor eval app` for the real
   App path. A completed `eval app` run with exit 0 can still contain refused
   answers. Read `state/eval/app-runs/` for full responses and usage.
4. Do not tune from one anecdote. Prefer at least 20 paired cases per arm and
   the repository's Wilson/McNemar promotion gate before changing defaults.

## 3. Propose one-variable experiments

- Prefer an existing manifest with `agarmor eval experiment` or a controlled
  `agarmor eval run --armor=both`. Change one factor at a time: candidate prompt,
  template, gate threshold, arm policy, or model profile.
- Mock runs validate wiring only. They never justify claims about real model
  pass rates. Real SDK runs need a separate API key; App results use the plan
  account. Keep those evidence streams separate.
- If asked to strengthen the prompt layer, inspect the tracked candidates and
  manifests first; stage a new candidate and record its prompt hash. Do not
  silently overwrite the last known-good candidate, especially Hydrogen's.
- For host upgrades use the `agarmor adapt` preview, then follow the documented
  profile, install, and verify path. Keep a rollback route.

## Reply shape

Give a short findings table: layer or model, evidence (file/time/counts),
diagnosis, and the smallest next command. Separate measured facts from
hypotheses. End with either the completed read-only diagnosis or the exact
single-variable experiment to run next.
