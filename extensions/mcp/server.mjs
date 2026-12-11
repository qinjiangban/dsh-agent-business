#!/usr/bin/env node
/**
 * agentbus-builder MCP server（stdio，零依赖）。
 *
 * 把造店内核的三个纯函数脚本暴露成 MCP 工具，供 WorkBuddy 连接器、
 * 豆包 / Claude / Cursor 等支持 MCP 的工具调用：
 *   merchant_validate  校验 merchant.json
 *   merchant_score     五维就绪度 + UTP 8 项
 *   merchant_compile   编译多平台适配包
 *
 * 协议：JSON-RPC 2.0，按行分隔；stdout 只写协议消息，日志一律走 stderr。
 * 依赖：Python 3.10+（仅标准库）。缺失时返回结构化降级提示，指向 SKILL.md 10.1 的人工核对路径。
 *
 * 启动：node extensions/mcp/server.mjs
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { join, resolve, dirname, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'

const here = dirname(fileURLToPath(import.meta.url))
const scriptsDir = join(here, '..', 'builder', 'scripts')
const SERVER_INFO = { name: 'agentbus-builder', version: '1.0.0' }

const TOOLS = [
  {
    name: 'merchant_validate',
    description:
      '校验 merchant.json：字段、枚举、引用、档位一致性、能力虚报、UTP 六原语与六维参数。返回错误数与警告数。',
    inputSchema: {
      type: 'object',
      properties: {
        merchant_path: { type: 'string', description: 'merchant.json 的绝对路径或相对启动目录的路径' },
      },
      required: ['merchant_path'],
    },
  },
  {
    name: 'merchant_score',
    description:
      '五维就绪度评分（可发现/可理解/可交易/可履约/可审计）+ UTP 对接就绪度 8 项，输出 readiness 报告。',
    inputSchema: {
      type: 'object',
      properties: {
        merchant_path: { type: 'string', description: 'merchant.json 路径' },
        out: { type: 'string', description: '报告输出路径，默认 readiness.md（与 merchant.json 同目录）' },
      },
      required: ['merchant_path'],
    },
  },
  {
    name: 'merchant_compile',
    description: '编译多平台适配包：按 min(申报档位, 工具门槛, 平台上限) 自动降档并裁剪 UTP 原语。',
    inputSchema: {
      type: 'object',
      properties: {
        merchant_path: { type: 'string', description: 'merchant.json 路径' },
        out: { type: 'string', description: '输出目录，默认 dist' },
        platforms: { type: 'string', description: '逗号分隔的平台列表', default: 'web,wechat,weixin,douyin,api' },
      },
      required: ['merchant_path'],
    },
  },
]

let pythonCmd = null
function detectPython() {
  if (pythonCmd) return pythonCmd
  const candidates = process.platform === 'win32' ? [['python'], ['py', '-3']] : [['python3'], ['python']]
  for (const [cmd, ...pre] of candidates) {
    const r = spawnSync(cmd, [...pre, '-c', 'import sys; print(sys.version_info[0], sys.version_info[1])'], {
      encoding: 'utf8',
      timeout: 5000,
    })
    if (r.status === 0) {
      const [major, minor] = String(r.stdout).trim().split(/\s+/).map(Number)
      if (major > 3 || (major === 3 && minor >= 10)) {
        pythonCmd = { cmd, pre }
        return pythonCmd
      }
    }
  }
  return null
}

function resolveMerchant(p) {
  const abs = isAbsolute(p) ? p : resolve(process.cwd(), p)
  if (!existsSync(abs)) throw new Error(`找不到文件：${abs}`)
  if (!statSync(abs).isFile()) throw new Error(`不是文件：${abs}`)
  return abs
}

function runPython(script, args, timeoutMs = 60000) {
  return new Promise((resolvePromise) => {
    const py = detectPython()
    if (!py) {
      resolvePromise({
        ok: false,
        code: 'PYTHON_UNAVAILABLE',
        text:
          '未检测到 Python 3.10+，脚本未执行。\n' +
          '按 SKILL.md 10.1 的人工核对路径交付，并在结果中标注「未执行脚本」：\n' +
          '- 校验：按 references/01-intake.md 字段表逐项核对\n' +
          '- 评分：按 references/08-agent-readiness.md 五维权重人工核算\n' +
          '- 编译：按 references/04-platform-matrix.md 取平台上限推演\n' +
          '不要编造脚本输出。安装 Python 3.10+ 后重试即可。',
      })
      return
    }
    const child = spawn(py.cmd, [...py.pre, join(scriptsDir, script), ...args], {
      cwd: process.cwd(),
      windowsHide: true,
    })
    let out = ''
    let err = ''
    const timer = setTimeout(() => {
      child.kill()
      err += `\n[超时] 超过 ${timeoutMs / 1000}s 未完成，已终止。`
    }, timeoutMs)
    child.stdout.on('data', (d) => {
      out += d.toString()
    })
    child.stderr.on('data', (d) => {
      err += d.toString()
    })
    child.on('error', (e) => {
      clearTimeout(timer)
      resolvePromise({ ok: false, code: 'SPAWN_FAILED', text: `启动 Python 失败：${e.message}` })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      const text = [out.trim(), err.trim()].filter(Boolean).join('\n\n')
      resolvePromise({
        ok: code === 0,
        code: code === 0 ? 'OK' : `EXIT_${code}`,
        text: text.length > 12000 ? `${text.slice(0, 12000)}\n…（输出已截断）` : text || '（无输出）',
      })
    })
  })
}

async function callTool(name, args = {}) {
  const merchantPath = resolveMerchant(args.merchant_path || '')
  if (name === 'merchant_validate') {
    const r = await runPython('validate_merchant.py', [merchantPath])
    return { ...r, summary: r.ok ? '校验通过' : '校验发现问题' }
  }
  if (name === 'merchant_score') {
    const out = args.out ? resolve(process.cwd(), args.out) : join(dirname(merchantPath), 'readiness.md')
    const r = await runPython('score_readiness.py', [merchantPath, '--out', out])
    return { ...r, summary: r.ok ? `就绪度报告已写入 ${out}` : '评分失败' }
  }
  if (name === 'merchant_compile') {
    const out = args.out ? resolve(process.cwd(), args.out) : join(process.cwd(), 'dist')
    const platforms = String(args.platforms || 'web,wechat,weixin,douyin,api')
    const r = await runPython('compile_packs.py', [merchantPath, '--out', out, '--platforms', platforms])
    return { ...r, summary: r.ok ? `平台包已写入 ${out}` : '编译失败' }
  }
  throw new Error(`未知工具：${name}`)
}

function send(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function replyError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}

async function handle(msg) {
  const { id, method, params } = msg || {}
  if (method === 'initialize') {
    reply(id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
    })
    return
  }
  if (method === 'notifications/initialized' || method === 'initialized') return
  if (method === 'ping') {
    reply(id, {})
    return
  }
  if (method === 'tools/list') {
    reply(id, { tools: TOOLS })
    return
  }
  if (method === 'tools/call') {
    const name = params?.name
    const tool = TOOLS.find((t) => t.name === name)
    if (!tool) {
      replyError(id, -32602, `未知工具：${name}`)
      return
    }
    try {
      const r = await callTool(name, params?.arguments || {})
      reply(id, {
        content: [{ type: 'text', text: `${r.summary || ''}${r.summary ? '\n\n' : ''}${r.text}` }],
        isError: !r.ok,
      })
    } catch (e) {
      reply(id, { content: [{ type: 'text', text: `调用失败：${e.message}` }], isError: true })
    }
    return
  }
  if (id !== undefined) replyError(id, -32601, `不支持的方法：${method}`)
}

const rl = createInterface({ input: process.stdin })
let closed = false
let pending = 0

function maybeExit() {
  if (closed && pending === 0) process.exit(0)
}

rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try {
    msg = JSON.parse(trimmed)
  } catch {
    console.error('[agentbus-builder] 非 JSON 输入，已忽略')
    return
  }
  pending += 1
  Promise.resolve(handle(msg))
    .catch((e) => {
      console.error('[agentbus-builder] 处理失败：', e.message)
      if (msg?.id !== undefined) replyError(msg.id, -32603, e.message)
    })
    .finally(() => {
      pending -= 1
      maybeExit()
    })
})
rl.on('close', () => {
  closed = true
  maybeExit()
})

console.error(`[agentbus-builder] MCP server 已启动（Python: ${detectPython() ? 'ok' : '未找到，将降级'}）`)
