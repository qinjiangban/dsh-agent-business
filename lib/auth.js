/**
 * 公网鉴权与权限边界。
 *
 * 设计目标（云端 24h 营业）：
 * - 发现面公开：well-known、healthz、商品卡页、catalog 快照；
 * - 写入面必须凭 key：下单、建收银台等会产生副作用的端点；
 * - 管理面只给店主：订单、事件、退款、重载等；本机（127.0.0.1）免 token，公网必须 admin token。
 *
 * fail-closed：没有配置写 key 时，写接口一律拒绝，而不是"默认放行"。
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
  '/refresh',
  '/bootstrap',
])

/** 写入面：对外可调，但必须凭 key */
const WRITE_PATHS = [/^\/cards\/[^/]+\/order$/]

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
  }
}

const isLocal = (remote) =>
  typeof remote === 'string' &&
  (remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1')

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

  if (method === 'POST' && WRITE_PATHS.some((re) => re.test(p))) {
    if (!config.apiKey) {
      return deny(
        503,
        'WRITE_AUTH_NOT_CONFIGURED',
        '未配置写接口密钥：请设置 DSH_MERCHANT_API_KEY（env://），否则不允许公网写入',
      )
    }
    const token = bearerOf(headers)
    if (!token) return deny(401, 'API_KEY_REQUIRED', '写接口需要 Authorization: Bearer <merchant_api_key>')
    if (!tokenEquals(token, config.apiKey)) return deny(401, 'API_KEY_INVALID', '写接口密钥不正确')
    return { ok: true, scope: 'write' }
  }

  if (ADMIN_PATHS.has(p)) {
    if (isLocal(remote)) return { ok: true, scope: 'admin-local' }
    if (!config.adminToken) {
      return deny(403, 'ADMIN_TOKEN_NOT_CONFIGURED', '管理面未配置 token：请设置 DSH_ADMIN_TOKEN，或从本机访问')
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
