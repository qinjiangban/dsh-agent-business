/**
 * 极简开店：把商家能回答的几个问题，推导成一份完整可运行的 merchant.json。
 *
 * 设计原则：商家只说自己知道的事（店名、卖什么、多少钱、有没有货），
 * 其余由这里替他决定，并把"我替你决定了什么"明确列出来（notes），
 * 让他知道哪些地方以后可能要改，而不是面对 120 个字段无从下手。
 *
 * 本模块是纯函数：不读盘、不写盘、不读环境变量。写入由 runtime 负责。
 * @module dsh-agent-business/lib/onboarding
 */

import { TIER_TOOLS } from './schema.js'
import { isValidImageUrl } from './constants.js'

/** 商品类型 → 交付方式（商家说"这是个课程"，不该再让他选 fulfillment）。 */
const KIND_PRESET = {
  physical: { type: 'physical', fulfillment: 'shipment', trackStock: true },
  digital: { type: 'digital', fulfillment: 'download', trackStock: false },
  service: { type: 'service', fulfillment: 'manual_service', trackStock: true },
  subscription: { type: 'subscription', fulfillment: 'account_activation', trackStock: false },
}

const KIND_LABEL = {
  physical: '实物',
  digital: '数字商品',
  service: '服务',
  subscription: '订阅',
}

/** 从店名/商品名生成稳定的 ASCII 标识；中文名会退化为空，由调用方兜底。 */
function slug(input) {
  return String(input ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
}

function shortId(prefix) {
  const bytes = new Uint8Array(3)
  // 不用 crypto 的 randomUUID，保持纯函数可预测性；这里只需要"够短的随机后缀"
  for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256)
  return `${prefix}-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`
}

/** 金额归一：接受 98 / "98" / "98.5" / "98.50"，统一成两位小数字符串。 */
function money(value) {
  const n = typeof value === 'number' ? value : Number(String(value ?? '').trim())
  if (!Number.isFinite(n) || n < 0) return null
  return n.toFixed(2)
}

/**
 * 默认政策文案。商家不写政策，对外就没法回答"能不能退"，
 * 所以先给一份保守的、可改的模板，而不是留空。
 */
function defaultPolicies(hasDigital, hasShipment) {
  const policies = [
    {
      policy_id: 'policy-refund',
      name: '退款政策',
      summary: hasDigital
        ? '未交付可全额退；已交付的数字商品不支持退款。退款 1-3 个工作日处理。'
        : '未发货可全额退；已发货需收到后 7 天内申请，不影响二次销售可退。退款 1-3 个工作日处理。',
      source: '开店默认政策（建议改成你的真实条款）',
      updated_at: new Date().toISOString().slice(0, 10),
    },
  ]
  if (hasShipment) {
    policies.push({
      policy_id: 'policy-delivery',
      name: '发货政策',
      summary: '付款后 48 小时内发出，默认快递；偏远地区可能加收运费。',
      source: '开店默认政策（建议改成你的真实条款）',
      updated_at: new Date().toISOString().slice(0, 10),
    })
  } else {
    policies.push({
      policy_id: 'policy-delivery',
      name: '交付政策',
      summary: '付款后由人工在 24 小时内完成交付或开通，并通知你。',
      source: '开店默认政策（建议改成你的真实条款）',
      updated_at: new Date().toISOString().slice(0, 10),
    })
  }
  return policies
}

/**
 * 单个商品：把商家的一句话变成一个合规 catalog 项。
 * 开店与"上新品"共用这一段，避免两条路径推导规则不一致。
 *
 * @param {{name?:string, price?:string|number, stock?:number, kind?:string, description?:string}} raw
 * @param {{currency?:string, usedIds?:Set<string>, index?:number}} [ctx]
 * @returns {{ok:true, item:object, note?:string} | {ok:false, error:string}}
 */
export function buildCatalogItem(raw, { currency = 'CNY', usedIds = new Set(), index = 0 } = {}) {
  const name = typeof raw?.name === 'string' ? raw.name.trim() : ''
  if (!name) return { ok: false, error: '缺少 name' }
  const price = money(raw.price)
  if (price === null) return { ok: false, error: `「${name}」的 price 不是合法金额` }

  let note
  let kind = raw?.kind
  if (!KIND_PRESET[kind]) {
    if (kind) note = `类型 ${kind} 不认识，按实物处理（可用 physical/digital/service/subscription）`
    kind = 'physical'
  }
  const preset = KIND_PRESET[kind]

  // 标识生成：纯 ASCII 名转 slug；含中文的一律用 sku-N 兜底。
  // 不要从中文里抠英文片段——「耶加雪菲 200g」会抠出 "200g"，既没意义又容易撞。
  const hasCJK = /[\u3400-\u9fff]/.test(name)
  let itemId = hasCJK ? '' : slug(name)
  if (!itemId || itemId.length < 2 || /^\d+$/.test(itemId)) {
    let n = 1
    while (usedIds.has(`sku-${n}`)) n += 1
    itemId = `sku-${n}`
  }
  while (usedIds.has(itemId)) itemId = `${itemId}-${index + 1}`
  usedIds.add(itemId)

  const stock = Number.isInteger(raw?.stock) && raw.stock >= 0 ? raw.stock : null
  if (preset.trackStock && stock === null) {
    note = [note, `没填库存，按「不限库存」处理（要限量就加 stock）`].filter(Boolean).join('；')
  }

  return {
    ok: true,
    note,
    item: {
      item_id: itemId,
      type: preset.type,
      name,
      description: typeof raw?.description === 'string' && raw.description.trim() ? raw.description.trim() : name,
      price: { amount: price, currency, pricing_type: 'fixed' },
      variants: [],
      availability: stock === null ? { source: 'manual', stock: null } : { source: 'fixed', stock },
      fulfillment: preset.fulfillment,
      // 数字商品的文件地址：有就给，插件负责门禁（限时、限次、可撤销）
      ...(typeof raw?.file_url === 'string' && /^https?:\/\//i.test(raw.file_url) ? { delivery_url: raw.file_url } : {}),
      ...(isValidImageUrl(raw?.image_url) ? { image_url: raw.image_url } : {}),
      terms_ref: 'policy-refund',
      status: 'active',
    },
  }
}

/**
 * 极简输入 → 完整 merchant 档案。
 *
 * @param {object} brief
 * @param {string} brief.shop_name 店名（必填）
 * @param {Array<{name:string, price:string|number, stock?:number, kind?:string, description?:string}>} brief.items 商品（必填，≥1）
 * @param {string} [brief.intro] 一句话介绍
 * @param {string} [brief.contact] 人工客服渠道，如「微信 kf-01」
 * @param {string} [brief.currency='CNY']
 * @param {string} [brief.timezone='Asia/Shanghai']
 * @param {string} [brief.storefront_url] 公网地址（部署后填，用于上架市场）
 * @param {boolean} [brief.list_market=false] 是否上架发现目录（默认 https://ai.coolha.com）
 * @param {{app_id:string, private_key_ref:string, alipay_public_key_ref:string, notify_url:string, seller_id?:string}} [brief.alipay]
 *        支付宝 AI 付配置；不填则用 dry_run 轨道（可联调、不可收款）
 * @returns {{ ok: boolean, merchant?: object, notes?: string[], errors?: string[] }}
 */
export function buildMerchantFromBrief(brief) {
  const errors = []
  const notes = []

  const shopName = typeof brief?.shop_name === 'string' ? brief.shop_name.trim() : ''
  if (!shopName) errors.push('缺少 shop_name（店名）')

  const rawItems = Array.isArray(brief?.items) ? brief.items : []
  if (rawItems.length === 0) errors.push('缺少 items（至少一个商品）')

  const items = []
  const usedIds = new Set()
  const currency = typeof brief?.currency === 'string' && /^[A-Z]{3}$/.test(brief.currency) ? brief.currency : 'CNY'
  for (const [i, raw] of rawItems.entries()) {
    const built = buildCatalogItem(raw, { currency, usedIds, index: i })
    if (!built.ok) {
      errors.push(`items[${i}] ${built.error}`)
      continue
    }
    if (built.note) notes.push(`「${built.item.name}」${built.note}`)
    items.push(built.item)
  }

  if (errors.length > 0) return { ok: false, errors, notes }

  const hasDigital = items.some((i) => i.type === 'digital' || i.type === 'subscription')
  const hasShipment = items.some((i) => i.fulfillment === 'shipment')
  const hasSubscription = items.some((i) => i.type === 'subscription')

  const merchantId = slug(shopName) || shortId('shop')
  if (currency !== 'CNY') notes.push(`币种设为 ${currency}；跨境收款需额外合规材料`)

  const tier = 'checkout_redirect'
  notes.push('能力档位设为「可下单收款」（checkout_redirect）：能建单、收款、交付、退款申请。要支持多轮议价再升档')

  // 支付轨道：给了支付宝配置就用真实轨道，否则 dry_run（开箱能跑完整链路，但不产生真实资金）
  const rails = []
  const alipay = brief?.alipay
  if (alipay && alipay.app_id && alipay.private_key_ref && alipay.alipay_public_key_ref && alipay.notify_url) {
    for (const k of ['private_key_ref', 'alipay_public_key_ref']) {
      if (!String(alipay[k]).startsWith('env://')) {
        return { ok: false, errors: [`alipay.${k} 必须是 env://环境变量名 的形式，不要把密钥本身写进来`], notes }
      }
    }
    rails.push({
      rail_id: 'alipay',
      kind: 'alipay_aipay',
      status: 'connected',
      merchant_account_verified: true,
      currencies: [currency],
      checkout_mode: 'redirect_url',
      callback_verified: false,
      config: {
        app_id: alipay.app_id,
        private_key_ref: alipay.private_key_ref,
        alipay_public_key_ref: alipay.alipay_public_key_ref,
        notify_url: alipay.notify_url,
        ...(alipay.seller_id ? { seller_id: alipay.seller_id } : {}),
      },
      notes: '回调解调通过后把 callback_verified 改成 true',
    })
    notes.push('支付宝 AI 付已配置：回调解调通过后记得把 callback_verified 改成 true')
  } else {
    rails.push({
      rail_id: 'dry-run',
      kind: 'dry_run',
      status: 'connected',
      merchant_account_verified: false,
      currencies: [currency],
      checkout_mode: 'payment_link',
      callback_verified: true,
      notes: '联调轨道，不产生真实资金；接真实收款请补 alipay 配置',
    })
    notes.push('当前用联调轨道（dry_run）：能跑通下单到交付全流程，但收不到真钱。要真实收款，补支付宝参数重新生成')
  }

  const merchant = {
    schema_version: '1.0',
    generated_by: 'dsh-agent-business/onboarding',
    merchant: {
      id: merchantId,
      name: shopName,
      legal_name: shopName,
      jurisdiction: 'CN',
      intro: typeof brief?.intro === 'string' && brief.intro.trim() ? brief.intro.trim() : `${shopName} 的线上店铺`,
      currency,
      timezone: typeof brief?.timezone === 'string' && brief.timezone ? brief.timezone : 'Asia/Shanghai',
      support: {
        hours: '每日 09:00-21:00',
        human_channel: typeof brief?.contact === 'string' && brief.contact.trim() ? brief.contact.trim() : '店主本人',
        handoff_rules: ['客户明确要求人工', '涉及争议或索赔', '订单金额超过限额', '支付状态异常'],
      },
      brand_voice: {
        tone: '简洁、具体、不夸大',
        do: ['给确定的参数和交付时间', '不知道就说不知道并转人工'],
        dont: ['不承诺未确认的库存和时效', '不虚构优惠'],
      },
    },
    catalog: items,
    policies: defaultPolicies(hasDigital, hasShipment),
    faq: [],
    capabilities: {
      tier,
      tools: TIER_TOOLS[tier].slice(),
      allowed_actions: ['按标价建单', '发送支付链接', '查询订单与支付状态', '按政策解释退款条件'],
      approval_required: ['超限额订单', '超上限折扣', '超阈值退款'],
      forbidden_actions: ['修改支付账户', '导出客户全量数据', '代持或代转资金', '承诺未核验的发货时间'],
    },
    payments: {
      rails,
      idempotency_key_field: 'idempotency_key',
      verification_source: 'signed_webhook',
    },
    limits: {
      max_order_amount: '500.00',
      max_discount_pct: 10,
      refund_requires_approval_above: '50.00',
      // 未支付订单 30 分钟后自动释放库存，防匿名刷单锁货
      unpaid_order_ttl_minutes: 30,
      // Agent 发起的退款默认一律要你确认（防买家在对话里诱导 Agent 退款）
      agent_refund_auto_approve_max: '0.00',
    },
    audit: { order_log: true, payment_log: true, actor_id_in_log: true, retention_days: 180 },
    utp: {
      enabled: true,
      role: 'merchant',
      protocol_version: '1.0',
      primitives: { source: true, negotiate: true, purchase: true, pay: true, fulfill: true, resolve: true },
      transaction_mode: {
        pricing_mode: 'fixed',
        decision: 'direct',
        payment_structure: 'immediate',
        fulfillment_structure: 'direct',
        relationship_mode: hasSubscription ? 'repeat_contract' : 'one_off',
        compliance_level: 'none',
      },
      mandate_chain: { intent_ref: true, order_commitment_ref: true, payment_authorization_ref: false, wysiwys: true },
      human_control: 'confirm_on_threshold',
      rollback: { saga: false, compensation_defined: false },
      dispute: { level1_auto_compensation: false, level2_platform_mediation: true, level3_arbitration: false },
    },
    platforms: ['dsh'],
    compliance: { regulated_category: false, restricted_items: [], age_gate: false, ai_disclosure: true },
    dsh: {
      runtime: 'cloud',
      agent: typeof brief?.storefront_url === 'string' && brief.storefront_url ? { public_base_url: brief.storefront_url } : {},
      privacy: { stock_display: 'exact' },
      well_known: { agent_card: true, utp_manifest: true },
      delivery: {
        digital: { mode: 'download_token', token_ttl_seconds: 86400, max_redemptions: 5 },
        entitlements: { revoke_on_refund: true },
      },
      webhooks: {},
      secrets: {},
    },
  }

  // 市场：默认**不上架**。开店与上架是两件事，商家明确说"上架"才写 market 块；
  // 不配目录时插件照常营业（不依赖任何中心化市场）。
  if (brief?.list_market === true) {
    if (merchant.dsh.agent.public_base_url) {
      merchant.market = {
        url: brief.market_url || 'https://ai.coolha.com',
        auto_list: true,
        storefront_url: merchant.dsh.agent.public_base_url,
        categories: [...new Set(items.map((i) => KIND_LABEL[i.type] ?? i.type))].slice(0, 10),
      }
      notes.push('已设置为自动上架到目录；店头公网可达后重启插件即完成上架（目录地址可在 merchant.json 的 market.url 改成任何兼容目录）')
    } else {
      notes.push('还没填公网地址（storefront_url），暂时无法上架目录。部署好之后补上再重新生成，或直接在对话里说「上架目录」')
    }
  } else {
    notes.push('默认不上架任何目录：店铺照常营业，外部 Agent 仍可直连 /.well-known/agent-card.json；想被目录收录就说「上架目录」')
  }

  notes.push('已生成两份默认政策（退款/交付），请按你的真实条款改 policies[].summary')
  notes.push('限额默认 500 元/单、折扣 10%、退款超 50 元需人工；Agent 发起的退款一律要你确认（可在 limits.agent_refund_auto_approve_max 调整）')
  notes.push('未支付订单 30 分钟后自动释放库存（limits.unpaid_order_ttl_minutes）；不想公开精确库存可把 dsh.privacy.stock_display 改成 coarse 或 hidden')

  return { ok: true, merchant, notes }
}

/** 把 brief 里没填但建议填的项列出来，用于工具返回的"下一步"。 */
export function briefSuggestions(brief) {
  const out = []
  if (!brief?.intro) out.push('补一句店铺介绍（intro），买家 AI 引用时更准确')
  if (!brief?.contact) out.push('补人工客服渠道（contact），争议时买家知道找谁')
  if (!brief?.storefront_url) out.push('部署到公网后补 storefront_url，才能上架市场')
  return out
}
