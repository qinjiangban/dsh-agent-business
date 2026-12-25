/**
 * 支付轨道（rails）：轨道元数据、收银台载荷构造、回调事件验签与归一化。
 *
 * v0.1 内置一条可完整跑通的 dry_run 轨道（测试/联调用），四家真实轨道
 * （支付宝 AI 付 / 微信支付 AI 支付 / 银联 APOP / 京东 A2P2）在本文件
 * 保留 kind 级元数据与验签接口；具体 SDK 调用由商家自建桥接器
 * （bridge）完成，桥接器把已验签事件转成内部事件形状后调用
 * verify_payment_event 工具。参见 docs/references/03-payments-runtime.md。
 * @module dsh-agent-business/lib/payments
 */

import { createHmac, timingSafeEqual } from 'node:crypto'
import { buildPrepayRequest, buildPagePayUrl, configOf as alipayConfigOf } from './alipay.js'
import { buildNativePayRequest, configOf as wechatConfigOf } from './wechatpay.js'
import { REST_API_PATH, ALIPAY_RETURN_PATH } from './constants.js'

/** 支持的全部轨道 kind。当前全部为境内轨道：不做境外卡组织与境外稳定币。 */
export const RAIL_KINDS = ['alipay_aipay', 'wechat_aipay', 'unionpay_apop', 'jd_a2p2', 'ecny', 'dry_run']

/** 各 kind 的默认收银台模式。 */
export const RAIL_DEFAULTS = {
  alipay_aipay: { checkout_mode: 'redirect_url', doc: 'https://aipay.alipay.com/' },
  wechat_aipay: { checkout_mode: 'payment_link', doc: 'https://pay.weixin.qq.com/doc/v3/merchant/4035576711' },
  unionpay_apop: { checkout_mode: 'qr_code', doc: 'https://open.unionpay.com/tjweb/topic/detail/34' },
  jd_a2p2: { checkout_mode: 'redirect_url', doc: 'https://a2p2.example.org/' },
  ecny: { checkout_mode: 'qr_code', doc: '数字人民币（e-CNY）：无公开商户 API，须经运营机构（银行）或持牌聚合服务商接入' },
  bank_transfer: { checkout_mode: 'bank_instructions', doc: '对公转账/账期：线下银行转账，由商家用 confirm_bank_transfer 凭流水号确认入账' },
  dry_run: { checkout_mode: 'payment_link', doc: '内部测试轨道：不产生真实资金' },
}

/**
 * 构造收银台载荷。真实轨道在 v0.1 返回桥接器占位载荷：
 * 商家桥接器应把 payload 里的 bridge 字段替换为真实支付链接/二维码。
 */
export function buildCheckoutPayload(rail, checkout, merchant, order) {
  const mode = checkout.mode ?? rail.checkout_mode ?? RAIL_DEFAULTS[rail.kind]?.checkout_mode ?? 'payment_link'
  const base = {
    rail_id: rail.rail_id,
    kind: rail.kind,
    mode,
    checkout_id: checkout.checkout_id,
    order_id: checkout.order_id,
    amount: checkout.amount,
    currency: checkout.currency,
    created_at: checkout.created_at,
  }
  if (rail.kind === 'dry_run') {
    // 测试轨道：链接指向本插件文档里的模拟收银页，永远返回"已支付"提示。
    return {
      ...base,
      kind_payload: {
        payment_link: `https://pay.example.invalid/dry-run/${checkout.checkout_id}`,
        note: 'dry_run 轨道仅供联调。支付事件请用签名后的 verify_payment_event 工具注入。',
      },
    }
  }
  if (rail.kind === 'bank_transfer') {
    // B2B 对公转账/账期：只给收款账户与转账备注要求，入账由商家凭银行流水号确认
    const bt = merchant?.b2b?.bank_transfer ?? {}
    if (!bt.enabled || !bt.account_name || !bt.bank_name || !bt.account_no) {
      return {
        ...base,
        kind_payload: {
          blocked: '对公转账未配置：请在 merchant.json 的 b2b.bank_transfer 填写 account_name / bank_name / account_no 并启用 enabled',
          next_step: '配置完成后重新 create_checkout；到账后用 confirm_bank_transfer 凭银行流水号入账。',
        },
      }
    }
    return {
      ...base,
      kind_payload: {
        method: 'bank_transfer',
        payee: { account_name: bt.account_name, bank_name: bt.bank_name, account_no: bt.account_no },
        reference: order.order_id,
        amount: checkout.amount,
        currency: checkout.currency,
        terms_days: Number.isInteger(bt.terms_days) ? bt.terms_days : 0,
        note: bt.note ?? null,
        instructions: `请对公转账 ${checkout.amount} ${checkout.currency}，转账备注填写订单号 ${order.order_id}；商家确认到账后入账。`,
        next_step: '转账到账后由商家调用 confirm_bank_transfer（凭银行流水号）完成核验入账。',
      },
    }
  }
  if (rail.kind === 'alipay_aipay') {
    // 商家侧：同时生成 prepay_request（供 Agent 代理支付/桥接器）与 payment_link（供人类买家直接跳支付宝网页收款）。
    try {
      const { params, gateway } = buildPrepayRequest({ rail, merchant, order, checkout })
      const acfg = alipayConfigOf(rail)
      const publicBase = typeof merchant?.dsh?.agent?.public_base_url === 'string' && merchant.dsh.agent.public_base_url.trim()
        ? merchant.dsh.agent.public_base_url.trim().replace(/\/+$/, '')
        : null
      const defaultReturnUrl =
        acfg.return_url === false || acfg.return_url === 'none'
          ? false
          : (acfg.return_url ?? (publicBase ? `${publicBase}${REST_API_PATH}${ALIPAY_RETURN_PATH}` : null))
      const page = buildPagePayUrl({ rail, merchant, order, checkout, returnUrl: defaultReturnUrl })
      return {
        ...base,
        kind_payload: {
          gateway,
          sandbox: acfg.sandbox === true,
          prepay_request: params,
          prepay_id: null,
          payment_link: page.url,
          ...(acfg.bridge_url ? { bridge_url: acfg.bridge_url } : {}),
          next_step:
            '人类买家可直接使用 payment_link 跳支付宝网页付款；Agent 代理支付/桥接器把 prepay_request POST 到 gateway 拿 prepay_id。',
        },
      }
    } catch (err) {
      return {
        ...base,
        kind_payload: {
          blocked: err.message,
          next_step:
            '支付宝 AI 付需要 rail.config：app_id、private_key_ref（env://）、alipay_public_key_ref（env://）、notify_url；Vibe Pay 可设 sandbox: true 走开放平台沙箱联调，Agent Pay 须签约环境实测。',
        },
      }
    }
  }
  if (rail.kind === 'wechat_aipay') {
    // 可选微信支付 v3 Native：构造标准请求载荷；若配置 bridge_url，卡页下单时会尝试直接换取 code_url。
    try {
      const req = buildNativePayRequest({ rail, merchant, order, checkout })
      const wcfg = wechatConfigOf(rail)
      return {
        ...base,
        kind_payload: {
          endpoint: req.endpoint,
          native_request: req.payload,
          code_url: null,
          ...(wcfg.bridge_url ? { bridge_url: wcfg.bridge_url } : {}),
          next_step:
            '配置 bridge_url（extensions/bridge-wechat）后下单会自动换取 code_url 二维码链接；回调验签解密后入账。',
        },
      }
    } catch (err) {
      return {
        ...base,
        kind_payload: {
          blocked: err.message,
          next_step:
            '微信支付需要 rail.config：mchid、appid、serial_no、private_key_ref（env://）、apiv3_key_ref（env://）、platform_cert_ref（env://）、notify_url。',
        },
      }
    }
  }
  if (rail.kind === 'ecny') {
    // 数字人民币：境内没有面向商户的公开支付 API，只能由运营机构（银行）
    // 或持牌聚合服务商提供收单与回调。插件只出"待注入"的收银台载荷，
    // 不假装能直连，也不代持资金。
    return {
      ...base,
      kind_payload: {
        bridge: '数字人民币收银台由运营机构提供：需向开户行/聚合服务商申请 e-CNY 收单，'
          + '把其返回的付款码或跳转地址注入本字段，回调按其规范验签后走 verify_payment_event 入账。',
        service_endpoint: merchant?.dsh?.agent?.service_endpoint ?? null,
        requires: ['运营机构（银行）开通 e-CNY 收单', '回调地址与验签密钥（env://）'],
      },
    }
  }
  return {
    ...base,
    kind_payload: {
      bridge: '商家支付桥接器在此注入真实支付链接 / 二维码 / 跳转地址',
      service_endpoint: merchant?.dsh?.agent?.service_endpoint ?? null,
    },
  }
}

/**
 * 用 HMAC-SHA256 对内部支付事件计算签名（dry_run 与桥接器通用口径）。
 * @param {unknown} event 内部事件形状：{ event_id, checkout_id, amount, currency, status, occurred_at }
 * @param {string} secret 轨道回调密钥（仅从 env:// 注入，绝不落 merchant.json）
 * @returns {string} `sha256=<hex>`
 */
export function signEvent(event, secret) {
  const body = typeof event === 'string' ? event : JSON.stringify(event)
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`
}

/**
 * 验签回调事件。headers['x-dsh-signature'] 期望形如 `sha256=<hex>`。
 * @returns {{ ok: boolean, reason?: string }}
 */
export function verifyWebhookSignature(event, headers, secret) {
  const provided = headers?.['x-dsh-signature'] ?? headers?.['X-Dsh-Signature']
  if (typeof provided !== 'string' || provided.length === 0) {
    return { ok: false, reason: 'missing signature header' }
  }
  const expected = signEvent(event, secret)
  const a = Buffer.from(expected)
  const b = Buffer.from(provided)
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: 'signature mismatch' }
  }
  return { ok: true }
}

/**
 * 把桥接器投递的原始事件归一化为内部事件形状。
 * v0.1 为直通实现：接受已经内部形状的事件；商家桥接器应在其侧先做
 * 提供商验签与形状映射（各提供商字段差异见 docs/references/03-payments-runtime.md）。
 */
export function normalizePaymentEvent(raw) {
  const e = raw
  if (!e || typeof e !== 'object' || typeof e.event_id !== 'string' || typeof e.checkout_id !== 'string') {
    return { ok: false, reason: 'event must carry string event_id and checkout_id' }
  }
  if (e.status !== 'paid' && e.status !== 'refunded') {
    return { ok: false, reason: 'event.status must be "paid" or "refunded"' }
  }
  return {
    ok: true,
    event: {
      event_id: e.event_id,
      checkout_id: e.checkout_id,
      amount: e.amount,
      currency: e.currency,
      status: e.status,
      occurred_at: e.occurred_at ?? null,
      // B2B 对公转账等带核验方式的轨道：透传（不影响其他轨道）
      ...(typeof e.method === 'string' && e.method ? { method: e.method } : {}),
      ...(typeof e.bank_ref === 'string' && e.bank_ref ? { bank_ref: e.bank_ref } : {}),
    },
  }
}
