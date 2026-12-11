/**
 * 极简滑动窗口限流（单进程内存）。
 *
 * 定位：单实例单商家的第一道闸，防脚本刷单/刷查询。
 * 不做分布式限流——多副本时各限各的，平台网关再兜一层。
 *
 * @module dsh-agent-business/lib/ratelimit
 */

const WINDOWS = {
  public: { limit: 240, windowMs: 60_000 },
  read: { limit: 120, windowMs: 60_000 },
  write: { limit: 20, windowMs: 60_000 },
  admin: { limit: 60, windowMs: 60_000 },
}

const buckets = new Map()
const MAX_BUCKETS = 10_000

function purge(now) {
  for (const [k, v] of buckets) {
    if (now - v.start > 5 * 60_000) buckets.delete(k)
  }
}

/**
 * @param {'public'|'read'|'write'|'admin'} scope
 * @param {string} key 通常是 IP，或 IP + key 前缀
 * @returns {{ ok: boolean, remaining?: number, retryAfter?: number }}
 */
export function checkRate(scope, key, now = Date.now()) {
  const cfg = WINDOWS[scope] ?? WINDOWS.read
  const mapKey = `${scope}:${key}`
  const b = buckets.get(mapKey)

  if (!b || now - b.start >= cfg.windowMs) {
    buckets.set(mapKey, { start: now, count: 1 })
    if (buckets.size > MAX_BUCKETS) purge(now)
    return { ok: true, remaining: cfg.limit - 1 }
  }
  if (b.count >= cfg.limit) {
    return { ok: false, retryAfter: Math.ceil((b.start + cfg.windowMs - now) / 1000) }
  }
  b.count += 1
  return { ok: true, remaining: cfg.limit - b.count }
}

/** 测试用：清空所有桶 */
export function resetRateLimit() {
  buckets.clear()
}
