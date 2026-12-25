#!/usr/bin/env node
/**
 * 独立 HTTP 服务启动器（供 Docker Compose / 无 DSH 宿主场景一键部署）。
 *
 * 直接复用 lib/backend.js 的 registerBackendApi()，挂载完整店头面：
 *   - /.well-known/{agent-card.json,utp,utp-manifest.json,agent-description.json,acs.json}
 *   - /healthz
 *   - /webhook/payments
 *   - /shop, /shop/:item, /shop/orders/:id, /shop/download, /shop/payment-return （人类买家可读短链接）
 *   - /dsh-agent-business-api/*   （店头、商品卡、下单、买家查单、下载门禁、管理面）
 *   - /mcp                        （店头侧 MCP JSON-RPC 2.0）
 *   - /utp/{primitive}/{action}   （UTP REST 投影）
 *
 * 零外部依赖；不提供对话式 Agent 宿主（需要对话能力请把插件装进 DSH）。
 */
import { createServer } from 'node:http'
import { createRuntime } from '../lib/runtime.js'
import { startMaintenanceTimer } from '../lib/ledger.js'
import { registerBackendApi } from '../lib/backend.js'
import { maybeAutoList } from '../lib/market.js'
import { renderStandaloneAdminHtml } from './admin-page.mjs'

const PORT = Number(process.env.PORT ?? 3000)
const HOST = process.env.HOST ?? '0.0.0.0'
const baseDir = process.cwd()

const runtime = createRuntime({ baseDir })

const routes = []
const webServer = {
  register(spec) {
    routes.push(spec)
    return () => {
      const idx = routes.indexOf(spec)
      if (idx >= 0) routes.splice(idx, 1)
    }
  },
}

const ctx = {
  get: (name) => (name === 'webServer' ? webServer : undefined),
  effect: (fn) => {
    const off = fn()
    return typeof off === 'function' ? off : () => {}
  },
  logger: console,
}

registerBackendApi(ctx, runtime, { logger: console })
maybeAutoList(runtime, console)
const stopTimer = startMaintenanceTimer(runtime, { logger: console })
const ADMIN_HTML = renderStandaloneAdminHtml()

const server = createServer(async (req, res) => {
  const path = String(req.url ?? '/').split('?')[0]
  if (req.method === 'GET' && path === '/') {
    res.writeHead(302, { location: '/shop', 'cache-control': 'no-store' })
    res.end()
    return
  }
  if (req.method === 'GET' && (path === '/admin' || path === '/admin/')) {
    const body = Buffer.from(ADMIN_HTML, 'utf8')
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': body.length, 'cache-control': 'no-store' })
    res.end(body)
    return
  }
  // 最长前缀匹配（确保 /dsh-agent-business-api、/.well-known、/webhook、/healthz、/mcp、/utp 精准命中）
  const matched = routes
    .filter((r) => path === r.path || path.startsWith(`${r.path}/`) || (r.path === '/.well-known' && path.startsWith('/.well-known/')))
    .sort((a, b) => b.path.length - a.path.length)[0]

  if (!matched) {
    const body = Buffer.from(JSON.stringify({ ok: false, code: 'NOT_FOUND', message: `未知路径：${path}` }), 'utf8')
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length })
    res.end(body)
    return
  }

  try {
    await matched.handler(req, res)
  } catch (err) {
    if (!res.destroyed && !res.writableEnded) {
      const body = Buffer.from(JSON.stringify({ ok: false, code: 'INTERNAL', message: err?.message ?? String(err) }), 'utf8')
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length })
      res.end(body)
    }
  }
})

server.listen(PORT, HOST, () => {
  console.log(`[dsh-agent-business] storefront listening on http://${HOST}:${PORT} (mode=${runtime.mode}, admin=/admin)`)
})

let shuttingDown = false
const shutdown = (signal) => {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`[dsh-agent-business] received ${signal}, shutting down gracefully...`)
  try { stopTimer?.() } catch { /* ignore */ }
  const force = setTimeout(() => process.exit(0), 10_000)
  force.unref?.()
  server.close(() => {
    clearTimeout(force)
    process.exit(0)
  })
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
