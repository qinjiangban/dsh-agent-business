/**
 * merchant.json 校验与归一化。
 * 单一数据源契约：字段口径与 agent-merchant-builder 对齐，
 * 详见 docs/references/01-merchant-state.md。纯函数，无副作用、无 I/O。
 * @module dsh-agent-business/lib/schema
 */

import { toCents, toSignedCents, fromCents } from './money.js'
import { isValidImageUrl } from './constants.js'
import { NOTIFY_EVENTS } from './autonomy.js'

export const TIERS = ['guided_sales', 'checkout_redirect', 'full_transaction']

export const ITEM_TYPES = ['digital', 'physical', 'service', 'subscription']
export const FULFILLMENT_MODES = ['download', 'account_activation', 'manual_service', 'shipment']
/**
 * 历史别名（builder 模板与早期文档用过）。校验时接受，归一化时映射到规范值。
 * 这些不是新能力，只是让老档案不至于装不进运行时。
 */
export const ITEM_TYPE_ALIASES = { appointment: 'service', custom: 'service' }
export const FULFILLMENT_ALIASES = { shipping: 'shipment', booking: 'manual_service' }
/**
 * 商品状态：售罄不是独立状态，用 `availability.stock = 0` 表达。
 * `out_of_stock` 作为旧名接受，归一化为 `active`（商品仍在架，只是没货）。
 */
export const ITEM_STATUSES = ['active', 'inactive']
export const ITEM_STATUS_ALIASES = { out_of_stock: 'active' }
/**
 * 库存源枚举。`static_catalog` 是 `fixed` 的历史别名（builder 模板与
 * 早期文档用的写法），校验时接受，归一化时统一成 `fixed`。
 */
export const AVAILABILITY_SOURCES = ['fixed', 'realtime_tool', 'manual', 'static_catalog']
export const PRICING_TYPES = ['fixed', 'usage', 'tiered']
export const RAIL_STATUSES = ['connected', 'pending', 'disconnected']
/** 物理履约的物流节点状态（track_shipment 用） */
export const TRACKING_STATUSES = ['picked_up', 'in_transit', 'out_for_delivery', 'delivered', 'exception']
export const UTP_PRIMITIVES = ['source', 'negotiate', 'purchase', 'pay', 'fulfill', 'resolve']
/**
 * 国标智能体身份码的核验状态（GB/Z 185.3 身份管理的生命周期在商家侧的投影）。
 * 插件只记录商家声明的状态，不发放、不判定真伪——核验归身份注册服务方。
 */
export const IDENTITY_VERIFICATION_LEVELS = ['unverified', 'pending', 'verified']

/**
 * 六维交易模式：商家档案枚举 → UTP 规范的 L0–L3。
 * 维度名按规范（decision → decision_path）；档案保留短名以兼容既有字段。
 *
 * 每个维度同时接受两种写法：代码早期用的短名（rule / negotiation / lc）
 * 与文档/示例里用的全名（rule_based / bargain / letter_of_credit）。
 * 只认一种会导致「按文档写档案 → 映射不到 → 静默落 L0」，属于对外低报。
 */
export const MODE_LEVELS = {
  pricing_mode: { fixed: 'L0', tiered: 'L1', rule: 'L2', rule_based: 'L2', quoted: 'L3' },
  decision: { direct: 'L0', approval: 'L1', negotiation: 'L2', bargain: 'L2', auction: 'L3' },
  payment_structure: { immediate: 'L0', staged: 'L1', credit: 'L2', lc: 'L3', letter_of_credit: 'L3' },
  fulfillment_structure: { direct: 'L0', delegated: 'L1', staged: 'L2', cross_border: 'L3' },
  relationship_mode: { one_off: 'L0', repeat_contract: 'L1', framework: 'L2', strategic: 'L3' },
  compliance_level: {
    none: 'L0',
    qualified: 'L1',
    credential_check: 'L1',
    cross_border: 'L2',
    cross_border_clearance: 'L2',
    full_audit: 'L3',
  },
}

/** 档案维度名 → 规范维度名 */
export const MODE_FIELD_MAP = {
  pricing_mode: 'pricing_mode',
  decision: 'decision_path',
  payment_structure: 'payment_structure',
  fulfillment_structure: 'fulfillment_structure',
  relationship_mode: 'relationship_mode',
  compliance_level: 'compliance_level',
}

/** 全部可注册工具（bootstrap_merchant 仅引导模式注册，不在此列）。 */
export const ALL_TOOLS = [
  // 目录与报价
  'search_catalog', 'get_product', 'check_inventory', 'check_availability',
  'calculate_quote', 'request_quote', 'counter_offer_quote', 'bind_quote',
  // 订单
  'create_order', 'complete_order', 'get_order', 'cancel_order',
  // 支付
  'create_checkout', 'get_payment_status', 'verify_payment_event', 'confirm_bank_transfer',
  // 交付
  'get_fulfillment_status', 'deliver_digital_good', 'redeem_download_token',
  'track_shipment', 'notify_fulfillment', 'confirm_receipt', 'reject_receipt',
  // 售后与解决
  'raise_dispute', 'mediate_dispute', 'arbitrate_dispute',
  'create_support_ticket', 'request_refund', 'issue_refund', 'handoff_to_human',
  // A2A 对外面
  'get_agent_card', 'get_utp_manifest', 'get_agent_description',
  // 信任层（始终注册）
  'get_agent_identity', 'merchant_audit',
]

/** 各档位可执行的能力边界。get_agent_identity/merchant_audit/get_agent_card/get_utp_manifest/get_agent_description 不受档位限制。 */
export const TIER_TOOLS = {
  guided_sales: [
    'search_catalog', 'get_product', 'check_inventory', 'check_availability',
    'calculate_quote', 'request_quote', 'counter_offer_quote', 'bind_quote', 'create_support_ticket', 'handoff_to_human',
  ],
  checkout_redirect: [
    'search_catalog', 'get_product', 'check_inventory', 'check_availability', 'calculate_quote',
    'create_order', 'complete_order', 'get_order', 'cancel_order',
    'create_checkout', 'get_payment_status', 'verify_payment_event', 'confirm_bank_transfer',
    'get_fulfillment_status', 'deliver_digital_good', 'redeem_download_token',
    'track_shipment', 'notify_fulfillment', 'confirm_receipt', 'reject_receipt',
    'create_support_ticket', 'raise_dispute', 'mediate_dispute', 'arbitrate_dispute', 'request_refund', 'issue_refund', 'handoff_to_human',
  ],
  full_transaction: ALL_TOOLS,
}

/** 逐档硬门槛（账本层强制，见 lib/ledger.js） */
export const TIER_GATES = {
  create_order: 'checkout_redirect',
  create_checkout: 'checkout_redirect',
  confirm_bank_transfer: 'checkout_redirect',
  deliver_digital_good: 'checkout_redirect',
  redeem_download_token: 'checkout_redirect',
  issue_refund: 'checkout_redirect',
}

function push(errors, path, message) {
  errors.push({ path, message })
}

/**
 * 校验 merchant.json。返回 { ok, errors, warnings }。
 * errors 只在无法营业的硬伤上出现；其余一律 warning。
 */
export function validateMerchant(input) {
  const errors = []
  const warnings = []
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: [{ path: '$', message: 'merchant.json 必须是一个对象' }], warnings: [] }
  }

  // schema_version
  if (input.schema_version !== undefined && typeof input.schema_version !== 'string') {
    push(errors, 'schema_version', '必须是字符串')
  }

  // merchant
  const m = input.merchant
  if (!m || typeof m !== 'object') push(errors, 'merchant', '必填对象')
  else {
    for (const k of ['id', 'name', 'currency', 'timezone']) {
      if (typeof m[k] !== 'string' || m[k].trim() === '') push(errors, `merchant.${k}`, '必填非空字符串')
    }
    if (m.currency !== undefined && !/^[A-Z]{3}$/.test(m.currency)) {
      push(errors, 'merchant.currency', '必须是 ISO 4217 三字母代码')
    }
    if (m.legal_name === undefined) push(warnings, 'merchant.legal_name', '建议填写法律主体名称')
    if (m.jurisdiction === undefined) push(warnings, 'merchant.jurisdiction', '建议填写司法辖区（如 CN）')
  }

  // catalog
  const catalog = input.catalog
  if (!Array.isArray(catalog) || catalog.length === 0) {
    push(errors, 'catalog', '至少需要一个商品')
  } else {
    const ids = new Set()
    for (let i = 0; i < catalog.length; i++) {
      const item = catalog[i]
      const p = `catalog[${i}]`
      if (item === null || typeof item !== 'object') { push(errors, p, '必须是对象'); continue }
      if (typeof item.item_id !== 'string' || item.item_id.trim() === '') push(errors, `${p}.item_id`, '必填非空字符串')
      else if (ids.has(item.item_id)) push(errors, `${p}.item_id`, `重复的 item_id: ${item.item_id}`)
      else ids.add(item.item_id)
      if (typeof item.name !== 'string' || item.name.trim() === '') push(errors, `${p}.name`, '必填非空字符串')
      if (item.type !== undefined && !ITEM_TYPES.includes(item.type)) {
        if (ITEM_TYPE_ALIASES[item.type]) {
          push(warnings, `${p}.type`, `${item.type} 是旧名，已按 ${ITEM_TYPE_ALIASES[item.type]} 处理`)
        } else {
          push(errors, `${p}.type`, `必须是 ${ITEM_TYPES.join('/')}`)
        }
      }
      const price = item.price
      if (!price || typeof price !== 'object') push(errors, `${p}.price`, '必填对象')
      else {
        if (toCents(price.amount) === null) push(errors, `${p}.price.amount`, '金额必须是两位以内小数字符串')
        if (typeof price.currency !== 'string') push(errors, `${p}.price.currency`, '必填币种')
        else if (m?.currency && price.currency !== m.currency) {
          push(warnings, `${p}.price.currency`, `与商家币种不一致（${price.currency} vs ${m.currency}）`)
        }
        if (price.pricing_type !== undefined && !PRICING_TYPES.includes(price.pricing_type)) {
          push(errors, `${p}.price.pricing_type`, `必须是 ${PRICING_TYPES.join('/')}`)
        }
      }
      const av = item.availability
      if (av !== undefined) {
        if (av.source !== undefined && !AVAILABILITY_SOURCES.includes(av.source)) {
          push(errors, `${p}.availability.source`, `必须是 ${AVAILABILITY_SOURCES.join('/')}`)
        }
        if (av.source === 'fixed' && (typeof av.stock !== 'number' || av.stock < 0)) {
          push(errors, `${p}.availability.stock`, 'source=fixed 时 stock 必须是非负整数')
        }
        if (av.source === 'static_catalog') {
          push(warnings, `${p}.availability.source`, 'static_catalog 是 fixed 的旧名，已按 fixed 处理；建议改写成 fixed 并给出 stock')
        }
      }
      if (item.fulfillment !== undefined && !FULFILLMENT_MODES.includes(item.fulfillment)) {
        if (FULFILLMENT_ALIASES[item.fulfillment]) {
          push(warnings, `${p}.fulfillment`, `${item.fulfillment} 是旧名，已按 ${FULFILLMENT_ALIASES[item.fulfillment]} 处理`)
        } else {
          push(errors, `${p}.fulfillment`, `必须是 ${FULFILLMENT_MODES.join('/')}`)
        }
      }
      if (item.status !== undefined && !ITEM_STATUSES.includes(item.status)) {
        if (ITEM_STATUS_ALIASES[item.status]) {
          push(warnings, `${p}.status`, `${item.status} 已废弃，按 ${ITEM_STATUS_ALIASES[item.status]} 处理；售罄请用 availability.stock=0 表达`)
        } else {
          push(errors, `${p}.status`, '必须是 active/inactive')
        }
      }
      // 数字商品的真实文件地址：插件只做门禁（验令牌、计数、可撤销），
      // 文件本身放商家自己的 OSS/CDN。
      if (item.delivery_url !== undefined && item.delivery_url !== null) {
        if (typeof item.delivery_url !== 'string' || !/^https?:\/\//i.test(item.delivery_url)) {
          push(errors, `${p}.delivery_url`, '必须是以 http(s):// 开头的 URL')
        }
      }
      if (item.image_url !== undefined && item.image_url !== null) {
        if (!isValidImageUrl(item.image_url)) {
          push(errors, `${p}.image_url`, '必须是以 http(s):// 开头的 URL 或本店上传图片路径')
        }
      }
      if ((item.fulfillment === 'download') && !item.delivery_url) {
        push(warnings, `${p}.delivery_url`, '数字商品未配置文件地址：交付后买家只能看到"请联系商家"，建议补 delivery_url')
      }
      // 规格：绝对价（price.amount）或相对基价加价（price_delta）二选一。
      // builder 模板用 price_delta，早期档案用 price，两种都必须能跑。
      if (item.variants !== undefined) {
        if (!Array.isArray(item.variants)) {
          push(errors, `${p}.variants`, '必须是数组')
        } else {
          const vids = new Set()
          for (const [j, v] of item.variants.entries()) {
            const vp = `${p}.variants[${j}]`
            if (!v || typeof v !== 'object' || Array.isArray(v)) {
              push(errors, vp, '必须是对象')
              continue
            }
            if (typeof v.variant_id !== 'string' || v.variant_id.trim() === '') {
              push(errors, `${vp}.variant_id`, '必填非空字符串')
            } else if (vids.has(v.variant_id)) {
              push(errors, `${vp}.variant_id`, `重复的 variant_id: ${v.variant_id}`)
            } else {
              vids.add(v.variant_id)
            }
            const hasPrice = v.price?.amount !== undefined
            const hasDelta = v.price_delta !== undefined
            if (!hasPrice && !hasDelta) {
              push(errors, vp, '必须给出 price.amount（绝对价）或 price_delta（相对基价加价）')
            }
            if (hasPrice && toCents(v.price.amount) === null) {
              push(errors, `${vp}.price.amount`, '金额必须是两位以内小数字符串')
            }
            if (hasDelta && toSignedCents(v.price_delta) === null) {
              push(errors, `${vp}.price_delta`, '加价必须是两位以内小数的字符串（可为负）')
            }
          }
        }
      }
    }
  }

  // policies 与 terms_ref 交叉引用
  const policies = Array.isArray(input.policies) ? input.policies : []
  const policyIds = new Set()
  for (let i = 0; i < policies.length; i++) {
    const pol = policies[i]
    const p = `policies[${i}]`
    if (pol === null || typeof pol !== 'object') { push(errors, p, '必须是对象'); continue }
    if (typeof pol.policy_id !== 'string' || pol.policy_id.trim() === '') push(errors, `${p}.policy_id`, '必填')
    else if (policyIds.has(pol.policy_id)) push(errors, `${p}.policy_id`, `重复 policy_id: ${pol.policy_id}`)
    else policyIds.add(pol.policy_id)
    if (typeof pol.summary !== 'string' || pol.summary.trim() === '') push(errors, `${p}.summary`, '必填政策摘要')
  }
  if (Array.isArray(catalog)) {
    for (let i = 0; i < catalog.length; i++) {
      const t = catalog[i]?.terms_ref
      if (typeof t === 'string' && t !== '' && !policyIds.has(t)) {
        push(warnings, `catalog[${i}].terms_ref`, `引用了不存在的政策 ${t}`)
      }
    }
  }

  // capabilities
  const cap = input.capabilities
  if (!cap || typeof cap !== 'object') push(errors, 'capabilities', '必填对象')
  else {
    if (!TIERS.includes(cap.tier)) push(errors, 'capabilities.tier', `必须是 ${TIERS.join('/')}`)
    if (cap.tools !== undefined) {
      if (!Array.isArray(cap.tools)) push(errors, 'capabilities.tools', '必须是数组')
      else {
        const seen = new Set()
        for (const t of cap.tools) {
          if (!ALL_TOOLS.includes(t)) push(errors, 'capabilities.tools', `未知工具 ${t}`)
          else if (seen.has(t)) push(errors, 'capabilities.tools', `重复工具 ${t}`)
          else {
            seen.add(t)
            if (!TIER_TOOLS[cap.tier]?.includes(t)) {
              push(warnings, 'capabilities.tools', `工具 ${t} 超出档位 ${cap.tier} 的边界，注册后其敏感动作仍会被账本拒绝`)
            }
          }
        }
      }
    }
    if (!Array.isArray(cap.forbidden_actions) || cap.forbidden_actions.length === 0) {
      push(warnings, 'capabilities.forbidden_actions', '建议明确列出禁止动作（至少包含"修改支付账户"）')
    }
  }

  // b2b：企业采购必备三项——发票信息、对公转账/账期、合同门槛
  const b2b = input.b2b
  if (b2b !== undefined) {
    if (b2b === null || typeof b2b !== 'object' || Array.isArray(b2b)) {
      push(errors, 'b2b', '必须是对象')
    } else {
      const inv = b2b.invoice
      if (inv !== undefined) {
        if (!inv || typeof inv !== 'object' || Array.isArray(inv)) push(errors, 'b2b.invoice', '必须是对象')
        else {
          if (inv.enabled !== undefined && typeof inv.enabled !== 'boolean') push(errors, 'b2b.invoice.enabled', '必须是布尔值')
          if (inv.type !== undefined && !['none', 'digital_invoice', 'vat_special', 'vat_normal'].includes(inv.type)) {
            push(errors, 'b2b.invoice.type', '必须是 none / digital_invoice / vat_special / vat_normal')
          }
          if (inv.tax_no !== undefined && inv.tax_no !== null && inv.tax_no !== '') {
            if (typeof inv.tax_no !== 'string' || !/^[0-9A-Za-z]{15,20}$/.test(inv.tax_no)) {
              push(warnings, 'b2b.invoice.tax_no', '纳税人识别号通常为 15–20 位数字或字母（三证合一为 18 位），请核对')
            }
          }
          if (inv.email !== undefined && inv.email !== null && inv.email !== '') {
            if (typeof inv.email !== 'string' || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(inv.email)) {
              push(errors, 'b2b.invoice.email', '邮箱格式非法')
            }
          }
        }
      }
      const bt = b2b.bank_transfer
      if (bt !== undefined) {
        if (!bt || typeof bt !== 'object' || Array.isArray(bt)) push(errors, 'b2b.bank_transfer', '必须是对象')
        else {
          if (bt.enabled !== undefined && typeof bt.enabled !== 'boolean') push(errors, 'b2b.bank_transfer.enabled', '必须是布尔值')
          const on = bt.enabled === true
          for (const k of ['account_name', 'bank_name', 'account_no']) {
            if (bt[k] !== undefined && (typeof bt[k] !== 'string' || bt[k].trim() === '')) {
              push(errors, `b2b.bank_transfer.${k}`, '必须是非空字符串')
            }
            if (on && !bt[k]) push(errors, `b2b.bank_transfer.${k}`, '对公转账启用时必填')
          }
          if (bt.terms_days !== undefined && (!Number.isInteger(bt.terms_days) || bt.terms_days < 0 || bt.terms_days > 180)) {
            push(errors, 'b2b.bank_transfer.terms_days', '账期天数必须是 0–180 的整数')
          }
        }
      }
      const ct = b2b.contract
      if (ct !== undefined) {
        if (!ct || typeof ct !== 'object' || Array.isArray(ct)) push(errors, 'b2b.contract', '必须是对象')
        else {
          if (ct.required_above !== undefined && ct.required_above !== null && toCents(ct.required_above) === null) {
            push(errors, 'b2b.contract.required_above', '金额格式非法（两位小数字符串）')
          }
        }
      }
    }
  }

  // payments.rails
  const rails = input.payments?.rails
  if (rails !== undefined) {
    if (!Array.isArray(rails)) push(errors, 'payments.rails', '必须是数组')
    else {
      const railIds = new Set()
      for (let i = 0; i < rails.length; i++) {
        const r = rails[i]
        const p = `payments.rails[${i}]`
        if (r === null || typeof r !== 'object') { push(errors, p, '必须是对象'); continue }
        if (typeof r.rail_id !== 'string' || r.rail_id.trim() === '') push(errors, `${p}.rail_id`, '必填')
        else if (railIds.has(r.rail_id)) push(errors, `${p}.rail_id`, `重复 rail_id: ${r.rail_id}`)
        else railIds.add(r.rail_id)
        if (r.kind !== undefined && !['alipay_aipay', 'wechat_aipay', 'unionpay_apop', 'jd_a2p2', 'ecny', 'bank_transfer', 'dry_run'].includes(r.kind)) {
          push(errors, `${p}.kind`, '未知支付轨道 kind')
        }
        if (r.status !== undefined && !RAIL_STATUSES.includes(r.status)) {
          push(errors, `${p}.status`, `必须是 ${RAIL_STATUSES.join('/')}`)
        }
        if (r.kind !== 'dry_run' && r.kind !== 'bank_transfer' && r.status === 'connected' && r.callback_verified !== true) {
          push(warnings, `${p}.callback_verified`, '真实轨道建议完成回调验签联调后再标记 connected')
        }
        if (r.kind === 'bank_transfer' && r.status === 'connected') {
          const bt = input.b2b?.bank_transfer
          if (!bt || bt.enabled !== true || !bt.account_name || !bt.bank_name || !bt.account_no) {
            push(warnings, `${p}.kind`, '对公转账轨道需要 b2b.bank_transfer 配置收款账户并启用，否则收银台只返回 blocked 说明')
          }
        }
        if (r.kind === 'alipay_aipay' && r.status === 'connected') {
          const c = r.config ?? {}
          const missing = ['app_id', 'private_key_ref', 'alipay_public_key_ref', 'notify_url'].filter((k) => !c[k])
          if (missing.length > 0) {
            push(warnings, `${p}.config`, `支付宝 AI 付缺配置：${missing.join('、')}（缺项时收银台只返回 blocked 说明，不会生成支付请求）`)
          }
        }
        if (r.kind === 'wechat_aipay' && r.status === 'connected') {
          const c = r.config ?? {}
          const missing = ['mchid', 'appid', 'serial_no', 'private_key_ref', 'apiv3_key_ref', 'platform_cert_ref', 'notify_url'].filter((k) => !c[k])
          if (missing.length > 0) {
            push(warnings, `${p}.config`, `微信支付缺配置：${missing.join('、')}（缺项时收银台只返回 blocked 说明）`)
          }
        }
        if (r.config && typeof r.config === 'object') {
          for (const [ck, cv] of Object.entries(r.config)) {
            if (ck.endsWith('_ref') && cv !== undefined && cv !== null && cv !== '' && !String(cv).startsWith('env://')) {
              push(errors, `${p}.config.${ck}`, '必须是 env:// 引用，不得内联密钥')
            }
          }
          if (r.config.bridge_url !== undefined && r.config.bridge_url !== null && r.config.bridge_url !== '') {
            if (typeof r.config.bridge_url !== 'string' || !/^https?:\/\//i.test(r.config.bridge_url)) {
              push(errors, `${p}.config.bridge_url`, '必须是 http(s):// 开头的 URL')
            }
          }
          if (r.config.sandbox !== undefined && typeof r.config.sandbox !== 'boolean') {
            push(errors, `${p}.config.sandbox`, '必须是布尔值')
          }
          if (r.kind === 'alipay_aipay' && r.config.sandbox === true) {
            push(warnings, `${p}.config.sandbox`, '当前支付宝轨道启用了沙箱网关（仅用于 Vibe Pay 联调，沙箱通过不代表具备正式上线条件）')
          }
          if (
            r.config.return_url !== undefined &&
            r.config.return_url !== null &&
            r.config.return_url !== '' &&
            r.config.return_url !== false &&
            r.config.return_url !== 'none' &&
            (typeof r.config.return_url !== 'string' || !/^https?:\/\//i.test(r.config.return_url))
          ) {
            push(errors, `${p}.config.return_url`, '必须是 http(s):// 开头的 URL，或设 false / "none" 显式关闭同步回跳')
          }
        }
      }
      const live = rails.filter((r) => r && typeof r === 'object' && r.kind && r.kind !== 'dry_run' && r.status === 'connected')
      if (rails.length > 0 && live.length === 0) {
        push(warnings, 'payments.rails', '当前只有 dry_run 轨道：可以联调，但不能对客收款，也不能申报完整交易型')
      }
    }
  }

  // limits
  const limits = input.limits
  if (limits !== undefined) {
    if (limits.max_order_amount !== undefined && toCents(limits.max_order_amount) === null) {
      push(errors, 'limits.max_order_amount', '金额格式非法')
    }
    if (limits.refund_requires_approval_above !== undefined && toCents(limits.refund_requires_approval_above) === null) {
      push(errors, 'limits.refund_requires_approval_above', '金额格式非法')
    }
    if (limits.max_discount_pct !== undefined && (typeof limits.max_discount_pct !== 'number' || limits.max_discount_pct < 0 || limits.max_discount_pct > 100)) {
      push(errors, 'limits.max_discount_pct', '必须是 0-100 的数字')
    }
    // 未支付订单占用库存的时长：太短会误伤正常买家，太长等于给刷单留窗口
    if (limits.unpaid_order_ttl_minutes !== undefined) {
      const v = limits.unpaid_order_ttl_minutes
      if (!Number.isInteger(v) || v < 1 || v > 1440) {
        push(errors, 'limits.unpaid_order_ttl_minutes', '必须是 1-1440 的整数（分钟）')
      }
    }
    // Agent 发起的退款可自动通过的额度；默认 0 表示一律人工确认
    if (limits.agent_refund_auto_approve_max !== undefined && toCents(limits.agent_refund_auto_approve_max) === null) {
      push(errors, 'limits.agent_refund_auto_approve_max', '金额格式非法')
    }
  }

  // utp
  if (input.utp !== undefined) {
    const u = input.utp
    if (u === null || typeof u !== 'object') push(errors, 'utp', '必须是对象')
    else {
      if (u.primitives !== undefined && u.primitives !== null && typeof u.primitives === 'object') {
        for (const k of Object.keys(u.primitives)) {
          if (!UTP_PRIMITIVES.includes(k)) push(warnings, `utp.primitives.${k}`, '非 UTP 六原语')
        }
      }
      // 六维 transaction_mode：值必须能映射到 L0–L3。
      // 映射不到就会被 Profile 静默发布成 L0（低报能力），所以这里直接报错。
      if (u.transaction_mode !== undefined) {
        const tm = u.transaction_mode
        if (tm === null || typeof tm !== 'object' || Array.isArray(tm)) {
          push(errors, 'utp.transaction_mode', '必须是对象')
        } else {
          for (const [field, levels] of Object.entries(MODE_LEVELS)) {
            const v = tm[field]
            if (v === undefined || v === null) {
              push(warnings, `utp.transaction_mode.${field}`, '未声明，Profile 将按 L0 发布')
            } else if (typeof v !== 'string' || !levels[v]) {
              push(errors, `utp.transaction_mode.${field}`, `未知取值 ${JSON.stringify(v)}；可选 ${Object.keys(levels).join(' / ')}`)
            }
          }
          for (const k of Object.keys(tm)) {
            if (!MODE_LEVELS[k]) push(warnings, `utp.transaction_mode.${k}`, '不是规范六维字段，Profile 不会发布')
          }
        }
      }
      if (u.mandate_keys !== undefined) {
        const mk = u.mandate_keys
        if (mk === null || typeof mk !== 'object' || Array.isArray(mk)) {
          push(errors, 'utp.mandate_keys', '必须是对象')
        } else {
          const allowedRefKeys = [
            'user_public_key_ref',
            'agent_public_key_ref',
            'merchant_public_key_ref',
            'merchant_private_key_ref',
            'user_kb_public_key_ref',
            'agent_kb_public_key_ref',
          ]
          for (const rk of allowedRefKeys) {
            if (mk[rk] !== undefined && mk[rk] !== null && mk[rk] !== '') {
              if (typeof mk[rk] !== 'string' || !mk[rk].startsWith('env://')) {
                push(errors, `utp.mandate_keys.${rk}`, '必须是 env:// 环境变量引用，禁止内联密钥')
              }
            }
          }
          if (mk.kid !== undefined && (typeof mk.kid !== 'string' || !mk.kid.trim())) {
            push(errors, 'utp.mandate_keys.kid', '必须是非空字符串')
          }
        }
      }
    }
  }

  // market：可选上架智能体市场（agentbus.top）。只发公开索引，不接触账本。
  const market = input.market
  if (market !== undefined) {
    if (market === null || typeof market !== 'object' || Array.isArray(market)) push(errors, 'market', '必须是对象')
    else {
      if (market.url !== undefined && (typeof market.url !== 'string' || !/^https?:\/\/\S+$/.test(market.url))) {
        push(errors, 'market.url', '必须是 http(s) URL')
      }
      if (market.auto_list !== undefined && typeof market.auto_list !== 'boolean') {
        push(errors, 'market.auto_list', '必须是布尔值')
      }
      if (market.storefront_url !== undefined && (typeof market.storefront_url !== 'string' || !/^https?:\/\/\S+$/.test(market.storefront_url))) {
        push(errors, 'market.storefront_url', '必须是 http(s) URL')
      }
      if (market.categories !== undefined && !Array.isArray(market.categories)) {
        push(errors, 'market.categories', '必须是字符串数组')
      }
    }
  }

  // dsh.secrets：值必须是指向环境变量的引用，而不是密钥本身
  const secrets = input.dsh?.secrets
  if (secrets !== undefined && secrets !== null && typeof secrets === 'object') {
    for (const [k, v] of Object.entries(secrets)) {
      if (k === 'note') continue
      if (typeof v === 'string' && !v.startsWith('env://')) {
        push(errors, `dsh.secrets.${k}`, '必须是 env:// 环境变量引用，禁止把密钥写进 merchant.json')
      }
    }
  }

  // dsh.identity：国标智能体身份码 CUAI（GB/Z 185.2—2026《人工智能 智能体互联
  // 第2部分：身份码》）。可选，有就记，不阻断营业。
  // 编码规则遵循 GB/T 26231 的 OID 分层标识体系：多层节点标识符顺序组成，
  // 每位取 0-9 或 A-Z（不区分大小写），段间以「.」分隔。
  // 插件只做结构提示，不解析语义、不判真伪——核验归发放机构与目录各自负责。
  const identity = input.dsh?.identity
  if (identity !== undefined) {
    if (identity === null || typeof identity !== 'object' || Array.isArray(identity)) {
      push(errors, 'dsh.identity', '必须是对象')
    } else {
      if (identity.code !== undefined) {
        if (typeof identity.code !== 'string') {
          push(errors, 'dsh.identity.code', '必须是字符串')
        } else if (identity.code !== '' && !/^[0-9A-Za-z]+(\.[0-9A-Za-z]+)+$/.test(identity.code)) {
          push(
            warnings,
            'dsh.identity.code',
            'CUAI 身份码按 GB/T 26231 的 OID 分层结构编码（形如 1.2.156.…），当前值不符合该结构，请向发放机构核对',
          )
        }
      }
      if (identity.issuer !== undefined && typeof identity.issuer !== 'string') {
        push(errors, 'dsh.identity.issuer', '必须是字符串（发放机构，如星火·链网节点）')
      }
      if (identity.issued_at !== undefined && typeof identity.issued_at !== 'string') {
        push(errors, 'dsh.identity.issued_at', '必须是 ISO 时间字符串')
      }
      // 核验状态：商家声明自己在身份注册服务方那里的进度。
      // 插件只展示，不代为核验，也不会因为写了 verified 就获得任何额外权限。
      if (identity.verification !== undefined && !IDENTITY_VERIFICATION_LEVELS.includes(identity.verification)) {
        push(errors, 'dsh.identity.verification', `必须是 ${IDENTITY_VERIFICATION_LEVELS.join(' / ')} 之一`)
      }
      // 凭证引用：与密钥同级保护，只接受 env:// 引用，凭证内容不进 merchant.json
      if (identity.credential_ref !== undefined && identity.credential_ref !== null) {
        if (typeof identity.credential_ref !== 'string' || !identity.credential_ref.startsWith('env://')) {
          push(errors, 'dsh.identity.credential_ref', '必须是 env:// 环境变量引用（凭证内容不写入 merchant.json）')
        }
      }
      if (
        identity.verification === 'verified' &&
        !identity.issuer &&
        !identity.credential_ref
      ) {
        push(
          warnings,
          'dsh.identity.verification',
          '声明为 verified 但未提供发放机构或凭证引用；目录与买家只会把它当作商家自述，建议补齐 issuer 或 credential_ref',
        )
      }
    }
  }

  // dsh.attestations：第三方验证凭证引用数组。只存引用，插件与目录都不解析/不判真伪。
  const attestations = input.dsh?.attestations
  if (attestations !== undefined) {
    if (!Array.isArray(attestations)) {
      push(errors, 'dsh.attestations', '必须是数组')
    } else {
      const allowed = new Set(['apass', 'act_attestation', 'utp_signed_profile', 'tee'])
      for (const [i, a] of attestations.entries()) {
        if (!a || typeof a !== 'object' || Array.isArray(a)) {
          push(errors, `dsh.attestations.${i}`, '必须是对象')
          continue
        }
        if (typeof a.type !== 'string' || !allowed.has(a.type)) {
          push(errors, `dsh.attestations.${i}.type`, `必须是 ${[...allowed].join(' / ')} 之一`)
        }
        if (typeof a.reference !== 'string' || a.reference.length === 0) {
          push(errors, `dsh.attestations.${i}.reference`, '必须是非空的凭证引用（URL 或 ID）')
        }
      }
    }
  }

  // dsh.delivery.receipt_endpoint：交付凭证查询端点模板，支持 {order_id} 占位符。
  // 只存 URL 模板；真实凭证由单笔订单产生，插件不预生成、不虚报。
  const receiptEndpoint = input.dsh?.delivery?.receipt_endpoint
  if (receiptEndpoint !== undefined) {
    if (typeof receiptEndpoint !== 'string' || !/^https?:\/\//i.test(receiptEndpoint)) {
      push(errors, 'dsh.delivery.receipt_endpoint', '必须是以 http(s):// 开头的 URL 模板')
    } else if (!receiptEndpoint.includes('{order_id}')) {
      push(warnings, 'dsh.delivery.receipt_endpoint', '建议包含 {order_id} 占位符，便于按订单定位交付凭证')
    }
  }

  // dsh.delivery.logistics：物理履约的物流配置（默认承运商、查询链接模板）
  const logistics = input.dsh?.delivery?.logistics
  if (logistics !== undefined) {
    if (logistics === null || typeof logistics !== 'object' || Array.isArray(logistics)) {
      push(errors, 'dsh.delivery.logistics', '必须是对象')
    } else {
      if (logistics.carrier !== undefined && typeof logistics.carrier !== 'string') {
        push(errors, 'dsh.delivery.logistics.carrier', '必须是字符串（默认承运商）')
      }
      const tpl = logistics.tracking_url_template
      if (tpl !== undefined) {
        if (typeof tpl !== 'string' || !/^https?:\/\//i.test(tpl)) {
          push(errors, 'dsh.delivery.logistics.tracking_url_template', '必须是以 http(s):// 开头的 URL 模板')
        } else if (!tpl.includes('{tracking_no}')) {
          push(warnings, 'dsh.delivery.logistics.tracking_url_template', '建议包含 {tracking_no} 占位符')
        }
      }
    }
  }

  // dsh.autonomy：无人值守策略（云端 7×24 没人盯着时的自动放行额度与店主通知）
  const autonomy = input.dsh?.autonomy
  if (autonomy !== undefined) {
    if (autonomy === null || typeof autonomy !== 'object' || Array.isArray(autonomy)) {
      push(errors, 'dsh.autonomy', '必须是对象')
    } else {
      if (autonomy.auto_refund_max !== undefined) {
        const v = autonomy.auto_refund_max
        if (typeof v !== 'string' && typeof v !== 'number') {
          push(errors, 'dsh.autonomy.auto_refund_max', '必须是金额字符串（如 "50.00"）')
        } else if (toCents(v) === null) {
          push(errors, 'dsh.autonomy.auto_refund_max', '不是合法金额')
        }
      }
      if (autonomy.notify_webhook_url !== undefined && autonomy.notify_webhook_url !== null) {
        const v = autonomy.notify_webhook_url
        const ok = typeof v === 'string' && (/^https?:\/\//i.test(v) || v.startsWith('env://'))
        if (!ok) {
          push(errors, 'dsh.autonomy.notify_webhook_url', '必须是 http(s) URL 或 env:// 环境变量引用')
        }
      }
      if (autonomy.notify_events !== undefined) {
        if (!Array.isArray(autonomy.notify_events)) {
          push(errors, 'dsh.autonomy.notify_events', '必须是数组')
        } else {
          for (const e of autonomy.notify_events) {
            if (!NOTIFY_EVENTS.includes(e)) {
              push(errors, 'dsh.autonomy.notify_events', `必须是 ${NOTIFY_EVENTS.join(' / ')} 之一`)
            }
          }
        }
      }
      const autoMax = toCents(autonomy.auto_refund_max ?? '0.00') ?? 0
      const hardMax = toCents(input.limits?.refund_requires_approval_above ?? '50.00') ?? 0
      if (autoMax > hardMax) {
        push(
          warnings,
          'dsh.autonomy.auto_refund_max',
          `自动放行额度 ${fromCents(autoMax)} 高于人工审批限额 ${fromCents(hardMax)}，实际按较小值 ${fromCents(hardMax)} 生效`,
        )
      }
    }
  }

  // dsh.mcp：店头侧 MCP 端点开关与 Profile 声明（默认关闭对外声明，开启后同步写入 UTP Profile 与目录协议声明）
  const mcp = input.dsh?.mcp
  if (mcp !== undefined) {
    if (mcp === null || typeof mcp !== 'object' || Array.isArray(mcp)) {
      push(errors, 'dsh.mcp', '必须是对象')
    } else if (mcp.enabled !== undefined && typeof mcp.enabled !== 'boolean') {
      push(errors, 'dsh.mcp.enabled', '必须是布尔值')
    }
  }

  // dsh.privacy：对外展示的收敛项（精确库存会被竞品用来推算销量）
  const privacy = input.dsh?.privacy
  if (privacy !== undefined) {
    if (privacy === null || typeof privacy !== 'object' || Array.isArray(privacy)) {
      push(errors, 'dsh.privacy', '必须是对象')
    } else if (privacy.stock_display !== undefined && !['exact', 'coarse', 'hidden'].includes(privacy.stock_display)) {
      push(errors, 'dsh.privacy.stock_display', '必须是 exact / coarse / hidden')
    }
  }

  // dsh.auth：公网鉴权配置（写入面 API key、管理面 admin token），只接受 env://
  const auth = input.dsh?.auth
  if (auth !== undefined) {
    if (auth === null || typeof auth !== 'object' || Array.isArray(auth)) {
      push(errors, 'dsh.auth', '必须是对象')
    } else {
      for (const k of ['api_key_ref', 'admin_token_ref']) {
        if (auth[k] !== undefined && (typeof auth[k] !== 'string' || !auth[k].startsWith('env://'))) {
          push(errors, `dsh.auth.${k}`, '必须是 env:// 环境变量引用，禁止把密钥写进 merchant.json')
        }
      }
      if (auth.require_read_auth !== undefined && typeof auth.require_read_auth !== 'boolean') {
        push(errors, 'dsh.auth.require_read_auth', '必须是布尔值')
      }
      // 双向身份鉴别（GB/Z 185.3）：写接口可选要求带对方身份码（X-Agent-Id）。
      // 只校验"有没有、格式对不对"，真伪核验归身份注册服务方。
      if (auth.require_agent_identity !== undefined && typeof auth.require_agent_identity !== 'boolean') {
        push(errors, 'dsh.auth.require_agent_identity', '必须是布尔值')
      }
      if (auth.require_agent_credential !== undefined && typeof auth.require_agent_credential !== 'boolean') {
        push(errors, 'dsh.auth.require_agent_credential', '必须是布尔值')
      }
      const isPublic = /^https:\/\//i.test(String(input.dsh?.agent?.public_base_url ?? ''))
      if (isPublic && !auth.api_key_ref) {
        push(
          warnings,
          'dsh.auth.api_key_ref',
          '公网店头建议配置 DSH_MERCHANT_API_KEY：用于程序化写接口（MCP / UTP REST）与对外安全声明；购物卡下单凭卡令牌，不受影响',
        )
      }
      if (isPublic && !auth.admin_token_ref) {
        push(
          warnings,
          'dsh.auth.admin_token_ref',
          '公网店头建议配置 DSH_ADMIN_TOKEN：经反向代理或公网访问管理面（订单、退款、重读档案）时会被拒绝',
        )
      }
    }
  } else if (/^https:\/\//i.test(String(input.dsh?.agent?.public_base_url ?? ''))) {
    push(
      warnings,
      'dsh.auth',
      '公网店头未配置鉴权：管理面仅限本机直连，程序化写接口不可用；请设置 DSH_ADMIN_TOKEN 与 DSH_MERCHANT_API_KEY',
    )
  }

  // promotions（可选：优惠券）
  if (input.promotions !== undefined && input.promotions !== null) {
    if (typeof input.promotions !== 'object' || Array.isArray(input.promotions)) {
      push(errors, 'promotions', '必须是对象')
    } else if (input.promotions.coupons !== undefined) {
      if (!Array.isArray(input.promotions.coupons)) {
        push(errors, 'promotions.coupons', '必须是数组')
      } else {
        const seen = new Set()
        for (const [i, c] of input.promotions.coupons.entries()) {
          const cp = `promotions.coupons[${i}]`
          if (!c || typeof c !== 'object' || Array.isArray(c)) {
            push(errors, cp, '必须是对象')
            continue
          }
          const code = typeof c.code === 'string' ? c.code.trim().toUpperCase() : ''
          if (!code) push(errors, `${cp}.code`, '优惠码必填非空字符串')
          else if (seen.has(code)) push(errors, `${cp}.code`, `重复优惠码：${code}`)
          else seen.add(code)
          if (!['fixed', 'percent'].includes(c.type)) {
            push(errors, `${cp}.type`, '必须是 fixed 或 percent')
          } else if (c.type === 'fixed') {
            const v = toCents(c.value)
            if (v === null || v <= 0) push(errors, `${cp}.value`, '立减金额必须是大于 0 的两位以内小数字符串')
          } else {
            const pct = Number(c.value)
            if (!Number.isFinite(pct) || pct <= 0 || pct > 100) {
              push(errors, `${cp}.value`, '折扣百分比必须在 (0, 100] 区间内')
            }
          }
          if (c.min_spend !== undefined && c.min_spend !== null && c.min_spend !== '') {
            const ms = toCents(c.min_spend)
            if (ms === null || ms < 0) push(errors, `${cp}.min_spend`, '最低消费必须是非负金额字符串')
          }
          if (c.max_uses !== undefined && c.max_uses !== null && (!Number.isInteger(c.max_uses) || c.max_uses < 1)) {
            push(errors, `${cp}.max_uses`, '最大使用次数必须是正整数')
          }
          if (c.expires_at !== undefined && c.expires_at !== null && c.expires_at !== '' && Number.isNaN(Date.parse(String(c.expires_at)))) {
            push(errors, `${cp}.expires_at`, '有效期必须是合法 ISO 日期字符串')
          }
          if (c.item_ids !== undefined && !Array.isArray(c.item_ids)) {
            push(errors, `${cp}.item_ids`, '必须是字符串数组')
          }
        }
      }
    }
  }

  // shipping（可选：运费模板）
  if (input.shipping !== undefined && input.shipping !== null) {
    if (typeof input.shipping !== 'object' || Array.isArray(input.shipping)) {
      push(errors, 'shipping', '必须是对象')
    } else {
      if (input.shipping.default_fee !== undefined && input.shipping.default_fee !== null && input.shipping.default_fee !== '') {
        const df = toCents(input.shipping.default_fee)
        if (df === null || df < 0) push(errors, 'shipping.default_fee', '默认运费必须是非负金额字符串')
      }
      if (input.shipping.free_shipping_above !== undefined && input.shipping.free_shipping_above !== null && input.shipping.free_shipping_above !== '') {
        const fs = toCents(input.shipping.free_shipping_above)
        if (fs === null || fs < 0) push(errors, 'shipping.free_shipping_above', '包邮门槛必须是非负金额字符串')
      }
      if (input.shipping.regions !== undefined) {
        if (!Array.isArray(input.shipping.regions)) {
          push(errors, 'shipping.regions', '必须是数组')
        } else {
          for (const [i, r] of input.shipping.regions.entries()) {
            const rp = `shipping.regions[${i}]`
            if (!r || typeof r !== 'object' || Array.isArray(r)) {
              push(errors, rp, '必须是对象')
              continue
            }
            if (typeof r.region !== 'string' || !r.region.trim()) push(errors, `${rp}.region`, '地区名必填')
            const rf = toCents(r.fee)
            if (rf === null || rf < 0) push(errors, `${rp}.fee`, '地区运费必须是非负金额字符串')
            if (r.free_above !== undefined && r.free_above !== null && r.free_above !== '') {
              const fa = toCents(r.free_above)
              if (fa === null || fa < 0) push(errors, `${rp}.free_above`, '地区包邮门槛必须是非负金额字符串')
            }
          }
        }
      }
    }
  }

  return { ok: errors.length === 0, errors, warnings }
}

/**
 * 归一化：补齐默认值（limits/utp/dsh/audit），返回可运行的 merchant 对象。
 * 调用前应先通过 validateMerchant。
 */
export function normalizeMerchant(input) {
  const m = structuredClone(input)
  // 旧名归一化：库存源 static_catalog → fixed；商品类型 appointment/custom → service；
  // 交付方式 shipping → shipment、booking → manual_service。
  // 运行时只认规范值，避免下游每个分支都要判断别名。
  if (Array.isArray(m.catalog)) {
    for (const item of m.catalog) {
      if (!item || typeof item !== 'object') continue
      const av = item.availability
      if (av && av.source === 'static_catalog') av.source = 'fixed'
      if (typeof item.type === 'string' && ITEM_TYPE_ALIASES[item.type]) item.type = ITEM_TYPE_ALIASES[item.type]
      if (typeof item.fulfillment === 'string' && FULFILLMENT_ALIASES[item.fulfillment]) {
        item.fulfillment = FULFILLMENT_ALIASES[item.fulfillment]
      }
      if (typeof item.status === 'string' && ITEM_STATUS_ALIASES[item.status]) {
        item.status = ITEM_STATUS_ALIASES[item.status]
      }
    }
  }
  m.capabilities ??= {}
  m.capabilities.tier ??= 'guided_sales'
  m.capabilities.tools ??= TIER_TOOLS[m.capabilities.tier].slice()
  m.capabilities.approval_required ??= []
  m.capabilities.forbidden_actions ??= []
  m.limits ??= {}
  m.limits.max_order_amount ??= '500.00'
  m.limits.max_discount_pct ??= 10
  m.limits.refund_requires_approval_above ??= '50.00'
  m.limits.unpaid_order_ttl_minutes ??= 30
  // Agent 发起的退款默认一律要人工确认（防对话注入），商家可调高
  m.limits.agent_refund_auto_approve_max ??= '0.00'
  m.audit ??= { order_log: true, payment_log: true, actor_id_in_log: true, retention_days: 180 }
  m.utp ??= { enabled: true, role: 'merchant', protocol_version: '1.0', primitives: Object.fromEntries(UTP_PRIMITIVES.map(k => [k, true])) }
  m.platforms ??= ['dsh']
  m.market ??= {}
  m.market.auto_list ??= false
  m.compliance ??= { regulated_category: false, restricted_items: [], age_gate: false, ai_disclosure: true }
  m.dsh ??= {}
  m.dsh.runtime ??= 'cloud'
  m.dsh.agent ??= {}
  m.dsh.well_known ??= { agent_card: true, utp_manifest: true }
  m.dsh.webhooks ??= {}
  m.dsh.autonomy ??= { auto_refund_max: '0.00', notify_events: ['refund.requested', 'delivery.rejected', 'stock.low'] }
  m.dsh.mcp ??= { enabled: false }
  m.dsh.privacy ??= { stock_display: 'exact' }
  m.dsh.delivery ??= {}
  m.dsh.delivery.digital ??= { mode: 'download_token', token_ttl_seconds: 86400, max_redemptions: 5 }
  m.dsh.delivery.entitlements ??= { revoke_on_refund: true }
  // b2b 归一化：只补齐块内默认，不给没配置的商家凭空造发票/账户
  if (m.b2b && typeof m.b2b === 'object') {
    if (m.b2b.invoice && typeof m.b2b.invoice === 'object') {
      m.b2b.invoice.enabled = m.b2b.invoice.enabled !== false
      m.b2b.invoice.type ??= 'digital_invoice'
      m.b2b.invoice.title ??= null
      m.b2b.invoice.tax_no ??= null
      m.b2b.invoice.email ??= null
    }
    if (m.b2b.bank_transfer && typeof m.b2b.bank_transfer === 'object') {
      m.b2b.bank_transfer.enabled = m.b2b.bank_transfer.enabled !== false
      m.b2b.bank_transfer.terms_days ??= 0
      m.b2b.bank_transfer.account_name ??= null
      m.b2b.bank_transfer.bank_name ??= null
      m.b2b.bank_transfer.account_no ??= null
    }
    if (m.b2b.contract && typeof m.b2b.contract === 'object') {
      m.b2b.contract.required_above ??= null
    }
  }
  // 目录索引用的可选声明：缺省不创建，避免把"没有凭证"误写成"有空凭证"
  if (m.dsh.identity !== undefined && m.dsh.identity !== null) {
    m.dsh.identity = {
      code: m.dsh.identity.code ?? null,
      issuer: m.dsh.identity.issuer ?? null,
      issued_at: m.dsh.identity.issued_at ?? null,
      verification: m.dsh.identity.verification ?? 'unverified',
      credential_ref: m.dsh.identity.credential_ref ?? null,
    }
  }
  m.dsh.secrets ??= {}
  m.dsh.observability ??= {}
  return m
}
