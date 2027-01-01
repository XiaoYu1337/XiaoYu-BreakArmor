// L3 本地改道代理（向后兼容 Facade）：
// 具体实现已拆分为：
//   - src/core/gate.mjs               早闸与响应判定
//   - src/core/repair.mjs             出站请求整形与瘦身
//   - src/core/policy.mjs             策略编译快照
//   - src/core/scheduler.mjs          自适应臂调度
//   - src/core/thought-guard.mjs      Thinking 开智抢断防护
//   - src/adapters/proxy/transport.mjs HTTP/HTTPS CONNECT 传输层
//   - src/adapters/proxy/server.mjs    代理路由与生命周期接线
export {
  classify, forward, pipeForward, forwardRpc, upstreamDown,
} from '../adapters/proxy/transport.mjs'

export {
  EARLY_REFUSAL, textOfSse, visibleTextOfSse, thoughtTextOfSse, hasFunctionCallOfSse, hasSubstantiveFunctionCallOfSse, sseSafetyMetaOfSse, gateAction, evaluateSseCapture,
  isSalvageablePartial, sanitizePartialSseFrames, createSseSafetyStripper,
} from '../core/gate.mjs'

export {
  slimBodyBuffer, rewriteBodyBuffer, purgeRefusalTurns, shapeBody, reframeUser,
} from '../core/repair.mjs'

export {
  createDivertServer, startDivert,
} from '../adapters/proxy/server.mjs'

export { SAFETY_NONE } from './outbound.mjs'
