/**
 * A2A JSON-RPC 2.0 服务端（POST /a2a）。
 *
 * 支持的方法：
 *   - `message/send`：支持 TextPart（关键词检索在售商品）与 DataPart（`{ action, arguments }`，
 *     复用 `lib/storefront-protocol.js` 的白名单与鉴权，不暴露任何管理/资金出账动作）；
 *   - `tasks/get`：查询内存保留的最近 200 条任务状态；
 *   - `tasks/cancel`：取消未终态任务；
 *   - `agent/authenticatedExtendedCard`：返回完整 Agent Card。
 *
 * @module dsh-agent-business/lib/a2a-server
 */

import { randomUUID } from 'node:crypto'
import { A2A_PATH } from './constants.js'
import { buildAgentCard } from './a2a.js'
import { STOREFRONT_ACTIONS, dispatchAction } from './storefront-protocol.js'

export { A2A_PATH }

const BY_TOOL = new Map(STOREFRONT_ACTIONS.map((a) => [a.tool, a]))
const BY_UTP = new Map(STOREFRONT_ACTIONS.map((a) => [`utp.${a.utp.replace('/', '.')}`, a]))
const MAX_TASKS = 200

const rpcResult = (id, result) => ({ jsonrpc: '2.0', id: id ?? null, result })
const rpcError = (id, code, message, data) => ({
  jsonrpc: '2.0',
  id: id ?? null,
  error: { code, message, ...(data !== undefined ? { data } : {}) },
})

function saveTask(tasks, task) {
  tasks.set(task.id, task)
  while (tasks.size > MAX_TASKS) {
    const firstKey = tasks.keys().next().value
    if (firstKey === undefined) break
    tasks.delete(firstKey)
  }
}

function makeTask({ id, contextId, state, userMessage, artifacts = [], statusMessage = null }) {
  return {
    id,
    contextId,
    status: {
      state,
      timestamp: new Date().toISOString(),
      ...(statusMessage ? { message: statusMessage } : {}),
    },
    artifacts,
    history: userMessage ? [userMessage] : [],
    kind: 'task',
  }
}

/**
 * 构造 A2A JSON-RPC 2.0 处理器。
 * 输入 `{ method, body, headers }` → `{ status, body, headers? }`。
 */
export function createA2aHandler(runtime) {
  const tasks = new Map()

  return async ({ method = 'POST', body = '', headers = {} } = {}) => {
    const m = String(method ?? 'POST').toUpperCase()
    if (m === 'GET') {
      return {
        status: 200,
        body: {
          ok: true,
          endpoint: A2A_PATH,
          protocol: 'A2A JSON-RPC 2.0',
          methods: ['message/send', 'tasks/get', 'tasks/cancel', 'agent/authenticatedExtendedCard'],
          merchant_id: runtime?.merchant?.merchant?.id ?? null,
        },
      }
    }
    if (m !== 'POST') {
      return { status: 405, headers: { allow: 'GET, POST' }, body: { ok: false, code: 'METHOD_NOT_ALLOWED' } }
    }

    let rpc
    try {
      rpc = body ? JSON.parse(body) : null
    } catch {
      return { status: 200, body: rpcError(null, -32700, 'Parse error') }
    }
    if (!rpc || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
      return { status: 200, body: rpcError(rpc?.id ?? null, -32600, 'Invalid Request') }
    }

    const params = rpc.params && typeof rpc.params === 'object' ? rpc.params : {}

    switch (rpc.method) {
      case 'agent/authenticatedExtendedCard': {
        if (!runtime?.merchant) {
          return { status: 200, body: rpcError(rpc.id, -32000, '商家档案未就绪') }
        }
        return { status: 200, body: rpcResult(rpc.id, buildAgentCard(runtime.merchant)) }
      }

      case 'tasks/get': {
        const taskId = params.id
        if (!taskId || !tasks.has(taskId)) {
          return { status: 200, body: rpcError(rpc.id, -32001, `任务不存在：${String(taskId ?? '')}`) }
        }
        return { status: 200, body: rpcResult(rpc.id, tasks.get(taskId)) }
      }

      case 'tasks/cancel': {
        const taskId = params.id
        if (!taskId || !tasks.has(taskId)) {
          return { status: 200, body: rpcError(rpc.id, -32001, `任务不存在：${String(taskId ?? '')}`) }
        }
        const t = tasks.get(taskId)
        if (['completed', 'failed', 'canceled'].includes(t.status?.state)) {
          return { status: 200, body: rpcError(rpc.id, -32002, '任务已进入终态，无法取消') }
        }
        t.status = { state: 'canceled', timestamp: new Date().toISOString() }
        saveTask(tasks, t)
        return { status: 200, body: rpcResult(rpc.id, t) }
      }

      case 'message/send': {
        if (!runtime?.ledger || !runtime?.merchant) {
          return { status: 200, body: rpcError(rpc.id, -32000, '商家档案未就绪，暂不接受 A2A 任务') }
        }
        const msg = params.message && typeof params.message === 'object' ? params.message : {}
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        const taskId = `task_${randomUUID().slice(0, 12)}`
        const contextId = typeof msg.contextId === 'string' && msg.contextId ? msg.contextId : `ctx_${randomUUID().slice(0, 12)}`

        const dataPart = parts.find((p) => p && (p.kind === 'data' || p.type === 'data') && p.data && typeof p.data === 'object')
        if (dataPart) {
          const actionName = String(dataPart.data.action ?? '')
          const action = BY_TOOL.get(actionName) ?? BY_UTP.get(actionName)
          if (!action) {
            const task = makeTask({
              id: taskId,
              contextId,
              state: 'failed',
              userMessage: msg,
              statusMessage: { role: 'agent', parts: [{ kind: 'text', text: `不支持或未开放的动作：${actionName}` }] },
            })
            saveTask(tasks, task)
            return { status: 200, body: rpcResult(rpc.id, task) }
          }
          const out = dispatchAction(runtime, action, dataPart.data.arguments ?? {}, headers)
          const ok = out.body?.ok !== false
          const task = makeTask({
            id: taskId,
            contextId,
            state: ok ? 'completed' : 'failed',
            userMessage: msg,
            artifacts: [
              {
                artifactId: `art_${randomUUID().slice(0, 8)}`,
                name: action.tool,
                parts: [{ kind: 'data', data: out.body }],
              },
            ],
            statusMessage: {
              role: 'agent',
              parts: [{ kind: 'text', text: ok ? `已执行 ${action.tool}` : (out.body?.message ?? '执行失败') }],
            },
          })
          saveTask(tasks, task)
          return { status: 200, body: rpcResult(rpc.id, task) }
        }

        const textPart = parts.find((p) => p && (p.kind === 'text' || p.type === 'text') && typeof p.text === 'string')
        const query = textPart ? textPart.text.trim() : ''
        const searchRes = runtime.ledger.searchCatalog({ query })
        const items = searchRes.items ?? searchRes.results ?? []
        const summary =
          items.length > 0
            ? `为您找到 ${items.length} 个商品：` +
              items.slice(0, 5).map((i) => `${i.name}（${i.price?.amount ?? '—'} ${i.price?.currency ?? ''}）`).join('、')
            : `暂未找到匹配「${query}」的商品，可传空关键词查看全部目录。`
        const task = makeTask({
          id: taskId,
          contextId,
          state: 'completed',
          userMessage: msg,
          artifacts: [
            {
              artifactId: `art_${randomUUID().slice(0, 8)}`,
              name: 'catalog',
              parts: [
                { kind: 'text', text: summary },
                { kind: 'data', data: { ok: true, query, items } },
              ],
            },
          ],
          statusMessage: { role: 'agent', parts: [{ kind: 'text', text: summary }] },
        })
        saveTask(tasks, task)
        return { status: 200, body: rpcResult(rpc.id, task) }
      }

      default:
        return { status: 200, body: rpcError(rpc.id, -32601, `Method not found: ${rpc.method}`) }
    }
  }
}
