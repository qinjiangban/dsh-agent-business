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
      // 主题令牌全部使用宿主 --dsw-alias-*（亮/暗自动切换），
      // 面板自身管理滚动：头部固定，内容区独立上下滑。
      const CSS = `
.mam-panel{display:flex;flex-direction:column;height:100%;min-height:0;font-size:13px;line-height:1.55;color:var(--dsw-alias-label-primary,#1f2329);box-sizing:border-box}
.mam-panel *{box-sizing:border-box}
.mam-panel-head{flex:none;display:flex;flex-direction:column;gap:10px;padding:16px 16px 0;width:100%;max-width:1040px;margin:0 auto}
.mam-panel-body{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;display:flex;flex-direction:column;gap:12px;padding:12px 16px 20px;width:100%;max-width:1040px;margin:0 auto;container-type:inline-size}
.mam-loading{padding:32px;text-align:center;color:var(--dsw-alias-label-tertiary,#8a919f)}
.mam-muted{color:var(--dsw-alias-label-tertiary,#8a919f)}
.mam-small{font-size:11.5px}

.mam-header{display:flex;align-items:flex-start;justify-content:space-between;gap:8px}
.mam-title{font-size:17px;font-weight:600;line-height:1.25;letter-spacing:-.01em}
.mam-sub{font-size:12px;color:var(--dsw-alias-label-tertiary,#8a919f);margin-top:4px;display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.mam-header-actions{display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end}

.mam-btn{padding:5px 11px;border-radius:7px;border:1px solid var(--dsw-alias-border-l3,#d9dce1);background:transparent;cursor:pointer;font-size:12.5px;color:var(--dsw-alias-label-primary,#1f2329);white-space:nowrap;font-family:inherit;transition:background .12s,border-color .12s,color .12s}
.mam-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06));border-color:var(--dsw-alias-state-business-primary,#3370ff);color:var(--dsw-alias-state-business-primary,#3370ff)}
.mam-btn:disabled{opacity:.45;cursor:default}
.mam-btn-primary{background:var(--dsw-alias-button-primary-fill,#1f2329);border-color:transparent;color:var(--dsw-alias-label-primary-foreground,#fff);font-weight:500}
.mam-btn-primary:hover{background:var(--dsw-alias-button-primary-hover,#3a3f4a);border-color:transparent;color:var(--dsw-alias-label-primary-foreground,#fff)}
.mam-btn-danger{color:var(--dsw-alias-state-error-primary,#cf1322);border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary,#cf1322) 35%, transparent)}
.mam-btn-danger:hover{background:color-mix(in srgb, var(--dsw-alias-state-error-primary,#cf1322) 8%, transparent);border-color:var(--dsw-alias-state-error-primary,#cf1322);color:var(--dsw-alias-state-error-primary,#cf1322)}
.mam-btn-sm{padding:3px 8px;font-size:11.5px;border-radius:6px}
.mam-link{border:none;background:none;color:var(--dsw-alias-state-business-primary,#3370ff);cursor:pointer;font-size:12.5px;padding:0;font-family:inherit}

.mam-msg{background:color-mix(in srgb, var(--dsw-alias-state-success-primary,#1a7f37) 12%, transparent);border:1px solid color-mix(in srgb, var(--dsw-alias-state-success-primary,#1a7f37) 30%, transparent);color:var(--dsw-alias-state-success-primary,#1a7f37);padding:8px 11px;border-radius:8px}
.mam-error{background:color-mix(in srgb, var(--dsw-alias-state-error-primary,#cf1322) 10%, transparent);border:1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary,#cf1322) 30%, transparent);color:var(--dsw-alias-state-error-primary,#cf1322);padding:8px 11px;border-radius:8px}
.mam-warn{background:color-mix(in srgb, var(--dsw-alias-state-warn-primary,#fa8c16) 12%, transparent);border:1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary,#fa8c16) 32%, transparent);color:var(--dsw-alias-state-warn-label,#ad6800);padding:9px 11px;border-radius:8px;display:flex;gap:8px;align-items:flex-start}

.mam-hero{border:1px solid var(--dsw-alias-border-l2,#e5e6eb);border-radius:12px;padding:14px;background:var(--dsw-alias-bg-layer-1,#fff)}
.mam-hero-top{display:flex;align-items:flex-end;justify-content:space-between;gap:12px;flex-wrap:wrap}
.mam-hero-main{display:flex;gap:22px;flex-wrap:wrap}
.mam-metric-label{font-size:11.5px;color:var(--dsw-alias-label-tertiary,#8a919f);margin-bottom:2px}
.mam-metric-value{font-size:24px;font-weight:650;letter-spacing:-.02em;line-height:1.15}
.mam-metric-value.mam-sm{font-size:18px}
.mam-metric-unit{font-size:12px;color:var(--dsw-alias-label-tertiary,#8a919f);font-weight:400;margin-left:3px}

.mam-spark{display:flex;align-items:flex-end;gap:4px;height:44px;margin-top:12px}
.mam-spark-col{flex:1;display:flex;flex-direction:column;align-items:center;gap:3px;height:100%;justify-content:flex-end}
.mam-spark-bar{width:100%;max-width:26px;border-radius:3px 3px 0 0;background:color-mix(in srgb, var(--dsw-alias-label-primary,#000) 12%, transparent);min-height:2px;transition:background .12s}
.mam-spark-bar-on{background:var(--dsw-alias-state-business-primary,#3370ff)}
.mam-spark-day{font-size:9.5px;color:var(--dsw-alias-label-tertiary,#8a919f);line-height:1}

.mam-todos{display:grid;grid-template-columns:repeat(auto-fit,minmax(92px,1fr));gap:8px}
.mam-todo{border:1px solid var(--dsw-alias-border-l1,#e5e6eb);border-radius:10px;padding:10px 11px;cursor:pointer;text-align:left;font:inherit;color:inherit;background:var(--dsw-alias-bg-layer-1,#fff);transition:border-color .12s}
.mam-todo:hover{border-color:var(--dsw-alias-state-business-primary,#3370ff)}
.mam-todo-hot{background:color-mix(in srgb, var(--dsw-alias-state-warn-primary,#fa8c16) 10%, transparent);border-color:color-mix(in srgb, var(--dsw-alias-state-warn-primary,#fa8c16) 32%, transparent)}
.mam-todo-zero{opacity:.5}
.mam-todo-n{font-size:20px;font-weight:650;line-height:1.15;letter-spacing:-.01em}
.mam-todo-hot .mam-todo-n{color:var(--dsw-alias-state-warn-label,#ad6800)}
.mam-todo-label{font-size:11.5px;color:var(--dsw-alias-label-tertiary,#8a919f);margin-top:2px}

.mam-health{display:flex;flex-direction:column;gap:1px}
.mam-health-row{display:flex;align-items:center;gap:9px;padding:9px 0;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.04));font-size:12.5px}
.mam-health-row:last-child{border-bottom:none}
.mam-health-name{flex:none;width:70px;color:var(--dsw-alias-label-tertiary,#8a919f)}
.mam-health-val{flex:1;min-width:0}
.mam-health-act{flex:none}

.mam-dot{display:inline-block;width:7px;height:7px;border-radius:50%;flex:none}
.mam-dot-ok{background:var(--dsw-alias-state-success-primary,#1a7f37)}
.mam-dot-wait{background:var(--dsw-alias-state-business-primary,#3370ff)}
.mam-dot-warn{background:var(--dsw-alias-state-warn-primary,#fa8c16)}
.mam-dot-bad{background:var(--dsw-alias-state-error-primary,#cf1322)}
.mam-dot-mute{background:var(--dsw-alias-state-idle-primary,#c9cdd4)}

.mam-cards{display:flex;flex-direction:column;gap:8px}
.mam-card{border:1px solid var(--dsw-alias-border-l1,#e5e6eb);border-radius:10px;padding:11px 12px;background:var(--dsw-alias-bg-layer-1,#fff);transition:border-color .12s}
.mam-card:hover{border-color:var(--dsw-alias-border-l4,#c9cdd4)}
.mam-card-top{display:flex;align-items:baseline;justify-content:space-between;gap:10px}
.mam-card-title{font-weight:600;font-size:13px;line-height:1.35;word-break:break-word}
.mam-card-amount{font-size:14px;font-weight:650;white-space:nowrap;letter-spacing:-.01em}
.mam-card-meta{display:flex;align-items:center;gap:6px;margin-top:6px;font-size:11.5px;color:var(--dsw-alias-label-tertiary,#8a919f);flex-wrap:wrap}
.mam-card-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:9px}
.mam-actions{display:inline-flex;gap:5px;flex-wrap:wrap}

.mam-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(158px,1fr));gap:8px}

.mam-bar-wrap{margin-top:8px}
.mam-bar{height:4px;border-radius:2px;background:color-mix(in srgb, var(--dsw-alias-label-primary,#000) 10%, transparent);overflow:hidden}
.mam-bar-fill{height:100%;border-radius:2px;transition:width .2s}
.mam-bar-ok{background:var(--dsw-alias-state-success-primary,#1a7f37)}
.mam-bar-warn{background:var(--dsw-alias-state-warn-primary,#fa8c16)}
.mam-bar-bad{background:var(--dsw-alias-state-error-primary,#cf1322)}
.mam-bar-label{font-size:11px;color:var(--dsw-alias-label-tertiary,#8a919f);margin-top:4px}

.mam-section{border:1px solid var(--dsw-alias-border-l2,#e5e6eb);border-radius:12px;overflow:hidden;background:var(--dsw-alias-bg-layer-1,transparent)}
.mam-section-title{padding:11px 14px;font-weight:600;font-size:13px;background:var(--dsw-alias-bg-module-platform,#fafbfc);border-bottom:1px solid var(--dsw-alias-border-l1,#e5e6eb);display:flex;justify-content:space-between;align-items:center;gap:8px}
.mam-section-body{padding:12px 14px;display:flex;flex-direction:column;gap:9px}
.mam-kv{display:flex;justify-content:space-between;gap:12px;font-size:12.5px;padding:2px 0}
.mam-k{color:var(--dsw-alias-label-tertiary,#8a919f);flex:none}
.mam-v{text-align:right;word-break:break-all}
.mam-empty{padding:26px 14px;text-align:center;color:var(--dsw-alias-label-tertiary,#8a919f);line-height:1.9;font-size:12.5px}
.mam-empty-title{font-size:13.5px;color:var(--dsw-alias-label-secondary,#4e5969);font-weight:600;margin-bottom:4px}

.mam-tabs{flex:none;display:flex;flex-wrap:wrap;align-items:center;gap:2px;padding:10px 10px 8px;width:100%;max-width:1040px;margin:0 auto}
.mam-tab{padding:5px 10px;border-radius:7px;border:none;background:transparent;cursor:pointer;font-size:12.5px;color:var(--dsw-alias-label-secondary,#4e5969);font-family:inherit;transition:background .12s,color .12s}
.mam-tab:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}
.mam-tab-active,.mam-tab-active:hover{background:var(--dsw-alias-bg-layer-3,#f2f3f5);color:var(--dsw-alias-label-primary,#1f2329);font-weight:600;box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l2,rgba(0,0,0,.12))}
.mam-tab-dot{display:inline-block;width:5px;height:5px;border-radius:50%;background:var(--dsw-alias-state-error-primary,#f5222d);margin-left:4px;vertical-align:2px}
.mam-sep{width:1px;height:14px;background:var(--dsw-alias-border-l2,#e5e6eb);margin:0 7px}

.mam-table{width:100%;border-collapse:collapse;font-size:11.5px}
.mam-table th,.mam-table td{padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.04));text-align:left;vertical-align:top}
.mam-table th{color:var(--dsw-alias-label-tertiary,#8a919f);font-weight:500;white-space:nowrap;background:var(--dsw-alias-bg-module-platform,#fafbfc)}
.mam-table tr:last-child td{border-bottom:none}
.mam-code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--dsw-alias-bg-module-platform,#f2f3f5);padding:1px 5px;border-radius:4px;font-size:11px}

.mam-form{display:grid;grid-template-columns:1fr 1fr;gap:9px}
.mam-form-full{grid-column:1 / -1}
.mam-field{display:flex;flex-direction:column;gap:4px}
.mam-field-label{font-size:11.5px;color:var(--dsw-alias-label-tertiary,#8a919f)}
.mam-input,.mam-select{padding:6px 9px;border:1px solid var(--dsw-alias-border-l3,#d9dce1);border-radius:7px;font-size:12.5px;background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;font-family:inherit;width:100%}
.mam-input:focus,.mam-select:focus{outline:none;border-color:var(--dsw-alias-brand-primary,#3370ff)}
.mam-form-actions{display:flex;gap:6px;justify-content:flex-end;grid-column:1 / -1;margin-top:2px}
.mam-hint{font-size:11.5px;color:var(--dsw-alias-label-tertiary,#8a919f);line-height:1.7}

.mam-bootstrap{border:1px dashed color-mix(in srgb, var(--dsw-alias-brand-primary,#3370ff) 45%, transparent);border-radius:12px;padding:16px;display:flex;flex-direction:column;gap:9px;background:color-mix(in srgb, var(--dsw-alias-brand-primary,#3370ff) 6%, transparent)}
.mam-bootstrap-title{font-weight:600;font-size:14px}
.mam-bootstrap-desc{color:var(--dsw-alias-label-secondary,#4e5969);line-height:1.8;font-size:12.5px}
.mam-tab-icon{width:16px;height:16px;display:block}
.mam-scroll{overflow:auto}
.mam-env-chip{display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border-radius:999px;font-size:10.5px;line-height:16px;background:color-mix(in srgb, var(--dsw-alias-state-warn-primary,#fa8c16) 16%, transparent);color:var(--dsw-alias-state-warn-label,#ad6800);border:1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary,#fa8c16) 30%, transparent);white-space:nowrap}
.mam-devbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 12px;border:1px solid var(--dsw-alias-border-l2,#e5e6eb);border-radius:10px;background:var(--dsw-alias-bg-module-platform,#f7f8fa);font-size:11.5px;color:var(--dsw-alias-label-secondary,#4e5969)}
.mam-steps{display:flex;flex-direction:column}
.mam-step{display:flex;gap:10px;align-items:flex-start;padding:9px 0;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.04))}
.mam-step:last-child{border-bottom:none}
.mam-step-num{width:22px;height:22px;border-radius:50%;flex:none;display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:600;background:var(--dsw-alias-bg-module-platform,#f2f3f5);color:var(--dsw-alias-label-tertiary,#8a919f)}
.mam-step-done .mam-step-num{background:color-mix(in srgb, var(--dsw-alias-state-success-primary,#1a7f37) 14%, transparent);color:var(--dsw-alias-state-success-primary,#1a7f37)}
.mam-step-title{font-weight:600;font-size:12.5px}
.mam-step-detail{font-size:11.5px;color:var(--dsw-alias-label-tertiary,#8a919f);margin-top:2px}
.mam-ol{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:5px;font-size:12px;line-height:1.7}
.mam-actions-row{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.mam-setup{display:flex;flex-direction:column;gap:12px}
.mam-setup-top{display:flex;flex-direction:column;gap:12px}
@container (min-width:820px){.mam-setup-top{display:grid;grid-template-columns:minmax(300px,0.85fr) minmax(420px,1.35fr);gap:12px;align-items:start}}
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
        { label: "经营", tabs: ["setup", "overview", "catalog", "orders"] },
        { label: "资金", tabs: ["payments", "refunds"] },
        { label: "履约", tabs: ["deliveries", "tickets"] },
        { label: "系统", tabs: ["audit", "settings"] },
      ]
      const TAB_LABEL = {
        setup: "接入", overview: "概览", catalog: "商品", orders: "订单", payments: "收款",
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
                  h("button", { className: "mam-link", type: "button", style: { marginTop: 6 }, onClick: () => go("setup") }, "去接入支付宝 AI 付 →")))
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
                  h("button", { className: "mam-link mam-small mam-health-act", type: "button", onClick: () => go("setup") }, "去接入")),
                h("div", { className: "mam-health-row" },
                  h(Dot, { tone: idn.service_endpoint ? "ok" : "warn" }),
                  h("span", { className: "mam-health-name" }, "公网地址"),
                  h("span", { className: "mam-health-val" }, idn.service_endpoint ? short(idn.service_endpoint, 30) : "未配置，买家访问不到"),
                  h("button", { className: "mam-link mam-small mam-health-act", type: "button", onClick: () => go("setup") }, "查看")),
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

      function SettingsView({ data, go }) {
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
                    "接真实收款：在「接入」页按向导配置支付宝 AI 付（alipay_aipay），填 app_id、密钥引用和回调地址。密钥只放环境变量，不要写进档案。",
                    h("div", { style: { marginTop: 6 } },
                      h("button", { className: "mam-btn mam-btn-sm mam-btn-primary", type: "button", onClick: () => go?.("setup") }, "去接入向导")))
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

      /** 接入向导：开店进度 + 支付宝 AI 付开通/配置/联调。 */
      function SetupView({ data, onChanged, go }) {
        const stripEnv = (v) => (typeof v === "string" && v.startsWith("env://") ? v.slice("env://".length) : (v ?? ""))
        const empty = { app_id: "", private_key_ref: "", alipay_public_key_ref: "", notify_url: "", seller_id: "" }
        const [form, setForm] = useState(empty)
        const [dirty, setDirty] = useState(false)
        const [busy, setBusy] = useState(false)
        const [msg, setMsg] = useState(null)
        const [err, setErr] = useState(null)

        useEffect(() => {
          if (!data || dirty) return
          const a = data.alipay ?? {}
          setForm({
            app_id: a.app_id ?? "",
            private_key_ref: stripEnv(a.private_key_ref),
            alipay_public_key_ref: stripEnv(a.alipay_public_key_ref),
            notify_url: a.notify_url ?? data.notify_url_suggestion ?? "",
            seller_id: a.seller_id ?? "",
          })
        }, [data, dirty])

        if (!data) return h("div", { className: "mam-loading" }, "加载中…")
        const guide = data.alipay_guide ?? {}
        const steps = Array.isArray(data.steps) ? data.steps : []
        const rails = Array.isArray(data.rails) ? data.rails : []
        const alipay = data.alipay ?? null
        const env = data.env ?? {}
        const checks = Array.isArray(alipay?.env_checks) ? alipay.env_checks : []
        const live = rails.filter((r) => r.live)

        const set = (k) => (ev) => {
          setDirty(true)
          setForm((f) => ({ ...f, [k]: ev.target.value }))
        }
        const save = async () => {
          setBusy(true)
          setErr(null)
          setMsg(null)
          try {
            const r = await api("/setup/rail", {
              method: "POST",
              body: JSON.stringify({ rail_id: "alipay", kind: "alipay_aipay", ...form }),
            })
            setDirty(false)
            setMsg(r?.connected
              ? "已保存并启用支付宝 AI 付。还差最后一步：用一笔真实小额订单联调回调，验签通过后才会显示「可收款」。"
              : "已保存，但配置还不完整：" + (r?.missing ?? []).join("、") + "。补齐后再保存一次。")
            await onChanged?.()
          } catch (e) {
            setErr(e?.message ?? String(e))
          } finally {
            setBusy(false)
          }
        }
        const copyNotify = async () => {
          const url = form.notify_url || data.notify_url_suggestion
          if (!url) return
          try {
            await navigator.clipboard.writeText(url)
            setMsg("回调地址已复制，粘贴到支付宝开放平台的应用回调配置里。")
          } catch {
            setErr("复制失败，请手动选择回调地址。")
          }
        }

        return h("div", { className: "mam-setup" },
          env.isDev
            ? h("div", { className: "mam-devbar" },
                h("span", { className: "mam-env-chip" }, "开发环境"),
                h("span", null, "演示数据只写 merchant.dev.json，不会进入商家生产档案。"))
            : null,

          h("div", { className: "mam-setup-top" },
          h(Section, {
            title: "开店进度",
            right: h("span", { className: "mam-muted mam-small" }, `${steps.filter((x) => x.done).length}/${steps.length} 已完成`),
          },
            h("div", { className: "mam-section-body", style: { paddingTop: 2, paddingBottom: 2 } },
              h("div", { className: "mam-bar", style: { margin: "2px 0 4px" } },
                h("div", { className: "mam-bar-fill mam-bar-ok", style: { width: (steps.length > 0 ? Math.round((steps.filter((x) => x.done).length / steps.length) * 100) : 0) + "%" } })),
              h("div", { className: "mam-steps" },
                steps.map((s, i) =>
                  h("div", { key: s.id, className: "mam-step" + (s.done ? " mam-step-done" : "") },
                    h("span", { className: "mam-step-num" }, s.done ? "✓" : String(i + 1)),
                    h("div", { style: { flex: 1, minWidth: 0 } },
                      h("div", { className: "mam-step-title" }, s.title),
                      h("div", { className: "mam-step-detail" }, s.detail)),
                    s.id === "catalog"
                      ? h("button", { className: "mam-link mam-small", type: "button", onClick: () => go("catalog") }, "去上架")
                      : s.id === "profile" && !s.done
                        ? h("button", { className: "mam-link mam-small", type: "button", onClick: () => go("overview") }, "怎么开店")
                        : null))))),

          h(Section, { title: "收款：支付宝 AI 付" },
            h("div", { className: "mam-section-body" },
              h("div", { className: "mam-hint" },
                "现在" + (live.length > 0 ? "已有真实收款通道。" : "只有联调模拟支付（dry_run），能走通下单和交付，但收不到真钱。") +
                "真实收款建议接入「" + (guide.product ?? "AI 网页应用收款") + "」。"),
              h("div", { className: "mam-actions-row", style: { marginTop: 2 } },
                h("button", { className: "mam-btn mam-btn-sm mam-btn-primary", type: "button", onClick: () => window.open(guide.console_url ?? "https://aipay.alipay.com/", "_blank", "noopener") }, "打开支付宝 AI 付"),
                h("button", { className: "mam-btn mam-btn-sm", type: "button", onClick: () => window.open(guide.docs_url ?? "https://aipay.alipay.com/", "_blank", "noopener") }, "接入文档"),
                guide.sales_code ? h("span", { className: "mam-muted mam-small" }, (guide.sales_code_label ?? "销售码") + " " + guide.sales_code) : null),

              h("div", { className: "mam-muted mam-small", style: { marginTop: 10, fontWeight: 600 } }, "开通步骤"),
              h("ol", { className: "mam-ol" },
                (guide.steps ?? []).map((t, i) => h("li", { key: i }, t))),

              h("div", { className: "mam-muted mam-small", style: { marginTop: 10, fontWeight: 600 } }, "材料清单"),
              h("ul", { className: "mam-ol" },
                (guide.requirements ?? []).map((t, i) => h("li", { key: i }, t))),

              rails.length > 0
                ? h("div", { style: { marginTop: 10, display: "flex", flexDirection: "column", gap: 5 } },
                    rails.map((r) =>
                      h("div", { key: r.rail_id ?? r.kind, style: { display: "flex", alignItems: "center", gap: 7 } },
                        h(Dot, { tone: r.live ? (r.callback_verified ? "ok" : "warn") : "warn" }),
                        h("span", { style: { flex: 1, fontSize: 12 } }, t("rail", r.kind)),
                        h("span", { className: "mam-muted mam-small" },
                          r.live ? (r.callback_verified ? "可收款" : "待回调联调") : "模拟支付，收不到真钱"))))
                : null,

              alipay
                ? h("div", { style: { marginTop: 10 } },
                    h(Kv, { k: "app_id", v: alipay.app_id ?? "—" }),
                    h(Kv, { k: "回调地址", v: alipay.notify_url ?? "—" }),
                    h(Kv, { k: "回调验签", v: alipay.callback_verified ? "已联调" : "未联调" }),
                    (alipay.missing ?? []).length > 0
                      ? h("div", { className: "mam-error", style: { marginTop: 6 } }, "还缺：" + alipay.missing.join("、"))
                      : null,
                    checks.length > 0
                      ? h("div", { className: "mam-hint", style: { marginTop: 6 } },
                          "环境变量：" + checks.map((c) => c.name + (c.present ? " ✓" : " ✗")).join(" · "),
                          checks.some((c) => !c.present) ? "（未设置的变量在启动 dsh 前 export，重启后生效）" : "")
                      : null)
                : null,

              h("div", { className: "mam-muted mam-small", style: { marginTop: 12, fontWeight: 600 } }, "填写并保存到 merchant.json"),
              h("div", { className: "mam-form", style: { marginTop: 6 } },
                h(Field, { label: "app_id" },
                  h("input", { className: "mam-input", value: form.app_id, onChange: set("app_id"), placeholder: "支付宝应用 APPID", spellCheck: false })),
                h(Field, { label: "卖家支付宝账号（选填）" },
                  h("input", { className: "mam-input", value: form.seller_id, onChange: set("seller_id"), placeholder: "seller_id / PID", spellCheck: false })),
                h(Field, { label: "应用私钥环境变量名" },
                  h("input", { className: "mam-input", value: form.private_key_ref, onChange: set("private_key_ref"), placeholder: "ALIPAY_PRIVATE_KEY", spellCheck: false })),
                h(Field, { label: "支付宝公钥环境变量名" },
                  h("input", { className: "mam-input", value: form.alipay_public_key_ref, onChange: set("alipay_public_key_ref"), placeholder: "ALIPAY_PUBLIC_KEY", spellCheck: false })),
                h(Field, { label: "异步通知地址 notify_url", full: true },
                  h("input", { className: "mam-input", value: form.notify_url, onChange: set("notify_url"), placeholder: data.notify_url_suggestion ?? "https://你的店铺域名/webhook/payments", spellCheck: false })),
                h("div", { className: "mam-form-actions" },
                  h("button", { className: "mam-btn mam-btn-sm", type: "button", onClick: copyNotify, disabled: !(form.notify_url || data.notify_url_suggestion) }, "复制回调地址"),
                  h("button", { className: "mam-btn mam-btn-sm mam-btn-primary", type: "button", onClick: save, disabled: busy }, busy ? "保存中…" : "保存配置")),
                h("div", { className: "mam-hint mam-form-full" },
                  "密钥只写环境变量名，不写具体密钥；保存后插件会重读档案，不需要重启。")),

              msg ? h("div", { className: "mam-msg", style: { marginTop: 8 } }, msg) : null,
              err ? h("div", { className: "mam-error", style: { marginTop: 8 } }, err) : null))),

          h(Section, { title: "上线检查" },
            h("div", { className: "mam-section-body" },
              h(Kv, { k: "公网地址", v: data.public_base_url ?? "未配置（买家与支付宝回调都访问不到）" }),
              h(Kv, { k: "服务端点", v: data.service_endpoint ?? "—" }),
              h(Kv, { k: "建议回调地址", v: data.notify_url_suggestion ?? "配置公网地址后自动生成" }),
              h("div", { className: "mam-hint", style: { marginTop: 4 } },
                "公网地址配在 merchant.json 的 dsh.agent.public_base_url；上线前确认端口可公网访问，并设置 DSH_ADMIN_TOKEN 保护管理面。"))),

          h("div", { style: { display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" } },
            h("span", { className: "mam-muted mam-small" }, "档案：" + (data.config?.merchantFile ?? "—")),
            h("span", { className: "mam-muted mam-small" }, "账本：" + (data.config?.dataDir ?? "—"))))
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
          if (v === "setup") return ["setup"]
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
            h("div", { className: "mam-panel-body" },
              h("div", { className: "mam-loading" }, error ? h("div", { className: "mam-error" }, "加载失败：" + error) : "加载中…")))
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
          h("div", { className: "mam-panel-head" },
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
                        h("span", { className: "mam-muted" }, t("tier", idn?.tier)),
                        data.config?.env?.isDev ? h("span", { className: "mam-env-chip" }, "开发环境") : null))),
              h("div", { className: "mam-header-actions" },
                h("button", { className: "mam-btn mam-btn-sm", type: "button", onClick: () => go("setup") }, "接入向导"),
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
              : null),

          h("div", { className: "mam-tabs" },
            TAB_GROUPS.map((g, gi) =>
              h("span", { key: g.label, style: { display: "inline-flex", alignItems: "center" } },
                gi > 0 ? h("span", { className: "mam-sep" }) : null,
                g.tabs.map((id) =>
                  h("button", { key: id, className: "mam-tab" + (view === id ? " mam-tab-active" : ""), type: "button", onClick: () => go(id) },
                    TAB_LABEL[id],
                    dots[id] ? h("span", { className: "mam-tab-dot" }) : null))))),

          h("div", { className: "mam-panel-body" },
            view === "setup"
              ? h(SetupView, { data: lists.setup, onChanged: async () => { await reloadCurrent(); await load() }, go })
              : view === "overview"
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
                            : h(SettingsView, { data: lists.settings ?? null, go })))
      }

      // ---------- 客户端插件装配 ----------
      const name = "dsh-agent-business"
      const inject = ["slots", "sidebarRightTabs"]
      // 插件 logo（来自 agentbus.top favicon，32×32 PNG，内联避免额外请求）
      const GUIDE_ICON = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAEr0lEQVR4nL1XXWgcVRT+zswku9nNZDPbZFObGGNIscUkNj5EFCy1tQ9ttK2YFq0iikL1pYJiQVAUtEUrjUUUIrEmD8UiqFSQVmT9oUpAoWki/tWkmqZpE5uabbK7MZmdmSt3Jpud2Znsblua8zJ3zrnc79zv/Nx7CVmiKMEmGOJTBGxgYHVEFMQ1CGMsSaBhBkQh6B/EYslf7HayjX3hkPw2iHYBEHB9RGeMdcam4s8BUO0O+JRy+TiB7sESCAP7JnY5vok7Ye40HJIPLhU4FwKtV0LyAXPMY05M7LfTHi4Bjj4gYDQO7P+Rof8iuyqgNRHCnjsINTKw9TMDsVmHWWek3ybxhAM5Y+4TgEiAEAkAR7YQjv3FcOAnAxcShQGvKAWebxWwuZ4yMRZd00Qw8UkOfG+2ZSwJDE9Zu+YLtNUTvmwX8Hhj/tzkc/jcNhs4X2s86Z5LDBslgNU6i8GS3gtAXQgoCkVQHL4BQX8I+9aIeIN4aRkAM8AM6wvGLJ1hQNN16JoKUpPQpv+F/l8cvee9nWVgN0lEVOpl7L8kYVdDCyQ5bANjOcH5VyQGQZIAQYbkC0KbmUbfxCgAw80AkezJqb9IxO5trVcMbtoYM/+tsQHRH8Az62rgl7zDJ3gpX2hbiaZa+ZrBrfkMjct92L027OkAhcvLHDVW6pPw65vr4ZfIBZ6c1TEyOQdVs/QLoPPfYoHhxhChRJrXGWmbgdmUjts7/sZMylnSUrZHd69a5gKfS+nYe/wffHRyCnNa7p7gkwgPN/uwZ60fPiHjPB/fVVeC6OBMbgdurgy4dv70kfOIni6sCXAHe/pmMTqtofP+EkcY68ql/DkQKBIc4CcG4wvgoihiR/s2bH9wqzlOi5c+OqSh92xqAZyvFSx2Oyy5Vc6E+/5MhrInHtuJva+9ZI7LymQc6j6cU//DWQ13Vku2pGQFVAFLJ5DlhJrK1K+ilF/RWNUzSWhWBwplwMiUWkt1hrfOrm5zh1ze7+rJq2+pIlupMk8GJDcBltfpPNi0OoBVkSL8cTGFeDyBl1/d51rES7+6grCxnjdAW6migBDourPJSGSg56FlaK31yKBFpHWFgK77REiw9wnDWjsfA5cSqqvDVZUK+HhnGD+PqfhzQoWqpelkDsZ4Aa0MA42VVke0g/P/iWQBDpwcTizaXpuqBDRFih0dzkpY84h0gGWD83HfmJbfgd/Hkxg4F0dzdcmivZ2DBR49DG3oWzOqUsM6JD/cnhN8YFzD0KRe2GH0yhcjVr/3BOf/Oma/6wBVNECoaMDc12+ZusXAVd3A6yecLTgtpITkaX4uZxvaW8LYv6UakuA+WOztNR/tHPzF6Aw+P51ygTPGpgWAznl59smpSezoPoOB0eRVg3PaH/k04Qlu7h40Qkqo7CARnkUOuaXSh5YaP5bLonlhtdzPNBezuuerYk4zMB7XcWpMw6BHzLOkg1/LG+ev5e576/UVHYLRLPC3Gn8uLTE4J+y9ycnEb+nrcLFSLh8j0IYlAQeLxi7HNwNIpSOqcgVj7F2TmusnOmN4Jw3OFa4HgaIEb+UvFv5omH+ee17bCxXGWII/z0H4CoJxiNNut/8PsG2OY2CNszQAAAAASUVORK5CYII="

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
