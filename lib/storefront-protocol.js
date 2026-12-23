/**
 * 店头侧对外协议投影：
 * 1. MCP 端点（POST /mcp，JSON-RPC 2.0 / MCP 2025-06-18）
 * 2. UTP REST 投影（GET|POST /utp/{primitive}/{action}，及 GET /utp 索引）
 *
 * 设计原则：
 * - 单一数据源：直接复用账本 `Ledger` 与 `lib/tool-catalog.js` 元数据，不重复造业务逻辑；
 * - 零宿主依赖：不 import `@deepseek-ai/dsh-tools`，可在 DSH 插件与独立服务内复用、可单测；
 * - 安全优先（fail-closed）：
 *   · 读接口默认公开；若商家设 `dsh.auth.require_read_auth: true`，须带 Bearer `DSH_MERCHANT_API_KEY`；
 *   · 所有写接口（建单 / 议价 / 结账 / 回调确认 / 签收 / 拒收 / 争议 / 退款申请）一律走
 *     `authorizeProgrammaticWrite()`：未配 `DSH_MERCHANT_API_KEY` 返回 503，缺/错 key 返回 401，
 *     开启 `require_agent_identity` 时校验 `X-Agent-Id` / `X-Agent-Credential`；
 *   · 管理/高风险出账动作（`issue_refund`、`confirm_bank_transfer`、`arbitrate_dispute`、
 *     `mediate_dispute`、`deliver_digital_good`、`redeem_download_token`）**不暴露**给外部买家面；
 * - 严格按 `merchant.capabilities.tools` 白名单暴露工具与路由，不虚报未开放能力。
 *
 * @module dsh-agent-business/lib/storefront-protocol
 */

import { randomUUID } from 'node:crypto'
import { authorizeProgrammaticWrite, authConfigOf, agentIdentityOf } from './auth.js'
import { toErrorEnvelope, CODES } from './errors.js'
import { toolMetaOf } from './tool-catalog.js'
import { MCP_PATH, UTP_REST_PREFIX } from './constants.js'

export { MCP_PATH, UTP_REST_PREFIX, dispatchAction }
export const STOREFRONT_MCP_VERSION = '2025-06-18'

/**
 * 外部买家 Agent 可调用的工具 / UTP REST 映射表（单一真相）。
 * 绝不包含管理/资金出账动作（issue_refund / confirm_bank_transfer / mediate / arbitrate 等）。
 */
export const STOREFRONT_ACTIONS = [
  // ---- source（只读） ----
  {
    tool: 'search_catalog',
    method: 'searchCatalog',
    utp: 'source/search',
    access: 'read',
    http: ['GET', 'POST'],
  },
  {
    tool: 'get_product',
    method: 'getProduct',
    utp: 'source/lookup',
    access: 'read',
    http: ['GET', 'POST'],
  },
  {
    tool: 'check_inventory',
    method: 'checkInventory',
    utp: 'source/inventory',
    access: 'read',
    http: ['GET', 'POST'],
  },
  {
    tool: 'check_availability',
    method: 'checkAvailability',
    utp: 'source/availability',
    access: 'read',
    http: ['GET', 'POST'],
  },
  // ---- negotiate ----
  {
    tool: 'calculate_quote',
    method: 'calculateQuote',
    utp: 'negotiate/quote',
    access: 'read',
    http: ['GET', 'POST'],
  },
  {
    tool: 'request_quote',
    method: 'requestQuote',
    utp: 'negotiate/inquiry',
    access: 'write',
    http: ['POST'],
  },
  {
    tool: 'counter_offer_quote',
    method: 'counterOfferQuote',
    utp: 'negotiate/counter-offer',
    access: 'write',
    http: ['POST'],
  },
  {
    tool: 'bind_quote',
    method: 'bindQuote',
    utp: 'negotiate/binding',
    access: 'write',
    http: ['POST'],
  },
  // ---- purchase ----
  {
    tool: 'create_order',
    method: 'createOrder',
    utp: 'purchase/create',
    access: 'write',
    http: ['POST'],
  },
  {
    tool: 'complete_order',
    method: 'completeOrder',
    utp: 'purchase/complete',
    access: 'write',
    http: ['POST'],
  },
  {
    tool: 'get_order',
    method: 'getOrder',
    utp: 'purchase/query',
    access: 'read',
    http: ['GET', 'POST'],
  },
  {
    tool: 'cancel_order',
    method: 'cancelOrder',
    utp: 'purchase/cancel',
    access: 'write',
    http: ['POST'],
  },
  // ---- pay ----
  {
    tool: 'create_checkout',
    method: 'createCheckout',
    utp: 'pay/initiate',
    access: 'write',
    http: ['POST'],
  },
  {
    tool: 'get_payment_status',
    method: 'getPaymentStatus',
    utp: 'pay/query',
    access: 'read',
    http: ['GET', 'POST'],
  },
  {
    tool: 'verify_payment_event',
    method: 'verifyPaymentEvent',
    utp: 'pay/confirm',
    access: 'write',
    http: ['POST'],
  },
  // ---- fulfill ----
  {
    tool: 'get_fulfillment_status',
    method: 'getFulfillmentStatus',
    utp: 'fulfill/status',
    access: 'read',
    http: ['GET', 'POST'],
  },
  {
    tool: 'notify_fulfillment',
    method: 'notifyFulfillment',
    utp: 'fulfill/notify',
    access: 'write',
    http: ['POST'],
  },
  {
    tool: 'confirm_receipt',
    method: 'confirmReceipt',
    utp: 'fulfill/receive',
    access: 'write',
    http: ['POST'],
  },
  {
    tool: 'reject_receipt',
    method: 'rejectReceipt',
    utp: 'fulfill/reject',
    access: 'write',
    http: ['POST'],
  },
  // ---- resolve ----
  {
    tool: 'raise_dispute',
    method: 'raiseDispute',
    utp: 'resolve/raise',
    access: 'write',
    http: ['POST'],
  },
  {
    tool: 'request_refund',
    method: 'requestRefund',
    utp: 'resolve/refund',
    access: 'write',
    http: ['POST'],
  },
  {
    tool: 'create_support_ticket',
    method: 'createSupportTicket',
    utp: 'resolve/ticket',
    access: 'write',
    http: ['POST'],
  },
  {
    tool: 'handoff_to_human',
    method: 'handoffToHuman',
    utp: 'resolve/handoff',
    access: 'read',
    http: ['GET', 'POST'],
  },
]

const BY_TOOL = new Map(STOREFRONT_ACTIONS.map((a) => [a.tool, a]))
const BY_UTP = new Map(STOREFRONT_ACTIONS.map((a) => [a.utp, a]))

/** 当前商家白名单开放的外部动作列表。 */
export function enabledStorefrontActions(merchant) {
  const whitelist = new Set(Array.isArray(merchant?.capabilities?.tools) ? merchant.capabilities.tools : [])
  return STOREFRONT_ACTIONS.filter((a) => whitelist.has(a.tool))
}

/** 把工具目录里的 parameters 转成标准 JSON Schema inputSchema（去掉 x-dsh-type 私有提示不影响兼容）。 */
function inputSchemaFor(toolName) {
  const meta = toolMetaOf(toolName)
  if (!meta?.parameters) return { type: 'object', properties: {}, required: [] }
  const properties = {}
  for (const [k, v] of Object.entries(meta.parameters.properties ?? {})) {
    if (v && v['x-dsh-type'] === 'json') {
      const { ['x-dsh-type']: _drop, ...rest } = v
      properties[k] = { type: 'object', ...rest }
    } else {
      properties[k] = v
    }
  }
  return {
    type: 'object',
    properties,
    required: Array.isArray(meta.parameters.required) ? meta.parameters.required : [],
  }
}

/** 构造 MCP tools/list 数组。 */
export function storefrontMcpTools(merchant) {
  return enabledStorefrontActions(merchant).map((a) => {
    const meta = toolMetaOf(a.tool)
    return {
      name: a.tool,
      description: `${meta?.description ?? a.tool}［UTP: utp.${a.utp.replace('/', '.')}；${a.access === 'write' ? '需 Bearer DSH_MERCHANT_API_KEY' : '只读'}］`,
      inputSchema: inputSchemaFor(a.tool),
    }
  })
}

/** 从 query/body 里做轻量类型转换（仅针对 GET query 参数里的整数/数字）。 */
function coerceQueryArgs(toolName, query) {
  const out = { ...(query ?? {}) }
  const schema = toolMetaOf(toolName)?.parameters?.properties ?? {}
  for (const [k, spec] of Object.entries(schema)) {
    if (out[k] === undefined || typeof out[k] !== 'string') continue
    if (spec?.type === 'integer') {
      const n = Number.parseInt(out[k], 10)
      if (Number.isFinite(n)) out[k] = n
    } else if (spec?.type === 'number') {
      const n = Number(out[k])
      if (Number.isFinite(n)) out[k] = n
    } else if (spec?.type === 'boolean') {
      out[k] = out[k] === 'true' || out[k] === '1'
    }
  }
  return out
}

/** 判定调用方是否要求 UTP ActionResponse 标准信封。 */
function wantsUtpEnvelope(headers = {}) {
  const env = String(headers['x-utp-envelope'] ?? headers['X-Utp-Envelope'] ?? '').trim()
  if (env === '1' || env.toLowerCase() === 'true') return true
  const accept = String(headers.accept ?? headers.Accept ?? '').toLowerCase()
  return accept.includes('application/utp+json')
}

/** 把账本输出包装为 UTP ActionResponse 标准信封（附 HAI 表达）。 */
export function toUtpActionEnvelope(action, out, { args = {}, headers = {} } = {}) {
  const body = out?.body ?? {}
  const ok = body.ok !== false
  const code = body.code ?? null
  const isHai = code === 'APPROVAL_REQUIRED' || code === 'APPROVAL_UNAVAILABLE'
  const hai = isHai
    ? {
        required: true,
        suspend_id: `hai-${randomUUID()}`,
        reason: body.message ?? '需要人工审批',
      }
    : null
  const executionResult = ok ? 'SUCCESS' : (out?.status >= 500 ? 'FAILURE' : 'REJECTED')
  const primitiveState =
    body.order?.state_view?.state ??
    body.state_view?.state ??
    body.quote?.status ??
    body.dispute?.status ??
    (ok ? 'COMPLETED' : 'REJECTED')
  const sessionId =
    headers['x-utp-session-id'] ?? headers['X-Utp-Session-Id'] ?? args.session_id ?? `sess-${randomUUID()}`
  const idempotencyKey =
    headers['idempotency-key'] ??
    headers['Idempotency-Key'] ??
    args.idempotency_key ??
    args.client_order_id ??
    args.client_quote_id ??
    args.client_refund_id ??
    null
  return {
    action: `utp.${action.utp.replace('/', '.')}`,
    session_id: sessionId,
    idempotency_key: idempotencyKey,
    primitive_state: primitiveState,
    execution_result: executionResult,
    output: body,
    valid_next_actions: Array.isArray(body.valid_next_actions) ? body.valid_next_actions : [],
    ...(hai ? { hai } : { hai: null }),
  }
}

/** 统一鉴权 + 派发到账本。 */
function dispatchAction(runtime, action, rawArgs = {}, headers = {}) {
  const requestId = `req-${randomUUID()}`
  if (!runtime?.ledger || !runtime?.merchant) {
    return {
      status: 503,
      body: toErrorEnvelope({ ok: false, code: 'NOT_LIVE', message: '商家档案未就绪，店头暂不营业' }, { requestId }),
    }
  }

  const whitelist = new Set(Array.isArray(runtime.merchant.capabilities?.tools) ? runtime.merchant.capabilities.tools : [])
  if (!whitelist.has(action.tool)) {
    return {
      status: 403,
      body: toErrorEnvelope(
        {
          ok: false,
          code: CODES.TOOL_NOT_WHITELISTED,
          message: `当前商家未开放动作 ${action.tool}（utp.${action.utp.replace('/', '.')}）`,
          details: { tool: action.tool, utp: action.utp },
        },
        { requestId },
      ),
    }
  }

  const authCfg = authConfigOf(runtime.merchant)
  if (action.access === 'write') {
    const auth = authorizeProgrammaticWrite(authCfg, headers)
    if (!auth.ok) {
      return { status: auth.status, body: toErrorEnvelope(auth.body, { requestId }) }
    }
  } else if (authCfg.requireReadAuth) {
    const auth = authorizeProgrammaticWrite(authCfg, headers)
    if (!auth.ok) {
      return { status: auth.status, body: toErrorEnvelope(auth.body, { requestId }) }
    }
  }

  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? { ...rawArgs } : {}

  // 出站/入站身份透传：create_order 自动标 channel=agent 并带上 X-Agent-Id / X-Agentbus-Id
  if (action.tool === 'create_order') {
    const id = agentIdentityOf(headers)
    args.channel = args.channel ?? 'agent'
    if (id.agent_id || id.agentbus_id || id.credential_present) {
      const prevBuyer = args.buyer && typeof args.buyer === 'object' ? args.buyer : {}
      args.buyer = {
        ...prevBuyer,
        ...(id.agent_id && !prevBuyer.national_agent_id ? { national_agent_id: id.agent_id } : {}),
        ...(id.agentbus_id && !prevBuyer.agentbus_id ? { agentbus_id: id.agentbus_id } : {}),
        ...(id.credential_present ? { agent_credential_present: true } : {}),
      }
    }
  }
  if (action.tool === 'request_refund') {
    args.actor = 'agent'
  }

  try {
    const fn = runtime.ledger[action.method]
    if (typeof fn !== 'function') {
      return {
        status: 500,
        body: toErrorEnvelope({ ok: false, code: 'INTERNAL', message: `账本缺少方法：${action.method}` }, { requestId }),
      }
    }
    const result = fn.call(runtime.ledger, args)
    const wrapped = toErrorEnvelope(result, { requestId })
    if (wrapped?.ok === false) {
      const code = wrapped.code
      const status =
        code === CODES.UNKNOWN_ITEM || code === CODES.UNKNOWN_ORDER || code === CODES.UNKNOWN_QUOTE || code === CODES.UNKNOWN_CHECKOUT || code === CODES.UNKNOWN_DISPUTE
          ? 404
          : code === CODES.TIER_DENIED || code === CODES.TOOL_NOT_WHITELISTED
            ? 403
            : 400
      return { status, body: wrapped }
    }
    return { status: 200, body: wrapped }
  } catch (err) {
    return {
      status: 500,
      body: toErrorEnvelope({ ok: false, code: 'INTERNAL', message: err?.message ?? String(err) }, { requestId }),
    }
  }
}

const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result })
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } })

/**
 * 纯函数 MCP HTTP 处理器（POST /mcp JSON-RPC 2.0，GET /mcp 405 说明）。
 */
export function createMcpHandler(runtime, { version = '0.4.0' } = {}) {
  return async ({ method = 'POST', body = '', headers = {} } = {}) => {
    const m = String(method).toUpperCase()
    if (m === 'GET') {
      const tools = runtime?.merchant ? enabledStorefrontActions(runtime.merchant).map((a) => a.tool) : []
      return {
        status: 405,
        headers: { allow: 'POST' },
        body: {
          ok: false,
          error: 'Method Not Allowed',
          message: '这是商家店头的 MCP JSON-RPC 端点，仅接受 POST。',
          endpoint: MCP_PATH,
          protocol: `JSON-RPC 2.0 / MCP ${STOREFRONT_MCP_VERSION}`,
          methods: ['initialize', 'ping', 'tools/list', 'tools/call'],
          tools,
          write_auth: 'Authorization: Bearer <DSH_MERCHANT_API_KEY>',
        },
      }
    }
    if (m !== 'POST') {
      return { status: 405, headers: { allow: 'POST' }, body: { ok: false, error: 'Method Not Allowed' } }
    }

    let rpc
    try {
      rpc = body ? JSON.parse(body) : null
    } catch {
      return { status: 200, body: rpcError(null, -32700, 'Parse error') }
    }
    if (!rpc || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
      return { status: 200, body: rpcError(rpc?.id ?? null, -32600, 'Invalid Request') }
    }
    // JSON-RPC 通知（无 id）：按规范回 202 无响应体
    if (rpc.id === undefined) {
      return { status: 202, empty: true, body: '' }
    }

    switch (rpc.method) {
      case 'initialize':
        return {
          status: 200,
          body: rpcResult(rpc.id, {
            protocolVersion: STOREFRONT_MCP_VERSION,
            capabilities: { tools: {} },
            serverInfo: {
              name: 'dsh-agent-business-storefront',
              version,
              ...(runtime?.merchant?.merchant?.id ? { merchant_id: runtime.merchant.merchant.id } : {}),
            },
          }),
        }
      case 'ping':
        return { status: 200, body: rpcResult(rpc.id, {}) }
      case 'tools/list': {
        const tools = runtime?.merchant ? storefrontMcpTools(runtime.merchant) : []
        return { status: 200, body: rpcResult(rpc.id, { tools }) }
      }
      case 'tools/call': {
        const toolName = rpc.params?.name
        const action = BY_TOOL.get(toolName)
        if (!action) {
          return { status: 200, body: rpcError(rpc.id, -32602, `未知或未开放的工具：${String(toolName)}`) }
        }
        const args = rpc.params?.arguments ?? {}
        const out = dispatchAction(runtime, action, args, headers)
        return {
          status: 200,
          body: rpcResult(rpc.id, {
            content: [{ type: 'text', text: JSON.stringify(out.body) }],
            structuredContent: out.body,
            isError: out.body?.ok === false,
          }),
        }
      }
      default:
        return { status: 200, body: rpcError(rpc.id, -32601, `Method not found: ${rpc.method}`) }
    }
  }
}

/**
 * 纯函数 UTP REST 投影处理器（GET /utp 索引 + GET|POST /utp/{primitive}/{action}）。
 */
export function createUtpRestHandler(runtime) {
  return async ({ path = '/', method = 'GET', body = '', query = {}, headers = {} } = {}) => {
    const m = String(method).toUpperCase()
    const clean = String(path || '/').replace(/^\/+/, '').replace(/\/+$/, '')

    if (clean === '') {
      if (m !== 'GET') return { status: 405, body: { ok: false, code: 'METHOD_NOT_ALLOWED', message: '索引仅支持 GET' } }
      const actions = runtime?.merchant ? enabledStorefrontActions(runtime.merchant) : []
      return {
        status: 200,
        body: {
          ok: true,
          prefix: UTP_REST_PREFIX,
          merchant_id: runtime?.merchant?.merchant?.id ?? null,
          write_auth: 'Authorization: Bearer <DSH_MERCHANT_API_KEY>',
          routes: actions.map((a) => ({
            path: `${UTP_REST_PREFIX}/${a.utp}`,
            primitive: a.utp.split('/')[0],
            action: a.utp.split('/')[1],
            tool: a.tool,
            methods: a.http,
            access: a.access,
          })),
        },
      }
    }

    const action = BY_UTP.get(clean)
    if (!action) {
      return { status: 404, body: { ok: false, code: 'NOT_FOUND', message: `未知 UTP 路由：${UTP_REST_PREFIX}/${clean}` } }
    }
    if (!action.http.includes(m)) {
      return {
        status: 405,
        headers: { allow: action.http.join(', ') },
        body: { ok: false, code: 'METHOD_NOT_ALLOWED', message: `${UTP_REST_PREFIX}/${clean} 仅支持 ${action.http.join(' / ')}` },
      }
    }

    let args = {}
    if (m === 'GET') {
      args = coerceQueryArgs(action.tool, query)
    } else if (body) {
      try {
        args = JSON.parse(body)
      } catch {
        return { status: 400, body: { ok: false, code: 'BAD_BODY', message: '请求体必须是 JSON' } }
      }
    }

    const out = dispatchAction(runtime, action, args, headers)
    if (wantsUtpEnvelope(headers)) {
      return {
        ...out,
        headers: { ...(out.headers ?? {}), 'content-type': 'application/utp+json; charset=utf-8' },
        body: toUtpActionEnvelope(action, out, { args, headers }),
      }
    }
    return out
  }
}
