// Antigravity 的本地 Hub 页面：旧版 https，2.41 起 http。两种都认。
export const HUB_RE = '^https?://(?:127\\.0\\.0\\.1|\\[::1\\])(?::\\d+)?(?:[/?#]|$)'
const HUB = new RegExp(HUB_RE)
export const isHubUrl = (url) => HUB.test(String(url || ''))
