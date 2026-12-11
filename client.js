;(() => {
  // dsh-agent-business 商家后台（客户端侧）
  // 接入方式与 dsh-pet 相同：window.__ModuleLoader__ 工厂 + 右侧栏 tab 插槽。
  // 数据来自宿主侧同源 HTTP API：/dsh-agent-business-api/*（见 lib/backend.js）。

  const API_PATH = "/dsh-agent-business-api"
  const TAB_ID = "dsh-agent-business-admin"
  const TAB_KIND = "merchant-admin"

  function mountPrefixOf(baseURI) {
    if (baseURI === undefined || baseURI === "") return ""
    try {
      const url = new URL(baseURI)
      if (url.protocol !== "http:" && url.protocol !== "https:") return ""
      return url.pathname.replace(/\/+$/, "")
    } catch {
      return ""
    }
  }

  function makeFactory() {
    return (require) => {
      const module = { exports: {} }
      const react = require("react")
      const { useEffect, useState } = react
      const h = react.createElement

      const API_ROOT = mountPrefixOf(document.baseURI) + API_PATH

      async function api(path, options = {}) {
        const res = await fetch(API_ROOT + path, {
          ...options,
          headers: { "content-type": "application/json", ...(options.headers ?? {}) },
        })
        const ct = res.headers.get("content-type") ?? ""
        const data = ct.includes("json") ? await res.json() : await res.text()
        if (!res.ok) {
          const msg = data && typeof data === "object" && data.message ? data.message : "HTTP " + res.status
          throw new Error(msg)
        }
        return data
      }

      // ---------- 样式 ----------
      const CSS = `
.mam-panel{display:flex;flex-direction:column;gap:10px;padding:12px;font-size:12px;color:var(--color-text-1,#1f2329);min-height:100%;box-sizing:border-box}
.mam-panel *{box-sizing:border-box}
.mam-loading{padding:24px;text-align:center;color:var(--color-text-3,#8a919f)}
.mam-header{display:flex;align-items:center;justify-content:space-between;gap:8px}
.mam-title{font-size:15px;font-weight:600}
.mam-sub{font-size:11px;color:var(--color-text-3,#8a919f);margin-top:2px}
.mam-header-actions{display:flex;gap:6px}
.mam-btn{padding:4px 10px;border-radius:6px;border:1px solid var(--color-border-2,#d9dce1);background:transparent;cursor:pointer;font-size:12px;color:inherit}
.mam-btn:hover{border-color:var(--color-primary,#3370ff)}
.mam-btn:disabled{opacity:.5;cursor:default}
.mam-btn-primary{background:var(--color-primary,#3370ff);border-color:var(--color-primary,#3370ff);color:#fff}
.mam-msg{background:#e8f7ee;border:1px solid #b7e4c7;color:#1a7f37;padding:6px 10px;border-radius:6px}
.mam-error{background:#fff1f0;border:1px solid #ffccc7;color:#cf1322;padding:6px 10px;border-radius:6px}
.mam-stats{display:grid;grid-template-columns:repeat(4,1fr);gap:8px}
.mam-stat{background:var(--color-bg-2,#f7f8fa);border:1px solid var(--color-border-1,#e5e6eb);border-radius:8px;padding:8px 10px}
.mam-stat-label{font-size:11px;color:var(--color-text-3,#8a919f)}
.mam-stat-value{font-size:16px;font-weight:600;margin-top:2px}
.mam-tabs{display:flex;flex-wrap:wrap;gap:4px;border-bottom:1px solid var(--color-border-1,#e5e6eb);padding-bottom:6px}
.mam-tab{padding:4px 10px;border-radius:6px;border:none;background:transparent;cursor:pointer;font-size:12px;color:var(--color-text-2,#4e5969)}
.mam-tab-active{background:var(--color-primary,#3370ff);color:#fff}
.mam-section{border:1px solid var(--color-border-1,#e5e6eb);border-radius:8px;overflow:hidden}
.mam-section-title{padding:6px 10px;font-weight:600;font-size:12px;background:var(--color-bg-2,#f7f8fa);border-bottom:1px solid var(--color-border-1,#e5e6eb);display:flex;justify-content:space-between;align-items:center}
.mam-section-body{padding:8px 10px;display:flex;flex-direction:column;gap:6px}
.mam-kv{display:flex;justify-content:space-between;gap:12px;padding:2px 0;border-bottom:1px dashed var(--color-border-1,#e5e6eb)}
.mam-kv:last-child{border-bottom:none}
.mam-k{color:var(--color-text-3,#8a919f);flex:none}
.mam-v{text-align:right;word-break:break-all}
.mam-table{width:100%;border-collapse:collapse;font-size:11px}
.mam-table th,.mam-table td{padding:4px 6px;border-bottom:1px solid var(--color-border-1,#e5e6eb);text-align:left;vertical-align:top}
.mam-table th{color:var(--color-text-3,#8a919f);font-weight:500;white-space:nowrap}
.mam-empty{color:var(--color-text-3,#8a919f);padding:10px;text-align:center}
.mam-badge{display:inline-block;padding:1px 6px;border-radius:8px;font-size:10px;line-height:16px;white-space:nowrap;background:#f2f3f5;color:#4e5969}
.mam-badge-paid,.mam-badge-verified,.mam-badge-processed,.mam-badge-completed,.mam-badge-issued{background:#e8f7ee;color:#1a7f37}
.mam-badge-pending,.mam-badge-requested,.mam-badge-created,.mam-badge-received{background:#e8f1ff;color:#0d53c5}
.mam-badge-refunded,.mam-badge-open,.mam-badge-in_transit{background:#fff7e6;color:#ad6800}
.mam-badge-rejected,.mam-badge-cancelled,.mam-badge-revoked{background:#fff1f0;color:#cf1322}
.mam-badge-inactive,.mam-badge-expired{background:#f2f3f5;color:#8a919f}
.mam-bootstrap{border:1px dashed #3370ff;border-radius:8px;padding:14px;display:flex;flex-direction:column;gap:8px;background:#f5f8ff}
.mam-bootstrap-title{font-weight:600;font-size:13px}
.mam-bootstrap-desc{color:var(--color-text-2,#4e5969)}
.mam-chip{display:inline-block;padding:1px 6px;border-radius:6px;font-size:10px;background:#eef0f3;margin-right:4px}
.mam-tab-icon{width:16px;height:16px;display:block}
@media(max-width:760px){.mam-stats{grid-template-columns:repeat(2,1fr)}}
`

      function useStyle() {
        useEffect(() => {
          const tag = document.createElement("style")
          tag.dataset.mamStyle = TAB_ID
          tag.textContent = CSS
          document.head.appendChild(tag)
          return () => tag.remove()
        }, [])
      }

      // ---------- 小组件 ----------
      const timeStr = (iso) => {
        if (!iso) return "—"
        const d = new Date(iso)
        return Number.isNaN(d.getTime()) ? iso : d.toLocaleString()
      }
      const money = (v, c) => (v == null ? "—" : `${c ?? ""} ${v}`.trim())
      const short = (s, n = 10) => (s == null ? "—" : String(s).length > n ? String(s).slice(0, n) + "…" : String(s))

      const Badge = ({ status }) => h("span", { className: "mam-badge mam-badge-" + (status ?? "plain") }, status ?? "—")

      const Stat = ({ label, value }) =>
        h("div", { className: "mam-stat" }, h("div", { className: "mam-stat-label" }, label), h("div", { className: "mam-stat-value" }, value ?? "—"))

      const Section = ({ title, right, children }) =>
        h("div", { className: "mam-section" },
          h("div", { className: "mam-section-title" }, title, right ?? null),
          children)

      const Kv = ({ k, v }) => h("div", { className: "mam-kv" }, h("span", { className: "mam-k" }, k), h("span", { className: "mam-v" }, v ?? "—"))

      const Table = ({ cols, rows, empty = "暂无数据" }) =>
        !rows || rows.length === 0
          ? h("div", { className: "mam-empty" }, empty)
          : h("table", { className: "mam-table" },
              h("thead", null, h("tr", null, cols.map((c) => h("th", { key: c }, c)))),
              h("tbody", null, rows.map((r) => h("tr", { key: r.key }, r.cells.map((cell, i) => h("td", { key: i }, cell))))))

      // ---------- 视图渲染 ----------
      const VIEWS = [
        { id: "overview", label: "概览" },
        { id: "catalog", label: "商品" },
        { id: "orders", label: "订单" },
        { id: "payments", label: "收银台/支付" },
        { id: "refunds", label: "退款" },
        { id: "tickets", label: "工单" },
        { id: "deliveries", label: "交付" },
      ]

      const statDefs = [
        { k: "orders_total", label: "订单总数" },
        { k: "orders_paid", label: "已支付" },
        { k: "paid_volume", label: "已付金额" },
        { k: "open_checkouts", label: "待付收银台" },
        { k: "refunds_pending", label: "待审退款" },
        { k: "tickets_open", label: "待处理工单" },
        { k: "events_verified", label: "事件已验证" },
        { k: "events_rejected", label: "事件被拒" },
      ]

      function OverviewView({ data }) {
        const idn = data.identity ?? {}
        const rails = Array.isArray(idn.rails) ? idn.rails.map((r) => `${r.rail_id}（${r.kind}）`) : []
        const limits = data.limits ?? {}
        const warnings = Array.isArray(data.warnings) ? data.warnings : []
        return h("div", { style: { display: "flex", flexDirection: "column", gap: 10 } },
          h(Section, { title: "商家身份" },
            h("div", { className: "mam-section-body" },
              h(Kv, { k: "merchant_id", v: idn.merchant_id }),
              h(Kv, { k: "名称 / 法定名", v: `${idn.name ?? "—"} · ${idn.legal_name ?? "—"}` }),
              h(Kv, { k: "能力档位 tier", v: idn.tier }),
              h(Kv, { k: "币种 / 辖区", v: `${idn.currency ?? "—"} · ${idn.jurisdiction ?? "—"}` }),
              h(Kv, { k: "服务端点", v: idn.service_endpoint }),
              h(Kv, { k: "支付轨道", v: rails.length > 0 ? rails.join(" · ") : "（未连接）" }),
              h(Kv, { k: "AI 披露 / 客服时段", v: `${idn.ai_disclosure ? "已开启" : "未开启"} · ${idn.support_hours ?? "—"}` }))),
          h(Section, { title: "营业限额" },
            h("div", { className: "mam-section-body" },
              h(Kv, { k: "订单上限", v: limits.max_order_amount }),
              h(Kv, { k: "最大折扣", v: limits.max_discount_pct !== undefined ? `${limits.max_discount_pct}%` : "—" }),
              h(Kv, { k: "退款审批阈值", v: limits.refund_requires_approval_above }))),
          h(Section, { title: "档案与数据" },
            h("div", { className: "mam-section-body" },
              h(Kv, { k: "merchant.json", v: data.config?.merchantFile }),
              h(Kv, { k: "账本目录", v: data.config?.dataDir }),
              h(Kv, { k: "密钥来源", v: data.config?.secretSource }),
              h("a", {
                href: "https://agentbus.top",
                target: "_blank",
                rel: "noopener",
                style: { color: "#3370ff", fontSize: 12.5, textDecoration: "none" },
              }, "项目官网 agentbus.top · DSH智能体商务 ↗"))),
          warnings.length > 0
            ? h("div", { className: "mam-error" }, "校验警告：" + warnings.join("；"))
            : null)
      }

      function CatalogView({ rows: items }) {
        const [copied, setCopied] = useState(null)
        const openCard = (itemId) => {
          window.open(API_ROOT + "/cards/" + encodeURIComponent(itemId) + ".html", "_blank", "noopener")
        }
        const copyCard = async (itemId) => {
          try {
            const r = await api("/cards/" + itemId)
            const text = JSON.stringify(r.card, null, 2)
            await navigator.clipboard.writeText(text)
            setCopied(itemId)
            setTimeout(() => setCopied((c) => (c === itemId ? null : c)), 1500)
          } catch {
            /* 复制失败静默 */
          }
        }
        return h(Section, {
          title: `商品目录（${items?.length ?? 0}）`,
          right: h("span", { style: { fontSize: 11, color: "var(--color-text-3,#8a919f)" } }, "购物卡 = 买家的商品页 + 下单入口"),
        },
          h(Table, {
            cols: ["商品", "ID", "类型", "价格", "库存", "履约", "状态", "购物卡"],
            rows: (items ?? []).map((i) => ({
              key: i.item_id,
              cells: [
                i.name,
                short(i.item_id, 14),
                i.type,
                money(i.price?.amount, i.currency),
                i.stock === null ? "非固定" : i.stock,
                i.fulfillment,
                h(Badge, { status: i.status }),
                h("span", { style: { display: "inline-flex", gap: 4 } },
                  h("button", { className: "mam-btn", onClick: () => openCard(i.item_id) }, "打开卡页"),
                  h("button", { className: "mam-btn", onClick: () => copyCard(i.item_id) }, copied === i.item_id ? "已复制" : "复制卡JSON")),
              ],
            })),
          }))
      }

      function OrdersView({ rows: items }) {
        return h(Section, { title: `订单（最近 ${items?.length ?? 0} 条）` },
          h(Table, {
            cols: ["订单", "状态", "金额", "商品×数量", "渠道", "收银台", "交付", "创建时间"],
            rows: (items ?? []).map((o) => ({
              key: o.order_id,
              cells: [
                short(o.order_id, 10),
                h(Badge, { status: o.status }),
                money(o.total, o.currency),
                `${short(o.item_id, 12)} × ${o.quantity}`,
                o.channel,
                o.checkout ? h(Badge, { status: o.checkout.status }) : "—",
                o.delivery ? h(Badge, { status: o.delivery.status }) : "—",
                timeStr(o.created_at),
              ],
            })),
          }))
      }

      function PaymentsView({ checkouts, events }) {
        return h("div", { style: { display: "flex", flexDirection: "column", gap: 10 } },
          h(Section, { title: `收银台（${checkouts?.length ?? 0}）` },
            h(Table, {
              cols: ["收银台", "订单", "轨道", "金额", "状态", "创建", "支付时间"],
              rows: (checkouts ?? []).map((c) => ({
                key: c.checkout_id,
                cells: [
                  short(c.checkout_id, 10),
                  short(c.order_id, 10),
                  `${c.rail_id}（${c.kind}）`,
                  money(c.amount, c.currency),
                  h(Badge, { status: c.status }),
                  timeStr(c.created_at),
                  timeStr(c.paid_at),
                ],
              })),
            })),
          h(Section, { title: `支付事件（${events?.length ?? 0}）` },
            h(Table, {
              cols: ["事件", "订单", "金额", "状态", "尝试", "拒绝原因", "核验时间"],
              rows: (events ?? []).map((e) => ({
                key: e.event_id,
                cells: [
                  short(e.event_id, 10),
                  short(e.order_id, 10),
                  money(e.amount, e.currency),
                  h(Badge, { status: e.status }),
                  e.attempts,
                  e.reject_reason ? short(e.reject_reason, 22) : "—",
                  timeStr(e.verified_at),
                ],
              })),
            })))
      }

      function RefundsView({ rows: items }) {
        return h(Section, { title: `退款（${items?.length ?? 0}）` },
          h(Table, {
            cols: ["退款单", "订单", "金额", "需审批", "状态", "经办", "创建"],
            rows: (items ?? []).map((r) => ({
              key: r.refund_id,
              cells: [
                short(r.refund_id, 10),
                short(r.order_id, 10),
                money(r.amount, r.currency),
                r.approval_required ? "是" : "否",
                h(Badge, { status: r.status }),
                r.actor ?? "—",
                timeStr(r.created_at),
              ],
            })),
          }))
      }

      function TicketsView({ rows: items }) {
        return h(Section, { title: `工单（${items?.length ?? 0}）` },
          h(Table, {
            cols: ["工单", "主题", "订单", "状态", "创建"],
            rows: (items ?? []).map((t) => ({
              key: t.ticket_id,
              cells: [short(t.ticket_id, 10), t.subject, t.order_id ? short(t.order_id, 10) : "—", h(Badge, { status: t.status }), timeStr(t.created_at)],
            })),
          }))
      }

      function DeliveriesView({ rows: items }) {
        return h(Section, { title: `交付（${items?.length ?? 0}）` },
          h(Table, {
            cols: ["交付单", "订单", "模式", "状态", "已核销", "到期", "物流"],
            rows: (items ?? []).map((d) => ({
              key: d.delivery_id,
              cells: [
                short(d.delivery_id, 10),
                short(d.order_id, 10),
                d.mode,
                h(Badge, { status: d.status }),
                d.max_redemptions ? `${d.redemptions}/${d.max_redemptions}` : d.redemptions,
                timeStr(d.expires_at),
                d.tracking_no ? `${d.carrier ?? ""} ${d.tracking_no}`.trim() : "—",
              ],
            })),
          }))
      }

      // ---------- 主面板 ----------
      function MerchantAdminPanel() {
        useStyle()
        const [data, setData] = useState(null)
        const [lists, setLists] = useState({})
        const [view, setView] = useState("overview")
        const [error, setError] = useState(null)
        const [msg, setMsg] = useState(null)
        const [busy, setBusy] = useState(false)

        const load = async () => {
          try {
            const ov = await api("/overview")
            setData(ov)
            setError(null)
          } catch (err) {
            setError(err?.message ?? String(err))
          }
        }
        const loadList = async (name) => {
          try {
            const r = await api("/" + name)
            setLists((prev) => ({ ...prev, [name]: r }))
          } catch {
            /* 轮询失败静默，等待下一轮 */
          }
        }

        useEffect(() => {
          load()
          const timer = setInterval(load, 5000)
          return () => clearInterval(timer)
        }, [])

        useEffect(() => {
          if (view === "payments") {
            loadList("checkouts")
            loadList("events")
          } else if (view !== "overview") {
            loadList(view)
          }
        }, [view])

        const act = async (path) => {
          setBusy(true)
          setMsg(null)
          try {
            const r = await api(path, { method: "POST" })
            setMsg(r?.note ?? "操作成功")
            await load()
          } catch (err) {
            setError(err?.message ?? String(err))
          } finally {
            setBusy(false)
          }
        }

        if (!data) {
          return h("div", { className: "mam-panel" },
            h("div", { className: "mam-loading" }, error ? h("div", { className: "mam-error" }, "加载失败：" + error) : "加载中…"))
        }

        const mode = data.mode ?? "bootstrap"
        const idn = data.identity ?? null
        const stats = data.stats ?? null
        const bootstrap = mode !== "live"
        const listName = view === "payments" ? null : view
        const items = listName ? lists[listName]?.items : null

        return h("div", { className: "mam-panel" },
          h("div", { className: "mam-header" },
            h("div", null,
              h("div", { className: "mam-title" }, idn ? idn.name : "智能体商家后台"),
              h("div", { className: "mam-sub" },
                bootstrap ? "引导模式（未开店）" : `营业中 · tier ${idn?.tier ?? "—"} · ${idn?.currency ?? ""}`)),
            h("div", { className: "mam-header-actions" },
              h("button", { className: "mam-btn", onClick: () => window.open(API_ROOT + "/storefront", "_blank", "noopener") }, "买家店铺页"),
              h("button", { className: "mam-btn", disabled: busy, onClick: () => act("/refresh") }, "重读档案"),
              h("button", { className: "mam-btn mam-btn-primary", disabled: busy, onClick: () => load() }, "刷新"))),
          msg ? h("div", { className: "mam-msg" }, msg) : null,
          error ? h("div", { className: "mam-error" }, "接口错误：" + error) : null,
          bootstrap
            ? h("div", { className: "mam-bootstrap" },
                h("div", { className: "mam-bootstrap-title" }, "还没有商家档案"),
                h("div", { className: "mam-bootstrap-desc" }, "请提供商家自己的 merchant.json（可用 agentbus.top 造店），放到 DSH_MERCHANT_FILE 指向的位置，然后点「重读档案」。面板不再写入示例数据。"),
                h("div", null, h("button", { className: "mam-btn mam-btn-primary", disabled: busy, onClick: () => act("/refresh") }, "重读档案")))
            : null,
          stats
            ? h("div", { className: "mam-stats" }, statDefs.map((s) => h(Stat, { key: s.k, label: s.label, value: stats[s.k] })))
            : null,
          h("div", { className: "mam-tabs" },
            VIEWS.map((v) => h("button", {
              key: v.id,
              className: "mam-tab" + (view === v.id ? " mam-tab-active" : ""),
              onClick: () => setView(v.id),
            }, v.label))),
          view === "overview"
            ? h(OverviewView, { data })
            : view === "catalog"
              ? h(CatalogView, { rows: items })
              : view === "orders"
                ? h(OrdersView, { rows: items })
                : view === "payments"
                  ? h(PaymentsView, { checkouts: lists.checkouts?.items, events: lists.events?.items })
                  : view === "refunds"
                    ? h(RefundsView, { rows: items })
                    : view === "tickets"
                      ? h(TicketsView, { rows: items })
                      : h(DeliveriesView, { rows: items }))
      }

      // ---------- 客户端插件装配 ----------
      const name = "dsh-agent-business"
      // 必须等右侧栏的 tab 注册表与插槽服务都就绪；否则 apply 可能早于
      // sidebar-right 插件激活，`sidebarRightTabs` 取不到，面板会静默不注册。
      const inject = ["slots", "sidebarRightTabs"]
      const GUIDE_ICON = "data:image/svg+xml," + encodeURIComponent(
        "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%233370ff' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><path d='M3 9l1.5-5h15L21 9'/><path d='M3 9h18v2a3 3 0 0 1-6 0 3 3 0 0 1-6 0 3 3 0 0 1-6 0z'/><path d='M5 13v8h14v-8'/></svg>")

      function apply(ctx) {
        const tabs = ctx.get("sidebarRightTabs")
        if (!tabs || typeof tabs.register !== "function") {
          console.warn("[dsh-agent-business] sidebarRightTabs 服务不可用，商家后台面板未注册")
          return
        }
        ctx.effect(() => {
          const disposeTab = tabs.register({
            id: TAB_ID,
            kind: TAB_KIND,
            priority: "extension",
            title: () => "商家后台",
            guide: [{
              id: TAB_KIND,
              order: 400,
              title: () => "商家后台",
              description: () => "商品、订单、支付、退款与工单一屏管理",
              icon: () => h("img", { className: "mam-tab-icon", src: GUIDE_ICON, alt: "" }),
            }],
          })
          ctx.slots.inject("sidebar.right.pane.tab", function* () {
            yield ctx.slots.register(
              { name: "sidebar.right.pane.tab", key: TAB_ID, order: 100 },
              () => h(MerchantAdminPanel, {}))
          })
          return () => {
            try {
              disposeTab()
            } catch {
              /* 忽略卸载异常 */
            }
          }
        }, "dsh-agent-business: admin panel")
      }

      module.exports = { apply, inject, name }
      return module.exports
    }
  }

  window.__ModuleLoader__.load({ id: "dsh-agent-business", factory: makeFactory() })
})()
