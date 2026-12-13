/**
 * 买家 PII 的落盘加密。
 *
 * 问题：账本把买家联系方式明文写在 orders.json 里，服务器被入侵、
 * 数据目录被打包分享、或备份泄露，等于把客户名单送人。
 *
 * 做法：用商家自己的回调密钥派生一把 AES-256-GCM 密钥，只加密
 * PII 字段（联系方式、姓名）。订单号、金额、状态保持明文——它们是
 * 业务数据，不是个人信息，加密了反而没法排查。
 *
 * 兼容：读到的值不以 `v1:` 开头就当作明文原样返回（老账本不受影响）。
 * 密钥变了或数据被篡改时解密返回 null，绝不抛错打断营业。
 *
 * @module dsh-agent-business/lib/pii
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

const VERSION = 'v1'
const ALGO = 'aes-256-gcm'

/** 从商家密钥派生固定 32 字节的 PII 密钥（加域前缀，避免与签名密钥混用）。 */
function keyOf(secret) {
  return createHash('sha256').update(`dsh-pii:${String(secret ?? '')}`).digest()
}

/** 加密一个 PII 字符串。空值原样返回，避免把 null 变成密文。 */
export function encryptPII(value, secret) {
  if (value === null || value === undefined || value === '') return value
  if (typeof value !== 'string') return value
  const iv = randomBytes(12)
  const cipher = createCipheriv(ALGO, keyOf(secret), iv)
  const ct = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${VERSION}:${iv.toString('base64url')}:${tag.toString('base64url')}:${ct.toString('base64url')}`
}

/** 解密。明文（老数据）原样返回；解密失败返回 null。 */
export function decryptPII(payload, secret) {
  if (payload === null || payload === undefined) return payload
  if (typeof payload !== 'string') return payload
  if (!payload.startsWith(`${VERSION}:`)) return payload
  const parts = payload.split(':')
  if (parts.length !== 4) return null
  const [, ivB64, tagB64, ctB64] = parts
  try {
    const decipher = createDecipheriv(ALGO, keyOf(secret), Buffer.from(ivB64, 'base64url'))
    decipher.setAuthTag(Buffer.from(tagB64, 'base64url'))
    const out = Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64url')), decipher.final()])
    return out.toString('utf8')
  } catch {
    return null
  }
}

/** 脱敏展示：邮箱保留前两位与域名，手机保留后四位，其它只留首尾。 */
export function maskPII(value) {
  if (typeof value !== 'string' || value === '') return value
  const at = value.indexOf('@')
  if (at > 0) {
    const name = value.slice(0, at)
    const domain = value.slice(at)
    return `${name.slice(0, Math.min(2, name.length))}***${domain}`
  }
  if (/^\+?\d{7,}$/.test(value)) return `${value.slice(0, 3)}****${value.slice(-4)}`
  if (value.length <= 2) return '***'
  return `${value.slice(0, 1)}***${value.slice(-1)}`
}

/** 是否已是密文（用于迁移判断与测试断言）。 */
export function isEncrypted(value) {
  return typeof value === 'string' && value.startsWith(`${VERSION}:`)
}
