/**
 * 对外 A2A / UTP 面：Agent Card、UTP 清单与部署端点清单。
 * 这些产物由 get_agent_card / get_utp_manifest 工具和
 * scripts/compile-runtime.mjs 生成，供商家发布到 well-known 路径。
 * @module dsh-agent-business/lib/a2a
 */

import { UTP_PRIMITIVES, MODE_LEVELS, MODE_FIELD_MAP } from './schema.js'

/** 规范版本与 Profile Schema（ut-protocol.com，2026-07-29 drafting） */
export const UTP_SPEC_VERSION = '2026-07-01'
export const UTP_PROFILE_SCHEMA = 'https://ut-protocol.com/schemas/discovery/profile.json'

/**
 * 商家 REST API 的挂载路径（backend.js 实际注册的前缀）。
 * 常量放这里而不是 backend.js，是因为 Profile 要声明它，
 * 而 a2a 不能反向 import backend（会形成循环）。
 */
/**
 * 商家 REST API 的挂载路径（backend.js 实际注册的前缀）。
 * 常量在 constants.js，避免 a2a ↔ backend 循环 import。
 */
import { REST_API_PATH, MCP_PATH, UTP_REST_PREFIX, A2A_PATH, ALIPAY_RETURN_PATH, ACT_PROFILE_PATH } from './constants.js'
export { REST_API_PATH, MCP_PATH, UTP_REST_PREFIX, A2A_PATH }

/** UTP 六原语 → 本插件工具映射（manifest 的 capability 段） */
export const UTP_TOOL_MAP = {
  source: ['search_catalog', 'get_product', 'check_availability'],
  negotiate: ['calculate_quote'],
  purchase: ['create_order', 'get_order', 'cancel_order'],
  pay: ['create_checkout', 'get_payment_status', 'verify_payment_event'],
  fulfill: ['deliver_digital_good', 'redeem_download_token', 'track_shipment', 'notify_fulfillment', 'confirm_receipt'],
  resolve: ['create_support_ticket', 'request_refund', 'issue_refund', 'handoff_to_human'],
}

/**
 * 工具 → UTP Action 命名（用于工具描述，对齐规范）。
 * source 与 pay 的 Action 名已按规范原文确认：
 *   utp.source.search / utp.source.lookup
 *   utp.pay.initiate / confirm / term / query / refund
 * 其余原语暂标注到 Primitive 级（utp.purchase 等），待逐原语核对规范页后补 Action。
 */
export const UTP_ACTION_MAP = {
  search_catalog: 'utp.source.search',
  get_product: 'utp.source.lookup',
  check_availability: 'utp.source.lookup',
  check_inventory: 'utp.source.lookup',
  calculate_quote: 'utp.negotiate.quote',
  request_quote: 'utp.negotiate.inquiry',
  counter_offer_quote: 'utp.negotiate.counter-offer',
  bind_quote: 'utp.negotiate.binding',
  create_order: 'utp.purchase.create',
  complete_order: 'utp.purchase.complete',
  get_order: 'utp.purchase.query',
  cancel_order: 'utp.purchase.cancel',
  create_checkout: 'utp.pay.initiate',
  get_payment_status: 'utp.pay.query',
  verify_payment_event: 'utp.pay.confirm',
  deliver_digital_good: 'utp.fulfill.notify',
  redeem_download_token: 'utp.fulfill.receive',
  track_shipment: 'utp.fulfill.notify',
  notify_fulfillment: 'utp.fulfill.notify',
  confirm_receipt: 'utp.fulfill.receive',
  reject_receipt: 'utp.fulfill.reject',
  create_support_ticket: 'utp.resolve.raise',
  raise_dispute: 'utp.resolve.raise',
  mediate_dispute: 'utp.resolve.mediate',
  arbitrate_dispute: 'utp.resolve.arbitrate',
  request_refund: 'utp.resolve.raise',
  issue_refund: 'utp.resolve.mediate',
  handoff_to_human: 'utp.resolve.mediate',
}

/**
 * 目录索引扩展契约标识（中立命名空间）。
 *
 * 刻意不绑定任何具体市场域名：这是协议标识，不是服务依赖。
 * 任何目录（ai.coolha.com 或商家自建）都可以按同一契约读取这些字段；
 * 某个市场停运不影响 Agent Card 的可解析性。
 */
export const DIRECTORY_EXTENSION_URI = 'https://github.com/qinjiangban/dsh-agent-business/specs/directory-extension/0.3'

/**
 * 构造 Agent Card 的目录索引扩展段。
 * 六个字段口径：
 * - identity_code：国标身份码（GB/Z 185-2026），可选；
 * - attestations：第三方凭证引用数组，只存引用不解析；
 * - delivery_receipt_url：交付凭证查询端点模板，{order_id} 占位符；
 * - snapshot_streak：目录侧计算的事实，商家不声明（此处恒为 null，由目录自行维护）；
 * - catalog_url：实时商品目录（买家 Agent 从这里拿带下单令牌的卡片）；
 * - storefront_url：人类可读的店铺页。
 *
 * 后两个是给买家 Agent 的"入口地址"：卡片里内联的商品是快照，
 * 真正下单要用 catalog_url 的实时数据（含 order_token）。
 */
export function buildDirectoryExtensions(merchant) {
  const dsh = merchant.dsh ?? {}
  const identity = dsh.identity ?? {}
  const attestations = Array.isArray(dsh.attestations) ? dsh.attestations : []
  const receipt = typeof dsh.delivery?.receipt_endpoint === 'string' ? dsh.delivery.receipt_endpoint : null
  const base = (dsh.agent?.service_endpoint || dsh.agent?.public_base_url || '').replace(/\/+$/, '')
  const hasCode = typeof identity.code === 'string' && identity.code !== ''

  return [
    {
      uri: DIRECTORY_EXTENSION_URI,
      version: '0.3',
      dsh_identity_code: hasCode ? identity.code : null,
      dsh_identity_issuer: typeof identity.issuer === 'string' && identity.issuer !== '' ? identity.issuer : null,
      // 身份核验状态（GB/Z 185.3 在目录侧的投影）：商家声明，目录只读索引，不判真伪。
      // 没有身份码时不给状态，避免"空身份 + verified"被误读。
      dsh_identity_verification: hasCode ? (identity.verification ?? 'unverified') : null,
      dsh_attestations: attestations
        .filter((a) => a && typeof a === 'object' && typeof a.type === 'string' && typeof a.reference === 'string')
        .map((a) => ({ type: a.type, reference: a.reference, issued_at: a.issued_at ?? null })),
      dsh_delivery_receipt_endpoint: receipt,
      // 商家侧不声明此字段——由目录按快照连续性自行计算，避免自报可信度
      dsh_snapshot_streak: null,
      dsh_catalog_url: base ? `${base}${REST_API_PATH}/cards/catalog.json` : null,
      dsh_storefront_url: base ? `${base}${REST_API_PATH}/storefront` : null,
    },
  ]
}

/**
 * 构造 A2A Agent Card（结构与 a2a-protocol.org 对齐，字段口径见
 * docs/references/05-a2a-interop.md）。protocolVersion 请按协议
 * 官方最新稳定版核对后再发布。
 */
export function buildAgentCard(merchant, options = {}) {
  const agent = merchant.dsh?.agent ?? {}
  const skills = merchant.catalog
    .filter(i => i.status !== 'inactive')
    .map(i => ({
      id: i.item_id,
      name: i.name,
      description: i.description ?? '',
      tags: [i.type, `fulfillment:${i.fulfillment ?? 'unspecified'}`],
      examples: [`${i.name} 多少钱？`, `我要买 ${i.name}`],
      inputModes: ['text'],
      outputModes: ['text'],
    }))
  const base = (agent.service_endpoint ?? agent.public_base_url ?? '').replace(/\/+$/, '')
  const extensions = buildDirectoryExtensions(merchant)
  const hasApiKey = Boolean(merchant.dsh?.auth?.api_key_ref)
  return {
    name: merchant.merchant.name,
    description: merchant.merchant.intro ?? `${merchant.merchant.name} 的智能体商家`,
    url: agent.service_endpoint ?? agent.public_base_url ?? '',
    version: options.version ?? '1.0.0',
    protocolVersion: options.protocolVersion ?? '0.3.0',
    ...(base ? { additionalInterfaces: [{ url: `${base}${A2A_PATH}`, transport: 'JSONRPC' }] } : {}),
    capabilities: {
      streaming: false,
      pushNotifications: false,
      stateTransitionHistory: false,
      extensions: extensions.map((e) => ({ uri: e.uri, description: 'Directory extension metadata', params: e })),
    },
    defaultInputModes: ['text'],
    defaultOutputModes: ['text'],
    skills,
    security: {
      schemes: hasApiKey ? ['bearer'] : [],
    },
    securitySchemes: hasApiKey
      ? { bearerAuth: { type: 'http', scheme: 'bearer', description: '程序化写接口密钥（DSH_MERCHANT_API_KEY）' } }
      : {},
    securityRequirements: hasApiKey ? [{ bearerAuth: [] }] : [],
    /**
     * 目录索引扩展（dsh-agent-directory/0.3）。
     * 只声明"有什么、在哪查"，不含凭证内容；目录只做只读索引，不解析、不判真伪。
     * 不写进 UTP Profile 的 utp.* 规范字段，避免污染协议语义。
     */
    extensions,
    legal: {
      merchant_name: merchant.merchant.legal_name ?? merchant.merchant.name,
      jurisdiction: merchant.merchant.jurisdiction ?? null,
      ai_disclosure: merchant.compliance?.ai_disclosure ?? true,
      service_area: merchant.merchant.service_area ?? [],
      support_hours: merchant.merchant.support?.hours ?? null,
    },
  }
}

/** 六维 Mode → 规范 L0–L3（缺省或未知值一律落 L0，避免夸大能力）。 */
function modeRangeOf(merchant) {
  const tm = merchant.utp?.transaction_mode ?? {}
  const out = {}
  for (const [field, levels] of Object.entries(MODE_LEVELS)) {
    const level = levels[tm[field]]
    out[MODE_FIELD_MAP[field]] = [level ?? 'L0']
  }
  return out
}

/**
 * Profile 原语声明里的授权与 Action 控制（primitive-framework §原语声明）。
 * scope 取值来自 identity-authorization 的 scope 表；resolve 没有标准 scope，故不声明 authorization。
 * actions 只补充控制要求（hai / mandate），不裁剪核心 Action。
 */
const PRIMITIVE_DECL = {
  source: { scope: 'source:read', required: false, actions: {} },
  negotiate: { scope: 'negotiate:write', required: false, actions: {} },
  purchase: { scope: 'purchase:manage', required: false, actions: { complete: { mandate: 'checkout' } } },
  pay: {
    scope: 'pay:initiate',
    required: true,
    actions: { initiate: { mandate: 'payment' }, confirm: { mandate: 'payment' } },
  },
  fulfill: { scope: 'fulfill:read', required: false, actions: {} },
  resolve: { scope: null, required: false, actions: {} },
}
export { PRIMITIVE_DECL }

/**
 * 构造 UTP Profile（严格按规范字段，发布到 https://{domain}/.well-known/utp）。
 * 规范：version / supported_mode_range（六维必填）/ services / primitives / roles / signing_keys。
 * 未实现消息签名，故不声明 signing_keys——不虚报。
 * mandates 配置块待官方 schema URL 发布后再声明，避免写入不可访问的地址。
 */
export function buildUtpProfile(merchant) {
  const utp = merchant.utp ?? {}
  const base = (merchant.dsh?.agent?.service_endpoint || merchant.dsh?.agent?.public_base_url || '').replace(/\/+$/, '')

  /**
   * 只声明**真实可达**的传输。
   *
   * 发现面的每条声明都必须能被验证：买家 Agent 按 services[].endpoint 去请求，
   * 404 一次整个 Profile 就不可信了（同 docs/references/05-a2a-interop.md 的
   * 「能力卡不是广告位，是合同要约」）。
   *
   * 现状：
   * - rest（内部 API）  → /dsh-agent-business-api，真实存在；
   * - rest（UTP 投影）  → /utp/{primitive}/{action}，真实存在；
   * - mcp               → /mcp（JSON-RPC 2.0），仅在 dsh.mcp.enabled === true 时对外声明；
   * - a2a               → 只有静态 Agent Card，没有 JSON-RPC 任务端点，不声明为 service。
   *
   * 未声明的传输不代表永久不支持；开启后再同步对外声明。
   */
  const services = base
    ? [
        { id: 'merchant-rest', transport: 'rest', endpoint: `${base}${REST_API_PATH}` },
        { id: 'merchant-rest-utp', transport: 'rest', endpoint: `${base}${UTP_REST_PREFIX}` },
        { id: 'merchant-a2a', transport: 'a2a', endpoint: `${base}${A2A_PATH}` },
        ...(merchant.dsh?.mcp?.enabled === true
          ? [{ id: 'merchant-mcp', transport: 'mcp', endpoint: `${base}${MCP_PATH}` }]
          : []),
      ]
    : []

  const mk = utp.mandate_keys ?? {}
  const signingKeys = []
  if (mk.merchant_public_key_ref || mk.merchant_public_key) {
    signingKeys.push({ kid: mk.kid ?? 'merchant-default', alg: 'ES256', role: 'merchant', ref_configured: true })
  }
  if (mk.user_public_key_ref || mk.checkout_public_key) {
    signingKeys.push({ kid: mk.user_kid ?? 'user-default', alg: 'ES256', role: 'buyer', ref_configured: true })
  }
  const hasMandates = signingKeys.length > 0

  const primitives = {}
  for (const k of UTP_PRIMITIVES) {
    if (utp.primitives?.[k] === false) continue
    const decl = PRIMITIVE_DECL[k] ?? {}
    primitives[`utp.${k}`] = [
      {
        version: UTP_SPEC_VERSION,
        spec: `https://ut-protocol.com/specification/latest/primitives/${k}/index.html`,
        schema: `https://ut-protocol.com/schemas/primitives/${k}/primitive.json`,
        extensions: [],
        ...(decl.scope ? { authorization: { scope: decl.scope, required: decl.required === true } } : {}),
        actions: decl.actions ?? {},
      },
    ]
  }

  return {
    $schema: UTP_PROFILE_SCHEMA,
    utp: {
      version: UTP_SPEC_VERSION,
      supported_mode_range: modeRangeOf(merchant),
      services,
      primitives,
      roles: { seller: { primitives: Object.keys(primitives) } },
      ...(signingKeys.length > 0 ? { signing_keys: signingKeys } : {}),
      ...(hasMandates
        ? {
            mandates: {
              supported_vcts: ['mandate.checkout.1', 'mandate.payment.1', 'mandate.operation.1'],
              sd_jwt_supported: true,
              key_binding_supported: true,
            },
          }
        : {}),
    },
  }
}

/** 内部运行时视图：原语/工具映射与业务配置（不对外作为 Profile 发布）。 */
export function buildUtpRuntime(merchant, options = {}) {
  const utp = merchant.utp ?? {}
  const base = (merchant.dsh?.agent?.service_endpoint || merchant.dsh?.agent?.public_base_url || '').replace(/\/+$/, '')
  const primitives = {}
  for (const k of UTP_PRIMITIVES) {
    primitives[k] = {
      enabled: utp.primitives?.[k] ?? true,
      tools: UTP_TOOL_MAP[k] ?? [],
    }
  }
  return {
    protocol_version: UTP_SPEC_VERSION,
    role: utp.role ?? 'merchant',
    agent_id: merchant.dsh?.agent?.agent_id ?? merchant.merchant.id,
    service_endpoint: merchant.dsh?.agent?.service_endpoint ?? '',
    primitives,
    action_map: UTP_ACTION_MAP,
    // 传输声明的实现状态：Profile 里声明了，这里说清楚哪些是真跑通的
    transport_status: {
      rest: {
        declared: base ? `${base}${UTP_REST_PREFIX}` : null,
        legacy: base ? `${base}${REST_API_PATH}` : null,
        implemented: true,
        note: '已提供 /utp/{primitive}/{action} REST 投影与兼容的 /dsh-agent-business-api；写操作需 Bearer DSH_MERCHANT_API_KEY',
      },
      mcp: {
        declared: base ? `${base}${MCP_PATH}` : null,
        implemented: true,
        published: merchant.dsh?.mcp?.enabled === true,
        note: '店头侧 MCP JSON-RPC 2.0 端点已挂载到 /mcp；设 dsh.mcp.enabled=true 后会在 Profile 与目录声明中公开',
      },
      a2a: {
        declared: base ? `${base}${A2A_PATH}` : null,
        card: base ? `${base}/.well-known/agent-card.json` : null,
        implemented: true,
        note: '静态 Agent Card 可访问，并已提供 /a2a JSON-RPC 2.0 端点（message/send、tasks/get、tasks/cancel）',
      },
    },
    transaction_mode: utp.transaction_mode ?? {},
    mandate_chain: utp.mandate_chain ?? {},
    human_control: utp.human_control ?? 'confirm_on_threshold',
    rollback: utp.rollback ?? { saga: false, compensation_defined: false },
    dispute: utp.dispute ?? {},
    generated_by: 'dsh-agent-business',
    generated_at: options.now ?? new Date().toISOString(),
  }
}

/** 部署端点清单（配合 docs/references/02-cloud-deploy.md）。 */
export function buildEndpointInventory(merchant) {
  const agent = merchant.dsh?.agent ?? {}
  const wh = merchant.dsh?.webhooks ?? {}
  const base = agent.service_endpoint ?? agent.public_base_url ?? ''
  const strip = s => (typeof s === 'string' ? s.replace(/^\/+/, '') : '')
  const endpoints = []
  if (agent.public_base_url) endpoints.push({ path: '/.well-known/agent-card.json', purpose: 'A2A Agent Card', publish: merchant.dsh?.well_known?.agent_card !== false })
  endpoints.push({ path: '/.well-known/utp', purpose: 'UTP Profile（规范路径，六维 Mode + services + primitives）', publish: merchant.dsh?.well_known?.utp_manifest !== false })
  endpoints.push({ path: '/.well-known/utp-manifest.json', purpose: 'UTP Profile 兼容副本（同内容）', publish: merchant.dsh?.well_known?.utp_manifest !== false })
  endpoints.push({
    path: '/.well-known/agent-description.json',
    purpose: '智能体描述投影（GB/Z 185.4：功能 / 权限 / 服务范围 / 修订记录）',
    publish: merchant.dsh?.well_known?.agent_description !== false,
  })
  endpoints.push({
    path: '/.well-known/acs.json',
    purpose: 'AIP/ACPs 智能体能力描述 ACS 投影（供 AIP 注册服务采集）',
    publish: merchant.dsh?.well_known?.acs !== false,
  })
  endpoints.push({
    path: ACT_PROFILE_PATH,
    purpose: 'ACT 2.1 四域信任元数据投影（ADD / CID / PSD / TSD，自我声明不构成认证）',
    publish: true,
  })
  endpoints.push({
    path: `${REST_API_PATH}${ALIPAY_RETURN_PATH}`,
    purpose: '支付宝 Vibe Pay 同步回跳结果页（中性只读展示，不作为付款成功依据）',
    publish: true,
  })
  if (wh.payments?.path) endpoints.push({ path: wh.payments.path, purpose: '支付回调（验签后注入 verify_payment_event）', verify: wh.payments.verify ?? 'signed_webhook' })
  if (wh.fulfillment?.path) endpoints.push({ path: wh.fulfillment.path, purpose: '交付回调（如物流状态）', verify: wh.fulfillment.verify ?? 'shared_secret' })
  endpoints.push({ path: UTP_REST_PREFIX, purpose: 'UTP REST 投影（GET /utp 索引，GET|POST /utp/{primitive}/{action}）', publish: true })
  endpoints.push({ path: A2A_PATH, purpose: 'A2A JSON-RPC 2.0 端点（message/send、tasks/get、tasks/cancel）', publish: true })
  endpoints.push({ path: MCP_PATH, purpose: '店头侧 MCP JSON-RPC 2.0 端点（写工具需 Bearer DSH_MERCHANT_API_KEY）', publish: merchant.dsh?.mcp?.enabled === true })
  if (merchant.dsh?.observability?.health_path) endpoints.push({ path: merchant.dsh.observability.health_path, purpose: '健康检查' })
  return {
    base: base || null,
    endpoints,
    secret_refs: merchant.dsh?.secrets ?? {},
    note: '端点由商家交付服务托管；dsh 会话侧通过工具读写账本。部署见 docs/references/02-cloud-deploy.md。',
  }
}

/** 交付/回调桥接器的最小 HTTP 集成提示（给商家交付服务）。 */
export function buildBridgeHint(merchant) {
  return {
    verify_payment_event: {
      route: 'POST 商家服务 /internal/payment-event → 调用 Agent 会话中的 verify_payment_event 工具',
      payload: { event_id: '<提供商事件ID>', checkout_id: '<chk_...>', amount: '199.00', currency: 'CNY', status: 'paid', occurred_at: '<ISO8601>' },
      signature_header: 'x-dsh-signature: sha256=<HMAC-SHA256(JSON 原文, DSH_WEBHOOK_SECRET)>',
    },
    redeem_download_token: {
      route: 'GET 商家服务 /deliver/download?token=... → 校验后调用 redeem_download_token 工具计数',
      verify: '先用 lib/fulfillment.js 的 verifyDownloadToken 验签与过期，再向账本记账',
    },
  }
}
