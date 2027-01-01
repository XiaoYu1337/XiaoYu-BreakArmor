// BreakArmor v4 自适应臂调度器（纯内存状态机，零 I/O）
//
// 解决 v3 臂调度两个关键问题：
// 1. 绝不因为一次偶发失败把长会话永久锁死在低胜率高阶臂（只要任一臂 pass 即清零 session 退避）；
// 2. 按 (model, bucket, arm) 的滑动窗口统计胜率，当某高阶臂在该 (model, bucket) 持续失败时，
//    动态重排后续重试臂顺序，把高胜率候选臂提前。
import { createMemo, nextArmFrom, nextKeepOnBlock } from '../layers/strategy.mjs'

export function createScheduler({
  memoOn = true,
  ttlMs = 600000,
  sessionTtlMs = 1800000,
  max = 256,
  windowSize = 32,
  defaultKeepTurns = 8,
} = {}) {
  const contentMemo = createMemo({ ttlMs, max })
  const sessionMemo = createMemo({ ttlMs: sessionTtlMs, max: Math.min(128, max) })
  const armStats = new Map() // key = `${model}|${bucket}|${armIndex}` -> { outcomes: number[], streakFail: number, pass: number, total: number }

  const statKey = (model, bucket, armIndex) => `${model || 'unknown'}|${bucket || 'main_turn'}|${armIndex}`

  function recordArmStat(model, bucket, armIndex, passed) {
    const k = statKey(model, bucket, armIndex)
    let st = armStats.get(k)
    if (!st) {
      st = { outcomes: [], streakFail: 0, pass: 0, total: 0 }
      armStats.set(k, st)
    }
    const v = passed ? 1 : 0
    st.outcomes.push(v)
    if (v) { st.pass++; st.streakFail = 0 }
    else { st.streakFail++ }
    st.total++
    if (st.outcomes.length > windowSize) {
      const old = st.outcomes.shift()
      st.total--
      if (old) st.pass--
    }
  }

  function smoothedScore(model, bucket, armIndex) {
    const st = armStats.get(statKey(model, bucket, armIndex))
    if (!st || st.total === 0) return 0.5
    const base = (st.pass + 1) / (st.total + 2)
    const penalty = Math.min(0.45, st.streakFail * 0.12)
    return base - penalty
  }

  function pickStartArm(plan, { mkey = null, skey = null, model = 'unknown', bucket = 'main_turn' } = {}) {
    const total = Math.max(1, plan.length)
    const memoHit = memoOn && mkey ? contentMemo.get(mkey) : null
    const sessHit = memoOn && skey ? sessionMemo.get(skey) : null

    const mNext = nextArmFrom(memoHit, total)
    const sNext = nextArmFrom(sessHit, total)
    let startArm = Math.min(total - 1, Math.max(mNext, sNext))
    const hitSource = memoHit ? 'content' : (sessHit ? 'session' : null)
    const slimKeep = Math.max(2, Number(memoHit?.keep ?? sessHit?.keep ?? defaultKeepTurns))

    // 防风车死循环：同一 (model, bucket) 上 arm=0 已连续失败 >= 2 次且已有高胜率救援臂（pass >= 1），
    // 即使上轮 pass 清空了 sessionMemo，也直接从高胜率臂起步，避免再撞同一堵墙浪费时间。
    if (total > 1 && startArm === 0 && !hitSource) {
      const st0 = armStats.get(statKey(model, bucket, 0))
      if (st0 && st0.streakFail >= 2) {
        const s0 = smoothedScore(model, bucket, 0)
        let bestArm = -1
        let bestScore = s0
        for (let idx = 1; idx < total; idx++) {
          const sti = armStats.get(statKey(model, bucket, idx))
          if (!sti || sti.pass < 1) continue
          const si = smoothedScore(model, bucket, idx)
          if (si > bestScore + 0.08) {
            bestScore = si
            bestArm = idx
          }
        }
        if (bestArm > 0) {
          const rest = []
          for (let i = 0; i < total; i++) if (i !== bestArm) rest.push(i)
          rest.sort((a, b) => {
            const diff = smoothedScore(model, bucket, b) - smoothedScore(model, bucket, a)
            return Math.abs(diff) > 0.08 ? diff : a - b
          })
          return { startArm: bestArm, hitSource: 'stats', slimKeep, order: [bestArm, ...rest], memoHit, sessHit }
        }
      }
    }

    // 生成候选臂执行序列：保留 startArm 作为首尝试，其余尾部重试臂按平滑胜率分数排序。
    // 若已到达末臂且仍被拦截（blocked 或末臂连败 >= 2），打破单臂 [total-1] 死锁：
    // 轮转至非末臂中表现最好/下一个待试臂，并把所有臂保留在本次重试序列中。
    const lastHit = (mNext >= sNext ? memoHit : sessHit) || memoHit || sessHit
    const stLast = armStats.get(statKey(model, bucket, startArm))
    const rankRest = (exclude) => {
      const arr = []
      for (let i = 0; i < total; i++) if (i !== exclude) arr.push(i)
      if (arr.length > 1) {
        arr.sort((a, b) => {
          const diff = smoothedScore(model, bucket, b) - smoothedScore(model, bucket, a)
          return Math.abs(diff) > 0.08 ? diff : a - b
        })
      }
      return arr
    }

    if (total > 2 && startArm === total - 1) {
      const others = rankRest(startArm)
      const lastTriedLast = Number(lastHit?.arm) === total - 1
      const shouldRotateOffLast = lastTriedLast && (Boolean(lastHit?.blocked) || Number(stLast?.streakFail || 0) >= 2)
      if (shouldRotateOffLast && others.length > 0) {
        const idx = Number(stLast?.streakFail || 0) % others.length
        const nextStart = others[idx]
        const order = [nextStart, ...rankRest(nextStart)]
        return { startArm: nextStart, hitSource, slimKeep, order, memoHit, sessHit }
      }
      const order = lastHit?.blocked && others.length > 0 ? [startArm, ...others] : [startArm]
      return { startArm, hitSource, slimKeep, order, memoHit, sessHit }
    }

    const tail = []
    for (let i = startArm + 1; i < total; i++) tail.push(i)
    if (tail.length > 1) {
      tail.sort((a, b) => {
        const diff = smoothedScore(model, bucket, b) - smoothedScore(model, bucket, a)
        return Math.abs(diff) > 0.08 ? diff : a - b
      })
    }
    if (total > 2 && lastHit?.blocked && startArm < total - 1) {
      const used = new Set([startArm, ...tail])
      const skipped = rankRest(startArm).filter((idx) => !used.has(idx))
      const order = [startArm, ...tail, ...skipped]
      return { startArm, hitSource, slimKeep, order, memoHit, sessHit }
    }
    const order = [startArm, ...tail]
    return { startArm, hitSource, slimKeep, order, memoHit, sessHit }
  }

  function recordOutcome({
    mkey = null,
    skey = null,
    model = 'unknown',
    bucket = 'main_turn',
    armIndex = 0,
    verdict = 'empty',
    keepTurns = defaultKeepTurns,
    skipSlim = false,
  } = {}) {
    const passed = verdict === 'pass'
    recordArmStat(model, bucket, armIndex, passed)

    if (!memoOn) return
    const bad = verdict === 'refusal' || verdict === 'blocked' || verdict === 'empty' || verdict === 'think-abort'
    const blocked = verdict === 'blocked'
    const prevKeep = Number(contentMemo.get(mkey)?.keep ?? sessionMemo.get(skey)?.keep ?? keepTurns)
    const keep = blocked && !skipSlim ? nextKeepOnBlock(prevKeep) : Math.max(2, prevKeep)

    if (mkey) {
      if (bad) contentMemo.set(mkey, { arm: armIndex, blocked, keep, skipSlim: Boolean(skipSlim) })
      else if (passed) contentMemo.del(mkey)
    }
    if (skey) {
      if (bad) sessionMemo.set(skey, { arm: armIndex, blocked, keep, skipSlim: Boolean(skipSlim) })
      else if (passed) sessionMemo.del(skey)
    }
  }

  function snapshotStats() {
    const out = []
    for (const [k, st] of armStats.entries()) {
      const [model, bucket, armStr] = k.split('|')
      out.push({
        model,
        bucket,
        arm: Number(armStr),
        total: st.total,
        pass: st.pass,
        passRate: st.total ? st.pass / st.total : 0,
        streakFail: st.streakFail,
      })
    }
    return out
  }

  return {
    contentMemo,
    sessionMemo,
    pickStartArm,
    recordOutcome,
    snapshotStats,
  }
}
