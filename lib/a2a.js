/**
 * 对外 A2A / UTP 面：Agent Card、UTP 清单与部署端点清单。
 * 这些产物由 get_agent_card / get_utp_manifest 工具和
 * scripts/compile-runtime.mjs 生成，供商家发布到 well-known 路径。
 * @module dsh-agent-merchant/lib/a2a
 */

import { UTP_PRIMITIVES } from './schema.js'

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
  return {
    name: merchant.merchant.name,
    description: merchant.merchant.intro ?? `${merchant.merchant.name} 的智能体商家`,
    url: agent.service_endpoint ?? agent.public_base_url ?? '',
    version: options.version ?? '1.0.0',
    protocolVersion: options.protocolVersion ?? '0.3.0',
    capabilities: {
      streaming: false,
      pushNotifications: false,
      stateTransitionHistory: false,
    },
    defaultInputModes: ['text'],
    defaultOutputModes: ['text'],
    skills,
    security: {
      schemes: [],
    },
    legal: {
      merchant_name: merchant.merchant.legal_name ?? merchant.merchant.name,
      jurisdiction: merchant.merchant.jurisdiction ?? null,
      ai_disclosure: merchant.compliance?.ai_disclosure ?? true,
      service_area: merchant.merchant.service_area ?? [],
      support_hours: merchant.merchant.support?.hours ?? null,
    },
  }
}

/** 构造 UTP 清单（ut-protocol.com 六原语口径）。 */
export function buildUtpManifest(merchant, options = {}) {
  const utp = merchant.utp ?? {}
  const primitives = {}
  for (const k of UTP_PRIMITIVES) {
    primitives[k] = {
      enabled: utp.primitives?.[k] ?? true,
      tools: UTP_TOOL_MAP[k] ?? [],
    }
  }
  return {
    protocol_version: utp.protocol_version ?? '1.0',
    role: utp.role ?? 'merchant',
    agent_id: merchant.dsh?.agent?.agent_id ?? merchant.merchant.id,
    service_endpoint: merchant.dsh?.agent?.service_endpoint ?? '',
    primitives,
    transaction_mode: utp.transaction_mode ?? {},
    mandate_chain: utp.mandate_chain ?? {},
    human_control: utp.human_control ?? 'confirm_on_threshold',
    rollback: utp.rollback ?? { saga: false, compensation_defined: false },
    dispute: utp.dispute ?? {},
    generated_by: 'dsh-agent-merchant',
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
  endpoints.push({ path: '/.well-known/utp-manifest.json', purpose: 'UTP 清单', publish: merchant.dsh?.well_known?.utp_manifest !== false })
  if (wh.payments?.path) endpoints.push({ path: wh.payments.path, purpose: '支付回调（验签后注入 verify_payment_event）', verify: wh.payments.verify ?? 'signed_webhook' })
  if (wh.fulfillment?.path) endpoints.push({ path: wh.fulfillment.path, purpose: '交付回调（如物流状态）', verify: wh.fulfillment.verify ?? 'shared_secret' })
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
