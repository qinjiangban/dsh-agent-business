/**
 * 数字交付：下载令牌（HMAC 签名、可过期、可计数）与权益开通记录。
 * 密钥只来自运行期环境（env://），令牌里不含任何密钥与买家隐私。
 * @module dsh-agent-business/lib/fulfillment
 */

import { createHmac, timingSafeEqual, randomBytes } from 'node:crypto'
import { REST_API_PATH, DOWNLOAD_PATH } from './constants.js'

/** base64url 编码（不依赖外部包） */
function b64url(buf) {
  return Buffer.from(buf).toString('base64url')
}

function b64urlDecode(str) {
  return Buffer.from(str, 'base64url')
}

/** 签发下载令牌。令牌格式：`<payload-b64url>.<sig>` */
export function mintDownloadToken({ order_id, item_id, secret, ttlSeconds = 86400, nonce }) {
  const now = Math.floor(Date.now() / 1000)
  const payload = { o: order_id, i: item_id, exp: now + ttlSeconds, n: nonce ?? randomBytes(8).toString('hex') }
  const body = b64url(JSON.stringify(payload))
  const sig = createHmac('sha256', secret).update(body).digest('hex')
  return {
    token: `${body}.${sig}`,
    payload,
    expires_at: payload.exp,
  }
}

/**
 * 校验下载令牌：签名、格式与有效期。剩余（次数、订单状态）校验在 Ledger 完成。
 * @returns {{ ok: boolean, payload?: object, reason?: string }}
 */
export function verifyDownloadToken(token, secret) {
  if (typeof token !== 'string' || !token.includes('.')) {
    return { ok: false, reason: 'malformed token' }
  }
  const idx = token.lastIndexOf('.')
  const body = token.slice(0, idx)
  const sig = token.slice(idx + 1)
  const expected = createHmac('sha256', secret).update(body).digest('hex')
  const a = Buffer.from(expected)
  const b = Buffer.from(sig)
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: 'signature mismatch' }
  }
  let payload
  try {
    payload = JSON.parse(b64urlDecode(body).toString('utf8'))
  } catch {
    return { ok: false, reason: 'malformed payload' }
  }
  if (!payload || typeof payload.exp !== 'number') {
    return { ok: false, reason: 'missing expiry' }
  }
  if (Math.floor(Date.now() / 1000) > payload.exp) {
    return { ok: false, reason: 'expired', expired: true }
  }
  return { ok: true, payload }
}

/**
 * 构造下载链接。
 *
 * 指向**插件自己**的门禁端点，而不是商家侧一个"应该存在"的路径：
 * 之前生成的 `/deliver/download` 从未被注册，买家点了就是 404。
 * 现在由插件验令牌、核销次数，再决定跳转到商家配置的真实文件地址
 * （`catalog[].delivery_url`）；没配就给一个说明页，至少不是死链。
 */
export function buildDownloadUrl(merchant, token) {
  const base = merchant?.dsh?.agent?.service_endpoint ?? merchant?.dsh?.agent?.public_base_url ?? null
  if (!base) return { ok: false, reason: 'service_endpoint 未配置（部署后填 dsh.agent.public_base_url）' }
  return {
    ok: true,
    url: `${base.replace(/\/$/, '')}${REST_API_PATH}${DOWNLOAD_PATH}?token=${encodeURIComponent(token)}`,
  }
}
