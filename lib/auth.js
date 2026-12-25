/**
 * 公网鉴权与权限边界。
 *
 * 设计目标（云端 24h 营业）：
 * - 发现面公开：well-known、healthz、商品卡页、catalog 快照；
 * - 写入面分两种凭证：
 *   · 购物卡下单（浏览器/对话卡片点「立即购买」）→ **卡令牌**（`card_token`，绑定商品、短期有效）；
 *   · 程序化写接口（MCP / UTP REST 投影等）→ **Bearer API key**（`DSH_MERCHANT_API_KEY`）；
 *   两者可叠加可选的双向身份鉴别（`X-Agent-Id` / `X-Agent-Credential`）。
 * - 管理面只给店主：订单、事件、退款、重载等；本机（127.0.0.1）免 token，公网必须 admin token。
 *
 * fail-closed：程序化写接口没有配置 API key 时一律拒绝，而不是"默认放行"；
 * 购物卡下单不受影响（卡令牌由服务端签发并绑定商品）。
 * 密钥只从 env:// 或平台环境变量读，绝不落 merchant.json。
 *
 * @module dsh-agent-business/lib/auth
 */

import { timingSafeEqual } from 'node:crypto'

/** 完全公开的路径前缀 */
const PUBLIC_PREFIXES = ['/.well-known/', '/healthz']

/** 公开的只读路径（正则精确匹配） */
const PUBLIC_READ = [
  /^\/$/,
  /^\/storefront$/,
  /^\/icon\.svg$/,
  /^\/cards\/catalog\.json$/,
  /^\/cards\/[^/]+\.html$/,
  /^\/cards\/[^/]+$/,
  // 买家自查订单：只读摘要，凭下单时下发的 order_status.token 校验
  /^\/cards\/orders\/[^/]+$/,
  // 数字商品下载：令牌本身就是凭证（限时、限次、可撤销），不需要额外 key
  /^\/download$/,
  // 支付宝 Vibe Pay 同步回跳结果页（只读中性展示，绝不以回跳参数作为付款依据）
  /^\/payments\/alipay\/return$/,
  // 本地上传的商品主图（文件名固定 img_<16hex>.<ext>，严格防路径穿越）
  /^\/media\/img_[a-f0-9]{16}\.(png|jpe?g|webp|gif)$/i,
]

/** 管理面：只给店主 */
const ADMIN_PATHS = new Set([
  '/overview',
  '/orders',
  '/checkouts',
  '/events',
  '/refunds',
  '/tickets',
  '/deliveries',
  '/disputes',
  '/refresh',
  '/bootstrap',
  '/audit',
  '/settings',
  '/settings/test-notify',
  '/setup',
  '/setup/rail',
  '/setup/create',
  '/setup/alipay-test',
  '/export/orders.csv',
  '/export/refunds.csv',
  '/export/audit.csv',
  '/quotes',
  '/catalog/items',
  '/catalog/upload-image',
  '/market',
  '/market/list',
  '/market/verify',
  '/market/sync',
  '/market/unlist',
])

/** 管理面的动态路径（带资源 ID 的操作） */
const ADMIN_PATTERNS = [
  /^\/catalog\/items\/[^/]+$/,
  /^\/refunds\/[^/]+\/(issue|sync-refund)$/,
  /^\/orders\/[^/]+\/(ship|cancel|confirm|confirm-bank-transfer|deliver-digital|sync-payment|close-payment)$/,
  /^\/quotes\/[^/]+\/(counter|bind)$/,
  /^\/disputes\/[^/]+\/(mediate|arbitrate)$/,
  /^\/tickets\/[^/]+\/close$/,
  /^\/evidence\/evb_[a-f0-9]{16}$/,
]

const BUYER_ORDER_REFUND = /^\/cards\/orders\/[^/]+\/refund$/

/**
 * 购物卡下单：不要求 Bearer key。
 *
 * 卡片是发给买家点的，买家浏览器不会带商家 API key。这一层放行，
 * 由 handler 校验卡页自带的短期令牌（lib/cards.js 的 verifyCardToken）——
 * 令牌绑定商品 + 2 小时过期，配合 write 档限流防刷。
 * 若这里要求 Bearer，公网部署后买家一点「立即购买」就 401，店等于开不了。
 */
const CARD_ORDER = /^\/cards\/(?:[^/]+|cart)\/order$/
const CARD_QUOTE = /^\/cards\/quote$/

/** 解析 env:// 引用；非 env:// 一律拒绝（防止密钥内联进档案） */
function readRef(ref) {
  if (typeof ref !== 'string' || ref.length === 0) return null
  if (!ref.startsWith('env://')) return null
  const name = ref.slice('env://'.length)
  return process.env[name] ?? null
}

/**
 * 读取鉴权配置。优先级：merchant.dsh.auth 的 env:// 引用 → 平台环境变量。
 */
export function authConfigOf(merchant) {
  const a = merchant?.dsh?.auth ?? {}
  return {
    apiKey: readRef(a.api_key_ref) ?? process.env.DSH_MERCHANT_API_KEY ?? null,
    adminToken: readRef(a.admin_token_ref) ?? process.env.DSH_ADMIN_TOKEN ?? null,
    /** 是否要求读接口也验 key（默认 false：商品卡公开可读） */
    requireReadAuth: a.require_read_auth === true,
    /** 写接口是否要求对方带智能体身份码（X-Agent-Id，GB/Z 185.3 双向鉴别的入站侧） */
    requireAgentIdentity: a.require_agent_identity === true,
    /** 写接口是否要求对方带凭证头（X-Agent-Credential，只验存在不验真伪） */
    requireAgentCredential: a.require_agent_credential === true,
  }
}

/** 身份码结构：OID 分层（GB/T 26231 形态，AIC 也是这种形态） */
const AGENT_ID_RE = /^[0-9A-Za-z]+(\.[0-9A-Za-z]+)+$/

/** 取请求头里的对方身份信息（小写键；Node 的 req.headers 已是小写）。 */
export function agentIdentityOf(headers = {}) {
  const rawId = headers['x-agent-id']
  const rawCred = headers['x-agent-credential']
  const agentId = typeof rawId === 'string' ? rawId.trim() : ''
  const agentbusId = typeof headers['x-agentbus-id'] === 'string' ? headers['x-agentbus-id'].trim() : ''
  return {
    agent_id: agentId || null,
    agentbus_id: agentbusId || null,
    credential_present: typeof rawCred === 'string' && rawCred.trim() !== '',
  }
}

/** 代理转发头：出现任意一个，说明请求经过了反向代理 */
const FORWARD_HEADERS = ['x-forwarded-for', 'x-real-ip', 'forwarded', 'cf-connecting-ip']

/**
 * 是否来自本机。
 *
 * 关键：nginx/Caddy 反代后，socket 地址**永远**是 127.0.0.1。
 * 如果只看 socket 地址，公网请求会被当成店主本人，管理面（订单、买家联系方式、
 * 退款、重读档案）就对全世界敞开了。
 *
 * 判定规则：socket 是本机 **且** 没有任何转发头。真本机 curl 不会带
 * X-Forwarded-For；经过代理的公网请求一定带。这样默认安全，不需要额外配置。
 */
const isLocal = (remote, headers = {}) => {
  const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
  if (!isLoopback) return false
  return !FORWARD_HEADERS.some((h) => headers?.[h])
}

/**
 * 客户端 IP：优先取转发头里的第一跳，否则用 socket 地址。
 *
 * 只用于限流分桶（伪造 XFF 只能绕过自己的限流，害不到别人），
 * **不用于鉴权**——鉴权见 isLocal。
 */
export function clientIpOf(headers = {}, socketAddr = null) {
  const xff = headers['x-forwarded-for']
  if (typeof xff === 'string' && xff.trim()) {
    const first = xff.split(',')[0].trim()
    if (first) return first
  }
  const real = headers['x-real-ip']
  if (typeof real === 'string' && real.trim()) return real.trim()
  const cf = headers['cf-connecting-ip']
  if (typeof cf === 'string' && cf.trim()) return cf.trim()
  return socketAddr ?? '127.0.0.1'
}

/** 常量时间比较，避免 token 长度/内容被计时侧信道推断 */
function tokenEquals(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || expected.length === 0) return false
  const a = Buffer.from(provided)
  const b = Buffer.from(expected)
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function bearerOf(headers) {
  const raw = headers?.authorization ?? headers?.Authorization
  if (typeof raw !== 'string') return null
  const m = /^Bearer\s+(.+)$/i.exec(raw.trim())
  return m ? m[1] : null
}

const deny = (status, code, message) => ({ ok: false, status, body: { ok: false, code, message } })

/**
 * 程序化写接口的鉴权（Bearer API key）。
 *
 * 与购物卡下单的区别：购物卡面向陌生买家，凭证是卡页自带的卡令牌；
 * 程序化调用（MCP / UTP REST 投影 / 外部 Agent 直连）由商家显式授权，必须带 Bearer key。
 * 未配置 key 时 fail-closed（503），而不是默认放行。
 *
 * @param {{ apiKey: string|null, requireAgentIdentity?: boolean, requireAgentCredential?: boolean }} config
 * @param {Record<string, unknown>} headers
 */
export function authorizeProgrammaticWrite(config, headers = {}) {
  if (!config?.apiKey) {
    return deny(
      503,
      'WRITE_AUTH_NOT_CONFIGURED',
      '写接口未配置密钥：请设置 DSH_MERCHANT_API_KEY（购物卡下单凭卡令牌，不受影响）',
    )
  }
  const token = bearerOf(headers)
  if (!token) return deny(401, 'WRITE_KEY_REQUIRED', '写接口需要 Authorization: Bearer <api key>')
  if (!tokenEquals(token, config.apiKey)) return deny(401, 'WRITE_KEY_INVALID', '写接口密钥不正确')
  if (config.requireAgentIdentity) {
    const id = agentIdentityOf(headers)
    if (!id.agent_id) {
      return deny(401, 'AGENT_ID_REQUIRED', '写接口要求提供 X-Agent-Id（智能体身份码，如 AIC）')
    }
    if (!AGENT_ID_RE.test(id.agent_id)) {
      return deny(401, 'AGENT_ID_INVALID', 'X-Agent-Id 格式不符合分层标识结构（形如 1.2.156.…）')
    }
    if (config.requireAgentCredential && !id.credential_present) {
      return deny(401, 'AGENT_CREDENTIAL_REQUIRED', '写接口要求提供 X-Agent-Credential（身份凭证引用）')
    }
  }
  return { ok: true, scope: 'write' }
}

/**
 * 判定一次请求是否放行。
 * @param {{ path: string, method: string, headers?: object, remote?: string|null }} req
 * @param {{ apiKey: string|null, adminToken: string|null, requireReadAuth?: boolean }} config
 */
export function authorize({ path, method = 'GET', headers = {}, remote = null }, config) {
  const p = path || '/'

  if (PUBLIC_PREFIXES.some((prefix) => p.startsWith(prefix))) {
    return { ok: true, scope: 'public' }
  }

  if (method === 'GET' && PUBLIC_READ.some((re) => re.test(p)) && !config.requireReadAuth) {
    return { ok: true, scope: 'read' }
  }

  if (method === 'POST' && CARD_QUOTE.test(p) && !config.requireReadAuth) {
    return { ok: true, scope: 'read' }
  }

  if (method === 'POST' && CARD_ORDER.test(p)) {
    // 双向身份鉴别（GB/Z 185.3）可选：商家开启后，写接口必须带对方身份码（+ 可选凭证头）。
    // 只做"有没有、格式对不对"的检查；真伪核验归身份注册服务方，插件不假装能验。
    if (config.requireAgentIdentity) {
      const id = agentIdentityOf(headers)
      if (!id.agent_id) {
        return deny(401, 'AGENT_ID_REQUIRED', '写接口要求提供 X-Agent-Id（智能体身份码，如 AIC）')
      }
      if (!AGENT_ID_RE.test(id.agent_id)) {
        return deny(401, 'AGENT_ID_INVALID', 'X-Agent-Id 格式不符合分层标识结构（形如 1.2.156.…）')
      }
      if (config.requireAgentCredential && !id.credential_present) {
        return deny(401, 'AGENT_CREDENTIAL_REQUIRED', '写接口要求提供 X-Agent-Credential（身份凭证引用）')
      }
    }
    // 放行到 handler；卡令牌校验在 handler 内做（需要请求体）
    return { ok: true, scope: 'write' }
  }

  if (method === 'POST' && BUYER_ORDER_REFUND.test(p)) {
    // 买家自助申请退款：放行到 handler 校验订单令牌（只建申请进审批队列，绝不自动出账）
    return { ok: true, scope: 'write' }
  }

  if (ADMIN_PATHS.has(p) || ADMIN_PATTERNS.some((re) => re.test(p))) {
    if (isLocal(remote, headers)) return { ok: true, scope: 'admin-local' }
    if (!config.adminToken) {
      return deny(403, 'ADMIN_TOKEN_NOT_CONFIGURED', '管理面未配置 token：请设置 DSH_ADMIN_TOKEN，或从本机直连访问（不要经反向代理）')
    }
    const token = bearerOf(headers)
    if (!token) return deny(401, 'ADMIN_TOKEN_REQUIRED', '管理面需要 Authorization: Bearer <admin_token>')
    if (!tokenEquals(token, config.adminToken)) return deny(401, 'ADMIN_TOKEN_INVALID', '管理 token 不正确')
    return { ok: true, scope: 'admin' }
  }

  // 其余（如 GET /cards/:id 的 JSON）按只读处理
  return { ok: true, scope: 'read' }
}

/** 鉴权失败的响应体，供路由层直接 send */
export function authFailure(result) {
  return result?.body ?? { ok: false, code: 'FORBIDDEN', message: '拒绝访问' }
}
