/**
 * 工具定义层：把账本方法包装成 dsh 工具（defineTool），并实现审批闸门。
 *
 * 只有本模块 import dsh 包（@deepseek-ai/dsh-tools），其余 lib 均可独立测试。
 * 契约：工具执行体永远返回结构化 JSON（{ ok, ... }），不抛业务异常；
 * 审批不可用时对受控动作 fail-closed（拒绝执行并转人工）。
 * @module dsh-agent-business/lib/tools
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { randomUUID } from 'node:crypto'
import { approvalFor } from './ledger.js'
import { toCents } from './money.js'
import { buildAgentCard, buildUtpProfile, buildUtpRuntime, UTP_ACTION_MAP } from './a2a.js'
import { validateMerchant, TRACKING_STATUSES } from './schema.js'
import { CODES, toErrorEnvelope } from './errors.js'
import { marketConfig, listOnMarket, unlistFromMarket, syncToMarket, marketStatus, verifyListing } from './market.js'
import { trackAgentDescription } from './description-history.js'
import { buildMerchantFromBrief, briefSuggestions } from './onboarding.js'
import { canAutoIssueRefund, notifyMerchant } from './autonomy.js'

const render = (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }]
const out = () => ({ schema: { type: 'json' }, render })

const str = (description, extra = {}) => ({ type: 'string', description, ...extra })
const num = (description, extra = {}) => ({ type: 'number', description, ...extra })
const int = (description, extra = {}) => ({ type: 'integer', description, ...extra })
const bool = (description, extra = {}) => ({ type: 'boolean', description, ...extra })
const json = (description, extra = {}) => ({ type: 'json', description, ...extra })
const enums = (values, description, extra = {}) => ({ type: 'string', enum: values, description, ...extra })

/** 受控动作的审批闸门：缺审批服务或非 Agent 调用上下文时 fail-closed。 */
async function withApproval(runtime, exec, action, { amountCents = 0, actor } = {}) {
  const { needs, reason } = approvalFor(runtime.merchant, action, { amountCents, actor })
  if (!needs) return { allowed: true }
  if (!runtime.approval || !exec?.agent) {
    return {
      allowed: false,
      result: {
        ok: false,
        code: CODES.APPROVAL_UNAVAILABLE,
        message: `该操作（${action}）需要人工审批：${reason}。当前会话无审批通道，请转人工处理。`,
        details: { action, reason, handoff: runtime.ledger?.handoffPackage(null) ?? null },
      },
    }
  }
  let outcome
  try {
    outcome = await runtime.approval.request({
      agent: exec.agent,
      toolName: action,
      reason,
      callId: exec.callId,
      signal: exec.signal,
    })
  } catch {
    outcome = 'unavailable'
  }
  if (outcome === 'allowed-once') return { allowed: true }
  return {
    allowed: false,
    result: {
      ok: false,
      code: outcome === 'rejected' ? CODES.APPROVAL_REJECTED : CODES.APPROVAL_UNAVAILABLE,
      message: outcome === 'rejected' ? '人工审批未通过，操作已拒绝' : '审批通道不可用，操作已拒绝。请转人工处理。',
      details: { action, outcome, reason },
    },
  }
}

const call = (runtime, exec, method, args) => Promise.resolve().then(() => runtime.ledger[method](args))

/** 构造某工具的 defineTool 定义。描述里自动追加 UTP Action 标注（对齐规范命名）。 */
function def(runtime, name, description, parameters, execute) {
  const action = UTP_ACTION_MAP[name]
  const desc = action ? `${description}［UTP: ${action}］` : description
  const wrapped = async (args, exec) => {
    const requestId = `req-${randomUUID()}`
    try {
      return toErrorEnvelope(await execute(args, exec), { requestId })
    } catch (err) {
      return toErrorEnvelope(
        { ok: false, code: 'INTERNAL', message: err?.message ?? String(err), details: {} },
        { requestId },
      )
    }
  }
  return defineTool({ name, description: desc, parameters, output: out(), execute: wrapped })
}

/**
 * 构造全部工具定义（按商家白名单与档位过滤）。
 * 始终注册：get_agent_identity / merchant_audit / get_agent_card / get_utp_manifest。
 */
export function buildToolDefs(runtime) {
  if (runtime.mode !== 'live') return buildBootstrapToolDefs(runtime)
  const merchant = runtime.merchant
  const whitelist = merchant.capabilities?.tools ?? []
  const register = new Set(
    ['get_agent_identity', 'merchant_audit', 'get_agent_card', 'get_utp_manifest', 'get_agent_description', ...whitelist],
  )
  const defs = []

  const add = (name, description, parameters, execute) => {
    if (register.has(name)) defs.push(def(runtime, name, description, parameters, execute))
  }

  // ---- 目录与报价 ----
  add('search_catalog', '按关键词搜索在售商品目录，返回商品摘要（不报价）。无关键词时返回全部在售商品。', {
    query: str('搜索关键词（商品名/描述），留空返回全部'),
  }, (_a, exec) => call(runtime, exec, 'searchCatalog', _a))

  add('get_product', '查看单个商品详情（价格、规格、交付方式、适用政策）。', {
    item_id: str('商品 ID', { required: true }),
  }, (args, exec) => call(runtime, exec, 'getProduct', args))

  add('check_inventory', '查询商品库存与可售状态。stock 是商家申报总量，committed 是已被订单占用，available 是真正可卖（下单即占用，取消或退款出账后释放）。', {
    item_id: str('商品 ID', { required: true }),
  }, (args, exec) => call(runtime, exec, 'checkInventory', args))

  add('check_availability', '确认商品是否可售、库存情况与购买前需确认的政策。', {
    item_id: str('商品 ID', { required: true }),
    quantity: int('意向数量，默认 1'),
  }, (args, exec) => call(runtime, exec, 'checkAvailability', args))

  add('calculate_quote', '计算报价：按商品单价、数量、折扣生成含限额校验的报价单。折扣不能超过商家上限；支持多商品 items[]、优惠码 coupon_code 与运费地区 shipping_region。', {
    item_id: str('商品 ID（单商品时必填；多商品时传 items）'),
    quantity: int('数量，默认 1'),
    variant_id: str('规格 ID（可选）'),
    items: json('多商品购物车明细（可选）：[{ item_id, quantity, variant_id? }]'),
    discount_pct: num('折扣百分比（0-100，与 discount_amount / coupon_code 互斥）'),
    discount_amount: str('折扣金额（两位小数，与 discount_pct / coupon_code 互斥）'),
    coupon_code: str('优惠码（可选，与手工折扣互斥）'),
    shipping_region: str('收货地区（可选，按运费模板计算实物运费）'),
  }, (args, exec) => call(runtime, exec, 'calculateQuote', args))

  // ---- 议价（UTP Negotiate：inquiry → counter-offer → binding） ----
  add('request_quote', '发起询盘（UTP negotiate.inquiry）：登记数量、目标价与诉求，得到报价单 ID。幂等：client_quote_id 相同返回原报价单。', {
    client_quote_id: str('买家侧询盘幂等键，必填且唯一', { required: true }),
    item_id: str('商品 ID', { required: true }),
    quantity: int('数量，默认 1'),
    target_price: str('买家目标单价（可选，两位小数）'),
    note: str('诉求说明（可选，如交期、批量条件）'),
  }, (args, exec) => call(runtime, exec, 'requestQuote', args))

  add('counter_offer_quote', '还价（UTP negotiate.counter-offer）：在报价单上记录一轮买卖任一方报价。', {
    quote_id: str('报价单 ID', { required: true }),
    price: str('本轮单价（两位小数）', { required: true }),
    side: enums(['buyer', 'seller'], '还价方，默认 buyer'),
    note: str('说明（可选）'),
  }, (args, exec) => call(runtime, exec, 'counterOfferQuote', args))

  add('bind_quote', '锁定条款（UTP negotiate.binding）：把当前价格与数量固化为 Binding Terms，带有效期。锁定后下单按条款价成交，商品/数量必须与条款一致，且不能再叠加折扣；过期后下单会被拒绝，需重新询价。', {
    quote_id: str('报价单 ID', { required: true }),
    expires_in_seconds: int('条款有效期（秒），默认 900'),
  }, (args, exec) => call(runtime, exec, 'bindQuote', args))

  // ---- 订单 ----
  add('create_order', '创建订单（幂等：client_order_id 相同则返回原订单）。支持单商品或多商品购物车 items[]、优惠码 coupon_code、运费地区 shipping_region。金额、折扣受商家限额约束。defer_complete=true 时只生成草案（无 transaction_id），需再调 complete_order 确认交易边界。库存按下单即占用，取消或退款出账后释放。传 quote_ref 且该报价单已 bind_quote 时，必须落在条款范围内（商品与数量一致、未过期），按条款价成交且不能再叠加折扣或优惠码。', {
    client_order_id: str('买家侧订单幂等键，必填且全局唯一', { required: true }),
    item_id: str('商品 ID（单商品时必填；多商品时传 items）'),
    quantity: int('数量，默认 1'),
    variant_id: str('规格 ID（可选）'),
    items: json('多商品购物车明细（可选）：[{ item_id, quantity, variant_id? }]'),
    quote_ref: str('报价单 ID（可选，用于溯源）'),
    discount_pct: num('折扣百分比（可选）'),
    discount_amount: str('折扣金额（可选）'),
    coupon_code: str('优惠码（可选，与手工折扣/报价条款互斥）'),
    shipping_region: str('收货地区（可选，用于计算实物运费）'),
    buyer: json('买家信息对象：{ user_id, agent_id, name, contact }（不含敏感隐私）'),
    channel: enums(['agent', 'human'], '下单渠道：agent（外部 Agent/用户对话）或 human（人工代录）'),
    meta: json('商家自定义元数据（可选）'),
    defer_complete: bool('只建草案不确认交易边界（UTP purchase.create 两段式），默认 false'),
    invoice: json('发票信息请求（可选，B2B）：{ title, tax_no?, email?, type? }；title 必填，type 取 digital_invoice/vat_special/vat_normal'),
    contract_ref: str('合同编号/引用（可选）；达到 b2b.contract.required_above 门槛时必填，否则返回 B2B.CONTRACT_REQUIRED'),
  }, (args, exec) => call(runtime, exec, 'createOrder', args))

  add('complete_order', '确认交易边界（UTP purchase.complete）：给草案生成 transaction_id，之后才能建收银台。已确认的订单重复调用返回原结果。', {
    order_id: str('订单 ID', { required: true }),
  }, (args, exec) => call(runtime, exec, 'completeOrder', args))

  add('get_order', '查询订单详情：金额、状态、支付与交付摘要。', {
    order_id: str('订单 ID（ord_ 前缀）', { required: true }),
  }, (args, exec) => call(runtime, exec, 'getOrder', args))

  add('cancel_order', '取消未支付订单。已支付订单不可取消，须走退款流程。', {
    order_id: str('订单 ID', { required: true }),
    reason: str('取消原因（留痕）'),
  }, (args, exec) => call(runtime, exec, 'cancelOrder', args))

  // ---- 支付 ----
  add('create_checkout', '为订单创建收银台（幂等：同一订单复用未支付的收银台）。真实轨道返回支付链接/二维码占位载荷，由支付桥接器注入。携带 mandate_chain 时先校验 UTP Pay 授权边界。', {
    order_id: str('订单 ID', { required: true }),
    rail_id: str('支付轨道 ID（可选，默认第一条已连接轨道）'),
    mode: enums(['payment_link', 'redirect_url', 'qr_code'], '收银台模式（可选）'),
    mandate_chain: json('UTP Mandate Chain（可选）：{ checkout_mandate, checkout_payload, payment_mandate, payment_payload, operation_mandate?, operation_payload? }。JWS Detached + ES256；金额用最小货币单位整数字符串（CNY 19.90 → "1990"）。验签公钥来自 merchant.utp.mandate_keys。'),
  }, (args, exec) => call(runtime, exec, 'createCheckout', args))

  add('get_payment_status', '查询订单支付状态：收银台状态、已核验事件流水。', {
    order_id: str('订单 ID', { required: true }),
  }, (args, exec) => call(runtime, exec, 'getPaymentStatus', args))

  add('verify_payment_event', '核验支付事件并入账（幂等：event_id 去重）。事件必须携带 HMAC 签名（x-dsh-signature），金额/币种必须与订单一致，否则拒绝。', {
    payload: json('支付事件：{ event_id, checkout_id, amount, currency, status: paid|refunded, occurred_at }', { required: true }),
    headers: json('签名头：{ "x-dsh-signature": "sha256=<hex>" }', { required: true }),
  }, (args, exec) => call(runtime, exec, 'verifyPaymentEvent', args))

  add('confirm_bank_transfer', '确认已收到对公转账并入账（B2B 对公转账/账期）：凭银行流水号生成内部签名支付事件走支付核验。幂等：同一 bank_ref 重复确认返回原结果；金额给了就必须等于订单金额。', {
    order_id: str('订单 ID', { required: true }),
    bank_ref: str('银行流水号/回单号（必填，作为幂等键）', { required: true }),
    amount: str('实际到账金额（可选；给了就必须等于订单金额）'),
    paid_at: str('到账时间 ISO 字符串（可选）'),
  }, (args, exec) => call(runtime, exec, 'confirmBankTransfer', args))

  // ---- 交付 ----
  add('get_fulfillment_status', '查询订单交付状态：交付记录、下载次数、物流信息与通知流水。', {
    order_id: str('订单 ID', { required: true }),
  }, (args, exec) => call(runtime, exec, 'getFulfillmentStatus', args))

  add('deliver_digital_good', '为已支付订单签发数字下载令牌（限时、限次）。仅适用于 download 交付方式的商品。', {
    order_id: str('订单 ID', { required: true }),
  }, (args, exec) => call(runtime, exec, 'deliverDigitalGood', args))

  add('redeem_download_token', '核销下载令牌并计数。由商家下载端点桥接器在买家取货时调用。', {
    token: str('下载令牌', { required: true }),
  }, (args, exec) => call(runtime, exec, 'redeemDownloadToken', args))

  add('track_shipment', '登记/更新物流信息（实物商品发货）：追加物流时间线节点；支持一次传 events 批量。返回 tracking_events 与按商家模板生成的 tracking_url。', {
    order_id: str('订单 ID', { required: true }),
    carrier: str('承运商（可选，缺省用商家 logistics.carrier）'),
    tracking_no: str('运单号（可选）'),
    status: enums(TRACKING_STATUSES, '本节点物流状态，默认 in_transit'),
    location: str('节点所在地（可选）'),
    note: str('节点说明（可选）'),
    event_at: str('节点时间 ISO 字符串（可选，默认当前时间）'),
    events: json('批量时间线节点（可选）：[{ status?, at?, location?, note? }]'),
  }, (args, exec) => call(runtime, exec, 'trackShipment', args))

  add('notify_fulfillment', '记录履约通知（留痕并返回桥接器载荷；实际发送由商家交付服务完成）。', {
    order_id: str('订单 ID', { required: true }),
    channel: enums(['a2a', 'im', 'email'], '通知渠道，默认 a2a'),
    message: str('通知内容（可选）'),
  }, (args, exec) => call(runtime, exec, 'notifyFulfillment', args))

  add('confirm_receipt', '确认买家已收货：订单完结、交付记录确认，可记录签收回执（signature_ref / received_by / received_at）作为 POD。', {
    order_id: str('订单 ID', { required: true }),
    signature_ref: str('签收回执引用（照片/电子签名 ID 或 URL，可选）'),
    received_by: str('签收人标识/称谓（可选，不建议写证件号）'),
    received_at: str('签收时间 ISO 字符串（可选）'),
    note: str('备注（可选）'),
  }, (args, exec) => call(runtime, exec, 'confirmReceipt', args))

  add('reject_receipt', '买家拒收（UTP fulfill.reject）：登记拒收与证据，订单保持 FULFILLING，可转争议。', {
    order_id: str('订单 ID', { required: true }),
    reason: str('拒收原因', { required: true }),
    evidence_ref: str('证据引用（照片/视频/检测报告 ID，可选）'),
  }, async (args, exec) => {
    const result = await call(runtime, exec, 'rejectReceipt', args)
    if (result?.ok) {
      await notifyMerchant(runtime, {
        type: 'delivery.rejected',
        level: 'warn',
        title: '有买家拒收',
        body: `订单 ${args.order_id} 被拒收：${args.reason}。请在后台跟进，可发起争议。`,
        ref: args.order_id,
      }, runtime.logger)
    }
    return result
  })

  // ---- 售后 ----
  add('raise_dispute', '发起争议（UTP resolve.raise）：订单进入 DISPUTED，记录索赔金额与证据，自动生成带哈希与 HMAC 签名的证据包（Evidence Bundle）。可转调解或仲裁。', {
    order_id: str('订单 ID', { required: true }),
    reason: str('争议原因', { required: true }),
    claim_amount: str('索赔金额（可选，两位小数）'),
    evidence_refs: json('证据引用数组（可选，照片/物流/检测报告 ID 或 URL）'),
    evidence_items: json('结构化证据项数组（可选）：[{ ref, kind?, sha256?, captured_at?, note? }]，kind 取 photo/video/document/log/receipt/chat/other；会与 evidence_refs 合并进证据包'),
  }, (args, exec) => call(runtime, exec, 'raiseDispute', args))

  add('mediate_dispute', '平台调解（UTP resolve.mediate）：记录调解结果与补偿金额，订单恢复到争议前状态。', {
    dispute_id: str('争议 ID', { required: true }),
    resolution: str('调解结论', { required: true }),
    compensation_amount: str('补偿金额（可选，两位小数）'),
  }, (args, exec) => call(runtime, exec, 'mediateDispute', args))

  add('arbitrate_dispute', '仲裁（UTP resolve.arbitrate）：按裁决收敛交易；买家胜诉则订单进入退款收敛态。', {
    dispute_id: str('争议 ID', { required: true }),
    ruling: enums(['buyer', 'seller'], '裁决结果'),
    note: str('裁决说明（可选）'),
  }, (args, exec) => call(runtime, exec, 'arbitrateDispute', args))

  add('create_support_ticket', '创建售后工单并返回人工渠道信息。', {
    subject: str('工单主题', { required: true }),
    body: str('问题描述（可选）'),
    order_id: str('关联订单 ID（可选）'),
    contact: str('买家联系方式（可选，仅用于客服回访）'),
  }, (args, exec) => call(runtime, exec, 'createSupportTicket', args))

  add('request_refund', '发起退款申请（幂等：client_refund_id）。已交付商品按政策不支持自助退款；超额退款需人工审批。', {
    order_id: str('订单 ID', { required: true }),
    client_refund_id: str('买家侧退款幂等键，必填且全局唯一', { required: true }),
    amount: str('退款金额（可选，默认订单全额）'),
    reason: str('退款原因（可选）'),
  }, async (args, exec) => {
    // 审批闸门：金额取订单总额或显式金额
    let amountCents = 0
    const probe = runtime.ledger.getOrder({ order_id: args.order_id })
    if (probe.ok) amountCents = toCents(args.amount ?? probe.order.total) ?? toCents(probe.order.total) ?? 0
    const actor = exec?.agent ? 'agent' : 'human'
    const gate = await withApproval(runtime, exec, 'request_refund', { amountCents, actor })
    if (!gate.allowed) return gate.result
    const result = runtime.ledger.requestRefund({ ...args, actor })
    if (result?.ok) {
      await notifyMerchant(runtime, {
        type: 'refund.requested',
        level: 'warn',
        title: '有退款申请待处理',
        body: `订单 ${result.refund?.order_id ?? args.order_id} 申请退款 ${result.refund?.amount ?? ''}，需在后台确认后出账。`,
        ref: result.refund?.refund_id ?? null,
      }, runtime.logger)
    }
    return result
  })

  add('issue_refund', '退款出账（仅记账真实资金退回由支付桥接器完成）。默认必须人工审批；商家开启无人值守小额自动放行（dsh.autonomy.auto_refund_max）且本单由 Agent 发起、金额未超额度时可自动出账。', {
    refund_id: str('退款单 ID（rf_ 前缀）', { required: true }),
    actor: str('审批人标识（留痕）'),
  }, async (args, exec) => {
    // 无人值守：Agent 发起的小额退款可按 autonomy 直接放行（不越过商家自己写的限额）
    const refund = runtime.ledger.collections?.refunds?.find((r) => r.refund_id === args.refund_id) ?? null
    const auto = canAutoIssueRefund(merchant, refund)
    if (auto.allowed) {
      const issued = runtime.ledger.issueRefund({ ...args, actor: args.actor ?? 'autonomy' })
      if (issued?.ok) {
        await notifyMerchant(runtime, {
          type: 'refund.issued',
          level: 'info',
          title: '小额退款已自动出账',
          body: `订单 ${issued.order_id} 退款 ${issued.refund?.amount ?? ''} 已按无人值守策略出账。`,
          ref: args.refund_id,
        }, runtime.logger)
      }
      return { ...issued, autonomy: true, autonomy_reason: auto.reason }
    }
    const gate = await withApproval(runtime, exec, 'issue_refund')
    if (!gate.allowed) {
      return { ...gate.result, autonomy_hint: auto.reason }
    }
    const issued = runtime.ledger.issueRefund(args)
    if (issued?.ok) {
      await notifyMerchant(runtime, {
        type: 'refund.issued',
        level: 'info',
        title: '退款已出账',
        body: `订单 ${issued.order_id} 退款 ${issued.refund?.amount ?? ''} 已出账。`,
        ref: args.refund_id,
      }, runtime.logger)
    }
    return issued
  })

  add('handoff_to_human', '转人工：返回商家人工客服渠道、交接凭据与 SLA。争议、超额、异常支付必须走此通道。', {
    reason: str('转人工原因（可选）'),
    order_id: str('关联订单 ID（可选）'),
  }, (args, exec) => call(runtime, exec, 'handoffToHuman', args))

  // ---- A2A 对外面（始终注册） ----
  defs.push(def(runtime, 'get_agent_card', '生成并返回本商家的 A2A Agent Card（对外发布到 well-known 路径）。', {}, () => ({ ok: true, agent_card: buildAgentCard(merchant) })))
  defs.push(def(runtime, 'get_utp_manifest', '生成并返回本商家的 UTP Profile（规范字段：version、supported_mode_range 六维、services、primitives、roles）与运行时工具映射。对外发布到 /.well-known/utp。', {}, () => ({
    ok: true,
    profile: buildUtpProfile(merchant),
    runtime: buildUtpRuntime(merchant),
    publish_paths: ['/.well-known/utp', '/.well-known/utp-manifest.json'],
  })))
  defs.push(def(runtime, 'get_agent_description', '生成并返回本商家的智能体描述（GB/Z 185.4 投影：功能、权限、服务范围、端点与修订记录）。对外发布到 /.well-known/agent-description.json。', {}, () => ({
    ok: true,
    description: trackAgentDescription(merchant, { dataDir: runtime.config.dataDir }),
    publish_path: '/.well-known/agent-description.json',
  })))

  // ---- 发现目录（可选功能，始终注册，商家在对话里说"上架目录/下架"即可） ----
  const marketEnv = () => {
    const cfg = marketConfig(runtime.merchant)
    return { marketUrl: cfg?.url ?? '', storefrontUrl: cfg?.storefront_url ?? '', dataDir: runtime.config.dataDir }
  }

  defs.push(def(runtime, 'merchant_market_list', '把店铺提交到发现目录（可选功能，让买家的 AI 能发现本店）。前提：店头公网可访问（提供 /.well-known/agent-description.json、agent-card.json 与商品目录端点）；目录只收录索引与商品卡快照，绝不接触账本。多数目录还需要商家完成一次控制权验证（域名 DNS TXT + 站点验证文件），提交后按返回的 verification 指引完成，再用 merchant_market_verify 验证即可公开上架。', {
    storefront_url: str('店头公网地址（如 https://shop.example.com；缺省用 market.storefront_url 或 dsh.agent.public_base_url）'),
    market_url: str('目录地址（缺省用 market.url 配置）'),
    categories: json('品类标签数组（如 ["鞋服"]，最多 10 个）'),
    contact: str('对外联系邮箱（可选）'),
  }, async (args) => {
    const env = marketEnv()
    const marketUrl = (typeof args.market_url === 'string' && args.market_url) || env.marketUrl
    const storefrontUrl = (typeof args.storefront_url === 'string' && args.storefront_url) || env.storefrontUrl
    if (!marketUrl || !storefrontUrl) {
      return {
        ok: false,
        code: 'MARKET_NOT_CONFIGURED',
        message: '提交目录需要目录地址与店头公网地址。请在 merchant.json 配置 market.url 与 market.storefront_url（或 dsh.agent.public_base_url），或在本工具参数中显式传入。',
      }
    }
    try {
      const result = await listOnMarket({
        marketUrl, storefrontUrl,
        categories: Array.isArray(args.categories) ? args.categories.filter((c) => typeof c === 'string') : undefined,
        contact: typeof args.contact === 'string' ? args.contact : undefined,
        dataDir: env.dataDir,
        merchant: runtime.merchant,
      })
      return {
        ok: true,
        listed: result.listed !== false,
        submitted: true,
        merchant_id: result.merchant_id,
        review_status: result.review_status ?? result.state?.review_status ?? null,
        verification: result.verification ?? result.state?.verification ?? null,
        cards_indexed: result.cards_indexed ?? 0,
        market_url: marketUrl,
        next: result.next ?? '目录会定时拉取商品快照，修改商品后自动同步。',
        note: '目录只收索引与商品卡快照；订单、账本与买家数据永不外发。',
      }
    } catch (err) {
      return { ok: false, code: err.code ?? 'MARKET_ERROR', message: `提交目录失败：${err.message}` }
    }
  }))

  defs.push(def(runtime, 'merchant_market_verify', '完成目录的控制权验证：商家按返回的指引部署好 DNS TXT 记录与站点验证文件后调用本工具，验证通过即公开上架。参数留空时自动用本地记录里的商家编号与验证令牌。', {
    market_url: str('目录地址（缺省用 market.url 配置）'),
    merchant_id: str('商家编号（可选，缺省用本地记录）'),
    token: str('验证令牌（可选，缺省用本地记录里的 verification.token）'),
  }, async (args) => {
    const env = marketEnv()
    const marketUrl = (typeof args.market_url === 'string' && args.market_url) || env.marketUrl
    if (!marketUrl) {
      return { ok: false, code: 'MARKET_NOT_CONFIGURED', message: '未配置目录地址。请在 merchant.json 配置 market.url 或显式传入。' }
    }
    const status = marketStatus(env.dataDir)
    const merchantId = (typeof args.merchant_id === 'string' && args.merchant_id) || status.merchant_id || null
    const token = (typeof args.token === 'string' && args.token) || status.verification?.token || null
    if (!merchantId || !token) {
      return {
        ok: false,
        code: 'MISSING_VERIFICATION_INPUT',
        message: '缺少商家编号或验证令牌：先用 merchant_market_list 提交，再按返回的 verification 指引完成 DNS 与站点验证文件部署。',
      }
    }
    try {
      const result = await verifyListing({ marketUrl, merchantId, token, dataDir: env.dataDir })
      return { ok: true, merchant_id: merchantId, listed: true, review_status: result.review_status ?? 'approved', note: '验证通过，目录已公开上架本店。' }
    } catch (err) {
      return { ok: false, code: err.code ?? 'MARKET_ERROR', message: `验证失败：${err.message}` }
    }
  }))

  defs.push(def(runtime, 'merchant_market_unlist', '把店铺从发现目录下架（老目录凭本地保存的凭证自助下架；新目录需商家登录平台账号后暂停展示，插件会给出指引）。下架只移除目录索引，店头与账本不受影响，可随时重新上架。', {
    market_url: str('目录地址（缺省用 market.url 配置）'),
  }, async (args) => {
    const env = marketEnv()
    const marketUrl = (typeof args.market_url === 'string' && args.market_url) || env.marketUrl
    if (!marketUrl) {
      return { ok: false, code: 'MARKET_NOT_CONFIGURED', message: '未配置目录地址。请在 merchant.json 配置 market.url 或显式传入。' }
    }
    try {
      const result = await unlistFromMarket({ marketUrl, dataDir: env.dataDir, merchant: runtime.merchant })
      if (result?.ok === false) {
        return { ok: false, code: result.code ?? 'MARKET_ERROR', message: result.message, next: '请用商家账号登录目录完成下架；店头与账本不受影响。' }
      }
      return { ok: true, removed: result.removed ?? true, merchant_id: result.merchant_id, note: '已从目录下架。店头与账本不受影响。' }
    } catch (err) {
      return { ok: false, code: err.code ?? 'MARKET_ERROR', message: `下架失败：${err.message}` }
    }
  }))

  defs.push(def(runtime, 'merchant_market_sync', '立即让目录重拉最新商品快照（目录通常定时自动同步；修改商品后想立刻被买家搜到可用本工具）。', {
    market_url: str('目录地址（缺省用 market.url 配置）'),
  }, async (args) => {
    const env = marketEnv()
    const marketUrl = (typeof args.market_url === 'string' && args.market_url) || env.marketUrl
    if (!marketUrl) {
      return { ok: false, code: 'MARKET_NOT_CONFIGURED', message: '未配置目录地址。请在 merchant.json 配置 market.url 或显式传入。' }
    }
    try {
      const result = await syncToMarket({ marketUrl, dataDir: env.dataDir, merchant: runtime.merchant })
      if (result?.ok === false) {
        return { ok: false, code: result.code ?? 'MARKET_ERROR', message: result.message }
      }
      return { ok: true, merchant_id: result.merchant_id, synced: true, note: '目录已重拉商品快照。' }
    } catch (err) {
      return { ok: false, code: err.code ?? 'MARKET_ERROR', message: `同步失败：${err.message}` }
    }
  }))

  defs.push(def(runtime, 'merchant_market_status', '查询本店在发现目录中的状态（是否已提交、是否已公开、审核状态、待验证项与最近同步；不访问网络）。', {}, () => marketStatus(runtime.config.dataDir)))

  // ---- 商品管理（始终注册：上新不该要求商家改文件、重启） ----
  defs.push(def(runtime, 'merchant_add_item', '上新品：把一个商品加进店铺目录并立即生效，不用改文件也不用重启。商品 ID、交付方式（实物发货 / 数字下载 / 人工交付）都自动推导，只需要名字、价格、库存。', {
    name: str('商品名', { required: true }),
    price: str('价格（元），如 "98" 或 "98.50"', { required: true }),
    stock: int('库存数量；不填表示不限量'),
    kind: enums(['physical', 'digital', 'service', 'subscription'], '类型，默认 physical（实物）'),
    description: str('商品描述（可选）'),
    image_url: str('商品主图 URL（http/https，可选）'),
  }, (args) => runtime.appendCatalogItem(args)))

  defs.push(def(runtime, 'merchant_update_item', '修改已有商品的价格、库存（传入 null 表示设为不限量）、上下架状态、数字文件地址、主图或描述，并立即热生效。', {
    item_id: str('要修改的商品 ID', { required: true }),
    name: str('新商品名（可选）'),
    price: str('新价格（元），如 "98" 或 "98.50"（可选）'),
    stock: json('新库存数量（非负整数），传入 null 或空串设为不限量（可选）'),
    status: enums(['active', 'inactive'], 'active=在售，inactive=已下架（可选）'),
    delivery_url: str('数字商品文件直链（http/https），传空串清除（可选）'),
    image_url: str('商品主图 URL（http/https），传空串清除（可选）'),
    description: str('商品描述，传空串清除（可选）'),
  }, (args) => runtime.updateCatalogItem(args.item_id, args)))

  // ---- 信任层（始终注册） ----
  defs.push(def(runtime, 'get_agent_identity', '返回商家 Agent 的身份信息（不含密钥与任何隐私）。用于对外身份声明与信任校验。', {}, () => runtime.ledger.getIdentity()))
  defs.push(def(runtime, 'merchant_audit', '只读审计：商家档案校验结果、账本统计、限额与合规配置、数据文件清单。', {}, () => {
    const check = validateMerchant(runtime.merchant)
    return {
      ok: true,
      schema_check: check,
      env: runtime.env,
      paths: { merchant_file: runtime.config.merchantFile, data_dir: runtime.config.dataDir },
      ...runtime.ledger.audit(),
    }
  }))

  return defs
}

/** 引导模式（无 merchant.json）：只注册开店与自检工具。 */
export function buildBootstrapToolDefs(runtime) {
  return [
    def(runtime, 'merchant_create', '开店：只要店名和商品清单（卖什么、多少钱、有没有货），其余全部自动推导——商品 ID、交付方式、退款/交付政策模板、支付轨道、限额、UTP 声明都不用配。默认用联调支付轨道（dry_run）：能跑通下单到交付全流程但不产生真实资金；要真实收款再补 alipay 参数。先不带 save 预览，确认后 save=true 写入。', {
      shop_name: str('店名', { required: true }),
      items: json('商品清单数组，每项 { name, price, stock?, kind?, description? }。kind 取 physical（实物，默认）/ digital（数字商品）/ service（服务）/ subscription（订阅）。price 单位元，写 "98" 或 98 都行', { required: true }),
      intro: str('一句话店铺介绍（可选，买家 AI 会引用）'),
      contact: str('人工客服渠道，如「微信 kf-01」（可选）'),
      currency: str('币种，默认 CNY'),
      timezone: str('时区，默认 Asia/Shanghai'),
      storefront_url: str('店铺公网地址（可选，部署后填；上架目录时必需）'),
      list_market: bool('是否上架到发现目录，默认 false（开店与上架是两件事，不上架也照常营业）'),
      market_url: str('目录地址（可选，默认 https://ai.coolha.com，可换成任何兼容 dsh-agent-directory 的目录）'),
      alipay: json('支付宝 AI 付配置（可选）：{ app_id, private_key_ref, alipay_public_key_ref, notify_url, seller_id? }。两个 *_ref 必须是 env://环境变量名，不要写密钥本身'),
      save: bool('是否写入磁盘，默认 false 只预览'),
    }, (args) => {
      const built = buildMerchantFromBrief(args)
      if (!built.ok) {
        return { ok: false, code: 'INVALID_BRIEF', message: '开店信息不完整', errors: built.errors, notes: built.notes }
      }
      const check = validateMerchant(built.merchant)
      if (!check.ok) {
        return { ok: false, code: 'MERCHANT_INVALID', message: '生成的档案未通过校验（属插件缺陷，请反馈）', errors: check.errors }
      }
      if (args.save !== true) {
        return {
          ok: true,
          saved: false,
          preview: true,
          merchant: built.merchant,
          notes: built.notes,
          warnings: check.warnings,
          suggestions: briefSuggestions(args),
          next: '确认无误后加 save=true 写入，重启 dsh 即进入营业模式',
        }
      }
      const res = runtime.bootstrapMerchant({ merchant: built.merchant, save: true })
      return {
        ...res,
        notes: built.notes,
        warnings: [...(res.warnings ?? []), ...check.warnings],
        suggestions: briefSuggestions(args),
      }
    }),
    def(runtime, 'bootstrap_merchant', '（高级）直接提交一份完整的 merchant.json 对象。一般不需要——用 merchant_create 说店名和商品就够了。', {
      merchant: json('商家自己的完整 merchant.json 对象（字段见 docs/references/01-merchant-state.md）', { required: true }),
      save: bool('是否写入磁盘；false 只做校验演练'),
    }, (args) => runtime.bootstrapMerchant(args)),
    def(runtime, 'get_agent_identity', '返回当前 Agent 身份（引导模式：尚未成为商家）。', {}, () => ({
      ok: true,
      mode: 'bootstrap',
      identity: { plugin: 'dsh-agent-business', merchant_id: null, tier: null },
      load_error: runtime.loadError,
    })),
    def(runtime, 'merchant_audit', '引导模式自检：报告缺失的商家档案路径与开店步骤。', {}, () => ({
      ok: true,
      mode: 'bootstrap',
      env: runtime.env,
      load_error: runtime.loadError,
      merchant_file: runtime.config.merchantFile,
      data_dir: runtime.config.dataDir,
      next_steps: ['调用 merchant_create，给出店名 + 商品清单（名字、价格、库存）', '先预览生成的档案，确认后 save=true 写入', '重启 dsh 进入营业模式'],
    })),
  ]
}
