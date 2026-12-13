;(() => {
  // dsh-agent-business 商家后台（客户端侧）
  // 接入方式与 dsh-pet 相同：window.__ModuleLoader__ 工厂 + 右侧栏 tab 插槽。
  // 数据来自宿主侧同源 HTTP API：/dsh-agent-business-api/*（见 lib/backend.js）。
  //
  // 设计取向：
  // 1. 店主不是工程师——不暴露 dry_run / checkout_redirect / shipment 这类内部枚举；
  // 2. 第一眼是"今天怎么样、现在该干什么"，不是字段清单；
  // 3. 订单和商品用卡片（像电商后台），只有流水明细才用表格。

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
          const err = new Error(msg)
          err.code = data && typeof data === "object" ? data.code : undefined
          throw err
        }
        return data
      }

      // ---------- 术语：内部枚举 → 店主能看懂的话 ----------
      const T = {
        order: { draft: "待确认", created: "待付款", paid: "已付款", completed: "已完成", cancelled: "已取消", refunded: "已退款", expired: "已超时" },
        pay: { pending: "等待付款", paid: "已付款", refunded: "已退款", expired: "已超时", cancelled: "已取消" },
        deliv: { pending: "待发货", issued: "已交付", received: "已收货", revoked: "已撤销", in_transit: "运输中" },
        refund: { requested: "待你审批", processed: "已退款", rejected: "已拒绝" },
        ticket: { open: "待处理", closed: "已关闭" },
        item: { active: "在售", inactive: "已下架" },
        tier: { guided_sales: "只报价（不能下单）", checkout_redirect: "可下单收款", full_transaction: "完整交易" },
        ful: { shipment: "物流发货", download: "自动下载", account_activation: "开通权益", manual_service: "人工交付" },
        typ: { physical: "实物", digital: "数字商品", service: "服务", subscription: "订阅" },
        chan: { human: "买家自助", agent: "Agent 代购" },
        rail: { dry_run: "联调模式", alipay_aipay: "支付宝 AI 付", wechat_aipay: "微信 AI 支付", unionpay_apop: "银联云闪付", jd_a2p2: "京东 A2P2" },
        stock: { exact: "精确数字", coarse: "只显示有货/售罄", hidden: "不显示" },
      }
      const t = (group, key, fallback) => (T[group] && T[group][key]) || fallback || key || "—"

      /** 状态色调：ok 绿 / wait 蓝 / warn 橙 / bad 红 / mute 灰 */
      const toneOf = (key) => {
        if (["paid", "completed", "processed", "issued", "active", "verified", "connected", "received"].includes(key)) return "ok"
        if (["created", "pending", "requested", "draft", "open", "pending_payment"].includes(key)) return "wait"
        if (["refunded", "in_transit", "shipping", "expired"].includes(key)) return "warn"
        if (["cancelled", "rejected", "revoked", "failed", "sold_out"].includes(key)) return "bad"
        return "mute"
      }

      // ---------- 样式 ----------
      const CSS = `
.mam-panel{display:flex;flex-direction:column;gap:12px;padding:14px;font-size:13px;line-height:1.55;color:var(--color-text-1,#1f2329);min-height:100%;box-sizing:border-box}
.mam-panel *{box-sizing:border-box}
.mam-loading{padding:32px;text-align:center;color:var(--color-text-3,#8a919f)}
.mam-muted{color:var(--color-text-3,#8a919f)}
.mam-small{font-size:11.5px}

.mam-header{display:flex;align-items:flex-start;justify-content:space-between;gap:8px}
.mam-title{font-size:17px;font-weight:600;line-height:1.25;letter-spacing:-.01em}
.mam-sub{font-size:12px;color:var(--color-text-3,#8a919f);margin-top:4px;display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.mam-header-actions{display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end}

.mam-btn{padding:5px 11px;border-radius:7px;border:1px solid var(--color-border-2,#d9dce1);background:transparent;cursor:pointer;font-size:12.5px;color:inherit;white-space:nowrap;font-family:inherit;transition:all .12s}
.mam-btn:hover{border-color:var(--color-primary,#3370ff);color:var(--color-primary,#3370ff)}
.mam-btn:disabled{opacity:.45;cursor:default}
.mam-btn-primary{background:var(--color-primary,#3370ff);border-color:var(--color-primary,#3370ff);color:#fff}
.mam-btn-primary:hover{opacity:.9;color:#fff}
.mam-btn-danger{color:#cf1322;border-color:#ffccc7}
.mam-btn-danger:hover{background:#fff1f0;border-color:#cf1322;color:#cf1322}
.mam-btn-sm{padding:3px 8px;font-size:11.5px;border-radius:6px}
.mam-link{border:none;background:none;color:var(--color-primary,#3370ff);cursor:pointer;font-size:12.5px;padding:0;font-family:inherit}

.mam-msg{background:#e8f7ee;border:1px solid #b7e4c7;color:#1a7f37;padding:8px 11px;border-radius:8px}
.mam-error{background:#fff1f0;border:1px solid #ffccc7;color:#cf1322;padding:8px 11px;border-radius:8px}
.mam-warn{background:#fff7e6;border:1px solid #ffe0a3;color:#ad6800;padding:9px 11px;border-radius:8px;display:flex;gap:8px;align-items:flex-start}

.mam-hero{border:1px solid var(--color-border-1,#e5e6eb);border-radius:12px;padding:14px;background:linear-gradient(180deg,#fbfcfe,#fff)}
.mam-hero-top{display:flex;align-items:flex-end;justify-content:space-between;gap:12px;flex-wrap:wrap}
.mam-hero-main{display:flex;gap:22px;flex-wrap:wrap}
.mam-metric-label{font-size:11.5px;color:var(--color-text-3,#8a919f);margin-bottom:2px}
.mam-metric-value{font-size:24px;font-weight:650;letter-spacing:-.02em;line-height:1.15}
.mam-metric-value.mam-sm{font-size:18px}
.mam-metric-unit{font-size:12px;color:var(--color-text-3,#8a919f);font-weight:400;margin-left:3px}

.mam-spark{display:flex;align-items:flex-end;gap:4px;height:44px;margin-top:12px}
.mam-spark-col{flex:1;display:flex;flex-direction:column;align-items:center;gap:3px;height:100%;justify-content:flex-end}
.mam-spark-bar{width:100%;max-width:26px;border-radius:3px 3px 0 0;background:#dfe3e8;min-height:2px;transition:background .12s}
.mam-spark-bar-on{background:var(--color-primary,#3370ff)}
.mam-spark-day{font-size:9.5px;color:var(--color-text-3,#8a919f);line-height:1}

.mam-todos{display:grid;grid-template-columns:repeat(auto-fit,minmax(92px,1fr));gap:8px}
.mam-todo{border:1px solid var(--color-border-1,#e5e6eb);border-radius:10px;padding:10px 11px;cursor:pointer;text-align:left;font:inherit;color:inherit;background:var(--color-bg-1,#fff);transition:all .12s}
.mam-todo:hover{border-color:var(--color-primary,#3370ff);box-shadow:0 2px 8px rgba(51,112,255,.08)}
.mam-todo-hot{background:#fffaf2;border-color:#ffe0a3}
.mam-todo-zero{opacity:.5}
.mam-todo-n{font-size:20px;font-weight:650;line-height:1.15;letter-spacing:-.01em}
.mam-todo-hot .mam-todo-n{color:#ad6800}
.mam-todo-label{font-size:11.5px;color:var(--color-text-3,#8a919f);margin-top:2px}

.mam-health{display:flex;flex-direction:column;gap:1px}
.mam-health-row{display:flex;align-items:center;gap:9px;padding:9px 0;border-bottom:1px solid #f0f1f3;font-size:12.5px}
.mam-health-row:last-child{border-bottom:none}
.mam-health-name{flex:none;width:70px;color:var(--color-text-3,#8a919f)}
.mam-health-val{flex:1;min-width:0}
.mam-health-act{flex:none}

.mam-dot{display:inline-block;width:7px;height:7px;border-radius:50%;flex:none}
.mam-dot-ok{background:#1a7f37}
.mam-dot-wait{background:#3370ff}
.mam-dot-warn{background:#fa8c16}
.mam-dot-bad{background:#cf1322}
.mam-dot-mute{background:#c9cdd4}

.mam-cards{display:flex;flex-direction:column;gap:8px}
.mam-card{border:1px solid var(--color-border-1,#e5e6eb);border-radius:10px;padding:11px 12px;background:var(--color-bg-1,#fff);transition:border-color .12s}
.mam-card:hover{border-color:#c9cdd4}
.mam-card-top{display:flex;align-items:baseline;justify-content:space-between;gap:10px}
.mam-card-title{font-weight:600;font-size:13px;line-height:1.35;word-break:break-word}
.mam-card-amount{font-size:14px;font-weight:650;white-space:nowrap;letter-spacing:-.01em}
.mam-card-meta{display:flex;align-items:center;gap:6px;margin-top:6px;font-size:11.5px;color:var(--color-text-3,#8a919f);flex-wrap:wrap}
.mam-card-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:9px}
.mam-actions{display:inline-flex;gap:5px;flex-wrap:wrap}

.mam-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(158px,1fr));gap:8px}

.mam-bar-wrap{margin-top:8px}
.mam-bar{height:4px;border-radius:2px;background:#eef0f3;overflow:hidden}
.mam-bar-fill{height:100%;border-radius:2px;transition:width .2s}
.mam-bar-ok{background:#1a7f37}
.mam-bar-warn{background:#fa8c16}
.mam-bar-bad{background:#cf1322}
.mam-bar-label{font-size:11px;color:var(--color-text-3,#8a919f);margin-top:4px}

.mam-section{border:1px solid var(--color-border-1,#e5e6eb);border-radius:10px;overflow:hidden}
.mam-section-title{padding:9px 12px;font-weight:600;font-size:12.5px;background:var(--color-bg-2,#fafbfc);border-bottom:1px solid var(--color-border-1,#e5e6eb);display:flex;justify-content:space-between;align-items:center;gap:8px}
.mam-section-body{padding:10px 12px;display:flex;flex-direction:column;gap:7px}
.mam-kv{display:flex;justify-content:space-between;gap:12px;font-size:12.5px;padding:2px 0}
.mam-k{color:var(--color-text-3,#8a919f);flex:none}
.mam-v{text-align:right;word-break:break-all}
.mam-empty{padding:26px 14px;text-align:center;color:var(--color-text-3,#8a919f);line-height:1.9;font-size:12.5px}
.mam-empty-title{font-size:13.5px;color:var(--color-text-2,#4e5969);font-weight:600;margin-bottom:4px}

.mam-tabs{display:flex;flex-wrap:wrap;align-items:center;gap:1px;border-bottom:1px solid var(--color-border-1,#e5e6eb);padding-bottom:7px}
.mam-tab{padding:5px 10px;border-radius:7px;border:none;background:transparent;cursor:pointer;font-size:12.5px;color:var(--color-text-2,#4e5969);font-family:inherit;transition:all .12s}
.mam-tab:hover{background:var(--color-bg-2,#f2f3f5)}
.mam-tab-active,.mam-tab-active:hover{background:var(--color-primary,#3370ff);color:#fff}
.mam-tab-dot{display:inline-block;width:5px;height:5px;border-radius:50%;background:#f5222d;margin-left:4px;vertical-align:2px}
.mam-sep{width:1px;height:14px;background:var(--color-border-2,#e5e6eb);margin:0 5px}

.mam-table{width:100%;border-collapse:collapse;font-size:11.5px}
.mam-table th,.mam-table td{padding:6px 8px;border-bottom:1px solid #f0f1f3;text-align:left;vertical-align:top}
.mam-table th{color:var(--color-text-3,#8a919f);font-weight:500;white-space:nowrap;background:var(--color-bg-2,#fafbfc)}
.mam-table tr:last-child td{border-bottom:none}
.mam-code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;background:#f2f3f5;padding:1px 5px;border-radius:4px;font-size:11px}

.mam-form{display:grid;grid-template-columns:1fr 1fr;gap:9px}
.mam-form-full{grid-column:1 / -1}
.mam-field{display:flex;flex-direction:column;gap:4px}
.mam-field-label{font-size:11.5px;color:var(--color-text-3,#8a919f)}
.mam-input,.mam-select{padding:6px 9px;border:1px solid var(--color-border-2,#d9dce1);border-radius:7px;font-size:12.5px;background:var(--color-bg-1,#fff);color:inherit;font-family:inherit;width:100%}
.mam-input:focus,.mam-select:focus{outline:none;border-color:var(--color-primary,#3370ff)}
.mam-form-actions{display:flex;gap:6px;justify-content:flex-end;grid-column:1 / -1;margin-top:2px}
.mam-hint{font-size:11.5px;color:var(--color-text-3,#8a919f);line-height:1.7}

.mam-bootstrap{border:1px dashed #a8c1ff;border-radius:12px;padding:16px;display:flex;flex-direction:column;gap:9px;background:#f7faff}
.mam-bootstrap-title{font-weight:600;font-size:14px}
.mam-bootstrap-desc{color:var(--color-text-2,#4e5969);line-height:1.8;font-size:12.5px}
.mam-tab-icon{width:16px;height:16px;display:block}
.mam-scroll{max-height:56vh;overflow:auto}
@media(max-width:420px){.mam-form{grid-template-columns:1fr}.mam-hero-main{gap:16px}}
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

      // ---------- 基础组件 ----------
      const timeStr = (iso) => {
        if (!iso) return "—"
        const d = new Date(iso)
        return Number.isNaN(d.getTime()) ? iso : d.toLocaleString()
      }
      const ago = (iso) => {
        if (!iso) return "—"
        const d = new Date(iso)
        if (Number.isNaN(d.getTime())) return iso
        const diff = Date.now() - d.getTime()
        if (diff < 60_000) return "刚刚"
        if (diff < 3600_000) return Math.floor(diff / 60_000) + " 分钟前"
        if (diff < 86400_000) return Math.floor(diff / 3600_000) + " 小时前"
        if (diff < 7 * 86400_000) return Math.floor(diff / 86400_000) + " 天前"
        return d.toLocaleDateString()
      }
      const money = (v, c) => (v == null ? "—" : `${c && c !== "CNY" ? c + " " : "¥"}${v}`)
      const short = (s, n = 10) => (s == null ? "—" : String(s).length > n ? String(s).slice(0, n) + "…" : String(s))

      const Dot = ({ tone }) => h("span", { className: "mam-dot mam-dot-" + (tone ?? "mute") })

      /** 状态标签：色点 + 中文 */
      const Status = ({ group, value }) =>
        h("span", { style: { display: "inline-flex", alignItems: "center", gap: 5 } },
          h(Dot, { tone: toneOf(value) }),
          h("span", null, t(group, value)))

      const Metric = ({ label, value, unit, small }) =>
        h("div", null,
          h("div", { className: "mam-metric-label" }, label),
          h("div", { className: "mam-metric-value" + (small ? " mam-sm" : "") },
            value,
            unit ? h("span", { className: "mam-metric-unit" }, unit) : null))

      const Section = ({ title, right, children }) =>
        h("div", { className: "mam-section" },
          h("div", { className: "mam-section-title" }, h("span", null, title), right ?? null),
          children)

      const Kv = ({ k, v }) => h("div", { className: "mam-kv" }, h("span", { className: "mam-k" }, k), h("span", { className: "mam-v" }, v ?? "—"))

      const Field = ({ label, children, full }) =>
        h("label", { className: "mam-field" + (full ? " mam-form-full" : "") },
          h("span", { className: "mam-field-label" }, label), children)

      const Empty = ({ title, desc }) =>
        h("div", { className: "mam-empty" },
          title ? h("div", { className: "mam-empty-title" }, title) : null,
          h("div", null, desc ?? "暂无数据"))

      /** 近 7 天营收柱状图（没有图表库，纯 div 高度）。 */
      const Spark = ({ daily }) => {
        const days = Array.isArray(daily) ? daily : []
        if (days.length === 0) return null
        const max = Math.max(...days.map((d) => Number(d.revenue) || 0), 1)
        const today = new Date().toISOString().slice(0, 10)
        return h("div", { className: "mam-spark" },
          days.map((d) => {
            const v = Number(d.revenue) || 0
            const pct = Math.max(2, Math.round((v / max) * 100))
            return h("div", { className: "mam-spark-col", key: d.date, title: `${d.date} · ${money(d.revenue)} · ${d.orders} 单` },
              h("div", { className: "mam-spark-bar" + (d.date === today ? " mam-spark-bar-on" : ""), style: { height: pct + "%" } }),
              h("div", { className: "mam-spark-day" }, d.date.slice(5).replace("-", "/")))
          }))
      }

      // ---------- 视图 ----------
      const TAB_GROUPS = [
        { label: "经营", tabs: ["overview", "catalog", "orders"] },
        { label: "资金", tabs: ["payments", "refunds"] },
        { label: "履约", tabs: ["deliveries", "tickets"] },
        { label: "系统", tabs: ["audit", "settings"] },
      ]
      const TAB_LABEL = {
        overview: "概览", catalog: "商品", orders: "订单", payments: "收款",
        refunds: "退款", deliveries: "交付", tickets: "工单", audit: "流水", settings: "设置",
      }

      function OverviewView({ data, go }) {
        const idn = data.identity ?? {}
        const stats = data.stats ?? {}
        const limits = data.limits ?? {}
        const daily = Array.isArray(data.daily) ? data.daily : []
        const warnings = Array.isArray(data.warnings) ? data.warnings : []
        const rails = Array.isArray(idn.rails) ? idn.rails : []
        const [showTech, setShowTech] = useState(false)

        const today = daily.length > 0 ? daily[daily.length - 1] : { revenue: 0, orders: 0 }
        const dryOnly = rails.length > 0 && rails.every((r) => r.kind === "dry_run")
        const todoCount = (stats.to_ship || 0) + (stats.refunds_pending || 0) + (stats.tickets_open || 0)

        return h("div", { style: { display: "flex", flexDirection: "column", gap: 12 } },
          h("div", { className: "mam-hero" },
            h("div", { className: "mam-hero-top" },
              h("div", { className: "mam-hero-main" },
                h(Metric, { label: "今日营收", value: money(today.revenue) }),
                h(Metric, { label: "今日订单", value: today.orders ?? 0, unit: "笔" }),
                h(Metric, { label: "待你处理", value: todoCount, unit: "件", small: true })),
              h("button", { className: "mam-link", type: "button", onClick: () => go("orders") }, "看订单 →")),
            h(Spark, { daily })),

          h("div", null,
            h("div", { className: "mam-muted mam-small", style: { marginBottom: 7 } }, "现在要处理的"),
            h("div", { className: "mam-todos" },
              h("button", { className: "mam-todo" + (stats.to_ship > 0 ? " mam-todo-hot" : " mam-todo-zero"), type: "button", onClick: () => go("orders") },
                h("div", { className: "mam-todo-n" }, stats.to_ship ?? 0), h("div", { className: "mam-todo-label" }, "笔待发货")),
              h("button", { className: "mam-todo" + (stats.refunds_pending > 0 ? " mam-todo-hot" : " mam-todo-zero"), type: "button", onClick: () => go("refunds") },
                h("div", { className: "mam-todo-n" }, stats.refunds_pending ?? 0), h("div", { className: "mam-todo-label" }, "笔退款待批")),
              h("button", { className: "mam-todo" + (stats.low_stock > 0 ? " mam-todo-hot" : " mam-todo-zero"), type: "button", onClick: () => go("catalog") },
                h("div", { className: "mam-todo-n" }, stats.low_stock ?? 0), h("div", { className: "mam-todo-label" }, "个商品快没了")),
              h("button", { className: "mam-todo" + (stats.tickets_open > 0 ? " mam-todo-hot" : " mam-todo-zero"), type: "button", onClick: () => go("tickets") },
                h("div", { className: "mam-todo-n" }, stats.tickets_open ?? 0), h("div", { className: "mam-todo-label" }, "个工单待回")))),

          dryOnly
            ? h("div", { className: "mam-warn" },
                h("span", null, "⚠"),
                h("div", null,
                  h("div", { style: { fontWeight: 600 } }, "现在收不到真钱"),
                  h("div", { style: { marginTop: 2 } }, "店铺跑在联调模式：下单、付款、交付都能走通，但资金是模拟的。接真实收款需要配置支付宝等支付通道。"),
                  h("button", { className: "mam-link", type: "button", style: { marginTop: 6 }, onClick: () => go("settings") }, "去设置看怎么接 →")))
            : null,

          warnings.length > 0 ? h("div", { className: "mam-error" }, "档案有问题：" + warnings.join("；")) : null,

          h(Section, { title: "店铺健康" },
            h("div", { className: "mam-section-body", style: { paddingTop: 4, paddingBottom: 4 } },
              h("div", { className: "mam-health" },
                h("div", { className: "mam-health-row" },
                  h(Dot, { tone: dryOnly ? "warn" : rails.length ? "ok" : "bad" }),
                  h("span", { className: "mam-health-name" }, "收款"),
                  h("span", { className: "mam-health-val" },
                    rails.length === 0 ? "没有可用通道" : dryOnly ? "联调模式，收不到真钱" : rails.map((r) => t("rail", r.kind)).join(" · ")),
                  h("button", { className: "mam-link mam-small mam-health-act", type: "button", onClick: () => go("settings") }, "查看")),
                h("div", { className: "mam-health-row" },
                  h(Dot, { tone: idn.service_endpoint ? "ok" : "warn" }),
                  h("span", { className: "mam-health-name" }, "公网地址"),
                  h("span", { className: "mam-health-val" }, idn.service_endpoint ? short(idn.service_endpoint, 30) : "未配置，买家访问不到"),
                  h("button", { className: "mam-link mam-small mam-health-act", type: "button", onClick: () => go("settings") }, "查看")),
                h("div", { className: "mam-health-row" },
                  h(Dot, { tone: (stats.low_stock || 0) > 0 ? "warn" : "ok" }),
                  h("span", { className: "mam-health-name" }, "库存"),
                  h("span", { className: "mam-health-val" },
                    (stats.low_stock || 0) > 0 ? `${stats.low_stock} 个商品快卖完了` : "都还够卖"),
                  h("button", { className: "mam-link mam-small mam-health-act", type: "button", onClick: () => go("catalog") }, "查看")),
                h("div", { className: "mam-health-row" },
                  h(Dot, { tone: "ok" }),
                  h("span", { className: "mam-health-name" }, "数据"),
                  h("span", { className: "mam-health-val" }, `保留 ${idn.retention_days ?? 180} 天，买家信息已加密`))))),

          h(Section, { title: "店铺能力" },
            h("div", { className: "mam-section-body" },
              h(Kv, { k: "能做到", v: t("tier", idn.tier) }),
              h(Kv, { k: "单笔上限", v: money(limits.max_order_amount) }),
              h(Kv, { k: "最大折扣", v: limits.max_discount_pct !== undefined ? `${limits.max_discount_pct}%` : "—" }),
              h(Kv, { k: "退款需你确认", v: `超过 ${money(limits.refund_requires_approval_above)}；Agent 发起的全部要确认` }))),

          h("div", null,
            h("button", { className: "mam-btn mam-btn-sm", type: "button", onClick: () => setShowTech((v) => !v) },
              showTech ? "收起技术信息" : "技术信息"),
            showTech
              ? h("div", { style: { marginTop: 9 } },
                  h(Section, { title: "档案与运行" },
                    h("div", { className: "mam-section-body" },
                      h(Kv, { k: "商家 ID", v: idn.merchant_id }),
                      h(Kv, { k: "法定名", v: idn.legal_name }),
                      h(Kv, { k: "档案文件", v: data.config?.merchantFile }),
                      h(Kv, { k: "账本目录", v: data.config?.dataDir }),
                      h(Kv, { k: "签名密钥", v: data.config?.secretSource }))))
              : null),

          h("div", { style: { textAlign: "right" } },
            h("a", { href: "https://agentbus.top", target: "_blank", rel: "noopener", style: { color: "#3370ff", fontSize: 11.5, textDecoration: "none" } }, "agentbus.top ↗")))
      }

      function CatalogView({ rows: items, onChanged }) {
        const [copied, setCopied] = useState(null)
        const [adding, setAdding] = useState(false)
        const [form, setForm] = useState({ name: "", price: "", stock: "", kind: "physical", file_url: "" })
        const [saving, setSaving] = useState(false)
        const [err, setErr] = useState(null)

        const openCard = (id) => window.open(API_ROOT + "/cards/" + encodeURIComponent(id) + ".html", "_blank", "noopener")
        const copyCard = async (id) => {
          try {
            const r = await api("/cards/" + id)
            await navigator.clipboard.writeText(JSON.stringify(r.card, null, 2))
            setCopied(id)
            setTimeout(() => setCopied((c) => (c === id ? null : c)), 1500)
          } catch {
            /* 静默 */
          }
        }
        const submit = async () => {
          setErr(null)
          if (!form.name.trim()) return setErr("商品名必填")
          if (!form.price.trim()) return setErr("价格必填")
          setSaving(true)
          try {
            const body = { name: form.name.trim(), price: form.price.trim(), kind: form.kind }
            if (form.stock.trim() !== "") body.stock = Number(form.stock)
            if (form.kind === "digital" && form.file_url.trim()) body.file_url = form.file_url.trim()
            await api("/catalog/items", { method: "POST", body: JSON.stringify(body) })
            setForm({ name: "", price: "", stock: "", kind: "physical", file_url: "" })
            setAdding(false)
            await onChanged()
          } catch (e) {
            setErr(e?.message ?? String(e))
          } finally {
            setSaving(false)
          }
        }

        const stockBar = (i) => {
          if (i.stock === null) return h("div", { className: "mam-bar-label", style: { marginTop: 8 } }, "不限量")
          const pct = i.stock > 0 ? Math.round(((i.available ?? 0) / i.stock) * 100) : 0
          const tone = pct <= 20 ? "bad" : pct <= 50 ? "warn" : "ok"
          return h("div", { className: "mam-bar-wrap" },
            h("div", { className: "mam-bar" }, h("div", { className: "mam-bar-fill mam-bar-" + tone, style: { width: pct + "%" } })),
            h("div", { className: "mam-bar-label" }, `还剩 ${i.available} 件（共 ${i.stock}）`))
        }

        return h("div", { style: { display: "flex", flexDirection: "column", gap: 11 } },
          h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 } },
            h("div", { className: "mam-muted mam-small" }, `${items?.length ?? 0} 个商品在卖`),
            h("button", { className: "mam-btn mam-btn-primary mam-btn-sm", type: "button", onClick: () => setAdding((v) => !v) },
              adding ? "取消" : "+ 上新")),

          adding
            ? h(Section, { title: "上新品" },
                h("div", { className: "mam-section-body" },
                  h("div", { className: "mam-form" },
                    h(Field, { label: "叫什么 *" }, h("input", { className: "mam-input", value: form.name, placeholder: "耶加雪菲 200g", onChange: (e) => setForm({ ...form, name: e.target.value }) })),
                    h(Field, { label: "卖多少钱 *" }, h("input", { className: "mam-input", value: form.price, placeholder: "98", onChange: (e) => setForm({ ...form, price: e.target.value }) })),
                    h(Field, { label: "有多少货（留空=不限）" }, h("input", { className: "mam-input", value: form.stock, placeholder: "20", onChange: (e) => setForm({ ...form, stock: e.target.value }) })),
                    h(Field, { label: "这是" }, h("select", { className: "mam-select", value: form.kind, onChange: (e) => setForm({ ...form, kind: e.target.value }) },
                      h("option", { value: "physical" }, "实物，要发货"),
                      h("option", { value: "digital" }, "数字商品，付款后下载"),
                      h("option", { value: "service" }, "服务，你人工交付"),
                      h("option", { value: "subscription" }, "订阅，开通权益"))),
                    form.kind === "digital"
                      ? h(Field, { label: "文件放在哪（你的网盘/CDN 地址）", full: true },
                          h("input", { className: "mam-input", value: form.file_url, placeholder: "https://cdn.example.com/file.pdf", onChange: (e) => setForm({ ...form, file_url: e.target.value }) }))
                      : null,
                    err ? h("div", { className: "mam-form-full mam-error" }, err) : null,
                    h("div", { className: "mam-form-actions" },
                      h("button", { className: "mam-btn", type: "button", onClick: () => { setAdding(false); setErr(null) } }, "取消"),
                      h("button", { className: "mam-btn mam-btn-primary", type: "button", disabled: saving, onClick: submit }, saving ? "保存中…" : "上架"))),
                  h("div", { className: "mam-hint" }, "上架后立刻能卖，不用重启。买家会看到一张商品卡。")))
            : null,

          (items ?? []).length === 0
            ? h(Empty, { title: "还没有商品", desc: "点右上角「+ 上新」加第一个，或者直接跟 Agent 说「上一个 XX，卖多少钱」。" })
            : h("div", { className: "mam-grid" },
                (items ?? []).map((i) =>
                  h("div", { className: "mam-card", key: i.item_id },
                    h("div", { className: "mam-card-top" },
                      h("div", { className: "mam-card-title" }, i.name),
                      h("div", { className: "mam-card-amount" }, money(i.price?.amount, i.currency))),
                    h("div", { className: "mam-card-meta" },
                      h("span", null, t("typ", i.type)),
                      h("span", null, "·"),
                      h("span", null, t("ful", i.fulfillment)),
                      i.status !== "active" ? h(Status, { group: "item", value: i.status }) : null),
                    stockBar(i),
                    h("div", { className: "mam-card-foot" },
                      h("span", { className: "mam-muted mam-small" }, short(i.item_id, 12)),
                      h("span", { className: "mam-actions" },
                        h("button", { className: "mam-btn mam-btn-sm", type: "button", onClick: () => openCard(i.item_id) }, "看卡页"),
                        h("button", { className: "mam-btn mam-btn-sm", type: "button", onClick: () => copyCard(i.item_id) }, copied === i.item_id ? "已复制" : "复制卡片")))))))
      }

      function OrdersView({ rows: items, onChanged }) {
        const [busy, setBusy] = useState(null)
        const [err, setErr] = useState(null)
        const run = async (key, path, body) => {
          setBusy(key)
          setErr(null)
          try {
            await api(path, { method: "POST", body: body ? JSON.stringify(body) : undefined })
            await onChanged()
          } catch (e) {
            setErr(e?.message ?? String(e))
          } finally {
            setBusy(null)
          }
        }
        const ship = (o) => {
          const no = window.prompt("快递单号（如 SF1234567890）")
          if (!no) return
          const carrier = window.prompt("哪家快递？（如 顺丰）", "顺丰") || undefined
          run(o.order_id, `/orders/${encodeURIComponent(o.order_id)}/ship`, { tracking_no: no, carrier })
        }
        const cancel = (o) => {
          if (!window.confirm(`取消这笔订单？\n\n${o.order_id}\n\n买家还没付款，取消后库存会释放。`)) return
          run(o.order_id, `/orders/${encodeURIComponent(o.order_id)}/cancel`, {})
        }
        const confirm = (o) => {
          if (!window.confirm(`确认买家已经收到货？\n\n${o.order_id}\n\n确认后订单完结。`)) return
          run(o.order_id, `/orders/${encodeURIComponent(o.order_id)}/confirm`)
        }

        const canShip = (o) => o.status === "paid" && (!o.delivery || o.delivery.status === "pending")
        const canCancel = (o) => o.status === "created" || o.status === "draft"
        const canConfirm = (o) => o.status === "paid" && o.delivery && o.delivery.status === "issued"

        return h("div", { style: { display: "flex", flexDirection: "column", gap: 11 } },
          err ? h("div", { className: "mam-error" }, err) : null,
          h("div", { className: "mam-muted mam-small" }, `最近 ${items?.length ?? 0} 笔`),
          (items ?? []).length === 0
            ? h(Empty, { title: "还没有订单", desc: "把商品卡页链接发给买家，或让 Agent 在对话里推荐；下单后会出现在这里。" })
            : h("div", { className: "mam-cards" },
                (items ?? []).map((o) =>
                  h("div", { className: "mam-card", key: o.order_id },
                    h("div", { className: "mam-card-top" },
                      h("div", { className: "mam-card-title" }, `${o.item_name ?? short(o.item_id, 14)} × ${o.quantity}`),
                      h("div", { className: "mam-card-amount" }, money(o.total, o.currency))),
                    h("div", { className: "mam-card-meta" },
                      h(Status, { group: "order", value: o.status }),
                      o.delivery ? h("span", null, "·") : null,
                      o.delivery ? h(Status, { group: "deliv", value: o.delivery.status }) : null,
                      h("span", null, "·"),
                      h("span", null, t("chan", o.channel)),
                      o.buyer?.contact ? h("span", null, "·") : null,
                      o.buyer?.contact ? h("span", null, short(o.buyer.contact, 18)) : null),
                    h("div", { className: "mam-card-foot" },
                      h("span", { className: "mam-muted mam-small" }, ago(o.created_at)),
                      h("span", { className: "mam-actions" },
                        canShip(o) ? h("button", { className: "mam-btn mam-btn-sm mam-btn-primary", type: "button", disabled: busy === o.order_id, onClick: () => ship(o) }, busy === o.order_id ? "处理中…" : "去发货") : null,
                        canConfirm(o) ? h("button", { className: "mam-btn mam-btn-sm", type: "button", disabled: busy === o.order_id, onClick: () => confirm(o) }, "确认收货") : null,
                        canCancel(o) ? h("button", { className: "mam-btn mam-btn-sm mam-btn-danger", type: "button", disabled: busy === o.order_id, onClick: () => cancel(o) }, "取消") : null))))))
      }

      function PaymentsView({ checkouts, events }) {
        return h("div", { style: { display: "flex", flexDirection: "column", gap: 11 } },
          h(Section, { title: "收款记录" },
            (checkouts ?? []).length === 0
              ? h(Empty, { desc: "还没有人下单付款。" })
              : h("div", { className: "mam-section-body" },
                  (checkouts ?? []).map((c) =>
                    h("div", { className: "mam-kv", key: c.checkout_id },
                      h("span", { className: "mam-k" }, short(c.order_id, 12)),
                      h("span", { className: "mam-v" },
                        h(Status, { group: "pay", value: c.status }),
                        h("span", { className: "mam-muted", style: { marginLeft: 8 } }, money(c.amount, c.currency)),
                        h("span", { className: "mam-muted mam-small", style: { marginLeft: 8 } }, ago(c.created_at))))))),
          h(Section, { title: "支付回调" },
            (events ?? []).length === 0
              ? h(Empty, { desc: "支付渠道还没回调过。" })
              : h("div", { className: "mam-section-body" },
                  (events ?? []).map((e) =>
                    h("div", { className: "mam-kv", key: e.event_id },
                      h("span", { className: "mam-k" }, short(e.order_id, 12)),
                      h("span", { className: "mam-v" },
                        h(Status, { group: "pay", value: e.status }),
                        h("span", { className: "mam-muted", style: { marginLeft: 8 } }, money(e.amount, e.currency)),
                        e.reject_reason ? h("div", { className: "mam-small", style: { color: "#cf1322" } }, short(e.reject_reason, 40)) : null))))))
      }

      function RefundsView({ rows: items, onChanged }) {
        const [busy, setBusy] = useState(null)
        const [err, setErr] = useState(null)
        const issue = async (r) => {
          const ok = window.confirm(
            `确认给这笔退款出账？\n\n订单：${r.order_id}\n金额：${r.amount} ${r.currency ?? ""}\n\n出账后订单变成"已退款"，已交付的下载/权益会被撤销。\n真实资金退回由支付渠道完成，插件只记账。`,
          )
          if (!ok) return
          setBusy(r.refund_id)
          setErr(null)
          try {
            await api(`/refunds/${encodeURIComponent(r.refund_id)}/issue`, { method: "POST" })
            await onChanged()
          } catch (e) {
            setErr(e?.message ?? String(e))
          } finally {
            setBusy(null)
          }
        }
        return h("div", { style: { display: "flex", flexDirection: "column", gap: 11 } },
          err ? h("div", { className: "mam-error" }, err) : null,
          h("div", { className: "mam-muted mam-small" }, `${items?.length ?? 0} 笔退款`),
          (items ?? []).length === 0
            ? h(Empty, { title: "没有退款", desc: "买家申请退款后会出现在这里，你确认后点「同意退款」出账。" })
            : h("div", { className: "mam-cards" },
                (items ?? []).map((r) =>
                  h("div", { className: "mam-card", key: r.refund_id },
                    h("div", { className: "mam-card-top" },
                      h("div", { className: "mam-card-title" }, "退款"),
                      h("div", { className: "mam-card-amount" }, money(r.amount, r.currency))),
                    h("div", { className: "mam-card-meta" },
                      h(Status, { group: "refund", value: r.status }),
                      h("span", null, "·"),
                      h("span", null, "订单 " + short(r.order_id, 12)),
                      r.approval_required ? h("span", { style: { color: "#ad6800" } }, "· 需要你确认") : null),
                    h("div", { className: "mam-card-foot" },
                      h("span", { className: "mam-muted mam-small" }, ago(r.created_at)),
                      r.status === "requested"
                        ? h("button", { className: "mam-btn mam-btn-sm mam-btn-danger", type: "button", disabled: busy === r.refund_id, onClick: () => issue(r) },
                            busy === r.refund_id ? "处理中…" : "同意退款")
                        : null)))))
      }

      function DeliveriesView({ rows: items }) {
        return h("div", { style: { display: "flex", flexDirection: "column", gap: 11 } },
          h("div", { className: "mam-muted mam-small" }, `${items?.length ?? 0} 笔交付`),
          (items ?? []).length === 0
            ? h(Empty, { title: "还没有交付", desc: "数字商品付款后会自动签发下载链接；实物订单在「订单」里点发货。" })
            : h("div", { className: "mam-cards" },
                (items ?? []).map((d) =>
                  h("div", { className: "mam-card", key: d.delivery_id },
                    h("div", { className: "mam-card-top" },
                      h("div", { className: "mam-card-title" }, t("ful", d.mode, d.mode)),
                      h(Status, { group: "deliv", value: d.status })),
                    h("div", { className: "mam-card-meta" },
                      h("span", null, "订单 " + short(d.order_id, 12)),
                      d.tracking_no ? h("span", null, "· " + `${d.carrier ?? ""} ${d.tracking_no}`.trim()) : null,
                      d.max_redemptions ? h("span", null, `· 已下载 ${d.redemptions}/${d.max_redemptions} 次`) : null),
                    d.expires_at ? h("div", { className: "mam-muted mam-small", style: { marginTop: 6 } }, "链接有效至 " + timeStr(d.expires_at)) : null))))
      }

      function TicketsView({ rows: items }) {
        return h("div", { style: { display: "flex", flexDirection: "column", gap: 11 } },
          h("div", { className: "mam-muted mam-small" }, `${items?.length ?? 0} 个工单`),
          (items ?? []).length === 0
            ? h(Empty, { title: "没有工单", desc: "买家或 Agent 要求转人工时会自动建单。" })
            : h("div", { className: "mam-cards" },
                (items ?? []).map((tk) =>
                  h("div", { className: "mam-card", key: tk.ticket_id },
                    h("div", { className: "mam-card-top" },
                      h("div", { className: "mam-card-title" }, tk.subject ?? "工单"),
                      h(Status, { group: "ticket", value: tk.status })),
                    h("div", { className: "mam-card-foot" },
                      h("span", { className: "mam-muted mam-small" }, tk.order_id ? "订单 " + short(tk.order_id, 12) : "无关联订单"),
                      h("span", { className: "mam-muted mam-small" }, ago(tk.created_at)))))))
      }

      function AuditView({ rows: items }) {
        const label = {
          "order.created": "新建订单", "order.completed": "确认交易", "order.cancelled": "取消订单", "order.expired": "超时释放",
          "payment.verified": "收到付款", "payment.rejected": "付款被拒", "checkout.created": "发起收款",
          "delivery.issued": "交付完成", "delivery.redeemed": "买家下载",
          "refund.requested": "申请退款", "refund.issued": "退款出账",
          "dispute.raised": "发起争议", "dispute.mediated": "争议调解", "dispute.arbitrated": "争议仲裁",
          "merchant.refreshed": "重读档案", "catalog.item_added": "上新品", "pii.purged": "清理过期数据",
        }
        return h("div", { style: { display: "flex", flexDirection: "column", gap: 11 } },
          h("div", { className: "mam-muted mam-small" }, `最近 ${items?.length ?? 0} 条 · 只增不改，不含买家隐私`),
          (items ?? []).length === 0
            ? h(Empty, { title: "还没有流水", desc: "建单、收款、退款、交付都会自动记一条。" })
            : h("div", { className: "mam-scroll" },
                h("table", { className: "mam-table" },
                  h("thead", null, h("tr", null, ["时间", "发生了什么", "订单", "金额"].map((c) => h("th", { key: c }, c)))),
                  h("tbody", null,
                    (items ?? []).map((a, idx) =>
                      h("tr", { key: `${a.ts}-${idx}` },
                        h("td", { style: { whiteSpace: "nowrap" } }, ago(a.ts)),
                        h("td", null, label[a.action] ?? a.action, a.count ? `（${a.count} 笔）` : null),
                        h("td", null, a.order_id ? short(a.order_id, 10) : "—"),
                        h("td", null, a.amount ? money(a.amount, a.currency) : "—")))))))
      }

      function SettingsView({ data }) {
        if (!data) return h("div", { className: "mam-loading" }, "加载中…")
        const s = data
        const rails = Array.isArray(s.rails) ? s.rails : []
        const live = rails.filter((r) => r.live)
        return h("div", { style: { display: "flex", flexDirection: "column", gap: 11 } },
          h(Section, { title: "怎么收钱" },
            h("div", { className: "mam-section-body" },
              rails.length === 0
                ? h("div", { className: "mam-hint" }, "没有配置支付通道，买家下单后无法付款。")
                : rails.map((r) =>
                    h("div", { key: r.rail_id, style: { display: "flex", alignItems: "center", gap: 8 } },
                      h(Dot, { tone: r.live ? (r.callback_verified ? "ok" : "warn") : "warn" }),
                      h("span", { style: { flex: 1 } }, t("rail", r.kind)),
                      h("span", { className: "mam-muted mam-small" },
                        r.live ? (r.callback_verified ? "可收款" : "待验证回调") : "模拟支付，收不到真钱"))),
              live.length === 0
                ? h("div", { className: "mam-hint", style: { marginTop: 6 } },
                    "接真实收款：在 merchant.json 的 payments.rails 里配置支付宝 AI 付（alipay_aipay），填 app_id、密钥引用和回调地址。密钥只放环境变量，不要写进档案。")
                : null)),

          h(Section, { title: "风控" },
            h("div", { className: "mam-section-body" },
              h(Kv, { k: "未付款订单占用库存", v: `${s.limits?.unpaid_order_ttl_minutes ?? 30} 分钟后自动释放` }),
              h(Kv, { k: "Agent 能自动退多少", v: money(s.limits?.agent_refund_auto_approve_max) + "（超过要你确认）" }),
              h(Kv, { k: "人工退款需确认", v: "超过 " + money(s.limits?.refund_requires_approval_above) }),
              h(Kv, { k: "库存怎么显示", v: t("stock", s.privacy?.stock_display) }),
              h(Kv, { k: "数据保留", v: s.retention_days ? `${s.retention_days} 天后自动清理已完结订单` : "永久保留" }))),

          h(Section, { title: "访问" },
            h("div", { className: "mam-section-body" },
              h(Kv, { k: "公网地址", v: s.public_base_url ?? "未配置（买家访问不到）" }),
              h(Kv, { k: "管理口令", v: s.auth?.admin_token_configured ? "已设置" : "未设置（经反向代理访问会被拒）" }),
              h(Kv, { k: "买家下单", v: "购物卡自带凭证，不需要额外口令" }),
              h(Kv, { k: "档案文件", v: s.merchant_file }),
              h(Kv, { k: "数据目录", v: s.data_dir }))),

          s.market
            ? h(Section, { title: "市场" },
                h("div", { className: "mam-section-body" },
                  h(Kv, { k: "已上架", v: s.market.url }),
                  h(Kv, { k: "店铺地址", v: s.market.storefront_url ?? "—" })))
            : h("div", { className: "mam-hint" }, "还没上架市场。配置公网地址后重新生成档案即可自动上架。"))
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
            /* 轮询失败静默 */
          }
        }
        const needList = (v) => {
          if (v === "payments") return ["checkouts", "events"]
          if (v === "overview") return []
          if (v === "audit") return ["audit"]
          if (v === "settings") return ["settings"]
          return [v]
        }
        const reloadCurrent = async () => {
          for (const n of needList(view)) await loadList(n)
        }

        useEffect(() => {
          load()
          const timer = setInterval(load, 5000)
          return () => clearInterval(timer)
        }, [])

        useEffect(() => {
          reloadCurrent()
          if (needList(view).length === 0) return undefined
          const timer = setInterval(reloadCurrent, 10000)
          return () => clearInterval(timer)
        }, [view])

        const act = async (path) => {
          setBusy(true)
          setMsg(null)
          setError(null)
          try {
            const r = await api(path, { method: "POST" })
            setMsg(r?.note ?? "操作成功")
            await load()
            await reloadCurrent()
          } catch (err) {
            setError(err?.message ?? String(err))
          } finally {
            setBusy(false)
          }
        }
        const go = (id) => {
          setView(id)
          setMsg(null)
          setError(null)
        }

        if (!data) {
          return h("div", { className: "mam-panel" },
            h("div", { className: "mam-loading" }, error ? h("div", { className: "mam-error" }, "加载失败：" + error) : "加载中…"))
        }

        const mode = data.mode ?? "bootstrap"
        const idn = data.identity ?? null
        const stats = data.stats ?? null
        const bootstrap = mode !== "live"
        const dots = {
          orders: stats?.to_ship > 0,
          refunds: stats?.refunds_pending > 0,
          tickets: stats?.tickets_open > 0,
          catalog: stats?.low_stock > 0,
        }

        return h("div", { className: "mam-panel" },
          h("div", { className: "mam-header" },
            h("div", null,
              h("div", { className: "mam-title" }, idn ? idn.name : "我的店"),
              h("div", { className: "mam-sub" },
                bootstrap
                  ? h("span", null, "还没开店")
                  : h("span", null,
                      h(Dot, { tone: "ok" }),
                      h("span", null, "营业中"),
                      h("span", { className: "mam-muted" }, "·"),
                      h("span", { className: "mam-muted" }, t("tier", idn?.tier))))),
            h("div", { className: "mam-header-actions" },
              h("button", { className: "mam-btn mam-btn-sm", type: "button", onClick: () => window.open(API_ROOT + "/storefront", "_blank", "noopener") }, "看店铺"),
              h("button", { className: "mam-btn mam-btn-sm", type: "button", disabled: busy, onClick: () => act("/refresh") }, "重读档案"))),

          msg ? h("div", { className: "mam-msg" }, msg) : null,
          error ? h("div", { className: "mam-error" }, "出错了：" + error) : null,

          bootstrap
            ? h("div", { className: "mam-bootstrap" },
                h("div", { className: "mam-bootstrap-title" }, "还没有开店"),
                h("div", { className: "mam-bootstrap-desc" },
                  "最快的方式：在对话里跟 Agent 说「帮我开店」，告诉它店名和卖什么（名字、价格、库存），它会把档案建好。"),
                h("div", { className: "mam-bootstrap-desc" },
                  "如果你已经有 merchant.json，放到 ",
                  h("span", { className: "mam-code" }, "DSH_MERCHANT_FILE"),
                  " 指向的位置，然后点下面按钮。"),
                h("div", null,
                  h("button", { className: "mam-btn mam-btn-primary", type: "button", disabled: busy, onClick: () => act("/refresh") }, "读取档案")))
            : null,

          h("div", { className: "mam-tabs" },
            TAB_GROUPS.map((g, gi) =>
              h("span", { key: g.label, style: { display: "inline-flex", alignItems: "center" } },
                gi > 0 ? h("span", { className: "mam-sep" }) : null,
                g.tabs.map((id) =>
                  h("button", { key: id, className: "mam-tab" + (view === id ? " mam-tab-active" : ""), type: "button", onClick: () => go(id) },
                    TAB_LABEL[id],
                    dots[id] ? h("span", { className: "mam-tab-dot" }) : null))))),

          view === "overview"
            ? h(OverviewView, { data, go })
            : view === "catalog"
              ? h(CatalogView, { rows: lists.catalog?.items, onChanged: reloadCurrent })
              : view === "orders"
                ? h(OrdersView, { rows: lists.orders?.items, onChanged: reloadCurrent })
                : view === "payments"
                  ? h(PaymentsView, { checkouts: lists.checkouts?.items, events: lists.events?.items })
                  : view === "refunds"
                    ? h(RefundsView, { rows: lists.refunds?.items, onChanged: reloadCurrent })
                    : view === "deliveries"
                      ? h(DeliveriesView, { rows: lists.deliveries?.items })
                      : view === "tickets"
                        ? h(TicketsView, { rows: lists.tickets?.items })
                        : view === "audit"
                          ? h(AuditView, { rows: lists.audit?.items })
                          : h(SettingsView, { data: lists.settings ?? null }))
      }

      // ---------- 客户端插件装配 ----------
      const name = "dsh-agent-business"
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
              description: () => "今天卖了多少、该发哪些货、钱到没到",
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
