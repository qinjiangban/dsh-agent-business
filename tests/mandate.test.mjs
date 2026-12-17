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

// ---------- SD-JWT 选择性披露与 Key Binding JWT ----------

test('SD-JWT：只展示指定披露项，未披露字段不可见，篡改披露被拒', async () => {
  const { makeSdJwt, presentSdJwt, verifySdJwt, makeDisclosure } = await import('../lib/mandate-sd-jwt.js')
  const sd = makeSdJwt(
    { vct: 'mandate.payment.1', payee: { id: 'starlight-courses' }, amount: '19900', risk_data: { score: 0.1 } },
    { disclose: ['payee', 'risk_data'], privateKeyPem: privateKey, kid: 'k1' },
  )
  assert.equal(sd.ok, true)
  assert.ok(sd.sd_jwt.includes('~'))
  assert.equal(sd.visible.payee, undefined)
  assert.equal(sd.visible.risk_data, undefined)
  assert.equal(sd.visible._sd_alg, 'sha-256')
  assert.equal(sd.visible._sd.length, 2)

  // 只披露 payee，risk_data 保持不可见
  const partial = presentSdJwt(sd.sd_jwt, { disclose: ['payee'] })
  assert.equal(partial.ok, true)
  const v1 = verifySdJwt(partial.sd_jwt, publicKey)
  assert.equal(v1.ok, true)
  assert.deepEqual(v1.claims.payee, { id: 'starlight-courses' })
  assert.equal(v1.claims.risk_data, undefined)
  assert.deepEqual(v1.disclosed, ['payee'])

  // 全部披露
  const full = presentSdJwt(sd.sd_jwt, { disclose: ['payee', 'risk_data'] })
  const v2 = verifySdJwt(full.sd_jwt, publicKey)
  assert.equal(v2.ok, true)
  assert.deepEqual(v2.claims.risk_data, { score: 0.1 })

  // 篡改：伪造 payee 披露串（摘要不在 _sd 里）
  const forged = makeDisclosure('payee', { id: 'evil-merchant' })
  const parts = partial.sd_jwt.split('~')
  parts[1] = forged
  const tampered = parts.join('~')
  const v3 = verifySdJwt(tampered, publicKey)
  assert.equal(v3.ok, false)
  assert.ok(v3.errors.some((e) => e.code === 'MANDATE_DISCLOSURE_INVALID'))

  // 错误公钥
  const v4 = verifySdJwt(partial.sd_jwt, otherPublic)
  assert.equal(v4.ok, false)
  assert.ok(v4.errors.some((e) => e.code === 'MANDATE_INVALID_SIGNATURE'))
})

test('SD-JWT：kb-jwt 绑定 aud / nonce / sd_hash 与 iat 窗口', async () => {
  const { makeSdJwt, presentSdJwt, verifySdJwt } = await import('../lib/mandate-sd-jwt.js')
  const now = Date.now()
  const iat = Math.floor(now / 1000)
  const sd = makeSdJwt({ vct: 'mandate.payment.1', amount: '19900' }, { privateKeyPem: privateKey, kid: 'k1', disclose: [] })
  const presented = presentSdJwt(sd.sd_jwt, {
    kb: { aud: 'starlight-courses', nonce: 'nonce-1', privateKeyPem: privateKey, kid: 'k1', iat },
  })
  assert.equal(presented.ok, true)
  assert.ok(presented.sd_jwt.split('~').pop().includes('.'))

  const ok = verifySdJwt(presented.sd_jwt, publicKey, {
    kb: { publicKeyPem: publicKey, aud: 'starlight-courses', nonce: 'nonce-1', now, require: true },
  })
  assert.equal(ok.ok, true)
  assert.equal(ok.kb.verified, true)
  assert.equal(ok.kb.nonce, 'nonce-1')

  const wrongNonce = verifySdJwt(presented.sd_jwt, publicKey, {
    kb: { publicKeyPem: publicKey, aud: 'starlight-courses', nonce: 'nonce-2', now },
  })
  assert.equal(wrongNonce.ok, false)
  assert.ok(wrongNonce.errors.some((e) => e.code === 'MANDATE_KB_INVALID'))

  const wrongAud = verifySdJwt(presented.sd_jwt, publicKey, {
    kb: { publicKeyPem: publicKey, aud: 'other-store', nonce: 'nonce-1', now },
  })
  assert.equal(wrongAud.ok, false)
  assert.ok(wrongAud.errors.some((e) => e.code === 'MANDATE_KB_INVALID'))

  // 过期 iat
  const expired = verifySdJwt(presented.sd_jwt, publicKey, {
    kb: { publicKeyPem: publicKey, aud: 'starlight-courses', nonce: 'nonce-1', now: now + 3600_000 },
  })
  assert.equal(expired.ok, false)
  assert.ok(expired.errors.some((e) => e.code === 'MANDATE_KB_INVALID'))

  // 要求 KB 但未携带
  const missing = verifySdJwt(sd.sd_jwt, publicKey, { kb: { publicKeyPem: publicKey, require: true, aud: 'x', nonce: 'y' } })
  assert.equal(missing.ok, false)
  assert.ok(missing.errors.some((e) => e.code === 'MANDATE_KB_INVALID'))
})

test('Mandate chain：SD-JWT 形态 + Key Binding 验证通过；缺披露或篡改被拒', async () => {
  const { presentSdJwt } = await import('../lib/mandate-sd-jwt.js')
  const now = Date.now()
  const chain = buildMandateChain({ ...base, sd: true, now })
  assert.ok(chain.checkout_mandate.includes('~'))
  assert.ok(chain.payment_mandate.includes('~'))

  const present = (m) =>
    presentSdJwt(m, { kb: { aud: 'starlight-courses', nonce: 'n-1', privateKeyPem: privateKey, kid: 'buyer-key-1', now } })
  const sdChain = {
    checkout_mandate: present(chain.checkout_mandate).sd_jwt,
    payment_mandate: present(chain.payment_mandate).sd_jwt,
  }
  const sdKeys = { ...keys, checkoutKeyBindingKey: publicKey, paymentKeyBindingKey: publicKey }
  const r = verifyMandateChain(
    sdChain,
    { ...expected, requireKeyBinding: true, aud: 'starlight-courses', nonce: 'n-1', now },
    sdKeys,
  )
  assert.equal(r.ok, true, JSON.stringify(r.errors))
  assert.equal(r.checkout_hash, chain.checkout_payload.checkout_hash)

  // 要求 KB 但没有 kb-jwt → MANDATE_KB_INVALID
  const noKb = verifyMandateChain(
    { checkout_mandate: chain.checkout_mandate, payment_mandate: chain.payment_mandate },
    { ...expected, requireKeyBinding: true, aud: 'starlight-courses', nonce: 'n-1', now },
    sdKeys,
  )
  assert.equal(noKb.ok, false)
  assert.ok(noKb.errors.some((e) => e.code === 'MANDATE_KB_INVALID'))

  // sd-jwt 未被篡改但 aud 不匹配 → MANDATE_KB_INVALID
  const wrongAud = verifyMandateChain(
    sdChain,
    { ...expected, requireKeyBinding: true, aud: 'evil-aud', nonce: 'n-1', now },
    sdKeys,
  )
  assert.equal(wrongAud.ok, false)
  assert.ok(wrongAud.errors.some((e) => e.code === 'MANDATE_KB_INVALID'))
})
