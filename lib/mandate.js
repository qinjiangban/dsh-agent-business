/**
 * UTP Pay 原语：Mandate Chain 门面。
 *
 * 真实现见 `mandate-sd-jwt.js`（SD-JWT+kb 的字段与签名形态）。
 * 本文件只提供三件事：
 * - `buildMandateChain()`：给测试、桥接器、联调用的一键构造；
 * - `assertMandateChain()`：校验并抛 MerchantError（账本层用）；
 * - 转发规范错误码与 vct 常量。
 *
 * 规范要点（identity-authorization）：
 * - Checkout Mandate 与 Payment Mandate 必须成对，以 checkout_hash 绑定；
 * - Payment 的 transaction_id 必须等于 Checkout 的 checkout_hash；
 * - Operation Mandate 只能收窄上游授权，不能替代资金授权；
 * - 签名 ES256 + JCS；错误码 MANDATE_*。
 *
 * @module dsh-agent-business/lib/mandate
 */

import { MerchantError } from './errors.js'
import {
  MANDATE_ERRORS,
  MANDATE_VCT,
  buildCheckoutMandate,
  buildMerchantAuthorization,
  buildOperationMandate,
  buildPaymentMandate,
  makeSdJwt,
  presentSdJwt,
  verifyMandateChain,
  verifySdJwt,
} from './mandate-sd-jwt.js'

export { MANDATE_ERRORS, MANDATE_VCT, makeSdJwt, presentSdJwt, verifyMandateChain, verifySdJwt }

/**
 * 构造一条完整的 Mandate Chain（测试 / 桥接器 / 联调用）。
 *
 * 角色说明：`checkout_jwt` 由商家签（merchant_authorization）；
 * Checkout Mandate 与 Payment Mandate 由买方签。本地联调可用同一密钥对，但生产必须分开。
 *
 * @param {object} input
 * @param {object} input.order 订单对象（进 checkout_jwt 载荷）
 * @param {string} input.merchant_id 收款方 id
 * @param {string} input.amount 最小货币单位整数字符串（如 "19900"）
 * @param {string} input.currency ISO 4217
 * @param {string} input.checkoutPrivateKeyPem 签 checkout_jwt 与 Checkout Mandate 的私钥
 * @param {string} input.paymentPrivateKeyPem 签 Payment Mandate 的私钥
 * @param {string} input.kid 签名密钥标识（指向 Profile signing_keys）
 * @param {object} [input.instrument] 令牌化支付工具 { id, type, description? }
 * @param {string} [input.operation] 需要 Operation Mandate 时传，如 utp.pay.initiate
 * @param {object} [input.constraints] Operation Mandate 约束
 * @param {number} [input.ttlSeconds]
 * @param {number} [input.now]
 * @param {boolean} [input.sd] 生成 SD-JWT 形态（可选披露 cart / execution_date / risk_data）
 */
export function buildMandateChain({
  order,
  merchant_id,
  amount,
  currency,
  checkoutPrivateKeyPem,
  paymentPrivateKeyPem,
  kid,
  instrument = { id: 'tok_demo', type: 'alipay' },
  operation,
  constraints,
  ttlSeconds = 900,
  now = Date.now(),
  sd = false,
}) {
  const checkoutJwt = buildMerchantAuthorization(order, checkoutPrivateKeyPem, kid)
  const checkout = buildCheckoutMandate({
    checkout_jwt: checkoutJwt,
    privateKeyPem: checkoutPrivateKeyPem,
    kid,
    ttlSeconds,
    now,
    ...(sd ? { disclose: ['cart'] } : {}),
  })
  const payment = buildPaymentMandate({
    checkout_hash: checkout.payload.checkout_hash,
    payee: { id: merchant_id },
    amount,
    currency,
    instrument,
    privateKeyPem: paymentPrivateKeyPem,
    kid,
    ttlSeconds,
    now,
    ...(sd ? { disclose: ['execution_date', 'risk_data'] } : {}),
  })
  const chain = {
    checkout_mandate: checkout.mandate,
    checkout_payload: checkout.payload,
    payment_mandate: payment.mandate,
    payment_payload: payment.payload,
  }
  if (operation) {
    const op = buildOperationMandate({
      operation,
      subject_ref: { type: 'order', id: order?.order_id ?? order?.id ?? 'unknown' },
      parent_mandate_refs: [checkout.payload.checkout_hash],
      constraints: constraints ?? {},
      privateKeyPem: paymentPrivateKeyPem,
      kid,
      ttlSeconds,
      now,
    })
    chain.operation_mandate = op.mandate
    chain.operation_payload = op.payload
  }
  return chain
}

/** 校验并抛 MerchantError；账本层调用。 */
export function assertMandateChain(chain, expected, keys) {
  const result = verifyMandateChain(chain, expected, keys)
  if (!result.ok) {
    const first = result.errors[0]
    throw new MerchantError(first.code, first.message, { ...first.details, errors: result.errors })
  }
  return result
}
