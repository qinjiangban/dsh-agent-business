#!/usr/bin/env node
/**
 * 微信支付 v3 桥接器独立 HTTP 服务（零依赖）。
 * 接口：GET /healthz、POST /prepay、POST /query、POST /notify/wechat
 */
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { timingSafeEqual } from 'node:crypto'
import { createWechatBridge } from './index.mjs'

const PORT = Number(process.env.PORT ?? 3101)
const HOST = process.env.HOST ?? '127.0.0.1'
const MERCHANT_FILE = process.env.DSH_MERCHANT_FILE ?? 'merchant.json'
const WEBHOOK_URL = process.env.DSH_STOREFRONT_WEBHOOK_URL ?? 'http://127.0.0.1:3000/webhook/payments'
const WEBHOOK_SECRET = process.env.DSH_WEBHOOK_SECRET ?? ''
const BRIDGE_TOKEN = process.env.DSH_BRIDGE_TOKEN ?? ''

function loadBridge() {
  const merchant = JSON.parse(readFileSync(MERCHANT_FILE, 'utf8'))
  const rail = (merchant?.payments?.rails ?? []).find((r) => r?.kind === 'wechat_aipay')
  if (!rail) throw new Error(`merchant.json 中未找到 kind=wechat_aipay 的支付轨道（${MERCHANT_FILE}）`)
  return createWechatBridge({ rail, merchant, webhookUrl: WEBHOOK_URL, webhookSecret: WEBHOOK_SECRET })
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > limit) { reject(new Error('body-too-large')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function checkBearer(req) {
  if (!BRIDGE_TOKEN) return false
  const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization ?? '').trim())
  if (!m) return false
  const a = Buffer.from(m[1])
  const b = Buffer.from(BRIDGE_TOKEN)
  return a.length === b.length && timingSafeEqual(a, b)
}

function sendJson(res, status, data) {
  const body = Buffer.from(JSON.stringify(data), 'utf8')
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length })
  res.end(body)
}

const server = createServer(async (req, res) => {
  const path = String(req.url ?? '/').split('?')[0]
  try {
    if (req.method === 'GET' && path === '/healthz') return sendJson(res, 200, { ok: true, service: 'bridge-wechat' })
    if (req.method === 'POST' && path === '/notify/wechat') {
      const rawBody = await readBody(req)
      const out = await loadBridge().verifyAndRelayNotify({ headers: req.headers, rawBody })
      return sendJson(res, out.status, out.body)
    }
    if (req.method === 'POST' && (path === '/prepay' || path === '/query' || path === '/refund' || path === '/refund/query')) {
      if (!checkBearer(req)) return sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '缺少或错误的 DSH_BRIDGE_TOKEN' })
      const payload = JSON.parse((await readBody(req)) || '{}')
      const bridge = loadBridge()
      const out =
        path === '/prepay'
          ? await bridge.prepay(payload)
          : path === '/refund'
            ? await bridge.refund({
                checkoutId: payload.checkout_id ?? payload.checkoutId ?? null,
                transactionId: payload.transaction_id ?? payload.transactionId ?? null,
                outRefundNo: payload.out_refund_no ?? payload.outRefundNo,
                refundAmount: payload.refund_amount ?? payload.refundAmount,
                totalAmount: payload.total_amount ?? payload.totalAmount,
                reason: payload.reason ?? null,
                notifyUrl: payload.notify_url ?? payload.notifyUrl ?? null,
              })
            : path === '/refund/query'
              ? await bridge.queryRefundStatus({ outRefundNo: payload.out_refund_no ?? payload.outRefundNo })
              : await bridge.queryAndRelay(payload)
      return sendJson(res, out.ok ? 200 : 400, out)
    }
    return sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: `未知路径：${path}` })
  } catch (err) {
    return sendJson(res, 500, { ok: false, code: 'INTERNAL', message: err?.message ?? String(err) })
  }
})

server.listen(PORT, HOST, () => {
  console.log(`[bridge-wechat] listening on http://${HOST}:${PORT}`)
})
