/**
 * 工具目录（单一元数据表）：供 GB/Z 185.7 工具清单导出（dist/tools.json）使用。
 *
 * 为什么不直接从 lib/tools.js 反射：tools.js 依赖 dsh 宿主包（@deepseek-ai/dsh-tools），
 * 离线脚本/测试无法加载。这里维护一份与 tools.js 同构的参数 schema 与权限元数据，
 * 由 tests/gbz185.test.mjs 校验工具名与 tools.js 源码一致，防止漏登记。
 *
 * 字段口径（对应 GB/Z 185.7 工具描述：名称、功能、输入、权限边界）：
 * - read_only：不产生状态变更
 * - idempotent：带幂等键或天然幂等，重复调用结果一致
 * - approval_required：经过人工审批闸门（lib/tools.js withApproval）
 * - parameters：JSON Schema（dsh 的 json 类型以 x-dsh-type 标注）
 *
 * @module dsh-agent-business/lib/tool-catalog
 */

const s = (description, extra = {}) => ({ type: 'string', description, ...extra })
const n = (description, extra = {}) => ({ type: 'number', description, ...extra })
const i = (description, extra = {}) => ({ type: 'integer', description, ...extra })
const b = (description, extra = {}) => ({ type: 'boolean', description, ...extra })
const j = (description, extra = {}) => ({ description, 'x-dsh-type': 'json', ...extra })
const e = (values, description, extra = {}) => ({ type: 'string', enum: values, description, ...extra })

/** { key: schemaWithRequiredFlag } → JSON Schema object */
function params(spec = {}) {
  const properties = {}
  const required = []
  for (const [k, v] of Object.entries(spec)) {
    const { required: isRequired, ...rest } = v
    properties[k] = rest
    if (isRequired) required.push(k)
  }
  return { type: 'object', properties, required }
}

/** 不受档位白名单限制、营业模式下始终注册的工具（与 lib/tools.js 保持一致）。 */
export const ALWAYS_REGISTERED_TOOLS = [
  'get_agent_card',
  'get_utp_manifest',
  'get_agent_description',
  'get_agent_identity',
  'merchant_audit',
  'merchant_market_list',
  'merchant_market_verify',
  'merchant_market_unlist',
  'merchant_market_sync',
  'merchant_market_status',
  'merchant_add_item',
  'merchant_update_item',
]

/** 营业模式工具目录（40 个）。 */
export const TOOL_CATALOG = [
  // ---- 目录与报价（source / negotiate）----
  {
    name: 'search_catalog',
    category: 'source',
    read_only: true,
    idempotent: true,
    approval_required: false,
    description: '按关键词搜索在售商品目录，返回商品摘要（不报价）。',
    parameters: params({ query: s('搜索关键词（商品名/描述），留空返回全部') }),
  },
  {
    name: 'get_product',
    category: 'source',
    read_only: true,
    idempotent: true,
    approval_required: false,
    description: '查看单个商品详情（价格、规格、交付方式、适用政策）。',
    parameters: params({ item_id: s('商品 ID', { required: true }) }),
  },
  {
    name: 'check_inventory',
    category: 'source',
    read_only: true,
    idempotent: true,
    approval_required: false,
    description: '查询商品库存与可售状态（stock / committed / available）。',
    parameters: params({ item_id: s('商品 ID', { required: true }) }),
  },
  {
    name: 'check_availability',
    category: 'source',
    read_only: true,
    idempotent: true,
    approval_required: false,
    description: '确认商品是否可售、库存情况与购买前需确认的政策。',
    parameters: params({
      item_id: s('商品 ID', { required: true }),
      quantity: i('意向数量，默认 1'),
    }),
  },
  {
    name: 'calculate_quote',
    category: 'negotiate',
    read_only: true,
    idempotent: true,
    approval_required: false,
    description: '计算报价：按商品单价、数量、折扣生成含限额校验的报价单。',
    parameters: params({
      item_id: s('商品 ID', { required: true }),
      quantity: i('数量，默认 1'),
      variant_id: s('规格 ID（可选）'),
      discount_pct: n('折扣百分比（0-100）'),
      discount_amount: s('折扣金额（两位小数）'),
    }),
  },
  {
    name: 'request_quote',
    category: 'negotiate',
    read_only: false,
    idempotent: true,
    approval_required: false,
    description: '发起询盘（UTP negotiate.inquiry）：登记数量、目标价与诉求，得到报价单 ID。',
    parameters: params({
      client_quote_id: s('买家侧询盘幂等键', { required: true }),
      item_id: s('商品 ID', { required: true }),
      quantity: i('数量，默认 1'),
      target_price: s('买家目标单价（可选）'),
      note: s('诉求说明（可选）'),
    }),
  },
  {
    name: 'counter_offer_quote',
    category: 'negotiate',
    read_only: false,
    idempotent: false,
    approval_required: false,
    description: '还价（UTP negotiate.counter-offer）：在报价单上记录一轮买卖任一方报价。',
    parameters: params({
      quote_id: s('报价单 ID', { required: true }),
      price: s('本轮单价（两位小数）', { required: true }),
      side: e(['buyer', 'seller'], '还价方，默认 buyer'),
      note: s('说明（可选）'),
    }),
  },
  {
    name: 'bind_quote',
    category: 'negotiate',
    read_only: false,
    idempotent: false,
    approval_required: false,
    description: '锁定条款（UTP negotiate.binding）：把当前价格与数量固化为带有效期的 Binding Terms。',
    parameters: params({
      quote_id: s('报价单 ID', { required: true }),
      expires_in_seconds: i('条款有效期（秒），默认 900'),
    }),
  },
  // ---- 订单（purchase）----
  {
    name: 'create_order',
    category: 'purchase',
    read_only: false,
    idempotent: true,
    approval_required: false,
    description: '创建订单（幂等：client_order_id 相同返回原订单）。金额、折扣受商家限额约束；支持发票信息与合同引用。',
    parameters: params({
      client_order_id: s('买家侧订单幂等键', { required: true }),
      item_id: s('商品 ID', { required: true }),
      quantity: i('数量，默认 1'),
      variant_id: s('规格 ID（可选）'),
      quote_ref: s('报价单 ID（可选）'),
      discount_pct: n('折扣百分比（可选）'),
      discount_amount: s('折扣金额（可选）'),
      buyer: j('买家信息对象：{ user_id, agent_id, agentbus_id?, national_agent_id?, name, contact }'),
      channel: e(['agent', 'human'], '下单渠道'),
      meta: j('商家自定义元数据（可选）'),
      defer_complete: b('只建草案不确认交易边界（默认 false）'),
      invoice: j('发票信息请求（可选）：{ title, tax_no?, email?, type? }'),
      contract_ref: s('合同编号/引用（达到合同门槛时必填）'),
    }),
  },
  {
    name: 'complete_order',
    category: 'purchase',
    read_only: false,
    idempotent: true,
    approval_required: false,
    description: '确认交易边界（UTP purchase.complete）：给草案生成 transaction_id。',
    parameters: params({ order_id: s('订单 ID', { required: true }) }),
  },
  {
    name: 'get_order',
    category: 'purchase',
    read_only: true,
    idempotent: true,
    approval_required: false,
    description: '查询订单详情：金额、状态、支付与交付摘要。',
    parameters: params({ order_id: s('订单 ID（ord_ 前缀）', { required: true }) }),
  },
  {
    name: 'cancel_order',
    category: 'purchase',
    read_only: false,
    idempotent: false,
    approval_required: false,
    description: '取消未支付订单。已支付订单须走退款流程。',
    parameters: params({
      order_id: s('订单 ID', { required: true }),
      reason: s('取消原因（留痕）'),
    }),
  },
  // ---- 支付（pay）----
  {
    name: 'create_checkout',
    category: 'pay',
    read_only: false,
    idempotent: true,
    approval_required: false,
    description: '为订单创建收银台（同一订单复用未支付的收银台）。携带 mandate_chain 时先校验授权边界。',
    parameters: params({
      order_id: s('订单 ID', { required: true }),
      rail_id: s('支付轨道 ID（可选）'),
      mode: e(['payment_link', 'redirect_url', 'qr_code'], '收银台模式（可选）'),
      mandate_chain: j('UTP Mandate Chain（可选）'),
    }),
  },
  {
    name: 'get_payment_status',
    category: 'pay',
    read_only: true,
    idempotent: true,
    approval_required: false,
    description: '查询订单支付状态：收银台状态、已核验事件流水。',
    parameters: params({ order_id: s('订单 ID', { required: true }) }),
  },
  {
    name: 'verify_payment_event',
    category: 'pay',
    read_only: false,
    idempotent: true,
    approval_required: false,
    description: '核验支付事件并入账（幂等：event_id 去重）。事件必须携带 HMAC 签名且金额币种与订单一致。',
    parameters: params({
      payload: j('支付事件：{ event_id, checkout_id, amount, currency, status, occurred_at }', { required: true }),
      headers: j('签名头：{ "x-dsh-signature": "sha256=<hex>" }', { required: true }),
    }),
  },
  {
    name: 'confirm_bank_transfer',
    category: 'pay',
    read_only: false,
    idempotent: true,
    approval_required: false,
    description: '确认已收到对公转账并入账（B2B）：凭银行流水号生成内部签名支付事件走支付核验。',
    parameters: params({
      order_id: s('订单 ID', { required: true }),
      bank_ref: s('银行流水号/回单号（幂等键）', { required: true }),
      amount: s('实际到账金额（可选）'),
      paid_at: s('到账时间 ISO 字符串（可选）'),
    }),
  },
  // ---- 交付（fulfill）----
  {
    name: 'get_fulfillment_status',
    category: 'fulfill',
    read_only: true,
    idempotent: true,
    approval_required: false,
    description: '查询订单交付状态：交付记录、下载次数、物流信息与通知流水。',
    parameters: params({ order_id: s('订单 ID', { required: true }) }),
  },
  {
    name: 'deliver_digital_good',
    category: 'fulfill',
    read_only: false,
    idempotent: false,
    approval_required: false,
    description: '为已支付订单签发数字下载令牌（限时、限次）。',
    parameters: params({ order_id: s('订单 ID', { required: true }) }),
  },
  {
    name: 'redeem_download_token',
    category: 'fulfill',
    read_only: false,
    idempotent: false,
    approval_required: false,
    description: '核销下载令牌并计数（由商家下载端点桥接器在买家取货时调用）。',
    parameters: params({ token: s('下载令牌', { required: true }) }),
  },
  {
    name: 'track_shipment',
    category: 'fulfill',
    read_only: false,
    idempotent: false,
    approval_required: false,
    description: '登记/更新物流信息（实物商品发货）：追加物流时间线节点（状态/位置/时间/备注），返回 tracking_url。',
    parameters: params({
      order_id: s('订单 ID', { required: true }),
      carrier: s('承运商（可选）'),
      tracking_no: s('运单号（可选）'),
      status: e(['picked_up', 'in_transit', 'out_for_delivery', 'delivered', 'exception'], '本节点物流状态，默认 in_transit'),
      location: s('节点所在地（可选）'),
      note: s('节点说明（可选）'),
      event_at: s('节点时间 ISO 字符串（可选）'),
      events: j('批量时间线节点（可选）：[{ status?, at?, location?, note? }]'),
    }),
  },
  {
    name: 'notify_fulfillment',
    category: 'fulfill',
    read_only: false,
    idempotent: false,
    approval_required: false,
    description: '记录履约通知（留痕并返回桥接器载荷）。',
    parameters: params({
      order_id: s('订单 ID', { required: true }),
      channel: e(['a2a', 'im', 'email'], '通知渠道，默认 a2a'),
      message: s('通知内容（可选）'),
    }),
  },
  {
    name: 'confirm_receipt',
    category: 'fulfill',
    read_only: false,
    idempotent: false,
    approval_required: false,
    description: '确认买家已收货：订单完结、交付记录确认，可记录签收回执（POD）。',
    parameters: params({
      order_id: s('订单 ID', { required: true }),
      signature_ref: s('签收回执引用（可选）'),
      received_by: s('签收人标识/称谓（可选）'),
      received_at: s('签收时间 ISO 字符串（可选）'),
      note: s('备注（可选）'),
    }),
  },
  {
    name: 'reject_receipt',
    category: 'fulfill',
    read_only: false,
    idempotent: false,
    approval_required: false,
    description: '买家拒收（UTP fulfill.reject）：登记拒收与证据，可转争议。',
    parameters: params({
      order_id: s('订单 ID', { required: true }),
      reason: s('拒收原因', { required: true }),
      evidence_ref: s('证据引用（可选）'),
    }),
  },
  // ---- 售后与争议（resolve）----
  {
    name: 'raise_dispute',
    category: 'resolve',
    read_only: false,
    idempotent: false,
    approval_required: false,
    description: '发起争议（UTP resolve.raise）：订单进入 DISPUTED，记录索赔金额与证据。',
    parameters: params({
      order_id: s('订单 ID', { required: true }),
      reason: s('争议原因', { required: true }),
      claim_amount: s('索赔金额（可选）'),
      evidence_refs: j('证据引用数组（可选）'),
    }),
  },
  {
    name: 'mediate_dispute',
    category: 'resolve',
    read_only: false,
    idempotent: false,
    approval_required: false,
    description: '平台调解（UTP resolve.mediate）：记录调解结果与补偿金额，订单恢复争议前状态。',
    parameters: params({
      dispute_id: s('争议 ID', { required: true }),
      resolution: s('调解结论', { required: true }),
      compensation_amount: s('补偿金额（可选）'),
    }),
  },
  {
    name: 'arbitrate_dispute',
    category: 'resolve',
    read_only: false,
    idempotent: false,
    approval_required: false,
    description: '仲裁（UTP resolve.arbitrate）：按裁决收敛交易。',
    parameters: params({
      dispute_id: s('争议 ID', { required: true }),
      ruling: e(['buyer', 'seller'], '裁决结果'),
      note: s('裁决说明（可选）'),
    }),
  },
  {
    name: 'create_support_ticket',
    category: 'resolve',
    read_only: false,
    idempotent: false,
    approval_required: false,
    description: '创建售后工单并返回人工渠道信息。',
    parameters: params({
      subject: s('工单主题', { required: true }),
      body: s('问题描述（可选）'),
      order_id: s('关联订单 ID（可选）'),
      contact: s('买家联系方式（可选）'),
    }),
  },
  {
    name: 'request_refund',
    category: 'resolve',
    read_only: false,
    idempotent: true,
    approval_required: true,
    description: '发起退款申请（幂等：client_refund_id）。超额退款需人工审批。',
    parameters: params({
      order_id: s('订单 ID', { required: true }),
      client_refund_id: s('买家侧退款幂等键', { required: true }),
      amount: s('退款金额（可选，默认订单全额）'),
      reason: s('退款原因（可选）'),
    }),
  },
  {
    name: 'issue_refund',
    category: 'resolve',
    read_only: false,
    idempotent: false,
    approval_required: true,
    description: '退款出账（仅记账，真实资金退回由支付桥接器完成）。默认必须人工审批；开启 dsh.autonomy.auto_refund_max 时 Agent 发起的小额退款可自动放行。',
    parameters: params({
      refund_id: s('退款单 ID（rf_ 前缀）', { required: true }),
      actor: s('审批人标识（留痕）'),
    }),
  },
  {
    name: 'handoff_to_human',
    category: 'resolve',
    read_only: true,
    idempotent: true,
    approval_required: false,
    description: '转人工：返回商家人工客服渠道、交接凭据与 SLA。',
    parameters: params({
      reason: s('转人工原因（可选）'),
      order_id: s('关联订单 ID（可选）'),
    }),
  },
  // ---- 对外发现面（discovery）----
  {
    name: 'get_agent_card',
    category: 'discovery',
    read_only: true,
    idempotent: true,
    approval_required: false,
    description: '生成并返回 A2A Agent Card（对外发布到 /.well-known/agent-card.json）。',
    parameters: params({}),
  },
  {
    name: 'get_utp_manifest',
    category: 'discovery',
    read_only: true,
    idempotent: true,
    approval_required: false,
    description: '生成并返回 UTP Profile 与运行时工具映射（对外发布到 /.well-known/utp）。',
    parameters: params({}),
  },
  {
    name: 'get_agent_description',
    category: 'discovery',
    read_only: true,
    idempotent: true,
    approval_required: false,
    description: '生成并返回智能体描述（GB/Z 185.4 投影：功能、权限、服务范围、端点与修订记录）。',
    parameters: params({}),
  },
  // ---- 信任层（trust）----
  {
    name: 'get_agent_identity',
    category: 'trust',
    read_only: true,
    idempotent: true,
    approval_required: false,
    description: '返回商家 Agent 的身份信息（含国标身份码与核验状态，不含密钥与隐私）。',
    parameters: params({}),
  },
  {
    name: 'merchant_audit',
    category: 'trust',
    read_only: true,
    idempotent: true,
    approval_required: false,
    description: '只读审计：档案校验、账本统计、限额与合规配置、数据文件清单。',
    parameters: params({}),
  },
  // ---- 市场（market，可选）----
  {
    name: 'merchant_market_list',
    category: 'market',
    read_only: false,
    idempotent: true,
    approval_required: false,
    description: '把店铺提交到发现目录（可选功能；目录只收录索引与快照，多数目录还需控制权验证）。',
    parameters: params({
      storefront_url: s('店头公网地址'),
      market_url: s('市场地址'),
      categories: j('品类标签数组'),
      contact: s('对外联系邮箱（可选）'),
    }),
  },
  {
    name: 'merchant_market_verify',
    category: 'market',
    read_only: false,
    idempotent: true,
    approval_required: false,
    description: '完成目录的控制权验证（DNS TXT + 站点验证文件部署后调用），通过即公开上架。',
    parameters: params({
      market_url: s('目录地址'),
      merchant_id: s('商家编号（可选）'),
      token: s('验证令牌（可选）'),
    }),
  },
  {
    name: 'merchant_market_unlist',
    category: 'market',
    read_only: false,
    idempotent: true,
    approval_required: false,
    description: '把店铺从发现目录下架（只移除索引，店头与账本不受影响）。',
    parameters: params({ market_url: s('市场地址') }),
  },
  {
    name: 'merchant_market_sync',
    category: 'market',
    read_only: false,
    idempotent: true,
    approval_required: false,
    description: '立即把最新商品同步到已上架的市场。',
    parameters: params({ market_url: s('市场地址') }),
  },
  {
    name: 'merchant_market_status',
    category: 'market',
    read_only: true,
    idempotent: true,
    approval_required: false,
    description: '查询本店在市场中的上架状态（不访问网络）。',
    parameters: params({}),
  },
  // ---- 商品管理（catalog_admin）----
  {
    name: 'merchant_add_item',
    category: 'catalog_admin',
    read_only: false,
    idempotent: false,
    approval_required: false,
    description: '上新品：把商品加进目录并立即生效，不用改文件或重启。',
    parameters: params({
      name: s('商品名', { required: true }),
      price: s('价格（元）', { required: true }),
      stock: i('库存数量；不填表示不限量'),
      kind: e(['physical', 'digital', 'service', 'subscription'], '类型，默认 physical'),
      description: s('商品描述（可选）'),
      image_url: s('商品主图 URL（http/https，可选）'),
    }),
  },
  {
    name: 'merchant_update_item',
    category: 'catalog_admin',
    read_only: false,
    idempotent: true,
    approval_required: false,
    description: '修改已有商品的价格、库存（null=不限量）、上下架状态、数字文件地址、主图或描述，立即热生效。',
    parameters: params({
      item_id: s('商品 ID', { required: true }),
      name: s('新商品名（可选）'),
      price: s('新价格（元，可选）'),
      stock: j('新库存（非负整数，或 null 设为不限量）'),
      status: e(['active', 'inactive'], 'active=在售，inactive=已下架'),
      delivery_url: s('数字商品文件地址（http/https，空串清除）'),
      image_url: s('商品主图 URL（http/https，空串清除）'),
      description: s('商品描述（空串清除）'),
    }),
  },
]

/** 引导模式（尚无 merchant.json）的建档工具。 */
export const BOOTSTRAP_TOOL_CATALOG = [
  {
    name: 'merchant_create',
    category: 'bootstrap',
    read_only: false,
    idempotent: false,
    approval_required: false,
    description: '开店：给出店名与商品清单，自动推导完整 merchant.json（先预览，save=true 写入）。',
    parameters: params({
      shop_name: s('店名', { required: true }),
      items: j('商品清单数组，每项 { name, price, stock?, kind?, description? }', { required: true }),
      intro: s('一句话店铺介绍（可选）'),
      contact: s('人工客服渠道（可选）'),
      currency: s('币种，默认 CNY'),
      timezone: s('时区，默认 Asia/Shanghai'),
      storefront_url: s('店铺公网地址（可选）'),
      list_market: b('是否上架市场，默认 false（开店与上架是两件事，不上架也照常营业）'),
      alipay: j('支付宝 AI 付配置（可选）'),
      save: b('是否写入磁盘，默认 false 只预览'),
    }),
  },
  {
    name: 'bootstrap_merchant',
    category: 'bootstrap',
    read_only: false,
    idempotent: false,
    approval_required: false,
    description: '（高级）直接提交完整 merchant.json 对象建档。',
    parameters: params({
      merchant: j('完整 merchant.json 对象', { required: true }),
      save: b('是否写入磁盘；false 只校验演练'),
    }),
  },
]

/** 按工具名查目录项。 */
export function toolMetaOf(name) {
  return TOOL_CATALOG.find((t) => t.name === name) ?? BOOTSTRAP_TOOL_CATALOG.find((t) => t.name === name) ?? null
}
