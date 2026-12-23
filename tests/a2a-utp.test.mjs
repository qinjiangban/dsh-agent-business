import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { createRuntime } from '../lib/runtime.js'
import { createA2aHandler } from '../lib/a2a-server.js'
import { createUtpRestHandler } from '../lib/storefront-protocol.js'
import { validateMerchant } from '../lib/schema.js'
import { withFileLock } from '../lib/ledger.js'
import {
  MANDATE_ERRORS,
  MANDATE_VCT,
  checkoutHashOf,
  makeSdJwt,
  verifyMandateChain,
} from '../lib/mandate-sd-jwt.js'

const b64url = (buf) => Buffer.from(buf).toString('base64url')
function signCompactJws(payload, privateKeyPem, kid, typ = 'jwt') {
  const head = b64url(JSON.stringify({ alg: 'ES256', kid, typ }))
  const body = b64url(JSON.stringify(payload))
  const sig = cryptoSign('sha256', Buffer.from(`${head}.${body}`, 'utf8'), { key: privateKeyPem, dsaEncoding: 'ieee-p1363' })
  return `${head}.${body}.${b64url(sig)}`
}

const here = dirname(fileURLToPath(import.meta.url))

const makeEcPair = () =>
  generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })

function setupRuntime(dir, mutate) {
  const raw = JSON.parse(readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8'))
  if (typeof mutate === 'function') mutate(raw)
  const merchantFile = join(dir, 'merchant.json')
  writeFileSync(merchantFile, JSON.stringify(raw, null, 2))
  return createRuntime({ baseDir: dir, config: { merchantFile, dataDir: join(dir, 'data') } })
}

const withTmp = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-a2a-utp-'))
  try {
    await fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('A2A JSON-RPC 2.0：发现、TextPart 搜索、DataPart 鉴权 fail-closed、tasks/get、tasks/cancel、扩展名片', async () => {
  await withTmp(async (dir) => {
    const rt = setupRuntime(dir)
    const a2a = createA2aHandler(rt)

    const disc = await a2a({ method: 'GET' })
    assert.equal(disc.status, 200)
    assert.equal(disc.body.endpoint, '/a2a')

    const textRes = await a2a({
      method: 'POST',
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'message/send',
        params: {
          message: { role: 'user', parts: [{ kind: 'text', text: '' }] },
        },
      }),
    })
    assert.equal(textRes.status, 200)
    assert.equal(textRes.body.result.status.state, 'completed')
    const taskId = textRes.body.result.id
    assert.ok(taskId.startsWith('task_'))
    assert.ok(textRes.body.result.artifacts[0].parts.find((p) => p.kind === 'data').data.items.length >= 2)

    const getTask = await a2a({
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tasks/get', params: { id: taskId } }),
    })
    assert.equal(getTask.body.result.id, taskId)

    // 已完成任务取消应报错
    const cancelTask = await a2a({
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tasks/cancel', params: { id: taskId } }),
    })
    assert.ok(cancelTask.body.error)
    assert.equal(cancelTask.body.error.code, -32002)

    // DataPart 写动作无密钥必须 fail-closed
    const writeDenied = await a2a({
      method: 'POST',
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'message/send',
        params: {
          message: {
            role: 'user',
            parts: [{ kind: 'data', data: { action: 'create_order', arguments: { client_order_id: 'a2a-1', item_id: 'demo-ebook', quantity: 1 } } }],
          },
        },
      }),
    })
    assert.equal(writeDenied.body.result.status.state, 'failed')
    const art = writeDenied.body.result.artifacts[0].parts[0].data
    assert.equal(art.ok, false)

    // 扩展 Agent Card
    const cardRes = await a2a({
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'agent/authenticatedExtendedCard' }),
    })
    assert.equal(cardRes.body.result.name, '联调演示店')
  })
})

test('UTP REST 投影：x-utp-envelope: 1 返回 ActionResponse 包装', async () => {
  await withTmp(async (dir) => {
    const rt = setupRuntime(dir)
    const utp = createUtpRestHandler(rt)
    const res = await utp({
      path: '/source/search',
      method: 'POST',
      body: JSON.stringify({ query: '' }),
      headers: { 'x-utp-envelope': '1' },
    })
    assert.equal(res.status, 200)
    assert.equal(res.body.action, 'utp.source.search')
    assert.equal(res.body.execution_result, 'SUCCESS')
    assert.equal(res.body.output.ok, true)
  })
})

test('checkout_jwt 商家签名校验：合法通过、篡改拒绝、缺失阻断', () => {
  const user = makeEcPair()
  const agent = makeEcPair()
  const merchant = makeEcPair()
  const wrongMerchant = makeEcPair()
  const now = Math.floor(Date.now() / 1000)

  const checkoutJwt = signCompactJws(
    { iss: 'mch_demo', sub: 'ord_1', total: '29.00', currency: 'CNY', iat: now, exp: now + 300 },
    merchant.privateKey,
    'mch-k1',
    'jwt',
  )
  const checkoutHash = checkoutHashOf(checkoutJwt)

  const cm = makeSdJwt(
    {
      vct: MANDATE_VCT.checkout,
      checkout_jwt: checkoutJwt,
      checkout_hash: checkoutHash,
      iat: now,
      exp: now + 300,
    },
    { privateKeyPem: user.privateKey, kid: 'u1' },
  )
  const pm = makeSdJwt(
    {
      vct: MANDATE_VCT.payment,
      transaction_id: checkoutHash,
      payee: { id: 'mch_demo' },
      payment_amount: { amount: '29.00', currency: 'CNY' },
      payment_instrument: { id: 'pi_1', type: 'alipay_token' },
      iat: now,
      exp: now + 300,
    },
    { privateKeyPem: agent.privateKey, kid: 'a1' },
  )
  const chain = { checkout_mandate: cm.sd_jwt, payment_mandate: pm.sd_jwt }
  const expected = { merchant_id: 'mch_demo', amount: '29.00', currency: 'CNY' }

  const ok = verifyMandateChain(chain, expected, {
    checkoutPublicKey: user.publicKey,
    paymentPublicKey: agent.publicKey,
    merchantPublicKey: merchant.publicKey,
  })
  assert.equal(ok.ok, true)

  const badSig = verifyMandateChain(chain, expected, {
    checkoutPublicKey: user.publicKey,
    paymentPublicKey: agent.publicKey,
    merchantPublicKey: wrongMerchant.publicKey,
  })
  assert.equal(badSig.ok, false)
  assert.ok(badSig.errors.some((e) => e.code === MANDATE_ERRORS.MERCHANT_AUTHORIZATION_INVALID))

  const missingKey = verifyMandateChain(
    chain,
    { ...expected, requireMerchantSignature: true },
    {
      checkoutPublicKey: user.publicKey,
      paymentPublicKey: agent.publicKey,
    },
  )
  assert.equal(missingKey.ok, false)
  assert.ok(missingKey.errors.some((e) => e.code === MANDATE_ERRORS.MERCHANT_AUTHORIZATION_MISSING))
})

test('schema：utp.mandate_keys 只允许 env:// 引用', () => {
  const raw = JSON.parse(readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8'))
  raw.utp = {
    enabled: true,
    mandate_keys: {
      kid: 'mch-1',
      merchant_public_key_ref: 'not-env-ref',
    },
  }
  const v = validateMerchant(raw)
  assert.equal(v.ok, false)
  assert.ok(v.errors.some((e) => {
    const s = typeof e === 'string' ? e : `${e?.path ?? ''} ${e?.message ?? ''}`
    return s.includes('env://') || s.includes('merchant_public_key_ref')
  }))
})

test('withFileLock：执行完毕释放锁文件且返回结果', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-lock-'))
  try {
    const out = withFileLock(dir, () => 42)
    assert.equal(out, 42)
    assert.equal(existsSync(join(dir, 'ledger.lock')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
