/**
 * 稳定错误码与错误类型。
 * 所有 Ledger 内部拒绝都使用 MerchantError；工具层捕获后把 code/message
 * 转为模型可见的结构化结果，绝不把异常直接抛给工具执行器。
 * @module dsh-agent-business/lib/errors
 */

export class MerchantError extends Error {
  /**
   * @param {string} code 稳定机器可读错误码（模型与外部 Agent 依赖它做分支）
   * @param {string} message 面向买家的中文说明
   * @param {Record<string, unknown>} [details] 额外上下文（不含任何密钥）
   */
  constructor(code, message, details) {
    super(message)
    this.name = 'MerchantError'
    this.code = code
    this.details = details ?? {}
  }
}

/** 稳定错误码表。文档 docs/references/08-tool-contracts.md 引用这些码。 */
export const CODES = {  NOT_CONFIGURED: 'NOT_CONFIGURED',
  MERCHANT_INVALID: 'MERCHANT_INVALID',
  TIER_DENIED: 'TIER_DENIED',
  TOOL_NOT_WHITELISTED: 'TOOL_NOT_WHITELISTED',
  UNKNOWN_ITEM: 'UNKNOWN_ITEM',
  ITEM_INACTIVE: 'ITEM_INACTIVE',
  OUT_OF_STOCK: 'OUT_OF_STOCK',
  UNAVAILABLE: 'UNAVAILABLE',
  INVALID_AMOUNT: 'INVALID_AMOUNT',
  DISCOUNT_EXCEEDS_LIMIT: 'DISCOUNT_EXCEEDS_LIMIT',
  ORDER_EXCEEDS_LIMIT: 'ORDER_EXCEEDS_LIMIT',
  UNKNOWN_ORDER: 'UNKNOWN_ORDER',
  UNKNOWN_QUOTE: 'NEGOTIATE.QUOTE.NOT_FOUND',
  QUOTE_NOT_OPEN: 'NEGOTIATE.QUOTE.NOT_OPEN',
  QUOTE_EXPIRED: 'NEGOTIATE.QUOTE.EXPIRED',
  QUOTE_SCOPE_MISMATCH: 'NEGOTIATE.QUOTE.SCOPE_MISMATCH',
  ORDER_NOT_CANCELLABLE: 'ORDER_NOT_CANCELLABLE',
  ORDER_NOT_DRAFT: 'PURCHASE.COMPLETE.INVALID_STATE',
  TRANSACTION_NOT_CONFIRMED: 'PURCHASE.COMPLETE.REQUIRED',
  UNKNOWN_RAIL: 'UNKNOWN_RAIL',
  RAIL_NOT_CONNECTED: 'RAIL_NOT_CONNECTED',
  UNKNOWN_CHECKOUT: 'UNKNOWN_CHECKOUT',
  CHECKOUT_CLOSED: 'CHECKOUT_CLOSED',
  PAYMENT_NOT_VERIFIED: 'PAYMENT_NOT_VERIFIED',
  EVENT_SIGNATURE_INVALID: 'EVENT_SIGNATURE_INVALID',
  EVENT_AMOUNT_MISMATCH: 'EVENT_AMOUNT_MISMATCH',
  ORDER_NOT_PAID: 'ORDER_NOT_PAID',
  UNKNOWN_DELIVERY: 'UNKNOWN_DELIVERY',
  DELIVERY_EXPIRED: 'DELIVERY_EXPIRED',
  DELIVERY_DEPLETED: 'DELIVERY_DEPLETED',
  DELIVERY_NOT_APPLICABLE: 'DELIVERY_NOT_APPLICABLE',
  REFUND_DENIED: 'REFUND_DENIED',
  UNKNOWN_REFUND: 'UNKNOWN_REFUND',
  REFUND_NOT_PROCESSABLE: 'REFUND_NOT_PROCESSABLE',
  UNKNOWN_TICKET: 'UNKNOWN_TICKET',
  UNKNOWN_DISPUTE: 'RESOLVE.DISPUTE.NOT_FOUND',
  DISPUTE_NOT_OPEN: 'RESOLVE.DISPUTE.NOT_OPEN',
  APPROVAL_REQUIRED: 'APPROVAL_REQUIRED',
  APPROVAL_UNAVAILABLE: 'APPROVAL_UNAVAILABLE',
  APPROVAL_REJECTED: 'APPROVAL_REJECTED',
  MISSING_IDEMPOTENCY_KEY: 'MISSING_IDEMPOTENCY_KEY',
  IDEMPOTENCY_CONFLICT: 'TRANSPORT.IDEMPOTENCY_CONFLICT',
  // UTP Mandate 错误码（identity-authorization 章，规范同名）
  MANDATE_REQUIRED: 'MANDATE_REQUIRED',
  MANDATE_INVALID_SIGNATURE: 'MANDATE_INVALID_SIGNATURE',
  MANDATE_EXPIRED: 'MANDATE_EXPIRED',
  MANDATE_SCOPE_MISMATCH: 'MANDATE_SCOPE_MISMATCH',
  MANDATE_CHAIN_BROKEN: 'MANDATE_CHAIN_BROKEN',
  MANDATE_DISCLOSURE_INVALID: 'MANDATE_DISCLOSURE_INVALID',
  MANDATE_KB_INVALID: 'MANDATE_KB_INVALID',
  MERCHANT_AUTHORIZATION_INVALID: 'MERCHANT_AUTHORIZATION_INVALID',
  MERCHANT_AUTHORIZATION_MISSING: 'MERCHANT_AUTHORIZATION_MISSING',
  AGENT_MISSING_KEY: 'AGENT_MISSING_KEY',
  // B2B 商业条款与物理履约/证据包错误码
  CONTRACT_REQUIRED: 'B2B.CONTRACT_REQUIRED',
  INVOICE_INVALID: 'B2B.INVOICE_INVALID',
  BANK_TRANSFER_NOT_CONFIGURED: 'B2B.BANK_TRANSFER_NOT_CONFIGURED',
  BANK_TRANSFER_REF_REQUIRED: 'B2B.BANK_TRANSFER_REF_REQUIRED',
  EVIDENCE_INVALID: 'EVIDENCE.INVALID',
  INVALID_TRACKING_STATUS: 'FULFILLMENT.INVALID_TRACKING_STATUS',
  COUPON_INVALID: 'PROMO.COUPON_INVALID',
  COUPON_EXPIRED: 'PROMO.COUPON_EXPIRED',
  COUPON_DEPLETED: 'PROMO.COUPON_DEPLETED',
  COUPON_MIN_SPEND: 'PROMO.COUPON_MIN_SPEND',
  // 旧键名保留为别名，避免既有引用断裂
  MANDATE_INCOMPLETE: 'MANDATE_REQUIRED',
  MANDATE_AMOUNT_MISMATCH: 'MANDATE_SCOPE_MISMATCH',
  MANDATE_SCOPE_EXCEEDED: 'MANDATE_SCOPE_MISMATCH',
  TOKENIZER_REQUIRED: 'PAY.INITIATE.NO_INSTRUMENT',
}

/**
 * 错误元数据：severity 与 retryable 的默认口径（UTP ErrorResponse 要求必填）。
 * 只描述"协议层是否建议重试"，不代替调用方的退避策略。
 */
export const ERROR_META = {
  UNAVAILABLE: { severity: 'error', retryable: true, retry_after: 5 },
  UPSTREAM_UNAVAILABLE: { severity: 'error', retryable: true, retry_after: 5 },
  PAYMENT_NOT_VERIFIED: { severity: 'warning', retryable: true, retry_after: 10 },
  APPROVAL_REQUIRED: { severity: 'warning', retryable: false },
  APPROVAL_UNAVAILABLE: { severity: 'error', retryable: false },
  APPROVAL_REJECTED: { severity: 'warning', retryable: false },
  MISSING_IDEMPOTENCY_KEY: { severity: 'error', retryable: false },
  EVENT_SIGNATURE_INVALID: { severity: 'error', retryable: false },
  EVENT_AMOUNT_MISMATCH: { severity: 'error', retryable: false },
  MANDATE_REQUIRED: { severity: 'error', retryable: false },
  MANDATE_INVALID_SIGNATURE: { severity: 'error', retryable: false },
  MANDATE_EXPIRED: { severity: 'error', retryable: false },
  MANDATE_SCOPE_MISMATCH: { severity: 'error', retryable: false },
  MANDATE_CHAIN_BROKEN: { severity: 'error', retryable: false },
  MANDATE_DISCLOSURE_INVALID: { severity: 'error', retryable: false },
  MANDATE_KB_INVALID: { severity: 'error', retryable: false },
  AGENT_MISSING_KEY: { severity: 'error', retryable: false },
  CONTRACT_REQUIRED: { severity: 'warning', retryable: false },
  INVOICE_INVALID: { severity: 'warning', retryable: false },
  BANK_TRANSFER_NOT_CONFIGURED: { severity: 'error', retryable: false },
  BANK_TRANSFER_REF_REQUIRED: { severity: 'error', retryable: false },
  EVIDENCE_INVALID: { severity: 'error', retryable: false },
  INVALID_TRACKING_STATUS: { severity: 'error', retryable: false },
  COUPON_INVALID: { severity: 'warning', retryable: false },
  COUPON_EXPIRED: { severity: 'warning', retryable: false },
  COUPON_DEPLETED: { severity: 'warning', retryable: false },
  COUPON_MIN_SPEND: { severity: 'warning', retryable: false },
  ORDER_EXCEEDS_LIMIT: { severity: 'warning', retryable: false },
  OUT_OF_STOCK: { severity: 'warning', retryable: true, retry_after: 60 },
  QUOTE_EXPIRED: { severity: 'warning', retryable: true, retry_after: 0 },
  QUOTE_SCOPE_MISMATCH: { severity: 'error', retryable: false },
}

/**
 * 把内部失败结果包成 UTP 标准错误信封（error 对象），保留旧顶层字段。
 * 只对 `ok === false` 的结果生效；成功结果原样返回。
 */
export function toErrorEnvelope(result, { requestId } = {}) {
  if (!result || typeof result !== 'object' || result.ok !== false || !result.code) return result
  const meta = ERROR_META[result.code] ?? { severity: 'error', retryable: false }
  return {
    ...result,
    error: {
      code: result.code,
      severity: meta.severity,
      message: result.message ?? '',
      details: result.details ?? {},
      retryable: meta.retryable,
      retry_after: meta.retry_after ?? null,
      request_id: result.request_id ?? requestId ?? null,
      timestamp: result.timestamp ?? new Date().toISOString(),
    },
  }
}
