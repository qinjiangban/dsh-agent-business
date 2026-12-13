/**
 * 支付宝 AI 付（智能体支付）轨道适配器 —— 商家侧。
 *
 * 官方流程（aipay.alipay.com/docs/agent-pay）：
 *   1. 商家服务端调 `alipay.trade.order.prepay` 预下单，拿 prepay_id；
 *   2. 智能体平台调 `alipay.trade.agent.pay` 加签，拿 orderStr 唤起支付宝客户端；
 *   3. 支付结果异步通知到 notify_url。
 *
 * 本模块负责第 1、3 步（商家侧）：预下单参数构造、RSA2 签名、请求、查单、异步通知验签与事件归一化。
 * 第 2 步的 agent.pay 加签属于智能体平台职责，不在本模块内——插件不越界。
 *
 * 约束：
 * - 仅标准库（node:crypto + fetch），不引入支付宝 SDK；
 * - 密钥只从 `env://` 解析，绝不写入 merchant.json；
 * - 官方明确「不支持沙箱」，联调需真实签约环境；未联调的部分在文档中标注。
 *
 * @module dsh-agent-business/lib/alipay
 */

import { createSign, createVerify } from 'node:crypto'

/** 生产网关；官方暂未提供沙箱。 */
export const ALIPAY_GATEWAY = 'https://openapi.alipay.com/gateway.do'

/** 解析 env://VAR 引用；未设置时抛错（不静默降级）。 */
export function resolveSecretRef(ref) {
  if (typeof ref !== 'string' || ref.length === 0) throw new Error('缺少密钥引用')
  if (!ref.startsWith('env://')) throw new Error(`不支持的密钥引用格式：${ref.split(':')[0]}://（只允许 env://）`)
  const name = ref.slice('env://'.length)
  const value = process.env[name]
  if (!value) throw new Error(`环境变量 ${name} 未设置`)
  return value.replace(/\\n/g, '\n')
}

/** 参数规范化：剔除空值与 sign/sign_type，按 key 字典序拼接。 */
export function canonicalize(params) {
  return Object.keys(params)
    .filter((k) => k !== 'sign' && k !== 'sign_type' && params[k] !== undefined && params[k] !== null && params[k] !== '')
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&')
}

/** RSA2 签名，返回 base64。 */
export function signParams(params, privateKeyPem) {
  const content = canonicalize(params)
  const signer = createSign('RSA-SHA256')
  signer.update(content, 'utf8')
  return signer.sign(privateKeyPem, 'base64')
}

/** 异步通知验签（RSA2）。form 为支付宝 POST 回来的键值对。 */
export function verifyNotify(form, publicKeyPem) {
  if (!form || typeof form !== 'object') return { ok: false, reason: 'empty-notify' }
  const sign = form.sign
  if (!sign) return { ok: false, reason: 'missing-sign' }
  if (form.sign_type && form.sign_type !== 'RSA2') return { ok: false, reason: 'unsupported-sign-type' }
  const content = canonicalize(form)
  try {
    const verifier = createVerify('RSA-SHA256')
    verifier.update(content, 'utf8')
    const ok = verifier.verify(publicKeyPem, sign, 'base64')
    return ok ? { ok: true } : { ok: false, reason: 'signature-mismatch' }
  } catch (err) {
    return { ok: false, reason: `verify-error: ${err.message}` }
  }
}

/** 从 rail.config 读配置；缺项明确报错。 */
export function configOf(rail) {
  const c = rail?.config ?? {}
  return {
    app_id: c.app_id ?? null,
    private_key_ref: c.private_key_ref ?? null,
    alipay_public_key_ref: c.alipay_public_key_ref ?? null,
    gateway: c.gateway ?? ALIPAY_GATEWAY,
    notify_url: c.notify_url ?? null,
    seller_id: c.seller_id ?? null,
  }
}

/**
 * 把内部订单映射成支付宝 goods_detail。
 *
 * 账本一单一商品（order.item_id + quantity），订单对象不存商品名快照，
 * 所以名称从 merchant.catalog 回查；查不到就退回 item_id，绝不传空数组
 * （goods_detail 传空等于告诉支付宝"这单没有商品明细"）。
 * 字段长度按官方限制截断：goods_name ≤ 256、body ≤ 128。
 */
export function goodsDetailOf(order, merchant) {
  const item = (merchant?.catalog ?? []).find((i) => i.item_id === order?.item_id)
  const name = item?.name ?? order?.item_id ?? '商品'
  const body = item?.description ?? name
  return [
    {
      goods_id: order?.item_id ?? 'unknown',
      goods_name: String(name).slice(0, 256),
      quantity: String(order?.quantity ?? 1),
      body: String(body).slice(0, 128),
      price: String(order?.unit_price ?? ''),
      goods_category: item?.type ?? 'other',
    },
  ]
}

/**
 * 构造 alipay.trade.order.prepay 的完整请求参数（已签名）。
 * @param {{ rail: object, merchant: object, order: object, checkout: object, now?: Date }} input
 */
export function buildPrepayRequest({ rail, merchant, order, checkout, now = new Date() }) {
  const cfg = configOf(rail)
  if (!cfg.app_id) throw new Error('rail.config.app_id 未配置')
  if (!cfg.private_key_ref) throw new Error('rail.config.private_key_ref 未配置（env://VAR）')
  if (!cfg.notify_url) throw new Error('rail.config.notify_url 未配置（支付宝异步通知地址）')

  const privateKey = resolveSecretRef(cfg.private_key_ref)
  const bizContent = {
    out_trade_no: checkout.checkout_id,
    total_amount: String(checkout.amount),
    subject: `${merchant.merchant?.name ?? '商家'} 订单 ${order.order_id}`,
    product_code: 'QUICK_MSECURITY_PAY',
    payment_type: 'agent_pay',
    goods_detail: goodsDetailOf(order, merchant),
    time_expire: checkout.expires_at,
  }
  if (cfg.seller_id) bizContent.seller_id = cfg.seller_id

  const params = {
    app_id: cfg.app_id,
    method: 'alipay.trade.order.prepay',
    format: 'JSON',
    charset: 'utf-8',
    sign_type: 'RSA2',
    timestamp: formatTimestamp(now),
    version: '1.0',
    notify_url: cfg.notify_url,
    biz_content: JSON.stringify(bizContent),
  }
  params.sign = signParams(params, privateKey)
  return { params, gateway: cfg.gateway, biz: bizContent }
}

/** 调预下单接口，返回 prepay_id。网络/签名失败抛错，不伪成功。 */
export async function requestPrepay({ rail, merchant, order, checkout, fetchImpl = fetch }) {
  const { params, gateway } = buildPrepayRequest({ rail, merchant, order, checkout })
  const body = new URLSearchParams(params).toString()
  const res = await fetchImpl(`${gateway}?charset=utf-8`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded;charset=utf-8' },
    body,
  })
  const text = await res.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error(`支付宝返回非 JSON（HTTP ${res.status}）：${text.slice(0, 200)}`)
  }
  const r = json.alipay_trade_order_prepay_response ?? json.error_response
  if (!r) throw new Error('响应缺少 alipay_trade_order_prepay_response')
  if (r.code && r.code !== '10000') {
    throw new Error(`预下单失败：${r.code} ${r.sub_msg ?? r.msg ?? ''}`.trim())
  }
  if (!r.prepay_id) throw new Error('预下单响应缺少 prepay_id')
  return { ok: true, prepay_id: r.prepay_id, raw: r }
}

/** 主动查单（服务端核验的兜底，不替代异步通知）。 */
export async function queryTrade({ rail, checkoutId, fetchImpl = fetch }) {
  const cfg = configOf(rail)
  if (!cfg.app_id || !cfg.private_key_ref) throw new Error('rail.config 缺少 app_id / private_key_ref')
  const privateKey = resolveSecretRef(cfg.private_key_ref)
  const params = {
    app_id: cfg.app_id,
    method: 'alipay.trade.query',
    format: 'JSON',
    charset: 'utf-8',
    sign_type: 'RSA2',
    timestamp: formatTimestamp(new Date()),
    version: '1.0',
    biz_content: JSON.stringify({ out_trade_no: checkoutId }),
  }
  params.sign = signParams(params, privateKey)
  const res = await fetchImpl(`${cfg.gateway}?charset=utf-8`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded;charset=utf-8' },
    body: new URLSearchParams(params).toString(),
  })
  const json = JSON.parse(await res.text())
  const r = json.alipay_trade_query_response ?? json.error_response
  if (!r) throw new Error('响应缺少 alipay_trade_query_response')
  return { ok: r.code === '10000', code: r.code, trade_status: r.trade_status ?? null, raw: r }
}

/** 支付宝异步通知 → 内部支付事件形状（verify_payment_event 的 payload）。 */
export function notifyToEvent(form) {
  const status = form.trade_status
  const mapped = status === 'TRADE_SUCCESS' || status === 'TRADE_FINISHED' ? 'paid' : status === 'TRADE_CLOSED' ? 'refunded' : null
  if (!mapped) return { ok: false, reason: `未映射的 trade_status：${status}` }
  const amount = form.total_amount ?? form.receipt_amount
  if (!amount) return { ok: false, reason: '通知缺少 total_amount' }
  return {
    ok: true,
    event: {
      event_id: form.notify_id,
      checkout_id: form.out_trade_no,
      amount,
      currency: 'CNY',
      status: mapped,
      occurred_at: form.gmt_payment ?? form.gmt_create ?? null,
    },
    channel: { trade_no: form.trade_no ?? null, buyer_id: form.buyer_id ?? null },
  }
}

/** 支付宝要求 yyyy-MM-dd HH:mm:ss。 */
export function formatTimestamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}
