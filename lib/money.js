/**
 * 金额工具：全程以整数分（cents）运算，避免浮点误差。
 * merchant.json 中的金额是两位小数字符串（如 "199.00"）。
 * @module dsh-agent-business/lib/money
 */

/**
 * 把金额字符串/数字转成整数分，**允许负数**。
 * 用于规格加价（price_delta）这类有方向的金额。
 * @param {string|number} value
 * @returns {number|null} 无法解析时返回 null
 */
export function toSignedCents(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null
    return Math.round(value * 100)
  }
  if (typeof value !== 'string') return null
  const m = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(value.trim())
  if (!m) return null
  const sign = m[1] === '-' ? -1 : 1
  const whole = Number(m[2])
  const frac = m[3] === undefined ? 0 : Number(m[3].padEnd(2, '0'))
  return sign * (whole * 100 + frac)
}

/**
 * 把金额字符串/数字转成整数分。只接受两位以内小数，拒绝负数。
 * @param {string|number} value
 * @returns {number|null} 无法解析时返回 null
 */
export function toCents(value) {
  const cents = toSignedCents(value)
  return cents === null || cents < 0 ? null : cents
}

/** 整数分 → "199.00" 两位小数字符串 */
export function fromCents(cents) {
  const n = Math.trunc(cents)
  const sign = n < 0 ? '-' : ''
  const abs = Math.abs(n)
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`
}

/** 按百分比折算折扣分（四舍五入到分） */
export function pctOf(cents, pct) {
  return Math.round((cents * pct) / 100)
}

/** 金额相等比较（分） */
export function centsEqual(a, b) {
  return Math.trunc(a) === Math.trunc(b)
}
