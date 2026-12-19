;(() => {
  // dsh-agent-business 商家后台（客户端侧）
  // 接入方式与 dsh-pet 相同：window.__ModuleLoader__ 工厂 + 右侧栏 tab 插槽。
  // 数据来自宿主侧同源 HTTP API：/dsh-agent-business-api/*（见 lib/backend.js）。
  //
  // 设计取向（现代仪表板）：
  // 1. 店主不是工程师——不暴露 dry_run / checkout_redirect / shipment 这类内部枚举；
  // 2. 第一眼是"今天怎么样、现在该干什么"，不是字段清单；
  // 3. 响应式：右侧栏窄屏用横向滚动标签条 + 单列卡片；容器 ≥860px 自动变成左侧分组导航 + 内容区；
  // 4. 主题令牌全部走宿主 --dsw-alias-*（亮/暗自动切换），无宿主时回退到品牌橙。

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
      const { useEffect, useState, useRef } = react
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
        pay: { pending: "等待付款", paid: "已付款", refunded: "已退款", expired: "已超时", cancelled: "已取消", verified: "已入账", rejected: "验签失败" },
        deliv: { pending: "待发货", issued: "已交付", received: "已收货", revoked: "已撤销", in_transit: "运输中", confirmed: "已签收", rejected: "已拒收" },
        refund: { requested: "待你审批", processed: "已退款", rejected: "已拒绝" },
        ticket: { open: "待处理", closed: "已关闭" },
        item: { active: "在售", inactive: "已下架" },
        tier: { guided_sales: "只报价（不能下单）", checkout_redirect: "可下单收款", full_transaction: "完整交易" },
        ful: { shipment: "物流发货", download: "自动下载", account_activation: "开通权益", manual_service: "人工交付" },
        typ: { physical: "实物", digital: "数字商品", service: "服务", subscription: "订阅" },
        chan: { human: "买家自助", agent: "Agent 代购" },
        rail: { dry_run: "联调模式", alipay_aipay: "支付宝 AI 付", wechat_aipay: "微信 AI 支付", unionpay_apop: "银联云闪付", jd_a2p2: "京东 A2P2", bank_transfer: "对公转账" },
        stock: { exact: "精确数字", coarse: "只显示有货/售罄", hidden: "不显示" },
      }
      const t = (group, key, fallback) => (T[group] && T[group][key]) || fallback || key || "—"

      /** 状态色调：ok 绿 / wait 蓝 / warn 橙 / bad 红 / mute 灰 */
      const toneOf = (key) => {
        if (["paid", "completed", "processed", "issued", "active", "verified", "connected", "received", "confirmed"].includes(key)) return "ok"
        if (["created", "pending", "requested", "draft", "open", "pending_payment"].includes(key)) return "wait"
        if (["refunded", "in_transit", "shipping", "expired"].includes(key)) return "warn"
        if (["cancelled", "rejected", "revoked", "failed", "sold_out"].includes(key)) return "bad"
        return "mute"
      }

      // ---------- 图标（lucide 风格线条，内联避免额外请求） ----------
      const ICONS = {
        grid: '<rect x="3" y="3" width="7.5" height="9.5" rx="1.8"/><rect x="13.5" y="3" width="7.5" height="5.5" rx="1.8"/><rect x="13.5" y="11.5" width="7.5" height="9.5" rx="1.8"/><rect x="3" y="15.5" width="7.5" height="5.5" rx="1.8"/>',
        package: '<path d="M21 8.2 12 3.2 3 8.2v7.6l9 5 9-5V8.2Z"/><path d="m3.3 8.4 8.7 4.9 8.7-4.9"/><path d="M12 13.3v7.5"/><path d="m7.5 5.7 9 5.1"/>',
        bag: '<path d="M6 2.5 3.5 6v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2V6L18 2.5Z"/><path d="M3.5 6h17"/><path d="M15.5 10a3.5 3.5 0 0 1-7 0"/>',
        card: '<rect x="2.5" y="5" width="19" height="14" rx="2.5"/><path d="M2.5 9.8h19"/><path d="M6.5 15h3"/>',
        refund: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>',
        truck: '<path d="M14 17V6.5H2v10.5h12Z"/><path d="M14 9.5h3.6l3.4 3.5v4h-7"/><circle cx="6.5" cy="17.5" r="1.9"/><circle cx="17.5" cy="17.5" r="1.9"/>',
        message: '<path d="M21 15a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z"/>',
        list: '<path d="M8.5 6h12.5M8.5 12h12.5M8.5 18h12.5"/><circle cx="4" cy="6" r="1.1" fill="currentColor" stroke="none"/><circle cx="4" cy="12" r="1.1" fill="currentColor" stroke="none"/><circle cx="4" cy="18" r="1.1" fill="currentColor" stroke="none"/>',
        sliders: '<path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/>',
        zap: '<path d="M13 2.5 4.5 13.5H11l-1 8 8.5-11H12l1-8Z"/>',
        store: '<path d="M3.5 9.5 5 4h14l1.5 5.5"/><path d="M4.5 9.5V20h15V9.5"/><path d="M9.5 20v-5.5h5V20"/><path d="M3.5 9.5a2.8 2.8 0 0 0 5.6 0 2.8 2.8 0 0 0 5.6 0 2.8 2.8 0 0 0 5.8 0"/>',
        refresh: '<path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/>',
        external: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
        plus: '<path d="M12 5v14M5 12h14"/>',
        chevronRight: '<path d="m9 5.5 6.5 6.5L9 18.5"/>',
        chevronDown: '<path d="m5.5 9 6.5 6.5L18.5 9"/>',
        check: '<path d="m4.5 12.5 5 5L19.5 7"/>',
        alert: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4.5"/><path d="M12 17.2h.01"/>',
        copy: '<rect x="9" y="9" width="12" height="12" rx="2.2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
        eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>',
        inbox: '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.5 5h13L22 12v6a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-6Z"/>',
        arrowRight: '<path d="M4 12h16M13.5 5.5 20 12l-6.5 6.5"/>',
        trendUp: '<path d="M7 17 17 7"/><path d="M8 7h9v9"/>',
        trendDown: '<path d="M7 7l10 10"/><path d="M17 8v9H8"/>',
        x: '<path d="M6 6l12 12M18 6 6 18"/>',
      }

      const Icon = ({ name, size = 16, className }) =>
        h("svg", {
          className,
          width: size,
          height: size,
          viewBox: "0 0 24 24",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.7,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          "aria-hidden": "true",
          dangerouslySetInnerHTML: { __html: ICONS[name] ?? "" },
        })

      // ---------- 样式 ----------
      // 主题令牌全部使用宿主 --dsw-alias-*（亮/暗自动切换），无宿主时回退品牌色。
      // 面板自身管理滚动：顶栏固定，导航 + 内容区在 .mam-main 里。
      const CSS = `
.mam-panel{
  --m-bg:var(--dsw-alias-bg-layer-1,#ffffff);
  --m-bg2:var(--dsw-alias-bg-module-platform,#f5f5f6);
  --m-text:var(--dsw-alias-label-primary,#1b1b1f);
  --m-text2:var(--dsw-alias-label-secondary,#55555e);
  --m-text3:var(--dsw-alias-label-tertiary,#8b8b95);
  --m-border:var(--dsw-alias-border-l2,#e4e4e8);
  --m-border-soft:var(--dsw-alias-border-l1,#efeff2);
  --m-accent:#c25708;
  --m-accent-fg:#ffffff;
  --m-ok:var(--dsw-alias-state-success-primary,#16a34a);
  --m-warn:var(--dsw-alias-state-warn-primary,#d97706);
  --m-warn-fg:var(--dsw-alias-state-warn-label,#b45309);
  --m-bad:var(--dsw-alias-state-error-primary,#dc2626);
  --m-r:14px;
  --m-rs:9px;
  display:flex;flex-direction:column;height:100%;min-height:0;width:100%;
  font-size:13px;line-height:1.5;color:var(--m-text);background:var(--m-bg);
  box-sizing:border-box;container-type:inline-size;font-feature-settings:"tnum" 1;
  -webkit-font-smoothing:antialiased;
}
.mam-panel *{box-sizing:border-box}
.mam-panel button{font-family:inherit}
.mam-panel h1,.mam-panel p{margin:0}
.mam-muted{color:var(--m-text3)}
.mam-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px}
.mam-xs{font-size:11.5px}
.mam-hint{font-size:12px;color:var(--m-text3);line-height:1.65}
.mam-hint-pad{padding:2px 2px 0}

/* ---------- 顶栏 ---------- */
.mam-top{flex:none;display:flex;align-items:center;justify-content:space-between;gap:10px;padding:12px 14px;border-bottom:1px solid var(--m-border-soft);background:var(--m-bg)}
.mam-top-id{display:flex;align-items:center;gap:10px;min-width:0}
.mam-avatar{width:34px;height:34px;border-radius:10px;flex:none;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:14px;color:#fff;background:linear-gradient(135deg,color-mix(in srgb,var(--m-accent) 78%,#fff),var(--m-accent));box-shadow:inset 0 0 0 1px rgba(255,255,255,.18)}
.mam-top-txt{min-width:0}
.mam-store{font-size:14.5px;font-weight:650;letter-spacing:-.01em;line-height:1.25;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mam-store-sub{display:flex;align-items:center;gap:6px;font-size:11.5px;color:var(--m-text3);margin-top:2px;flex-wrap:wrap}
.mam-live{display:inline-flex;align-items:center;gap:5px;color:var(--m-ok);font-weight:500}
.mam-live::before{content:"";width:6px;height:6px;border-radius:50%;background:var(--m-ok);box-shadow:0 0 0 3px color-mix(in srgb,var(--m-ok) 16%,transparent)}
.mam-envchip{display:inline-flex;align-items:center;padding:0 6px;height:17px;border-radius:5px;font-size:10.5px;font-weight:500;line-height:1;background:color-mix(in srgb,var(--m-warn) 14%,transparent);color:var(--m-warn-fg);border:1px solid color-mix(in srgb,var(--m-warn) 26%,transparent);white-space:nowrap}
.mam-top-actions{display:flex;align-items:center;gap:6px;flex:none}

/* ---------- 按钮 ---------- */
.mam-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:30px;padding:0 11px;border-radius:var(--m-rs);border:1px solid var(--m-border);background:var(--m-bg);color:var(--m-text);font-size:12.5px;font-weight:500;cursor:pointer;white-space:nowrap;line-height:1;transition:background .12s,border-color .12s,color .12s}
.mam-btn:hover:not(:disabled){background:var(--m-bg2);border-color:color-mix(in srgb,var(--m-text) 20%,var(--m-border))}
.mam-btn:focus-visible,.mam-iconbtn:focus-visible,.mam-nav-item:focus-visible,.mam-trow:focus-visible,.mam-link:focus-visible,.mam-fchip:focus-visible,.mam-banner-x:focus-visible{outline:2px solid var(--m-accent);outline-offset:2px}
.mam-btn:disabled{opacity:.45;cursor:not-allowed}
.mam-btn-primary{background:var(--m-accent);border-color:var(--m-accent);color:var(--m-accent-fg)}
.mam-btn-primary:hover:not(:disabled){background:color-mix(in srgb,var(--m-accent) 86%,#000);border-color:color-mix(in srgb,var(--m-accent) 86%,#000);color:var(--m-accent-fg)}
.mam-btn-ghost{border-color:transparent;background:transparent;color:var(--m-text2)}
.mam-btn-ghost:hover:not(:disabled){background:var(--m-bg2);border-color:transparent;color:var(--m-text)}
.mam-btn-danger{color:var(--m-bad);border-color:color-mix(in srgb,var(--m-bad) 30%,transparent);background:transparent}
.mam-btn-danger:hover:not(:disabled){background:color-mix(in srgb,var(--m-bad) 8%,transparent);border-color:color-mix(in srgb,var(--m-bad) 55%,transparent);color:var(--m-bad)}
.mam-btn-sm{height:27px;padding:0 9px;font-size:12px;border-radius:8px}
.mam-btn-xs{height:24px;padding:0 8px;font-size:11.5px;border-radius:7px}
.mam-iconbtn{width:30px;height:30px;padding:0;border-radius:var(--m-rs);border:1px solid var(--m-border);background:var(--m-bg);display:inline-flex;align-items:center;justify-content:center;color:var(--m-text2);cursor:pointer;flex:none;transition:background .12s,color .12s,border-color .12s}
.mam-iconbtn:hover:not(:disabled){background:var(--m-bg2);color:var(--m-text)}
.mam-iconbtn:disabled{opacity:.45;cursor:not-allowed}
.mam-link{border:none;background:none;color:var(--m-accent);cursor:pointer;font-size:12px;font-weight:500;padding:0;font-family:inherit;white-space:nowrap}
.mam-link:hover{text-decoration:underline}

/* ---------- 主体布局 ---------- */
.mam-main{display:flex;flex-direction:column;flex:1;min-height:0}
.mam-content{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;background:color-mix(in srgb,var(--m-text) 2.5%,var(--m-bg));scrollbar-width:thin;scrollbar-color:color-mix(in srgb,var(--m-text) 16%,transparent) transparent}
.mam-page{width:100%;max-width:1000px;margin:0 auto;padding:14px 14px 32px;display:flex;flex-direction:column;gap:12px}
.mam-stack{display:flex;flex-direction:column;gap:12px}
.mam-stack-sm{display:flex;flex-direction:column;gap:8px}

/* ---------- 导航 ---------- */
.mam-nav{flex:none;display:flex;align-items:center;gap:2px;overflow-x:auto;padding:8px 12px;border-bottom:1px solid var(--m-border-soft);background:var(--m-bg);scrollbar-width:none}
.mam-nav::-webkit-scrollbar{display:none}
.mam-nav-group{display:flex;align-items:center;gap:2px;flex:none}
.mam-nav-label{display:none}
.mam-nav-item{display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 10px;border:none;border-radius:999px;background:transparent;color:var(--m-text2);font-size:12.5px;font-weight:500;cursor:pointer;white-space:nowrap;flex:none;transition:background .12s,color .12s}
.mam-nav-item:hover{background:var(--m-bg2);color:var(--m-text)}
.mam-nav-item.is-active{background:color-mix(in srgb,var(--m-accent) 11%,transparent);color:var(--m-accent);font-weight:600}
.mam-nav-item svg{flex:none;opacity:.8}
.mam-nav-item.is-active svg{opacity:1}
.mam-nav-count{display:inline-flex;align-items:center;justify-content:center;min-width:16px;height:16px;padding:0 4px;border-radius:999px;font-size:10.5px;font-weight:600;line-height:1;background:var(--m-bad);color:#fff}
@container (min-width: 860px){
  .mam-main{display:grid;grid-template-columns:212px minmax(0,1fr)}
  .mam-nav{flex-direction:column;align-items:stretch;overflow:visible;overflow-y:auto;gap:16px;border-bottom:none;border-right:1px solid var(--m-border-soft);padding:14px 10px}
  .mam-nav-group{flex-direction:column;align-items:stretch;gap:2px}
  .mam-nav-label{display:block;font-size:11px;font-weight:600;color:var(--m-text3);padding:0 10px 4px;letter-spacing:.03em}
  .mam-nav-item{width:100%;justify-content:flex-start;height:32px;padding:0 10px;border-radius:8px}
  .mam-nav-count{margin-left:auto}
  .mam-page{padding:20px 24px 36px}
}

/* ---------- 页头 ---------- */
.mam-ph{display:flex;align-items:flex-end;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-top:2px}
.mam-ph-title{font-size:17px;font-weight:650;letter-spacing:-.015em;line-height:1.2}
.mam-ph-desc{font-size:12px;color:var(--m-text3);margin-top:3px}
.mam-ph-actions{display:flex;gap:6px;align-items:center;flex-wrap:wrap}

/* ---------- 提示条 ---------- */
.mam-banner{display:flex;align-items:flex-start;gap:8px;padding:9px 12px;border-radius:11px;font-size:12.5px;line-height:1.55;border:1px solid}
.mam-banner svg{flex:none;margin-top:2px}
.mam-banner-txt{flex:1;min-width:0;word-break:break-word}
.mam-banner-ok{background:color-mix(in srgb,var(--m-ok) 9%,var(--m-bg));border-color:color-mix(in srgb,var(--m-ok) 26%,transparent);color:color-mix(in srgb,var(--m-ok) 78%,var(--m-text))}
.mam-banner-err{background:color-mix(in srgb,var(--m-bad) 7%,var(--m-bg));border-color:color-mix(in srgb,var(--m-bad) 26%,transparent);color:color-mix(in srgb,var(--m-bad) 78%,var(--m-text))}
.mam-banner-warn{background:color-mix(in srgb,var(--m-warn) 8%,var(--m-bg));border-color:color-mix(in srgb,var(--m-warn) 26%,transparent);color:var(--m-warn-fg)}
.mam-banner-x{border:none;background:none;color:inherit;cursor:pointer;padding:2px;display:inline-flex;opacity:.7;flex:none}
.mam-banner-x:hover{opacity:1}

/* ---------- 卡片 ---------- */
.mam-card{background:var(--m-bg);border:1px solid var(--m-border);border-radius:var(--m-r);box-shadow:0 1px 2px rgba(16,24,40,.03)}
.mam-card-h{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:13px 15px 0}
.mam-card-h-main{min-width:0}
.mam-card-title{font-size:13px;font-weight:600;letter-spacing:-.005em;display:flex;align-items:center;gap:7px}
.mam-card-desc{font-size:11.5px;color:var(--m-text3);margin-top:2px}
.mam-card-aux{font-size:11.5px;color:var(--m-text3);white-space:nowrap}
.mam-card-b{padding:12px 15px 15px;display:flex;flex-direction:column;gap:10px}
.mam-list{display:flex;flex-direction:column}
.mam-lrow{display:flex;align-items:center;gap:9px;padding:10px 15px;border-top:1px solid var(--m-border-soft);font-size:12.5px;min-width:0}
.mam-lrow-main{flex:1;min-width:0}
.mam-lrow-title{font-weight:550;font-size:12.5px;line-height:1.4;word-break:break-word}
.mam-lrow-sub{font-size:11.5px;color:var(--m-text3);margin-top:1px;word-break:break-word}
.mam-lrow-name{flex:none;width:64px;color:var(--m-text3)}
.mam-lrow-val{flex:1;min-width:0;word-break:break-word}
.mam-lrow-side{flex:none;text-align:right;display:flex;flex-direction:column;align-items:flex-end;gap:3px}
.mam-lrow-amt{font-weight:600;font-size:12.5px;font-variant-numeric:tabular-nums;white-space:nowrap}

/* ---------- KPI ---------- */
.mam-kpis{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.mam-kpi{background:var(--m-bg);border:1px solid var(--m-border);border-radius:var(--m-r);padding:13px 14px;box-shadow:0 1px 2px rgba(16,24,40,.03);min-width:0}
.mam-kpi:last-child:nth-child(odd){grid-column:1 / -1}
.mam-kpi-label{font-size:11.5px;color:var(--m-text3);font-weight:500}
.mam-kpi-value{font-size:24px;font-weight:650;letter-spacing:-.025em;line-height:1.15;margin-top:4px;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mam-kpi-unit{font-size:12px;font-weight:400;color:var(--m-text3);margin-left:3px}
.mam-kpi-foot{display:flex;align-items:center;gap:5px;margin-top:5px;font-size:11px;color:var(--m-text3);white-space:nowrap;flex-wrap:wrap}
.mam-delta{display:inline-flex;align-items:center;gap:2px;font-weight:600}
.mam-delta-up{color:var(--m-ok)}
.mam-delta-down{color:var(--m-bad)}
.mam-delta-flat{color:var(--m-text3)}
@container (min-width: 560px){
  .mam-kpis{grid-template-columns:repeat(3,minmax(0,1fr))}
  .mam-kpi:last-child:nth-child(odd){grid-column:auto}
}

/* ---------- 图表 ---------- */
.mam-chart{position:relative;padding-top:2px}
.mam-chart-grid{position:absolute;left:0;right:0;top:2px;height:calc(100% - 24px);display:flex;flex-direction:column;justify-content:space-between;pointer-events:none}
.mam-chart-grid i{display:block;border-top:1px dashed var(--m-border-soft)}
.mam-bars{position:relative;display:flex;align-items:flex-end;gap:6px;height:124px}
.mam-barcol{flex:1;min-width:0;display:flex;flex-direction:column;justify-content:flex-end;height:100%;gap:6px}
.mam-barwrap{flex:1;display:flex;align-items:flex-end}
.mam-bar{width:100%;border-radius:5px 5px 3px 3px;background:color-mix(in srgb,var(--m-accent) 24%,transparent);min-height:3px;transition:height .25s ease,background .15s}
.mam-barcol:hover .mam-bar{background:color-mix(in srgb,var(--m-accent) 45%,transparent)}
.mam-bar.is-today{background:var(--m-accent)}
.mam-bar.is-today:hover{background:var(--m-accent)}
.mam-bar.is-zero{background:color-mix(in srgb,var(--m-text) 10%,transparent)}
.mam-barday{font-size:10.5px;color:var(--m-text3);line-height:1;text-align:center;font-variant-numeric:tabular-nums}
.mam-chart-empty{display:flex;align-items:center;gap:8px;padding:14px 2px 10px;font-size:12px;color:var(--m-text3);line-height:1.6}
.mam-chart-empty svg{flex:none;color:var(--m-accent);opacity:.75}

/* ---------- 待办列表 ---------- */
.mam-trow{display:flex;align-items:center;gap:11px;width:100%;padding:11px 15px;border:none;border-top:1px solid var(--m-border-soft);background:transparent;text-align:left;cursor:pointer;color:inherit;font:inherit;transition:background .12s}
.mam-trow:first-child{border-top:none}
.mam-trow:hover{background:var(--m-bg2)}
.mam-trow-ico{width:30px;height:30px;border-radius:9px;flex:none;display:flex;align-items:center;justify-content:center;background:var(--m-bg2);color:var(--m-text2)}
.mam-trow-hot .mam-trow-ico{background:color-mix(in srgb,var(--m-warn) 13%,transparent);color:var(--m-warn-fg)}
.mam-trow-main{flex:1;min-width:0}
.mam-trow-title{display:block;font-size:12.5px;font-weight:600}
.mam-trow-desc{display:block;font-size:11.5px;color:var(--m-text3);margin-top:1px}
.mam-trow-count{font-size:12.5px;font-weight:650;color:var(--m-text3);font-variant-numeric:tabular-nums}
.mam-trow-hot .mam-trow-count{color:var(--m-warn-fg)}
.mam-trow-chev{color:var(--m-text3);flex:none;opacity:.65}
.mam-allclear{display:flex;align-items:center;gap:7px;font-size:12.5px;color:var(--m-ok);padding:2px 0}

/* ---------- 提示块 ---------- */
.mam-callout{display:flex;gap:10px;align-items:flex-start;padding:12px 14px;border-radius:var(--m-r);border:1px solid;font-size:12.5px;line-height:1.55}
.mam-callout-warn{background:color-mix(in srgb,var(--m-warn) 8%,var(--m-bg));border-color:color-mix(in srgb,var(--m-warn) 26%,transparent)}
.mam-callout-ico{flex:none;width:28px;height:28px;border-radius:9px;display:flex;align-items:center;justify-content:center;background:color-mix(in srgb,var(--m-warn) 16%,transparent);color:var(--m-warn-fg)}
.mam-callout-main{flex:1;min-width:0}
.mam-callout-title{font-weight:600;font-size:12.5px}
.mam-callout-desc{font-size:12px;color:var(--m-text2);margin-top:2px}

/* ---------- 徽章 / 标签 ---------- */
.mam-badge{display:inline-flex;align-items:center;gap:5px;padding:0 8px;height:20px;border-radius:999px;font-size:11.5px;font-weight:500;line-height:1;white-space:nowrap;border:1px solid transparent}
.mam-badge::before{content:"";width:5px;height:5px;border-radius:50%;background:currentColor;opacity:.9;flex:none}
.mam-badge-nodot::before{display:none}
.mam-badge-ok{color:color-mix(in srgb,var(--m-ok) 82%,var(--m-text));background:color-mix(in srgb,var(--m-ok) 10%,transparent);border-color:color-mix(in srgb,var(--m-ok) 20%,transparent)}
.mam-badge-wait{color:color-mix(in srgb,var(--m-accent) 85%,var(--m-text));background:color-mix(in srgb,var(--m-accent) 9%,transparent);border-color:color-mix(in srgb,var(--m-accent) 20%,transparent)}
.mam-badge-warn{color:var(--m-warn-fg);background:color-mix(in srgb,var(--m-warn) 11%,transparent);border-color:color-mix(in srgb,var(--m-warn) 24%,transparent)}
.mam-badge-bad{color:color-mix(in srgb,var(--m-bad) 82%,var(--m-text));background:color-mix(in srgb,var(--m-bad) 9%,transparent);border-color:color-mix(in srgb,var(--m-bad) 22%,transparent)}
.mam-badge-mute{color:var(--m-text3);background:color-mix(in srgb,var(--m-text) 6%,transparent);border-color:color-mix(in srgb,var(--m-text) 10%,transparent)}
.mam-chip{display:inline-flex;align-items:center;height:20px;padding:0 7px;border-radius:6px;font-size:11px;color:var(--m-text2);background:var(--m-bg2);border:1px solid var(--m-border-soft);white-space:nowrap}
.mam-chips{display:flex;align-items:center;gap:5px;flex-wrap:wrap}

/* ---------- 圆点 ---------- */
.mam-dot{display:inline-block;width:8px;height:8px;border-radius:50%;flex:none}
.mam-dot-ok{background:var(--m-ok)}
.mam-dot-wait{background:var(--m-accent)}
.mam-dot-warn{background:var(--m-warn)}
.mam-dot-bad{background:var(--m-bad)}
.mam-dot-mute{background:var(--m-text3);opacity:.5}

/* ---------- 键值表 ---------- */
.mam-kvs{display:grid;grid-template-columns:1fr;gap:0}
.mam-kv{display:flex;justify-content:space-between;align-items:baseline;gap:14px;padding:7px 0;font-size:12.5px;border-bottom:1px dashed var(--m-border-soft)}
.mam-kv:last-child{border-bottom:none}
.mam-k{color:var(--m-text3);flex:none}
.mam-v{text-align:right;word-break:break-word;font-weight:500;min-width:0}
@container (min-width: 640px){
  .mam-kvs{grid-template-columns:1fr 1fr;column-gap:28px}
}

/* ---------- 空状态 ---------- */
.mam-empty{display:flex;flex-direction:column;align-items:center;text-align:center;padding:32px 18px;gap:4px}
.mam-empty-ico{width:44px;height:44px;border-radius:14px;background:var(--m-bg2);color:var(--m-text3);display:flex;align-items:center;justify-content:center;margin-bottom:6px}
.mam-empty-title{font-size:13.5px;font-weight:600;color:var(--m-text)}
.mam-empty-desc{font-size:12px;color:var(--m-text3);line-height:1.65;max-width:320px}
.mam-loading{display:flex;flex-direction:column;align-items:center;gap:10px;padding:48px 20px;color:var(--m-text3);font-size:12.5px}
.mam-spinner{width:20px;height:20px;border-radius:50%;border:2px solid var(--m-border);border-top-color:var(--m-accent);animation:mam-spin .8s linear infinite}
@keyframes mam-spin{to{transform:rotate(360deg)}}

/* ---------- 商品 ---------- */
.mam-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(228px,1fr));gap:10px}
.mam-prod{display:flex;flex-direction:column;gap:9px;padding:13px 14px;min-width:0}
.mam-prod-top{display:flex;align-items:baseline;justify-content:space-between;gap:10px}
.mam-prod-name{font-size:13px;font-weight:600;line-height:1.35;word-break:break-word}
.mam-prod-price{font-size:14px;font-weight:650;white-space:nowrap;font-variant-numeric:tabular-nums}
.mam-stock{display:flex;flex-direction:column;gap:5px;margin-top:2px}
.mam-stock-txt{font-size:11px;color:var(--m-text2)}
.mam-prod-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:auto;padding-top:4px}
.mam-actions{display:inline-flex;gap:5px;flex-wrap:wrap;align-items:center}
.mam-actions-row{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.mam-progress{height:5px;border-radius:999px;background:color-mix(in srgb,var(--m-text) 9%,transparent);overflow:hidden}
.mam-progress-fill{height:100%;border-radius:999px;background:var(--m-accent);transition:width .3s ease}
.mam-progress-fill.is-ok{background:var(--m-ok)}
.mam-progress-fill.is-warn{background:var(--m-warn)}
.mam-progress-fill.is-bad{background:var(--m-bad)}

/* ---------- 表单 ---------- */
.mam-form{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.mam-full{grid-column:1 / -1}
.mam-field{display:flex;flex-direction:column;gap:5px;min-width:0}
.mam-field-label{font-size:11.5px;font-weight:500;color:var(--m-text2)}
.mam-field-hint{font-size:11px;color:var(--m-text3)}
.mam-input,.mam-select{height:32px;padding:0 10px;border:1px solid var(--m-border);border-radius:var(--m-rs);font-size:12.5px;background:var(--m-bg);color:var(--m-text);font-family:inherit;width:100%;transition:border-color .12s,box-shadow .12s}
.mam-input::placeholder{color:var(--m-text3);opacity:.8}
.mam-input:focus,.mam-select:focus{outline:none;border-color:var(--m-accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--m-accent) 15%,transparent)}
.mam-form-actions{display:flex;gap:6px;justify-content:flex-end;align-items:center;margin-top:2px}
.mam-code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:var(--m-bg2);padding:1px 5px;border-radius:5px;font-size:11px}
@container (max-width: 430px){
  .mam-form{grid-template-columns:1fr}
}

/* ---------- 订单 / 条目卡片 ---------- */
.mam-order{display:flex;flex-direction:column;padding:13px 14px;gap:10px}
.mam-order-top{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
.mam-order-main{min-width:0}
.mam-order-title{font-size:13px;font-weight:600;line-height:1.4;word-break:break-word}
.mam-order-meta{display:flex;align-items:center;gap:5px;flex-wrap:wrap;margin-top:6px}
.mam-order-side{flex:none;text-align:right}
.mam-order-amt{font-size:14px;font-weight:650;font-variant-numeric:tabular-nums;white-space:nowrap}
.mam-order-time{font-size:11.5px;color:var(--m-text3);margin-top:3px;white-space:nowrap}
.mam-order-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.mam-ship{border-top:1px dashed var(--m-border);padding-top:11px;display:flex;flex-direction:column;gap:8px}
.mam-ship-title{font-size:12px;font-weight:600;color:var(--m-text2)}
.mam-item{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:13px 14px}
.mam-item-col{flex-direction:column;align-items:stretch;gap:7px}
.mam-item-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:6px}
.mam-item-top{display:flex;align-items:center;justify-content:space-between;gap:10px}
.mam-item-title{font-size:13px;font-weight:600;line-height:1.4;word-break:break-word}
.mam-item-amt{font-size:14px;font-weight:650;font-variant-numeric:tabular-nums;white-space:nowrap}
.mam-item-note{font-size:12px;color:var(--m-text2);line-height:1.6;word-break:break-word}
.mam-clamp2{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}

/* ---------- 筛选 chips ---------- */
.mam-fchips{display:flex;gap:6px;flex-wrap:wrap}
.mam-fchip{display:inline-flex;align-items:center;gap:5px;height:27px;padding:0 10px;border-radius:999px;border:1px solid var(--m-border);background:var(--m-bg);color:var(--m-text2);font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background .12s,color .12s,border-color .12s}
.mam-fchip:hover{background:var(--m-bg2)}
.mam-fchip.is-active{background:var(--m-text);color:var(--m-bg);border-color:var(--m-text)}
.mam-fchip-n{font-size:11px;opacity:.7;font-variant-numeric:tabular-nums}

/* ---------- 接入向导 ---------- */
.mam-setup-grid{display:grid;grid-template-columns:1fr;gap:12px}
@container (min-width: 820px){
  .mam-setup-grid{grid-template-columns:minmax(0,.85fr) minmax(0,1.15fr);align-items:start}
}
.mam-steps{display:flex;flex-direction:column}
.mam-step{display:flex;gap:11px;align-items:flex-start;padding:11px 0;border-bottom:1px solid var(--m-border-soft)}
.mam-step:last-child{border-bottom:none;padding-bottom:2px}
.mam-step-n{width:24px;height:24px;border-radius:50%;flex:none;display:flex;align-items:center;justify-content:center;font-size:11.5px;font-weight:600;background:var(--m-bg2);color:var(--m-text3);border:1px solid var(--m-border)}
.mam-step.is-done .mam-step-n{background:color-mix(in srgb,var(--m-ok) 12%,transparent);border-color:color-mix(in srgb,var(--m-ok) 30%,transparent);color:var(--m-ok)}
.mam-step-main{flex:1;min-width:0}
.mam-step-title{font-size:12.5px;font-weight:600}
.mam-step-detail{font-size:11.5px;color:var(--m-text3);margin-top:2px;word-break:break-word}
.mam-subhead{font-size:12px;font-weight:600;color:var(--m-text2);margin-top:4px}
.mam-ol{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:4px;font-size:12px;line-height:1.65;color:var(--m-text2)}
.mam-devbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:9px 12px;border:1px solid var(--m-border);border-radius:11px;background:var(--m-bg);font-size:11.5px;color:var(--m-text2)}
.mam-alipay-state{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border:1px solid var(--m-border-soft);border-radius:11px;background:var(--m-bg2)}
.mam-list-inline{display:flex;flex-direction:column;gap:7px}
.mam-rail{display:flex;align-items:center;gap:8px;font-size:12.5px}
.mam-rail-name{flex:1;min-width:0}
.mam-pathbar{display:flex;gap:6px 16px;flex-wrap:wrap;padding:2px 2px 0;color:var(--m-text3)}
.mam-tech{display:flex;flex-direction:column;align-items:flex-start;gap:8px}
.mam-tech-card{width:100%}

/* ---------- 引导态（还没开店） ---------- */
.mam-onboard{max-width:520px;margin:0 auto;display:flex;flex-direction:column;align-items:center;text-align:center;padding:22px 6px 8px;gap:8px}
.mam-onboard-ico{width:56px;height:56px;border-radius:18px;display:flex;align-items:center;justify-content:center;color:var(--m-accent);background:color-mix(in srgb,var(--m-accent) 11%,transparent);margin-bottom:4px}
.mam-onboard-title{font-size:19px;font-weight:650;letter-spacing:-.015em}
.mam-onboard-desc{font-size:12.5px;color:var(--m-text3)}
.mam-onboard-opts{display:flex;flex-direction:column;gap:8px;width:100%;margin:10px 0 6px;text-align:left}
.mam-onboard-opt{display:flex;gap:11px;align-items:flex-start;padding:12px 13px;border:1px solid var(--m-border);border-radius:12px;background:var(--m-bg)}
.mam-onboard-opt-n{width:22px;height:22px;border-radius:50%;flex:none;display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:650;color:var(--m-accent);background:color-mix(in srgb,var(--m-accent) 11%,transparent)}
.mam-onboard-opt-title{font-size:12.5px;font-weight:600}
.mam-onboard-opt-desc{font-size:12px;color:var(--m-text3);line-height:1.6;margin-top:2px}

.mam-tab-icon{width:16px;height:16px;display:block}
@container (max-width: 380px){
  .mam-top{padding:10px}
  .mam-page{padding:12px 10px 28px}
  .mam-nav{padding:7px 10px}
}
@media (prefers-reduced-motion: reduce){
  .mam-panel *{transition:none !important;animation:none !important}
}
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

      // ---------- 工具函数 ----------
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
      const money = (v, c) => {
        if (v == null || v === "") return "—"
        const sym = c && c !== "CNY" ? c + " " : "¥"
        const n = Number(v)
        if (!Number.isFinite(n)) return sym + v
        return sym + n.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      }
      const short = (s, n = 10) => (s == null ? "—" : String(s).length > n ? String(s).slice(0, n) + "…" : String(s))
      const pctDelta = (cur, prev) => {
        const c = Number(cur) || 0
        const p = Number(prev) || 0
        if (p === 0) return c > 0 ? { dir: "up", text: "新增" } : null
        const d = ((c - p) / p) * 100
        if (Math.abs(d) < 0.05) return { dir: "flat", text: "持平" }
        return { dir: d > 0 ? "up" : "down", text: (d > 0 ? "+" : "") + d.toFixed(1) + "%" }
      }

      // ---------- 基础组件 ----------
      const Dot = ({ tone }) => h("span", { className: "mam-dot mam-dot-" + (tone ?? "mute") })

      const Badge = ({ tone = "mute", children, dot = true }) =>
        h("span", { className: "mam-badge mam-badge-" + tone + (dot ? "" : " mam-badge-nodot") }, children)

      /** 状态标签：色点 + 中文 */
      const Status = ({ group, value }) => h(Badge, { tone: toneOf(value) }, t(group, value))

      const Chip = ({ children }) => h("span", { className: "mam-chip" }, children)

      const Card = ({ title, desc, right, children, className }) =>
        h("section", { className: "mam-card" + (className ? " " + className : "") },
          title || desc || right
            ? h("div", { className: "mam-card-h" },
                h("div", { className: "mam-card-h-main" },
                  title ? h("div", { className: "mam-card-title" }, title) : null,
                  desc ? h("div", { className: "mam-card-desc" }, desc) : null),
                right ?? null)
            : null,
          children)

      const CardBody = ({ children, className }) => h("div", { className: "mam-card-b" + (className ? " " + className : "") }, children)

      const Kv = ({ k, v, mono }) =>
        h("div", { className: "mam-kv" },
          h("span", { className: "mam-k" }, k),
          h("span", { className: "mam-v" + (mono ? " mam-mono" : "") }, v ?? "—"))

      const Field = ({ label, hint, full, children }) =>
        h("label", { className: "mam-field" + (full ? " mam-full" : "") },
          h("span", { className: "mam-field-label" }, label),
          children,
          hint ? h("span", { className: "mam-field-hint" }, hint) : null)

      const Empty = ({ icon = "inbox", title, desc, children }) =>
        h("div", { className: "mam-empty" },
          h("div", { className: "mam-empty-ico" }, h(Icon, { name: icon, size: 20 })),
          title ? h("div", { className: "mam-empty-title" }, title) : null,
          desc ? h("div", { className: "mam-empty-desc" }, desc) : null,
          children ?? null)

      const Banner = ({ kind, children, onClose }) =>
        h("div", { className: "mam-banner mam-banner-" + kind, role: kind === "ok" ? "status" : "alert" },
          h(Icon, { name: kind === "ok" ? "check" : "alert", size: 15 }),
          h("div", { className: "mam-banner-txt" }, children),
          onClose
            ? h("button", { className: "mam-banner-x", type: "button", "aria-label": "关闭", onClick: onClose }, h(Icon, { name: "x", size: 14 }))
            : null)

      const PageHead = ({ title, desc, children }) =>
        h("div", { className: "mam-ph" },
          h("div", null,
            h("h1", { className: "mam-ph-title" }, title),
            desc ? h("p", { className: "mam-ph-desc" }, desc) : null),
          children ? h("div", { className: "mam-ph-actions" }, children) : null)

      const Delta = ({ d }) => {
        if (!d) return null
        return h("span", { className: "mam-delta mam-delta-" + d.dir },
          d.dir === "up" ? h(Icon, { name: "trendUp", size: 12 }) : d.dir === "down" ? h(Icon, { name: "trendDown", size: 12 }) : null,
          d.text)
      }

      const Kpi = ({ label, value, unit, delta, foot }) =>
        h("div", { className: "mam-kpi" },
          h("div", { className: "mam-kpi-label" }, label),
          h("div", { className: "mam-kpi-value" }, value, unit ? h("span", { className: "mam-kpi-unit" }, unit) : null),
          delta || foot
            ? h("div", { className: "mam-kpi-foot" },
                delta ? h(Delta, { d: delta }) : null,
                delta && foot ? h("span", null, "·") : null,
                foot ? h("span", null, foot) : null)
            : null)

      const Progress = ({ pct, tone }) =>
        h("div", { className: "mam-progress" },
          h("div", { className: "mam-progress-fill" + (tone ? " is-" + tone : ""), style: { width: Math.max(0, Math.min(100, pct)) + "%" } }))

      /** 近 7 天营收柱状图（无图表库，纯 div 高度 + 网格线）。 */
      const Spark = ({ daily }) => {
        const days = Array.isArray(daily) ? daily : []
        if (days.length === 0) return null
        const max = Math.max(...days.map((d) => Number(d.revenue) || 0), 1)
        const today = new Date().toISOString().slice(0, 10)
        return h("div", { className: "mam-chart" },
          h("div", { className: "mam-chart-grid", "aria-hidden": "true" }, h("i"), h("i"), h("i")),
          h("div", { className: "mam-bars" },
            days.map((d) => {
              const v = Number(d.revenue) || 0
              const pct = Math.max(v > 0 ? 4 : 1.5, Math.round((v / max) * 100))
              const isToday = d.date === today
              return h("div", { className: "mam-barcol", key: d.date, title: `${d.date} · ${money(d.revenue)} · ${d.orders} 单` },
                h("div", { className: "mam-barwrap" },
                  h("div", { className: "mam-bar" + (isToday ? " is-today" : "") + (v > 0 ? "" : " is-zero"), style: { height: pct + "%" } })),
                h("div", { className: "mam-barday" }, d.date.slice(5).replace("-", "/")))
            })))
      }

      // ---------- 视图 ----------
      const TAB_GROUPS = [
        { label: "经营", tabs: ["overview", "catalog", "orders"] },
        { label: "资金", tabs: ["payments", "refunds"] },
        { label: "履约", tabs: ["deliveries", "tickets"] },
        { label: "系统", tabs: ["audit", "settings", "setup"] },
      ]
      const TAB_LABEL = {
        setup: "接入", overview: "概览", catalog: "商品", orders: "订单", payments: "收款",
        refunds: "退款", deliveries: "交付", tickets: "工单", audit: "流水", settings: "设置",
      }
      const NAV_ICON = {
        overview: "grid", catalog: "package", orders: "bag", payments: "card", refunds: "refund",
        deliveries: "truck", tickets: "message", audit: "list", settings: "sliders", setup: "zap",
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
        const yest = daily.length > 1 ? daily[daily.length - 2] : null
        const dryOnly = rails.length > 0 && rails.every((r) => r.kind === "dry_run")
        const noRail = rails.length === 0
        const todoCount = (stats.to_ship || 0) + (stats.refunds_pending || 0) + (stats.tickets_open || 0)
        const weekTotal = daily.reduce((s, d) => s + (Number(d.revenue) || 0), 0)
        const retention = data.retention_days ?? idn.retention_days ?? 180

        const todos = [
          { key: "orders", icon: "truck", title: "待发货", desc: "已付款，等填物流单号", n: stats.to_ship || 0 },
          { key: "refunds", icon: "refund", title: "退款待批", desc: "买家申请了退款", n: stats.refunds_pending || 0 },
          { key: "catalog", icon: "package", title: "库存偏低", desc: "在售商品可售 ≤ 2 件", n: stats.low_stock || 0 },
          { key: "tickets", icon: "message", title: "工单待回", desc: "买家要求转人工", n: stats.tickets_open || 0 },
        ]

        return h("div", { className: "mam-stack" },
          h(PageHead, { title: "概览", desc: "今天卖了多少、该发哪些货、钱到没到" }),

          h("div", { className: "mam-kpis" },
            h(Kpi, { label: "今日营收", value: money(today.revenue), delta: yest ? pctDelta(today.revenue, yest.revenue) : null, foot: "较昨日" }),
            h(Kpi, { label: "今日订单", value: today.orders ?? 0, unit: "笔", delta: yest ? pctDelta(today.orders, yest.orders) : null, foot: "较昨日" }),
            h(Kpi, { label: "待你处理", value: todoCount, unit: "件", foot: todoCount > 0 ? "在下方待办里处理" : "暂无待办" })),

          h(Card, { title: "近 7 天营收", right: h("span", { className: "mam-card-aux" }, "合计 " + money(weekTotal)) },
            h(CardBody, null,
              weekTotal > 0
                ? h(Spark, { daily })
                : h("div", { className: "mam-chart-empty" }, h(Icon, { name: "trendUp", size: 16 }), "还没有成交记录。把商品卡页发给买家或 Agent，成交后这里会出现 7 天趋势。"))),

          h(Card, { title: "待处理事项", desc: todoCount > 0 ? `${todoCount} 件事等你处理` : null },
            todoCount === 0
              ? h(CardBody, null, h("div", { className: "mam-allclear" }, h(Icon, { name: "check", size: 15 }), "都处理完了，没有待办"))
              : h("div", { className: "mam-list" },
                  todos.filter((x) => x.n > 0).map((x) =>
                    h("button", { key: x.key, className: "mam-trow mam-trow-hot", type: "button", onClick: () => go(x.key) },
                      h("span", { className: "mam-trow-ico" }, h(Icon, { name: x.icon, size: 16 })),
                      h("span", { className: "mam-trow-main" },
                        h("span", { className: "mam-trow-title" }, x.title),
                        h("span", { className: "mam-trow-desc" }, x.desc)),
                      h("span", { className: "mam-trow-count" }, x.n),
                      h(Icon, { name: "chevronRight", size: 15, className: "mam-trow-chev" }))))),

          dryOnly || noRail
            ? h("div", { className: "mam-callout mam-callout-warn" },
                h("div", { className: "mam-callout-ico" }, h(Icon, { name: "alert", size: 16 })),
                h("div", { className: "mam-callout-main" },
                  h("div", { className: "mam-callout-title" }, "现在收不到真钱"),
                  h("div", { className: "mam-callout-desc" }, "店铺跑在联调模式：下单、付款、交付都能走通，但资金是模拟的。接真实收款需要配置支付宝等支付通道。"),
                  h("button", { className: "mam-btn mam-btn-primary mam-btn-sm", type: "button", style: { marginTop: 9 }, onClick: () => go("setup") },
                    "去接入支付宝 AI 付", h(Icon, { name: "arrowRight", size: 14 }))))
            : null,

          warnings.length > 0
            ? h(Banner, { kind: "warn" },
                "档案有 " + warnings.length + " 条提示：" + warnings
                  .map((w) => (typeof w === "string" ? w : w?.message ?? w?.path ?? ""))
                  .filter(Boolean)
                  .join("；"))
            : null,

          h(Card, { title: "店铺健康" },
            h("div", { className: "mam-list" },
              h("div", { className: "mam-lrow" },
                h(Dot, { tone: dryOnly || noRail ? "warn" : "ok" }),
                h("span", { className: "mam-lrow-name" }, "收款"),
                h("span", { className: "mam-lrow-val" }, noRail ? "没有可用通道" : dryOnly ? "联调模式，收不到真钱" : rails.map((r) => t("rail", r.kind)).join(" · ")),
                h("button", { className: "mam-link", type: "button", onClick: () => go("setup") }, dryOnly || noRail ? "去接入" : "查看")),
              h("div", { className: "mam-lrow" },
                h(Dot, { tone: idn.service_endpoint ? "ok" : "warn" }),
                h("span", { className: "mam-lrow-name" }, "公网地址"),
                h("span", { className: "mam-lrow-val" }, idn.service_endpoint ? short(idn.service_endpoint, 34) : "未配置，买家访问不到"),
                h("button", { className: "mam-link", type: "button", onClick: () => go("setup") }, "查看")),
              h("div", { className: "mam-lrow" },
                h(Dot, { tone: (stats.low_stock || 0) > 0 ? "warn" : "ok" }),
                h("span", { className: "mam-lrow-name" }, "库存"),
                h("span", { className: "mam-lrow-val" }, (stats.low_stock || 0) > 0 ? `${stats.low_stock} 个商品快卖完了` : "都还够卖"),
                h("button", { className: "mam-link", type: "button", onClick: () => go("catalog") }, "查看")),
              h("div", { className: "mam-lrow" },
                h(Dot, { tone: "ok" }),
                h("span", { className: "mam-lrow-name" }, "数据"),
                h("span", { className: "mam-lrow-val" }, `保留 ${retention} 天，买家信息已加密`)))),

          h(Card, { title: "店铺能力" },
            h(CardBody, null,
              h("div", { className: "mam-kvs" },
                h(Kv, { k: "能做到", v: t("tier", idn.tier) }),
                h(Kv, { k: "单笔上限", v: money(limits.max_order_amount) }),
                h(Kv, { k: "最大折扣", v: limits.max_discount_pct !== undefined ? `${limits.max_discount_pct}%` : "—" }),
                h(Kv, { k: "退款需你确认", v: `超过 ${money(limits.refund_requires_approval_above)}；Agent 发起的全部要确认` })))),

          h("div", { className: "mam-tech" },
            h("button", { className: "mam-btn mam-btn-ghost mam-btn-sm", type: "button", onClick: () => setShowTech((v) => !v) },
              h(Icon, { name: showTech ? "chevronDown" : "chevronRight", size: 14 }),
              showTech ? "收起技术信息" : "技术信息"),
            showTech
              ? h(Card, { className: "mam-tech-card" },
                  h(CardBody, null,
                    h("div", { className: "mam-kvs" },
                      h(Kv, { k: "商家 ID", v: idn.merchant_id, mono: true }),
                      h(Kv, { k: "法定名", v: idn.legal_name }),
                      h(Kv, { k: "档案文件", v: data.config?.merchantFile, mono: true }),
                      h(Kv, { k: "账本目录", v: data.config?.dataDir, mono: true }),
                      h(Kv, { k: "签名密钥", v: data.config?.secretSource }))))
              : null))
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
          if (i.stock === null) return h("div", { className: "mam-stock" }, h("span", { className: "mam-xs mam-muted" }, "不限量"))
          const pct = i.stock > 0 ? Math.round(((i.available ?? 0) / i.stock) * 100) : 0
          const tone = pct <= 20 ? "bad" : pct <= 50 ? "warn" : "ok"
          return h("div", { className: "mam-stock" },
            h(Progress, { pct, tone }),
            h("div", { className: "mam-stock-txt" }, `还剩 ${i.available} 件`, h("span", { className: "mam-muted" }, ` / 共 ${i.stock}`)))
        }

        return h("div", { className: "mam-stack" },
          h(PageHead, { title: "商品", desc: `${items?.length ?? 0} 个商品在卖` },
            h("button", { className: "mam-btn mam-btn-primary mam-btn-sm", type: "button", onClick: () => { setAdding((v) => !v); setErr(null) } },
              h(Icon, { name: adding ? "x" : "plus", size: 14 }), adding ? "取消" : "上新")),

          adding
            ? h(Card, { title: "上新品", desc: "上架后立刻能卖，不用重启；买家会看到一张商品卡。" },
                h(CardBody, null,
                  h("div", { className: "mam-form" },
                    h(Field, { label: "叫什么 *" }, h("input", { className: "mam-input", value: form.name, placeholder: "耶加雪菲 200g", onChange: (e) => setForm({ ...form, name: e.target.value }) })),
                    h(Field, { label: "卖多少钱 *" }, h("input", { className: "mam-input", value: form.price, placeholder: "98", onChange: (e) => setForm({ ...form, price: e.target.value }) })),
                    h(Field, { label: "有多少货", hint: "留空 = 不限量" }, h("input", { className: "mam-input", value: form.stock, placeholder: "20", onChange: (e) => setForm({ ...form, stock: e.target.value }) })),
                    h(Field, { label: "这是" }, h("select", { className: "mam-select", value: form.kind, onChange: (e) => setForm({ ...form, kind: e.target.value }) },
                      h("option", { value: "physical" }, "实物，要发货"),
                      h("option", { value: "digital" }, "数字商品，付款后下载"),
                      h("option", { value: "service" }, "服务，你人工交付"),
                      h("option", { value: "subscription" }, "订阅，开通权益"))),
                    form.kind === "digital"
                      ? h(Field, { label: "文件放在哪", hint: "你的网盘 / CDN 直链", full: true },
                          h("input", { className: "mam-input", value: form.file_url, placeholder: "https://cdn.example.com/file.pdf", onChange: (e) => setForm({ ...form, file_url: e.target.value }) }))
                      : null,
                    err ? h("div", { className: "mam-full" }, h(Banner, { kind: "err" }, err)) : null,
                    h("div", { className: "mam-form-actions mam-full" },
                      h("button", { className: "mam-btn", type: "button", onClick: () => { setAdding(false); setErr(null) } }, "取消"),
                      h("button", { className: "mam-btn mam-btn-primary", type: "button", disabled: saving, onClick: submit }, saving ? "保存中…" : "上架")))))
            : null,

          (items ?? []).length === 0
            ? h(Card, null, h(Empty, { icon: "package", title: "还没有商品", desc: "点右上角「上新」加第一个，或者直接跟 Agent 说「上一个 XX，卖多少钱」。" },
                h("button", { className: "mam-btn mam-btn-primary mam-btn-sm", type: "button", style: { marginTop: 10 }, onClick: () => setAdding(true) },
                  h(Icon, { name: "plus", size: 14 }), "上第一个商品")))
            : h("div", { className: "mam-grid" },
                (items ?? []).map((i) =>
                  h("article", { className: "mam-card mam-prod", key: i.item_id },
                    h("div", { className: "mam-prod-top" },
                      h("div", { className: "mam-prod-name" }, i.name),
                      h("div", { className: "mam-prod-price" }, money(i.price?.amount, i.currency))),
                    h("div", { className: "mam-chips" },
                      h(Chip, null, t("typ", i.type)),
                      h(Chip, null, t("ful", i.fulfillment)),
                      i.status !== "active" ? h(Status, { group: "item", value: i.status }) : null),
                    stockBar(i),
                    h("div", { className: "mam-prod-foot" },
                      h("span", { className: "mam-mono mam-muted" }, short(i.item_id, 14)),
                      h("span", { className: "mam-actions" },
                        h("button", { className: "mam-btn mam-btn-xs", type: "button", onClick: () => openCard(i.item_id), title: "打开买家看到的商品卡" }, h(Icon, { name: "eye", size: 13 }), "看卡页"),
                        h("button", { className: "mam-btn mam-btn-xs", type: "button", onClick: () => copyCard(i.item_id), title: "复制给 Agent 用的商品卡 JSON" }, h(Icon, { name: copied === i.item_id ? "check" : "copy", size: 13 }), copied === i.item_id ? "已复制" : "复制卡片")))))))
      }

      function OrdersView({ rows: items, onChanged }) {
        const [busy, setBusy] = useState(null)
        const [err, setErr] = useState(null)
        const [filter, setFilter] = useState("all")
        const [shipId, setShipId] = useState(null)
        const [shipForm, setShipForm] = useState({ tracking_no: "", carrier: "顺丰" })
        const list = items ?? []

        const run = async (key, path, body) => {
          setBusy(key)
          setErr(null)
          try {
            await api(path, { method: "POST", body: body ? JSON.stringify(body) : undefined })
            await onChanged()
            return true
          } catch (e) {
            setErr(e?.message ?? String(e))
            return false
          } finally {
            setBusy(null)
          }
        }
        const openShip = (o) => {
          setShipId(o.order_id)
          setShipForm({ tracking_no: "", carrier: "顺丰" })
          setErr(null)
        }
        const submitShip = async (o) => {
          if (!shipForm.tracking_no.trim()) return setErr("请填快递单号")
          const ok = await run(o.order_id, `/orders/${encodeURIComponent(o.order_id)}/ship`, {
            tracking_no: shipForm.tracking_no.trim(),
            carrier: shipForm.carrier.trim() || undefined,
          })
          if (ok) setShipId(null)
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

        const FILTERS = [
          { id: "all", label: "全部", match: () => true },
          { id: "created", label: "待付款", match: (o) => o.status === "created" || o.status === "draft" },
          { id: "paid", label: "已付款", match: (o) => o.status === "paid" },
          { id: "done", label: "已完结", match: (o) => ["completed", "cancelled", "refunded", "expired"].includes(o.status) },
        ]
        const cur = FILTERS.find((f) => f.id === filter) ?? FILTERS[0]
        const shown = list.filter(cur.match)

        return h("div", { className: "mam-stack" },
          h(PageHead, { title: "订单", desc: `${list.length} 笔订单` }),
          err ? h(Banner, { kind: "err", onClose: () => setErr(null) }, err) : null,

          list.length === 0
            ? h(Card, null, h(Empty, { icon: "bag", title: "还没有订单", desc: "把商品卡页链接发给买家，或让 Agent 在对话里推荐；下单后会出现在这里。" }))
            : h("div", { className: "mam-stack" },
                h("div", { className: "mam-fchips", role: "tablist", "aria-label": "按状态筛选订单" },
                  FILTERS.map((f) => {
                    const n = list.filter(f.match).length
                    return h("button", {
                      key: f.id,
                      className: "mam-fchip" + (filter === f.id ? " is-active" : ""),
                      type: "button",
                      role: "tab",
                      "aria-selected": filter === f.id,
                      onClick: () => setFilter(f.id),
                    }, f.label, h("span", { className: "mam-fchip-n" }, n))
                  })),

                shown.length === 0
                  ? h(Card, null, h(Empty, { icon: "bag", title: "这个状态下没有订单", desc: "换个筛选看看。" }))
                  : h("div", { className: "mam-stack-sm" },
                      shown.map((o) =>
                        h("article", { className: "mam-card mam-order", key: o.order_id },
                          h("div", { className: "mam-order-top" },
                            h("div", { className: "mam-order-main" },
                              h("div", { className: "mam-order-title" }, `${o.item_name ?? short(o.item_id, 14)} × ${o.quantity}`),
                              h("div", { className: "mam-order-meta" },
                                h(Status, { group: "order", value: o.status }),
                                o.delivery ? h(Status, { group: "deliv", value: o.delivery.status }) : null,
                                h(Chip, null, t("chan", o.channel)),
                                o.buyer?.contact ? h("span", { className: "mam-xs mam-muted" }, o.buyer.contact) : null)),
                            h("div", { className: "mam-order-side" },
                              h("div", { className: "mam-order-amt" }, money(o.total, o.currency)),
                              h("div", { className: "mam-order-time" }, ago(o.created_at)))),
                          h("div", { className: "mam-order-foot" },
                            h("span", { className: "mam-mono mam-muted mam-xs" }, short(o.order_id, 18)),
                            h("span", { className: "mam-actions" },
                              canShip(o) && shipId !== o.order_id
                                ? h("button", { className: "mam-btn mam-btn-primary mam-btn-sm", type: "button", disabled: busy === o.order_id, onClick: () => openShip(o) },
                                    busy === o.order_id ? "处理中…" : "去发货")
                                : null,
                              canConfirm(o)
                                ? h("button", { className: "mam-btn mam-btn-sm", type: "button", disabled: busy === o.order_id, onClick: () => confirm(o) }, "确认收货")
                                : null,
                              canCancel(o)
                                ? h("button", { className: "mam-btn mam-btn-danger mam-btn-sm", type: "button", disabled: busy === o.order_id, onClick: () => cancel(o) }, "取消订单")
                                : null)),
                          shipId === o.order_id
                            ? h("div", { className: "mam-ship" },
                                h("div", { className: "mam-ship-title" }, "登记发货"),
                                h("div", { className: "mam-form" },
                                  h(Field, { label: "快递单号 *" },
                                    h("input", { className: "mam-input", value: shipForm.tracking_no, placeholder: "SF1234567890", autoFocus: true, onChange: (e) => setShipForm({ ...shipForm, tracking_no: e.target.value }) })),
                                  h(Field, { label: "哪家快递" },
                                    h("input", { className: "mam-input", value: shipForm.carrier, placeholder: "顺丰", onChange: (e) => setShipForm({ ...shipForm, carrier: e.target.value }) })),
                                  h("div", { className: "mam-form-actions mam-full" },
                                    h("button", { className: "mam-btn mam-btn-sm", type: "button", onClick: () => setShipId(null) }, "取消"),
                                    h("button", { className: "mam-btn mam-btn-primary mam-btn-sm", type: "button", disabled: busy === o.order_id, onClick: () => submitShip(o) },
                                      busy === o.order_id ? "提交中…" : "确认发货"))))
                            : null)))))
      }

      function PaymentsView({ checkouts, events }) {
        return h("div", { className: "mam-stack" },
          h(PageHead, { title: "收款", desc: "收银台与支付渠道回调" }),
          h(Card, { title: "收款记录", desc: `${(checkouts ?? []).length} 笔` },
            (checkouts ?? []).length === 0
              ? h(Empty, { icon: "card", title: "还没有收款记录", desc: "买家下单建收银台后会出现在这里。" })
              : h("div", { className: "mam-list" },
                  (checkouts ?? []).map((c) =>
                    h("div", { className: "mam-lrow", key: c.checkout_id },
                      h("div", { className: "mam-lrow-main" },
                        h("div", { className: "mam-lrow-title mam-mono" }, short(c.order_id, 14)),
                        h("div", { className: "mam-lrow-sub" }, `${t("rail", c.kind)} · ${ago(c.created_at)}`)),
                      h("div", { className: "mam-lrow-side" },
                        h("div", { className: "mam-lrow-amt" }, money(c.amount, c.currency)),
                        h(Status, { group: "pay", value: c.status })))))),
          h(Card, { title: "支付回调", desc: `${(events ?? []).length} 条` },
            (events ?? []).length === 0
              ? h(Empty, { icon: "zap", title: "支付渠道还没回调过", desc: "付款成功后渠道会回调本店 /webhook/payments，验签通过后自动入账。" })
              : h("div", { className: "mam-list" },
                  (events ?? []).map((e) =>
                    h("div", { className: "mam-lrow", key: e.event_id },
                      h("div", { className: "mam-lrow-main" },
                        h("div", { className: "mam-lrow-title mam-mono" }, short(e.order_id, 14)),
                        h("div", { className: "mam-lrow-sub" }, `${ago(e.received_at)}${e.reject_reason ? " · " + short(e.reject_reason, 40) : ""}`)),
                      h("div", { className: "mam-lrow-side" },
                        h("div", { className: "mam-lrow-amt" }, money(e.amount, e.currency)),
                        h(Status, { group: "pay", value: e.status })))))))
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
        return h("div", { className: "mam-stack" },
          h(PageHead, { title: "退款", desc: `${(items ?? []).length} 笔退款` }),
          err ? h(Banner, { kind: "err", onClose: () => setErr(null) }, err) : null,
          (items ?? []).length === 0
            ? h(Card, null, h(Empty, { icon: "refund", title: "没有退款", desc: "买家申请退款后会出现在这里，你确认后点「同意退款」出账。" }))
            : h("div", { className: "mam-stack-sm" },
                (items ?? []).map((r) =>
                  h("article", { className: "mam-card mam-item", key: r.refund_id },
                    h("div", { className: "mam-item-main" },
                      h("div", { className: "mam-item-top" },
                        h("span", { className: "mam-item-title" }, "退款 · 订单 " + short(r.order_id, 14)),
                        h("span", { className: "mam-item-amt" }, money(r.amount, r.currency))),
                      h("div", { className: "mam-chips" },
                        h(Status, { group: "refund", value: r.status }),
                        r.approval_required ? h(Badge, { tone: "warn" }, "需要你确认") : null,
                        h("span", { className: "mam-xs mam-muted" }, ago(r.created_at))),
                      r.reason ? h("div", { className: "mam-item-note" }, "原因：" + r.reason) : null),
                    r.status === "requested"
                      ? h("button", { className: "mam-btn mam-btn-danger mam-btn-sm", type: "button", disabled: busy === r.refund_id, onClick: () => issue(r) },
                          busy === r.refund_id ? "处理中…" : "同意退款")
                      : null))))
      }

      function DeliveriesView({ rows: items }) {
        return h("div", { className: "mam-stack" },
          h(PageHead, { title: "交付", desc: `${(items ?? []).length} 笔交付` }),
          (items ?? []).length === 0
            ? h(Card, null, h(Empty, { icon: "truck", title: "还没有交付", desc: "数字商品付款后会自动签发下载链接；实物订单在「订单」里点发货。" }))
            : h("div", { className: "mam-stack-sm" },
                (items ?? []).map((d) =>
                  h("article", { className: "mam-card mam-item mam-item-col", key: d.delivery_id },
                    h("div", { className: "mam-item-top" },
                      h("span", { className: "mam-item-title" }, t("ful", d.mode, d.mode)),
                      h(Status, { group: "deliv", value: d.status })),
                    h("div", { className: "mam-chips" },
                      h(Chip, null, "订单 " + short(d.order_id, 12)),
                      d.tracking_no ? h(Chip, null, `${d.carrier ?? ""} ${d.tracking_no}`.trim()) : null,
                      d.max_redemptions ? h(Chip, null, `已下载 ${d.redemptions}/${d.max_redemptions} 次`) : null),
                    d.expires_at ? h("div", { className: "mam-item-note mam-xs" }, "链接有效至 " + timeStr(d.expires_at)) : null))))
      }

      function TicketsView({ rows: items }) {
        return h("div", { className: "mam-stack" },
          h(PageHead, { title: "工单", desc: `${(items ?? []).length} 个工单` }),
          (items ?? []).length === 0
            ? h(Card, null, h(Empty, { icon: "message", title: "没有工单", desc: "买家或 Agent 要求转人工时会自动建单。" }))
            : h("div", { className: "mam-stack-sm" },
                (items ?? []).map((tk) =>
                  h("article", { className: "mam-card mam-item mam-item-col", key: tk.ticket_id },
                    h("div", { className: "mam-item-top" },
                      h("span", { className: "mam-item-title" }, tk.subject ?? "工单"),
                      h(Status, { group: "ticket", value: tk.status })),
                    tk.body ? h("div", { className: "mam-item-note mam-clamp2" }, tk.body) : null,
                    h("div", { className: "mam-chips" },
                      h(Chip, null, tk.order_id ? "订单 " + short(tk.order_id, 12) : "无关联订单"),
                      tk.contact ? h(Chip, null, short(tk.contact, 20)) : null,
                      h("span", { className: "mam-xs mam-muted" }, ago(tk.created_at)))))))
      }

      function AuditView({ rows: items }) {
        const label = {
          "order.created": "新建订单", "order.completed": "确认交易", "order.cancelled": "取消订单", "order.expired": "超时释放",
          "payment.verified": "收到付款", "payment.rejected": "付款被拒", "checkout.created": "发起收款",
          "delivery.issued": "交付完成", "delivery.redeemed": "买家下载", "delivery.confirmed": "确认签收", "delivery.rejected": "买家拒收",
          "refund.requested": "申请退款", "refund.issued": "退款出账",
          "dispute.raised": "发起争议", "dispute.mediated": "争议调解", "dispute.arbitrated": "争议仲裁",
          "merchant.refreshed": "重读档案", "catalog.item_added": "上新品", "pii.purged": "清理过期数据",
        }
        const list = items ?? []
        const groups = []
        for (const a of list) {
          const day = String(a.ts ?? "").slice(0, 10)
          const last = groups[groups.length - 1]
          if (last && last.day === day) last.items.push(a)
          else groups.push({ day, items: [a] })
        }
        const dayLabel = (day) => {
          const today = new Date().toISOString().slice(0, 10)
          const y = new Date(Date.now() - 86400_000).toISOString().slice(0, 10)
          if (day === today) return "今天"
          if (day === y) return "昨天"
          return day || "更早"
        }
        return h("div", { className: "mam-stack" },
          h(PageHead, { title: "流水", desc: "只增不改，不含买家隐私" }),
          list.length === 0
            ? h(Card, null, h(Empty, { icon: "list", title: "还没有流水", desc: "建单、收款、退款、交付都会自动记一条。" }))
            : groups.map((g) =>
                h(Card, { key: g.day, title: dayLabel(g.day), desc: `${g.items.length} 条` },
                  h("div", { className: "mam-list" },
                    g.items.map((a, idx) =>
                      h("div", { className: "mam-lrow", key: `${a.ts}-${idx}` },
                        h("div", { className: "mam-lrow-main" },
                          h("div", { className: "mam-lrow-title" }, (label[a.action] ?? a.action) + (a.count ? `（${a.count} 笔）` : "")),
                          h("div", { className: "mam-lrow-sub mam-mono" }, a.order_id ? short(a.order_id, 16) : "—")),
                        h("div", { className: "mam-lrow-side" },
                          a.amount ? h("div", { className: "mam-lrow-amt" }, money(a.amount, a.currency)) : null,
                          h("div", { className: "mam-lrow-sub" }, ago(a.ts)))))))))
      }

      function SettingsView({ data, go }) {
        if (!data) return h("div", { className: "mam-loading" }, "加载中…")
        const s = data
        const rails = Array.isArray(s.rails) ? s.rails : []
        const live = rails.filter((r) => r.live)
        return h("div", { className: "mam-stack" },
          h(PageHead, { title: "设置", desc: "收款、风控与访问边界" }),
          h(Card, { title: "怎么收钱" },
            h(CardBody, null,
              rails.length === 0
                ? h("div", { className: "mam-hint" }, "没有配置支付通道，买家下单后无法付款。")
                : h("div", { className: "mam-list-inline" },
                    rails.map((r) =>
                      h("div", { key: r.rail_id ?? r.kind, className: "mam-rail" },
                        h(Dot, { tone: r.live ? (r.callback_verified ? "ok" : "warn") : "warn" }),
                        h("span", { className: "mam-rail-name" }, t("rail", r.kind)),
                        h(Badge, { tone: r.live ? (r.callback_verified ? "ok" : "warn") : "mute" },
                          r.live ? (r.callback_verified ? "可收款" : "待验证回调") : "模拟支付，收不到真钱")))),
              live.length === 0
                ? h("div", { className: "mam-hint" },
                    "接真实收款：在「接入」页按向导配置支付宝 AI 付（alipay_aipay），填 app_id、密钥引用和回调地址。密钥只放环境变量，不要写进档案。")
                : null,
              live.length === 0
                ? h("div", null,
                    h("button", { className: "mam-btn mam-btn-primary mam-btn-sm", type: "button", onClick: () => go?.("setup") },
                      h(Icon, { name: "zap", size: 14 }), "去接入向导"))
                : null)),
          h(Card, { title: "风控" },
            h(CardBody, null,
              h("div", { className: "mam-kvs" },
                h(Kv, { k: "未付款订单占用库存", v: `${s.limits?.unpaid_order_ttl_minutes ?? 30} 分钟后自动释放` }),
                h(Kv, { k: "Agent 能自动退多少", v: money(s.limits?.agent_refund_auto_approve_max) + "（超过要你确认）" }),
                h(Kv, { k: "人工退款需确认", v: "超过 " + money(s.limits?.refund_requires_approval_above) }),
                h(Kv, { k: "库存怎么显示", v: t("stock", s.privacy?.stock_display) }),
                h(Kv, { k: "数据保留", v: s.retention_days ? `${s.retention_days} 天后自动清理已完结订单` : "永久保留" })))),
          h(Card, { title: "访问" },
            h(CardBody, null,
              h("div", { className: "mam-kvs" },
                h(Kv, { k: "公网地址", v: s.public_base_url ?? "未配置（买家访问不到）", mono: true }),
                h(Kv, { k: "管理口令", v: s.auth?.admin_token_configured ? "已设置" : "未设置（经反向代理访问会被拒）" }),
                h(Kv, { k: "买家下单", v: "购物卡自带凭证，不需要额外口令" }),
                h(Kv, { k: "档案文件", v: s.merchant_file, mono: true }),
                h(Kv, { k: "数据目录", v: s.data_dir, mono: true })))),
          s.market
            ? h(Card, { title: "市场" },
                h(CardBody, null,
                  h("div", { className: "mam-kvs" },
                    h(Kv, { k: "已上架", v: s.market.url }),
                    h(Kv, { k: "店铺地址", v: s.market.storefront_url ?? "—" }))))
            : h("div", { className: "mam-hint mam-hint-pad" }, "还没上架市场。配置公网地址后重新生成档案即可自动上架。"))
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
        const doneCount = steps.filter((x) => x.done).length
        const pct = steps.length > 0 ? Math.round((doneCount / steps.length) * 100) : 0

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

        return h("div", { className: "mam-stack" },
          h(PageHead, { title: "接入向导", desc: "四步上线：店铺档案 → 上架商品 → 配置收款 → 公网地址" }),

          env.isDev
            ? h("div", { className: "mam-devbar" },
                h("span", { className: "mam-envchip" }, "开发环境"),
                h("span", null, "演示数据只写 merchant.dev.json，不会进入商家生产档案。"))
            : null,

          h("div", { className: "mam-setup-grid" },
            h(Card, { title: "开店进度", desc: `${doneCount}/${steps.length} 已完成` },
              h(CardBody, null,
                h(Progress, { pct, tone: pct >= 100 ? "ok" : undefined }),
                h("div", { className: "mam-steps" },
                  steps.map((s, i) =>
                    h("div", { key: s.id, className: "mam-step" + (s.done ? " is-done" : "") },
                      h("span", { className: "mam-step-n" }, s.done ? h(Icon, { name: "check", size: 13 }) : String(i + 1)),
                      h("div", { className: "mam-step-main" },
                        h("div", { className: "mam-step-title" }, s.title),
                        h("div", { className: "mam-step-detail" }, s.detail)),
                      s.id === "catalog"
                        ? h("button", { className: "mam-link", type: "button", onClick: () => go("catalog") }, "去上架")
                        : s.id === "profile" && !s.done
                          ? h("button", { className: "mam-link", type: "button", onClick: () => go("overview") }, "怎么开店")
                          : null))))),

            h(Card, {
              title: "收款：支付宝 AI 付",
              right: live.length > 0 ? h(Badge, { tone: "ok" }, "已接真实收款") : h(Badge, { tone: "warn" }, "联调模式"),
            },
              h(CardBody, null,
                h("div", { className: "mam-hint" },
                  "现在" + (live.length > 0 ? "已有真实收款通道。" : "只有联调模拟支付（dry_run），能走通下单和交付，但收不到真钱。") +
                  "真实收款建议接入「" + (guide.product ?? "AI 网页应用收款") + "」。"),
                h("div", { className: "mam-actions-row" },
                  h("button", { className: "mam-btn mam-btn-primary mam-btn-sm", type: "button", onClick: () => window.open(guide.console_url ?? "https://aipay.alipay.com/", "_blank", "noopener") },
                    "打开支付宝 AI 付", h(Icon, { name: "external", size: 13 })),
                  h("button", { className: "mam-btn mam-btn-sm", type: "button", onClick: () => window.open(guide.docs_url ?? "https://aipay.alipay.com/", "_blank", "noopener") }, "接入文档"),
                  guide.sales_code ? h("span", { className: "mam-muted mam-xs" }, (guide.sales_code_label ?? "销售码") + " " + guide.sales_code) : null),

                h("div", { className: "mam-subhead" }, "开通步骤"),
                h("ol", { className: "mam-ol" }, (guide.steps ?? []).map((x, i) => h("li", { key: i }, x))),
                h("div", { className: "mam-subhead" }, "材料清单"),
                h("ul", { className: "mam-ol" }, (guide.requirements ?? []).map((x, i) => h("li", { key: i }, x))),

                rails.length > 0
                  ? h("div", { className: "mam-list-inline" },
                      rails.map((r) =>
                        h("div", { key: r.rail_id ?? r.kind, className: "mam-rail" },
                          h(Dot, { tone: r.live ? (r.callback_verified ? "ok" : "warn") : "warn" }),
                          h("span", { className: "mam-rail-name" }, t("rail", r.kind)),
                          h(Badge, { tone: r.live ? (r.callback_verified ? "ok" : "warn") : "mute" },
                            r.live ? (r.callback_verified ? "可收款" : "待回调联调") : "模拟支付，收不到真钱"))))
                  : null,

                alipay
                  ? h("div", { className: "mam-alipay-state" },
                      h("div", { className: "mam-kvs" },
                        h(Kv, { k: "app_id", v: alipay.app_id ?? "—", mono: true }),
                        h(Kv, { k: "回调地址", v: alipay.notify_url ?? "—", mono: true }),
                        h(Kv, { k: "回调验签", v: alipay.callback_verified ? "已联调" : "未联调" })),
                      (alipay.missing ?? []).length > 0
                        ? h(Banner, { kind: "err" }, "还缺：" + alipay.missing.join("、"))
                        : null,
                      checks.length > 0
                        ? h("div", { className: "mam-hint" },
                            "环境变量：" + checks.map((c) => c.name + (c.present ? " ✓" : " ✗")).join(" · ") +
                            (checks.some((c) => !c.present) ? "（未设置的变量在启动 dsh 前 export，重启后生效）" : ""))
                        : null)
                  : null,

                h("div", { className: "mam-subhead" }, "填写并保存到 merchant.json"),
                h("div", { className: "mam-form" },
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
                  h("div", { className: "mam-form-actions mam-full" },
                    h("button", { className: "mam-btn mam-btn-sm", type: "button", onClick: copyNotify, disabled: !(form.notify_url || data.notify_url_suggestion) }, "复制回调地址"),
                    h("button", { className: "mam-btn mam-btn-primary mam-btn-sm", type: "button", onClick: save, disabled: busy }, busy ? "保存中…" : "保存配置")),
                  h("div", { className: "mam-hint mam-full" },
                    "密钥只写环境变量名，不写具体密钥；保存后插件会重读档案，不需要重启。")),

                msg ? h(Banner, { kind: "ok", onClose: () => setMsg(null) }, msg) : null,
                err ? h(Banner, { kind: "err", onClose: () => setErr(null) }, err) : null))),

          h(Card, { title: "上线检查" },
            h(CardBody, null,
              h("div", { className: "mam-kvs" },
                h(Kv, { k: "公网地址", v: data.public_base_url ?? "未配置（买家与支付宝回调都访问不到）", mono: true }),
                h(Kv, { k: "服务端点", v: data.service_endpoint ?? "—", mono: true }),
                h(Kv, { k: "建议回调地址", v: data.notify_url_suggestion ?? "配置公网地址后自动生成", mono: true })),
              h("div", { className: "mam-hint" },
                "公网地址配在 merchant.json 的 dsh.agent.public_base_url；上线前确认端口可公网访问，并设置 DSH_ADMIN_TOKEN 保护管理面。"))),

          h("div", { className: "mam-pathbar" },
            h("span", { className: "mam-mono mam-xs" }, "档案 " + (data.config?.merchantFile ?? "—")),
            h("span", { className: "mam-mono mam-xs" }, "账本 " + (data.config?.dataDir ?? "—"))))
      }

      /** 还没开店时的引导页。 */
      const BootstrapCard = ({ busy, onRefresh }) =>
        h("div", { className: "mam-onboard" },
          h("div", { className: "mam-onboard-ico" }, h(Icon, { name: "store", size: 26 })),
          h("h1", { className: "mam-onboard-title" }, "还没有开店"),
          h("p", { className: "mam-onboard-desc" }, "准备好店名和商品清单，几步就能把店开起来。"),
          h("div", { className: "mam-onboard-opts" },
            h("div", { className: "mam-onboard-opt" },
              h("span", { className: "mam-onboard-opt-n" }, "1"),
              h("div", null,
                h("div", { className: "mam-onboard-opt-title" }, "最快的方式：跟 Agent 说"),
                h("div", { className: "mam-onboard-opt-desc" }, "在对话里说「帮我开店」，告诉它店名和卖什么（名字、价格、库存），它会把档案建好。"))),
            h("div", { className: "mam-onboard-opt" },
              h("span", { className: "mam-onboard-opt-n" }, "2"),
              h("div", null,
                h("div", { className: "mam-onboard-opt-title" }, "已经有 merchant.json"),
                h("div", { className: "mam-onboard-opt-desc" }, "把它放到 ", h("code", { className: "mam-code" }, "DSH_MERCHANT_FILE"), " 指向的位置，然后点下面的按钮。"))),
            h("div", { className: "mam-onboard-opt" },
              h("span", { className: "mam-onboard-opt-n" }, "3"),
              h("div", null,
                h("div", { className: "mam-onboard-opt-title" }, "开起来之后"),
                h("div", { className: "mam-onboard-opt-desc" }, "去「接入」页配收款与公网地址，再把商品卡页发给买家或 Agent。")))),
          h("button", { className: "mam-btn mam-btn-primary", type: "button", disabled: busy, onClick: onRefresh },
            busy ? "读取中…" : "读取档案"))

      // ---------- 主面板 ----------
      function MerchantAdminPanel() {
        useStyle()
        const [data, setData] = useState(null)
        const [lists, setLists] = useState({})
        const [view, setView] = useState("overview")
        const [error, setError] = useState(null)
        const [msg, setMsg] = useState(null)
        const [busy, setBusy] = useState(false)
        const navRef = useRef(null)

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

        useEffect(() => {
          if (!msg) return undefined
          const timer = setTimeout(() => setMsg(null), 6000)
          return () => clearTimeout(timer)
        }, [msg])

        // 窄栏横向标签条：切换视图时把当前项滚进可见区（宽屏无横向滚动，不会触发）
        useEffect(() => {
          const el = navRef.current
          if (!el || typeof el.querySelector !== "function") return
          const active = el.querySelector(".mam-nav-item.is-active")
          if (active && typeof active.scrollIntoView === "function") {
            try {
              active.scrollIntoView({ inline: "nearest", block: "nearest" })
            } catch {
              /* 忽略 */
            }
          }
        }, [view, data])

        const act = async (path) => {
          setBusy(true)
          setMsg(null)
          setError(null)
          try {
            const r = await api(path, { method: "POST" })
            setMsg(r?.note ?? "已重新读取商家档案")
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
            h("main", { className: "mam-content" },
              h("div", { className: "mam-page" },
                error
                  ? h(Banner, { kind: "err" }, "加载失败：" + error)
                  : h("div", { className: "mam-loading" }, h("div", { className: "mam-spinner" }), "正在读取商家档案…"))))
        }

        const mode = data.mode ?? "bootstrap"
        const idn = data.identity ?? null
        const stats = data.stats ?? null
        const bootstrap = mode !== "live"
        const rails = Array.isArray(idn?.rails) ? idn.rails : []
        const dryOnly = rails.length > 0 && rails.every((r) => r.kind === "dry_run")
        const needSetup = !bootstrap && (dryOnly || rails.length === 0 || !idn?.service_endpoint)
        const badges = {
          orders: stats?.to_ship || 0,
          refunds: stats?.refunds_pending || 0,
          tickets: stats?.tickets_open || 0,
          catalog: stats?.low_stock || 0,
        }
        const initial = (idn?.name ?? "店").trim().slice(0, 1).toUpperCase() || "店"

        const renderView = () =>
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
                          : h(SettingsView, { data: lists.settings ?? null, go })

        return h("div", { className: "mam-panel" },
          h("header", { className: "mam-top" },
            h("div", { className: "mam-top-id" },
              h("div", { className: "mam-avatar", "aria-hidden": "true" }, initial),
              h("div", { className: "mam-top-txt" },
                h("div", { className: "mam-store" }, idn?.name ?? "我的店"),
                h("div", { className: "mam-store-sub" },
                  bootstrap
                    ? h("span", null, "还没开店")
                    : h("span", { className: "mam-live" }, "营业中"),
                  !bootstrap ? h("span", null, "·") : null,
                  !bootstrap ? h("span", null, t("tier", idn?.tier)) : null,
                  data.config?.env?.isDev ? h("span", { className: "mam-envchip" }, "开发环境") : null))),
            h("div", { className: "mam-top-actions" },
              needSetup && view !== "setup"
                ? h("button", { className: "mam-btn mam-btn-primary mam-btn-sm", type: "button", onClick: () => go("setup") },
                    h(Icon, { name: "zap", size: 13 }), "完成接入")
                : null,
              h("button", { className: "mam-iconbtn", type: "button", title: "看店铺（买家视角）", "aria-label": "看店铺",
                onClick: () => window.open(API_ROOT + "/storefront", "_blank", "noopener") }, h(Icon, { name: "store", size: 16 })),
              h("button", { className: "mam-iconbtn", type: "button", title: "重读档案", "aria-label": "重读档案", disabled: busy, onClick: () => act("/refresh") },
                h(Icon, { name: "refresh", size: 16 })))),

          bootstrap
            ? h("main", { className: "mam-content" },
                h("div", { className: "mam-page" },
                  msg ? h(Banner, { kind: "ok", onClose: () => setMsg(null) }, msg) : null,
                  error ? h(Banner, { kind: "err", onClose: () => setError(null) }, error) : null,
                  h(BootstrapCard, { busy, onRefresh: () => act("/refresh") })))
            : h("div", { className: "mam-main" },
                h("nav", { className: "mam-nav", "aria-label": "商家后台导航", ref: navRef },
                  TAB_GROUPS.map((g) =>
                    h("div", { className: "mam-nav-group", key: g.label },
                      h("div", { className: "mam-nav-label" }, g.label),
                      g.tabs.map((id) =>
                        h("button", {
                          key: id,
                          className: "mam-nav-item" + (view === id ? " is-active" : ""),
                          type: "button",
                          "aria-current": view === id ? "page" : undefined,
                          onClick: () => go(id),
                        },
                          h(Icon, { name: NAV_ICON[id], size: 16 }),
                          h("span", null, TAB_LABEL[id]),
                          badges[id] > 0 ? h("span", { className: "mam-nav-count" }, badges[id]) : null))))),
                h("main", { className: "mam-content" },
                  h("div", { className: "mam-page" },
                    msg ? h(Banner, { kind: "ok", onClose: () => setMsg(null) }, msg) : null,
                    error ? h(Banner, { kind: "err", onClose: () => setError(null) }, error) : null,
                    renderView()))))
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
