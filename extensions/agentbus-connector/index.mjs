/**
 * agentbus connector：独立的目录注册连接器（零依赖、无账本依赖）。
 *
 * 职责边界：
 * - 只读 merchant.json 的**公开索引字段**（店头 URL、Agent 接口地址、品类、联系方式、身份码）；
 * - 只做「上架 / 验证 / 下架 / 同步 / 本地状态」几件事，不接触订单、买家、账本；
 * - 不 import 插件业务模块（lib/ledger、lib/tools 等），可被任何 Runtime
 *   （DSH 插件、OpenClaw、自研 Node 脚本、CLI）直接复用；
 * - 只依赖 Node 内置能力（fetch/fs），测试可 mock 全局 fetch。
 *
 * 目录契约（两代都兼容）：
 * - 0.5（当前主流）：POST /api/register { agent_endpoint_url, protocols, ... }
 *   → { merchant_id, review_status: pending_verification, verification: { dns_*, agent_file_* } }
 *   商家完成 DNS TXT + 站点验证文件后 POST /api/register/verify { merchant_id, token } → 公开上架；
 *   下架改为登录平台账号后暂停展示（无 API 凭证）。
 * - 0.3（老目录）：POST /api/register { storefront_url, categories, contact }
 *   → { merchant_id, manage_token }；POST /api/unregister { merchant_id, manage_token } 下架。
 * 连接器按响应形状自动判断是哪一代，两代都能用。
 *
 * 状态文件：`<dataDir>/market-state.json`（0600，内含 manage_token）。
 *
 * @module dsh-agent-business/extensions/agentbus-connector
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

export const DIRECTORY_PROTOCOL = 'dsh-agent-directory/0.5'
export const DIRECTORY_PROTOCOL_LEGACY = 'dsh-agent-directory/0.3'
export const DIRECTORY_ENDPOINTS = {
  register: '/api/register',
  verify: '/api/register/verify',
  unregister: '/api/unregister',
  sync: '/api/sync',
}

const REGISTER_PATH = DIRECTORY_ENDPOINTS.register
const VERIFY_PATH = DIRECTORY_ENDPOINTS.verify
const UNREGISTER_PATH = DIRECTORY_ENDPOINTS.unregister
const SYNC_PATH = DIRECTORY_ENDPOINTS.sync
const REQUEST_TIMEOUT_MS = 15000

/** 目录支持的协议标识（商家声明，不等于目录认证）。 */
const PROTOCOL_IDS = new Set(['gbz185', 'a2a', 'mcp', 'utp', 'ai_pay', 'dsh', 'other'])
/** GB/Z 185 部分的合法编号。 */
const GBZ185_PART_IDS = new Set(['1', '2', '3', '4', '5', '6', '7'])

/** 解析 merchant.json 的 market 块 + 环境变量兜底。未配置目录时返回 null。 */
export function marketConfig(merchant, env = process.env) {
  const cfg = merchant?.market
  if (!cfg || !cfg.url) return null
  const strip = (s) => (typeof s === 'string' && s ? s.replace(/\/+$/, '') : '')
  return {
    url: strip(cfg.url),
    auto_list: cfg.auto_list === true,
    storefront_url: strip(cfg.storefront_url || env.DSH_STOREFRONT_URL || merchant?.dsh?.agent?.public_base_url),
    categories: Array.isArray(cfg.categories) ? cfg.categories.filter((c) => typeof c === 'string').slice(0, 10) : [],
    contact: typeof cfg.contact === 'string' ? cfg.contact : undefined,
  }
}

/** 本地目录状态文件：记录 merchant_id / manage_token / 审核状态与最近错误。 */
export function marketStateFile(dataDir) {
  return join(dataDir, 'market-state.json')
}

export function readMarketState(dataDir) {
  try {
    const file = marketStateFile(dataDir)
    if (existsSync(file)) {
      const raw = JSON.parse(readFileSync(file, 'utf8'))
      if (raw && typeof raw === 'object') return raw
    }
  } catch {
    /* 状态损坏按未上架处理 */
  }
  return null
}

export function writeMarketState(dataDir, state) {
  mkdirSync(dataDir, { recursive: true })
  const file = marketStateFile(dataDir)
  // 里面有 manage_token（凭它能下架店铺），与账本密钥同级保护
  writeFileSync(file, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 })
  try {
    chmodSync(file, 0o600)
  } catch {
    /* Windows 或只读挂载：忽略 */
  }
}

export function clearMarketState(dataDir) {
  try {
    rmSync(marketStateFile(dataDir), { force: true })
  } catch {
    /* 忽略 */
  }
}

/** 向目录发请求；非 2xx 时把目录返回的 message 透传为错误。 */
export async function directoryRequest(url, path, { method = 'GET', body, timeoutMs = REQUEST_TIMEOUT_MS, headers = {} } = {}) {
  const res = await fetch(`${url}${path}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      // 出站身份（GB/Z 185.3 双向鉴别）：有国标身份码/商家 ID 就附上，供目录识别来源
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const data = await res.json().catch(() => ({
    ok: false,
    code: 'BAD_RESPONSE',
    message: `目录返回非 JSON 响应（HTTP ${res.status}）`,
  }))
  if (!res.ok || data?.ok === false) {
    const err = new Error(data?.message || `目录请求失败（HTTP ${res.status}）`)
    err.code = data?.code ?? 'DIRECTORY_ERROR'
    err.status = res.status
    err.data = data
    throw err
  }
  return data
}

/**
 * 出站身份头：把商家自己的国标身份码与商家 ID 附到请求上。
 * 只发标识，不发凭证与任何业务数据。
 */
export function identityHeadersOf(merchant) {
  const id = merchant?.dsh?.identity ?? {}
  const out = {}
  if (typeof id.code === 'string' && id.code) out['x-agent-id'] = id.code
  if (typeof merchant?.merchant?.id === 'string' && merchant.merchant.id) out['x-agentbus-id'] = merchant.merchant.id
  return out
}

const stripSlash = (s) => (typeof s === 'string' && s ? s.replace(/\/+$/, '') : '')

/**
 * 目录要登记的「Agent 接口地址」：优先国标描述投影，其次 A2A Agent Card。
 * 目录会探测这个地址是否公网可达，所以必须是真实对外的 URL。
 */
export function agentEndpointOf(merchant, storefrontUrl) {
  const base = stripSlash(storefrontUrl || merchant?.dsh?.agent?.public_base_url)
  if (!base) return null
  const wellKnown = merchant?.dsh?.well_known ?? {}
  if (wellKnown.agent_description !== false) return `${base}/.well-known/agent-description.json`
  if (wellKnown.agent_card !== false) return `${base}/.well-known/agent-card.json`
  return base
}

/**
 * 商家实际具备的协议（只是声明，不代表目录认证）：
 * dsh=商品卡与店头；a2a=Agent Card；utp=UTP Profile；gbz185=国标描述与工具清单；
 * mcp=商家侧 MCP 端点（dsh.mcp.enabled）；ai_pay=已连真实支付轨道。
 */
export function protocolsOf(merchant) {
  const out = new Set(['dsh'])
  const wellKnown = merchant?.dsh?.well_known ?? {}
  if (wellKnown.agent_card !== false) out.add('a2a')
  if (merchant?.utp?.enabled !== false) out.add('utp')
  if (wellKnown.agent_description !== false) out.add('gbz185')
  if (merchant?.dsh?.mcp?.enabled === true) out.add('mcp')
  const rails = Array.isArray(merchant?.payments?.rails) ? merchant.payments.rails : []
  if (rails.some((r) => r?.kind && r.kind !== 'dry_run')) out.add('ai_pay')
  return [...out].filter((id) => PROTOCOL_IDS.has(id))
}

/**
 * GB/Z 185 已实现的部分编号。185.6（智能体交互）本插件未实现 AIP 交互协议，
 * 不虚报；其余按实际投影能力声明。
 */
export function gbz185PartsOf(merchant) {
  const parts = ['1', '2', '3', '4', '5', '7']
  return parts.filter((id) => GBZ185_PART_IDS.has(id))
}

/** 组装注册请求体（0.5 字段；老目录会忽略不认识的字段）。 */
export function registerBody({ merchant, storefrontUrl, categories = [], contact, agentEndpointUrl, protocols, gbz185Parts }) {
  const id = merchant?.dsh?.identity ?? {}
  const body = {
    agent_endpoint_url: agentEndpointUrl,
    protocols: (protocols ?? protocolsOf(merchant)).filter((p) => PROTOCOL_IDS.has(p)),
    gbz185_parts: (gbz185Parts ?? gbz185PartsOf(merchant)).filter((p) => GBZ185_PART_IDS.has(p)),
  }
  if (storefrontUrl) body.storefront_url = storefrontUrl
  if (categories.length > 0) body.categories = categories
  if (contact) body.contact = contact
  const name = merchant?.merchant?.name
  if (typeof name === 'string' && name) body.name = name
  const intro = merchant?.merchant?.intro
  if (typeof intro === 'string' && intro) body.description = intro
  if (typeof id.code === 'string' && id.code) body.identity_code = id.code
  if (typeof id.issuer === 'string' && id.issuer) body.identity_issuer = id.issuer
  return body
}

/** 目录返回里属于「控制权验证挑战」的部分（0.5）。 */
export function verificationOf(data) {
  const v = data?.verification
  if (!v || typeof v !== 'object') return null
  return {
    token: v.token ?? null,
    dns_name: v.dns_name ?? null,
    dns_value: v.dns_value ?? null,
    agent_file_url: v.agent_file_url ?? null,
    agent_file_contents: v.agent_file_contents ?? null,
    expires_at: v.expires_at ?? null,
  }
}

/**
 * 上架：POST /api/register。
 *
 * - 0.5 目录：返回 review_status=pending_verification + 控制权验证挑战，
 *   商家完成 DNS TXT 与站点验证文件后再调 `verifyListing()` 才公开上架；
 * - 0.3 目录：返回 manage_token，凭它可以自助下架。
 *
 * 幂等：同一店头重复提交由目录侧去重（已上架会返回 LISTING_EXISTS，透传其提示）。
 */
export async function listOnMarket({
  marketUrl,
  storefrontUrl,
  categories = [],
  contact,
  dataDir,
  merchant,
  agentEndpointUrl,
  protocols,
  gbz185Parts,
}) {
  const endpoint = agentEndpointUrl || agentEndpointOf(merchant, storefrontUrl)
  if (!endpoint) {
    const err = new Error('缺少公网地址：目录需要一个可公网访问的 Agent 接口地址（dsh.agent.public_base_url）')
    err.code = 'MISSING_PUBLIC_URL'
    throw err
  }
  const body = registerBody({ merchant, storefrontUrl, categories, contact, agentEndpointUrl: endpoint, protocols, gbz185Parts })
  const data = await directoryRequest(marketUrl, REGISTER_PATH, {
    method: 'POST',
    body,
    headers: identityHeadersOf(merchant),
  })
  const verification = verificationOf(data)
  const now = new Date().toISOString()
  const state = {
    listed: Boolean(data.manage_token) || data.review_status === 'approved',
    submitted: true,
    protocol_version: verification || data.review_status ? DIRECTORY_PROTOCOL : DIRECTORY_PROTOCOL_LEGACY,
    market_url: marketUrl,
    storefront_url: storefrontUrl ?? null,
    agent_endpoint_url: endpoint,
    merchant_id: data.merchant_id ?? null,
    manage_token: data.manage_token ?? null,
    review_status: data.review_status ?? (data.manage_token ? 'approved' : null),
    verification,
    listed_at: data.listed_at ?? now,
    last_synced_at: data.last_synced_at ?? null,
    last_error: null,
  }
  writeMarketState(dataDir, state)
  const next = verification
    ? '请把 DNS TXT 记录与站点验证文件部署好（见 verification 字段），然后执行一次「验证上架」；验证通过后自动公开上架。'
    : '已上架；商品目录由目录定时重拉，改完商品可在对话里说「同步目录」。'
  return { ...data, state, next }
}

/**
 * 完成控制权验证：POST /api/register/verify { merchant_id, token }。
 * 商家部署完 DNS TXT 与站点验证文件后调用；验证通过目录即公开上架。
 */
export async function verifyListing({ marketUrl, merchantId, token, dataDir }) {
  if (!merchantId || !token) {
    return { ok: false, code: 'MISSING_VERIFICATION_INPUT', message: '需要商家编号与验证令牌（都在上架返回的 verification 里）' }
  }
  const data = await directoryRequest(marketUrl, VERIFY_PATH, {
    method: 'POST',
    body: { merchant_id: merchantId, token },
  })
  const state = readMarketState(dataDir)
  if (state) {
    state.listed = true
    state.review_status = data.review_status ?? 'approved'
    state.verification = null
    state.last_synced_at = data.last_synced_at ?? state.last_synced_at ?? null
    writeMarketState(dataDir, state)
    return { ...data, state }
  }
  return data
}

/**
 * 下架：
 * - 0.3 目录：POST /api/unregister（凭状态文件里的 manage_token），成功后清状态；
 * - 0.5 目录：下架是账号侧动作（登录后在平台暂停展示），插件不代持账号凭据，
 *   如实返回指引而不是假装成功。
 */
export async function unlistFromMarket({ marketUrl, dataDir, merchant }) {
  const state = readMarketState(dataDir)
  if (!state?.submitted && !state?.listed) {
    return { ok: false, code: 'NOT_LISTED', message: '本地没有上架记录，无需下架' }
  }
  if (!state.manage_token) {
    return {
      ok: false,
      code: 'DIRECTORY_REQUIRES_ACCOUNT',
      message:
        '该目录要求登录后在平台侧暂停展示（没有可自助下架的凭证）。请用商家账号登录目录完成下架；店头与账本不受影响。',
      state,
    }
  }
  const data = await directoryRequest(marketUrl, UNREGISTER_PATH, {
    method: 'POST',
    body: { merchant_id: state.merchant_id, manage_token: state.manage_token },
    headers: identityHeadersOf(merchant),
  })
  clearMarketState(dataDir)
  return { ...data, state: null }
}

/** 主动同步：POST /api/sync?merchant_id=<id>，让目录立即重拉商品快照。 */
export async function syncToMarket({ marketUrl, dataDir, merchant }) {
  const state = readMarketState(dataDir)
  if (!state?.merchant_id) {
    return { ok: false, code: 'NOT_LISTED', message: '本地没有上架记录，无法同步' }
  }
  if (!state.listed) {
    return {
      ok: false,
      code: 'PENDING_VERIFICATION',
      message: '目录仍在等你完成控制权验证，验证通过后才会拉取商品快照。',
      state,
    }
  }
  const data = await directoryRequest(marketUrl, `${SYNC_PATH}?merchant_id=${encodeURIComponent(state.merchant_id)}`, {
    method: 'POST',
    headers: {
      ...(state.manage_token ? { authorization: `Bearer ${state.manage_token}` } : {}),
      ...identityHeadersOf(merchant),
    },
  })
  if (state) {
    state.last_synced_at = new Date().toISOString()
    state.last_error = null
    writeMarketState(dataDir, state)
  }
  return { ...data, state }
}

/** 本地目录状态快照（不访问网络）。 */
export function marketStatus(dataDir) {
  const state = readMarketState(dataDir)
  if (!state?.submitted && !state?.listed) {
    return { ok: true, listed: false, note: '尚未提交任何目录。配置 market.url 与公网地址后用 merchant_market_list 提交。' }
  }
  return {
    ok: true,
    listed: Boolean(state.listed),
    submitted: Boolean(state.submitted),
    review_status: state.review_status ?? null,
    protocol_version: state.protocol_version ?? null,
    pending_verification: Boolean(state.verification),
    ...state,
  }
}

/**
 * 启动时自动提交（fire-and-forget）：仅当 market.auto_list=true 且有公网地址时执行。
 * 失败只记日志，绝不阻塞营业；已提交过（含待验证）不重复提交。
 */
export async function maybeAutoList(runtime, logger) {
  const cfg = marketConfig(runtime.merchant)
  if (!cfg || !cfg.auto_list) return null
  if (!cfg.storefront_url) {
    logger?.warn?.('[agentbus-connector] market.auto_list=true 但缺少公网地址（market.storefront_url 或 dsh.agent.public_base_url），跳过自动提交')
    return null
  }
  const existing = readMarketState(runtime.config.dataDir)
  if (existing?.listed || existing?.submitted) return null
  try {
    const result = await listOnMarket({
      marketUrl: cfg.url,
      storefrontUrl: cfg.storefront_url,
      categories: cfg.categories,
      contact: cfg.contact,
      dataDir: runtime.config.dataDir,
      merchant: runtime.merchant,
    })
    if (result?.verification) {
      logger?.info?.(
        `[agentbus-connector] 已向目录提交入驻申请（merchant_id=${result.merchant_id}），等待商家完成控制权验证`,
      )
    } else {
      logger?.info?.(`[agentbus-connector] 已自动上架目录 ${cfg.url}（merchant_id=${result.merchant_id}）`)
    }
    return result
  } catch (err) {
    logger?.warn?.(`[agentbus-connector] 自动提交目录失败：${err.message}`)
    return { ok: false, code: err.code ?? 'AUTO_LIST_FAILED', message: err.message }
  }
}
