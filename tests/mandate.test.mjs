import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { buildMandateChain, verifyMandateChain } from '../lib/mandate.js'
import { jcs, checkoutHashOf, signDetachedJws } from '../lib/mandate-sd-jwt.js'

const { privateKey, publicKey } = generateKeyPairSync('ec', {
  namedCurve: 'P-256',
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})

const { publicKey: otherPublic } = generateKeyPairSync('ec', {
  namedCurve: 'P-256',
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})

const base = {
  order: { order_id: 'ord_1', items: [{ item_id: 'sku_1', quantity: 1 }], total: '199.00' },
  merchant_id: 'starlight-courses',
  amount: '19900',
  currency: 'CNY',
  checkoutPrivateKeyPem: privateKey,
  paymentPrivateKeyPem: privateKey,
  kid: 'buyer-key-1',
}

const keys = { checkoutPublicKey: publicKey, paymentPublicKey: publicKey }

const expected = { merchant_id: 'starlight-courses', amount: '19900', currency: 'CNY' }

test('JCS：键排序、无空白、嵌套稳定', () => {
  assert.equal(jcs({ b: 1, a: [2, { d: 4, c: 3 }] }), '{"a":[2,{"c":3,"d":4}],"b":1}')
  assert.equal(jcs({ a: '中文' }), '{"a":"中文"}')
})

test('Mandate：Checkout 与 Payment 成对，绑定同一 checkout_hash', () => {
  const chain = buildMandateChain(base)
  const r = verifyMandateChain(chain, expected, keys)
  assert.equal(r.ok, true)
  assert.equal(r.checkout_hash, checkoutHashOf(chain.checkout_payload.checkout_jwt))
  assert.equal(chain.payment_payload.transaction_id, chain.checkout_payload.checkout_hash)
})

test('Mandate：缺 Payment Mandate 返回 MANDATE_REQUIRED', () => {
  const chain = buildMandateChain(base)
  delete chain.payment_mandate
  const r = verifyMandateChain(chain, expected, keys)
  assert.equal(r.ok, false)
  assert.equal(r.errors[0].code, 'MANDATE_REQUIRED')
})

test('Mandate：金额被改返回 MANDATE_SCOPE_MISMATCH', () => {
  const chain = buildMandateChain(base)
  const r = verifyMandateChain(chain, { ...expected, amount: '29900' }, keys)
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.code === 'MANDATE_SCOPE_MISMATCH'))
})

test('Mandate：篡改 checkout_hash 返回 MANDATE_CHAIN_BROKEN', () => {
  const chain = buildMandateChain(base)
  chain.checkout_payload = { ...chain.checkout_payload, checkout_hash: 'tampered' }
  // 重新签名：让签名有效，只剩 hash 与 checkout_jwt 对不上
  chain.checkout_mandate = signDetachedJws(chain.checkout_payload, privateKey, 'buyer-key-1')
  const r = verifyMandateChain(chain, expected, keys)
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.code === 'MANDATE_CHAIN_BROKEN'))
})

test('Mandate：过期返回 MANDATE_EXPIRED', () => {
  const chain = buildMandateChain({ ...base, ttlSeconds: 1, now: Date.now() - 3600_000 })
  const r = verifyMandateChain(chain, expected, keys)
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.code === 'MANDATE_EXPIRED'))
})

test('Mandate：错误公钥返回 MANDATE_INVALID_SIGNATURE', () => {
  const chain = buildMandateChain(base)
  const r = verifyMandateChain(chain, expected, { checkoutPublicKey: otherPublic, paymentPublicKey: otherPublic })
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.code === 'MANDATE_INVALID_SIGNATURE'))
})

test('Mandate：缺公钥返回 AGENT_MISSING_KEY（fail-closed）', () => {
  const chain = buildMandateChain(base)
  const r = verifyMandateChain(chain, expected, {})
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.code === 'AGENT_MISSING_KEY'))
})

test('Mandate：Operation 约束只能收窄', () => {
  const chain = buildMandateChain({
    ...base,
    operation: 'utp.pay.initiate',
    constraints: { max_amount_effect: { amount: '10000', currency: 'CNY' } },
  })
  const r = verifyMandateChain(chain, { ...expected, operation: 'utp.pay.initiate' }, keys)
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.code === 'MANDATE_SCOPE_MISMATCH'))
})

test('Mandate：Operation 指向不一致的操作被拒', () => {
  const chain = buildMandateChain({ ...base, operation: 'utp.pay.initiate' })
  const r = verifyMandateChain(chain, { ...expected, operation: 'utp.pay.refund' }, keys)
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.code === 'MANDATE_SCOPE_MISMATCH'))
})
