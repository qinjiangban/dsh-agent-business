#!/usr/bin/env node
/**
 * 支付宝 AI 付桥接器独立 HTTP 服务（零依赖，仅 Node 内置模块）。
 *
 * 端点：
 *   GET  /healthz        存活检查
 *   POST /prepay         向支付宝网关预下单（需 Authorization: Bearer <DSH_BRIDGE_TOKEN>）
 *   POST /query          主动查单并中继到店头 /webhook/payments（需 Bearer <DSH_BRIDGE_TOKEN>）
 *   POST /notify/alipay  接收支付宝异步通知（RSA2 验签 + app_id/seller_id 校验），中继到店头并回 "success"
 *
 * 启动：
 *   node extensions/bridge-alipay/server.mjs
 */

import { createServer } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createAlipayBridge } from './index.mjs'

const PORT = Number(process.env.PORT ?? 3100)
const BODY_LIMIT = 256 * 1024
const MERCHANT_FILE = resolve(process.env.DSH_MERCHANT_FILE ?? './merchant.json')
const RAIL_ID = process.env.ALIPAY_RAIL_ID ?? null
const WEBHOOK_URL = process.env.DSH_WEBHOOK_URL ?? null
const WEBHOOK_SECRET = process.env.DSH_WEBHOOK_SECRET ?? null
const BRIDGE_TOKEN = process.env.DSH_BRIDGE_TOKEN ?? null

function loadBridge() {
  const merchant = JSON.parse(readFileSync(MERCHANT_FILE, 'utf8'))
  const rails = Array.isArray(merchant?.payments?.rails) ? merchant.payments.rails : []
  const rail = RAIL_ID
    ? rails.find((r) => r?.rail_id === RAIL_ID && r?.kind === 'alipay_aipay')
    : rails.find((r) => r?.kind === 'alipay_aipay')
  if (!rail) throw new Error(`merchant.json 中未找到 kind=alipay_aipay 的轨道（rail_id=${RAIL_ID ?? 'auto'}）`)
  return createAlipayBridge({ rail, merchant, webhookUrl: WEBHOOK_URL, webhookSecret: WEBHOOK_SECRET })
}

function bearerOk(req) {
  if (!BRIDGE_TOKEN) return false
  const raw = String(req.headers.authorization ?? '')
  const m = /^Bearer\s+(.+)$/i.exec(raw.trim())
  if (!m) return false
  const a = Buffer.from(m[1])
  const b = Buffer.from(BRIDGE_TOKEN)
  return a.length === b.length && timingSafeEqual(a, b)
}

function readBody(req) {
  return new Promise((resolvePromise, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > BODY_LIMIT) {
        reject(Object.assign(new Error('body-too-large'), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolvePromise(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function sendJson(res, status, data) {
  const buf = Buffer.from(JSON.stringify(data), 'utf8')
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': buf.length, 'cache-control': 'no-store' })
  res.end(buf)
}

function sendText(res, status, text) {
  const buf = Buffer.from(text, 'utf8')
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'content-length': buf.length, 'cache-control': 'no-store' })
  res.end(buf)
}

let bridge
try {
  bridge = loadBridge()
} catch (err) {
  console.error(`[bridge-alipay] 初始化失败：${err.message}`)
  process.exit(1)
}

const server = createServer(async (req, res) => {
  const path = String(req.url ?? '/').split('?')[0]
  try {
    if (req.method === 'GET' && path === '/healthz') {
      return sendJson(res, 200, { ok: true, service: 'bridge-alipay', app_id_configured: Boolean(bridge.config.app_id) })
    }

    if (req.method === 'POST' && path === '/notify/alipay') {
      const raw = await readBody(req)
      const out = await bridge.verifyAndRelayNotify({
        rawForm: raw,
        contentType: String(req.headers['content-type'] ?? ''),
      })
      return sendText(res, out.httpStatus, out.body)
    }

    if (req.method === 'POST' && (path === '/prepay' || path === '/query' || path === '/refund' || path === '/refund/query' || path === '/close')) {
      if (!BRIDGE_TOKEN) {
        return sendJson(res, 503, { ok: false, code: 'BRIDGE_TOKEN_NOT_CONFIGURED', message: '请设置 DSH_BRIDGE_TOKEN' })
      }
      if (!bearerOk(req)) {
        return sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '需要有效的 Authorization: Bearer <DSH_BRIDGE_TOKEN>' })
      }
      const raw = await readBody(req)
      let body
      try {
        body = raw ? JSON.parse(raw) : {}
      } catch {
        return sendJson(res, 400, { ok: false, code: 'BAD_BODY', message: '请求体必须是 JSON' })
      }
      if (path === '/prepay') {
        const out = await bridge.prepay({ order: body.order, checkout: body.checkout })
        return sendJson(res, out.ok ? 200 : 502, out)
      }
      if (path === '/close') {
        const out = await bridge.close({
          checkoutId: body.checkout_id ?? body.checkoutId ?? null,
          tradeNo: body.trade_no ?? body.tradeNo ?? null,
        })
        return sendJson(res, out.ok ? 200 : 502, out)
      }
      if (path === '/refund') {
        const out = await bridge.refund({
          checkoutId: body.checkout_id ?? body.checkoutId ?? null,
          tradeNo: body.trade_no ?? body.tradeNo ?? null,
          refundAmount: body.refund_amount ?? body.refundAmount,
          outRequestNo: body.out_request_no ?? body.outRequestNo,
          refundReason: body.refund_reason ?? body.refundReason ?? null,
        })
        return sendJson(res, out.ok ? 200 : 502, out)
      }
      if (path === '/refund/query') {
        const out = await bridge.queryRefundStatus({
          checkoutId: body.checkout_id ?? body.checkoutId ?? null,
          tradeNo: body.trade_no ?? body.tradeNo ?? null,
          outRequestNo: body.out_request_no ?? body.outRequestNo,
        })
        return sendJson(res, out.ok ? 200 : 502, out)
      }
      const out = await bridge.queryAndRelay({
        checkoutId: body.checkout_id ?? body.checkoutId,
        amount: body.amount ?? null,
        currency: body.currency ?? 'CNY',
        relay: body.relay !== false,
      })
      return sendJson(res, out.ok ? 200 : 502, out)
    }

    return sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: `未知路径：${path}` })
  } catch (err) {
    return sendJson(res, err?.status ?? 500, { ok: false, code: 'INTERNAL', message: err?.message ?? String(err) })
  }
})

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[bridge-alipay] listening on :${PORT} (webhook=${WEBHOOK_URL || 'not-set'})`)
})
