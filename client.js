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
  const SHOP_PATH = "/shop"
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
      const SHOP_ROOT = mountPrefixOf(document.baseURI) + SHOP_PATH

      function readableUrl(raw, publicBase) {
        if (!raw) return ""
        if (/^https?:\/\//i.test(raw)) return raw
        if (publicBase) return String(publicBase).replace(/\/+$/, "") + raw
        if (typeof window !== "undefined" && /^https?:/i.test(window.location?.origin ?? "")) {
          return window.location.origin + mountPrefixOf(document.baseURI) + raw
        }
        return raw
      }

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

      async function downloadCsv(path, filename, notify) {
        try {
          const res = await fetch(API_ROOT + path)
          if (!res.ok) throw new Error("HTTP " + res.status)
          const blob = await res.blob()
          const url = URL.createObjectURL(blob)
          const a = document.createElement("a")
          a.href = url
          a.download = filename
          document.body.appendChild(a)
          a.click()
          a.remove()
          URL.revokeObjectURL(url)
          notify?.("已导出 " + filename)
        } catch (e) {
          notify?.("导出失败：" + (e?.message ?? e))
        }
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
        dispute: { raised: "待处理", mediated: "已调解", arbitrated: "已仲裁" },
        ruling: { buyer: "买家胜诉", seller: "卖家胜诉" },
        track: { picked_up: "已揽收", in_transit: "运输中", out_for_delivery: "派送中", delivered: "已送达", exception: "物流异常" },
        notifyEvent: { "refund.requested": "退款待批", "refund.issued": "退款已出账", "delivery.rejected": "买家拒收", "stock.low": "库存偏低" },
        quote: { inquiry: "待回复", countered: "议价中", bound: "已锁定" },
        idVerify: { unverified: "未核验", pending: "核验中", verified: "已核验" },
      }
      const t = (group, key, fallback) => (T[group] && T[group][key]) || fallback || key || "—"

      /** 状态色调：ok 绿 / wait 蓝 / warn 橙 / bad 红 / mute 灰 */
      const toneOf = (key) => {
        if (["paid", "completed", "processed", "issued", "active", "verified", "connected", "received", "confirmed", "mediated", "arbitrated", "delivered", "bound"].includes(key)) return "ok"
        if (["created", "pending", "requested", "draft", "open", "pending_payment", "picked_up", "out_for_delivery", "inquiry"].includes(key)) return "wait"
        if (["refunded", "in_transit", "shipping", "expired", "raised", "exception", "countered"].includes(key)) return "warn"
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
        shield: '<path d="M12 2.5 4.5 5.8v5.7c0 4.6 3.2 8.9 7.5 10 4.3-1.1 7.5-5.4 7.5-10V5.8L12 2.5Z"/><path d="m9 12 2 2 4-4"/>',
        edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/>',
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
.mam-prod-thumb{width:100%;height:112px;object-fit:cover;border-radius:8px;border:1px solid var(--m-border-soft);background:var(--m-bg2);display:block}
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
.mam-checkrow{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--m-text2);cursor:pointer;user-select:none}
.mam-checkrow input{accent-color:var(--m-accent)}
.mam-checks{display:flex;flex-wrap:wrap;gap:8px 14px}
.mam-timeline{display:flex;flex-direction:column;gap:5px;border-left:2px solid var(--m-border);padding-left:10px;margin-top:2px}
.mam-tlev{font-size:11.5px;color:var(--m-text2);line-height:1.5}
.mam-tlev-time{color:var(--m-text3);font-variant-numeric:tabular-nums;margin-right:6px}
.mam-copybox{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 9px;border:1px solid var(--m-border-soft);border-radius:8px;background:var(--m-bg2);min-width:0}
.mam-copybox-txt{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mam-nav-dot{width:6px;height:6px;border-radius:50%;background:var(--m-warn);flex:none}
@container (min-width: 860px){.mam-nav-dot{margin-left:auto}}
.mam-seg{display:inline-flex;align-items:center;gap:2px;padding:3px;border-radius:10px;background:var(--m-bg2);border:1px solid var(--m-border-soft);align-self:flex-start;max-width:100%;overflow-x:auto;scrollbar-width:none}
.mam-seg::-webkit-scrollbar{display:none}
.mam-seg-btn{display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 11px;border:none;border-radius:7px;background:transparent;color:var(--m-text2);font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap;flex:none;transition:background .12s,color .12s,box-shadow .12s}
.mam-seg-btn:hover{color:var(--m-text)}
.mam-seg-btn.is-active{background:var(--m-bg);color:var(--m-text);font-weight:600;box-shadow:0 1px 2px rgba(16,24,40,.08)}
.mam-seg-btn:focus-visible{outline:2px solid var(--m-accent);outline-offset:1px}
.mam-seg-n{display:inline-flex;align-items:center;justify-content:center;min-width:15px;height:15px;padding:0 4px;border-radius:999px;font-size:10px;font-weight:600;line-height:1;background:color-mix(in srgb,var(--m-warn) 18%,transparent);color:var(--m-warn-fg)}
.mam-seg-btn.is-active .mam-seg-n{background:color-mix(in srgb,var(--m-accent) 16%,transparent);color:var(--m-accent)}
.mam-setup-strip{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 12px;border-radius:10px;border:1px solid color-mix(in srgb,var(--m-warn) 28%,transparent);background:color-mix(in srgb,var(--m-warn) 7%,var(--m-bg));font-size:12px;color:var(--m-text2)}
.mam-setup-strip-txt{display:flex;align-items:center;gap:7px;min-width:0;flex:1}
.mam-setup-strip-txt svg{flex:none;color:var(--m-warn-fg)}
.mam-confirm{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:10px;border:1px solid color-mix(in srgb,var(--m-bad) 26%,transparent);background:color-mix(in srgb,var(--m-bad) 5%,var(--m-bg))}
.mam-confirm-safe{border-color:color-mix(in srgb,var(--m-accent) 26%,transparent);background:color-mix(in srgb,var(--m-accent) 5%,var(--m-bg))}
.mam-confirm-title{font-size:12.5px;font-weight:600;color:var(--m-text)}
.mam-confirm-desc{font-size:11.5px;color:var(--m-text2);line-height:1.55}
.mam-confirm-actions{display:flex;gap:6px;justify-content:flex-end}
.mam-details{border-top:1px dashed var(--m-border);padding-top:10px}
.mam-summary{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:500;color:var(--m-text2);cursor:pointer;list-style:none;user-select:none}
.mam-summary::-webkit-details-marker{display:none}
.mam-summary:hover{color:var(--m-text)}
.mam-details-body{display:flex;flex-direction:column;gap:9px;padding-top:10px}
.mam-toast{position:absolute;right:14px;bottom:14px;z-index:20;display:flex;align-items:center;gap:7px;max-width:calc(100% - 28px);padding:8px 12px;border-radius:10px;border:1px solid color-mix(in srgb,var(--m-ok) 32%,transparent);background:var(--m-bg);color:var(--m-text);font-size:12px;font-weight:500;box-shadow:0 6px 20px rgba(16,24,40,.12)}
.mam-toast svg{flex:none;color:var(--m-ok)}
.mam-panel{position:relative}
.mam-searchbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.mam-search{flex:1;min-width:140px;max-width:260px;height:28px;padding:0 9px;border:1px solid var(--m-border);border-radius:8px;font-size:12px;background:var(--m-bg);color:var(--m-text);font-family:inherit}
.mam-search:focus{outline:none;border-color:var(--m-accent);box-shadow:0 0 0 2px color-mix(in srgb,var(--m-accent) 15%,transparent)}
.mam-step-strip{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:9px 12px;border-radius:11px;border:1px solid var(--m-border);background:var(--m-bg);font-size:12px}
.mam-step-pill{display:inline-flex;align-items:center;gap:5px;color:var(--m-text3);white-space:nowrap}
.mam-step-pill.is-done{color:var(--m-text)}
.mam-step-pill i{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;border-radius:50%;font-style:normal;font-size:10px;font-weight:600;background:var(--m-bg2);color:var(--m-text3);border:1px solid var(--m-border)}
.mam-step-pill.is-done i{background:color-mix(in srgb,var(--m-ok) 14%,transparent);border-color:color-mix(in srgb,var(--m-ok) 32%,transparent);color:var(--m-ok)}
.mam-step-sep{color:var(--m-border);font-size:11px}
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

      const Segmented = ({ items, value, onChange, label = "切换子视图" }) =>
        h("div", { className: "mam-seg", role: "tablist", "aria-label": label },
          items.map((it) =>
            h("button", {
              key: it.id,
              type: "button",
              role: "tab",
              "aria-selected": value === it.id,
              className: "mam-seg-btn" + (value === it.id ? " is-active" : ""),
              onClick: () => onChange(it.id),
            },
              it.label,
              it.count > 0 ? h("span", { className: "mam-seg-n" }, it.count) : null)))

      const CopyBtn = ({ text, label = "复制", copiedLabel = "已复制", size = "xs", title }) => {
        const [done, setDone] = useState(false)
        const onClick = async () => {
          if (!text) return
          try {
            await navigator.clipboard.writeText(text)
            setDone(true)
            setTimeout(() => setDone(false), 1500)
          } catch {
            /* 静默 */
          }
        }
        return h("button", { className: `mam-btn mam-btn-${size}`, type: "button", title, onClick, disabled: !text },
          h(Icon, { name: done ? "check" : "copy", size: 12 }),
          done ? copiedLabel : label)
      }

      const InlineConfirm = ({ title, desc, confirmLabel = "确认", cancelLabel = "取消", danger = true, busy, onConfirm, onCancel }) =>
        h("div", { className: "mam-confirm" + (danger ? "" : " mam-confirm-safe"), role: "alertdialog", "aria-label": title },
          h("div", { className: "mam-confirm-title" }, title),
          desc ? h("div", { className: "mam-confirm-desc" }, desc) : null,
          h("div", { className: "mam-confirm-actions" },
            h("button", { className: "mam-btn mam-btn-xs", type: "button", disabled: busy, onClick: onCancel }, cancelLabel),
            h("button", { className: "mam-btn mam-btn-xs " + (danger ? "mam-btn-danger" : "mam-btn-primary"), type: "button", disabled: busy, onClick: onConfirm },
              busy ? "处理中…" : confirmLabel)))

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
        { label: "经营", tabs: ["overview", "catalog", "orders", "aftersales"] },
        { label: "系统", tabs: ["audit", "settings"] },
      ]
      const TAB_LABEL = {
        overview: "概览", catalog: "商品", orders: "订单", aftersales: "售后", audit: "流水", settings: "配置",
      }
      const NAV_ICON = {
        overview: "grid", catalog: "package", orders: "bag", aftersales: "shield", audit: "list", settings: "sliders",
      }

      function OverviewView({ data, go }) {
        const idn = data.identity ?? {}
        const stats = data.stats ?? {}
        const daily = Array.isArray(data.daily) ? data.daily : []
        const warnings = Array.isArray(data.warnings) ? data.warnings : []
        const rails = Array.isArray(idn.rails) ? idn.rails : []

        const today = daily.length > 0 ? daily[daily.length - 1] : { revenue: 0, orders: 0 }
        const yest = daily.length > 1 ? daily[daily.length - 2] : null
        const dryOnly = rails.length > 0 && rails.every((r) => r.kind === "dry_run")
        const noRail = rails.length === 0
        const missingSetup = []
        if (dryOnly || noRail) missingSetup.push({ label: "真实收款通道", sub: "payment" })
        if (!idn.service_endpoint) missingSetup.push({ label: "公网地址", sub: "protocol" })

        const todoCount =
          (stats.to_ship || 0) +
          (stats.bank_transfer_pending || 0) +
          (stats.quotes_open || 0) +
          (stats.refunds_pending || 0) +
          (stats.disputes_open || 0) +
          (stats.tickets_open || 0)
        const weekTotal = daily.reduce((s, d) => s + (Number(d.revenue) || 0), 0)

        const todos = [
          { key: "ship", tab: "orders", opts: { sub: "orders", filter: "paid" }, icon: "truck", title: "待发货", desc: "已付款的实物订单，等填物流单号", n: stats.to_ship || 0 },
          { key: "bank", tab: "orders", opts: { sub: "orders", filter: "created" }, icon: "card", title: "对公转账待核账", desc: "收到银行水单后在订单里登记入账", n: stats.bank_transfer_pending || 0 },
          { key: "quotes", tab: "orders", opts: { sub: "quotes" }, icon: "message", title: "待处理议价", desc: "买家询盘或还价，等待回复或锁定", n: stats.quotes_open || 0 },
          { key: "refunds", tab: "aftersales", opts: { sub: "refunds" }, icon: "refund", title: "退款待批", desc: "买家申请了退款", n: stats.refunds_pending || 0 },
          { key: "disputes", tab: "aftersales", opts: { sub: "disputes" }, icon: "shield", title: "争议待处理", desc: "可查验证据包后调解或仲裁", n: stats.disputes_open || 0 },
          { key: "stock", tab: "catalog", opts: {}, icon: "package", title: "库存偏低", desc: "在售商品可售 ≤ 2 件", n: stats.low_stock || 0 },
          { key: "tickets", tab: "aftersales", opts: { sub: "tickets" }, icon: "message", title: "工单待回", desc: "买家要求转人工", n: stats.tickets_open || 0 },
        ]
        const activeTodos = todos.filter((x) => x.n > 0)

        return h("div", { className: "mam-stack" },
          h(PageHead, { title: "概览", desc: "今日经营数据与待办" }),

          missingSetup.length > 0
            ? h("div", { className: "mam-setup-strip" },
                h("div", { className: "mam-setup-strip-txt" },
                  h(Icon, { name: "alert", size: 15 }),
                  h("span", null, "还差：" + missingSetup.map((x) => x.label).join("、"))),
                h("button", { className: "mam-link", type: "button", onClick: () => go("settings", { sub: missingSetup[0].sub }) },
                  "去配置 →"))
            : null,

          h("div", { className: "mam-kpis" },
            h(Kpi, { label: "今日营收", value: money(today.revenue), delta: yest ? pctDelta(today.revenue, yest.revenue) : null, foot: "较昨日" }),
            h(Kpi, { label: "今日订单", value: today.orders ?? 0, unit: "笔", delta: yest ? pctDelta(today.orders, yest.orders) : null, foot: "较昨日" }),
            h(Kpi, { label: "待处理", value: todoCount, unit: "件", foot: todoCount > 0 ? "在下方处理" : "暂无待办" })),

          h(Card, { title: "待处理事项", desc: activeTodos.length > 0 ? `${activeTodos.length} 类事项需要处理` : null },
            activeTodos.length === 0
              ? h(CardBody, null, h("div", { className: "mam-allclear" }, h(Icon, { name: "check", size: 15 }), "都处理完了，没有待办"))
              : h("div", { className: "mam-list" },
                  activeTodos.map((x) =>
                    h("button", { key: x.key, className: "mam-trow mam-trow-hot", type: "button", onClick: () => go(x.tab, x.opts) },
                      h("span", { className: "mam-trow-ico" }, h(Icon, { name: x.icon, size: 16 })),
                      h("span", { className: "mam-trow-main" },
                        h("span", { className: "mam-trow-title" }, x.title),
                        h("span", { className: "mam-trow-desc" }, x.desc)),
                      h("span", { className: "mam-trow-count" }, x.n),
                      h(Icon, { name: "chevronRight", size: 15, className: "mam-trow-chev" }))))),

          h(Card, { title: "近 7 天营收", right: h("span", { className: "mam-card-aux" }, "合计 " + money(weekTotal)) },
            h(CardBody, null,
              weekTotal > 0
                ? h(Spark, { daily })
                : h("div", { className: "mam-chart-empty" }, h(Icon, { name: "trendUp", size: 16 }), "还没有成交记录。把商品卡页发给买家或 Agent，成交后这里会出现 7 天趋势。"))),

          warnings.length > 0
            ? h("details", { className: "mam-card" },
                h("summary", { className: "mam-summary", style: { padding: "11px 14px", display: "flex", width: "100%" } },
                  h(Icon, { name: "alert", size: 14 }),
                  `档案提醒（${warnings.length} 条）`,
                  h("span", { className: "mam-muted mam-xs", style: { marginLeft: "auto" } }, "点击展开")),
                h("div", { className: "mam-card-b", style: { paddingTop: 0 } },
                  warnings.map((w, idx) =>
                    h("div", { className: "mam-hint", key: idx },
                      "• " + (typeof w === "string" ? w : w?.message ?? w?.path ?? "")))))
            : null)
      }

      function CatalogView({ rows: items, publicBase = "", onChanged, notify }) {
        const [adding, setAdding] = useState(false)
        const [form, setForm] = useState({ name: "", price: "", stock: "", kind: "physical", file_url: "", image_url: "" })
        const [editingId, setEditingId] = useState(null)
        const [editForm, setEditForm] = useState({ name: "", price: "", stock: "", status: "active", delivery_url: "", image_url: "" })
        const [statusFilter, setStatusFilter] = useState("all")
        const [query, setQuery] = useState("")
        const [cardJson, setCardJson] = useState({})
        const [saving, setSaving] = useState(false)
        const [uploading, setUploading] = useState(false)
        const [err, setErr] = useState(null)

        const uploadImage = (file, target) => {
          if (!file) return
          if (file.size > 700 * 1024) { setErr("图片不能超过 700 KB"); return }
          setUploading(true); setErr(null)
          const reader = new FileReader()
          reader.onload = async () => {
            try {
              const r = await api("/catalog/upload-image", {
                method: "POST",
                body: JSON.stringify({
                  filename: file.name,
                  content_type: file.type || "image/png",
                  data_base64: String(reader.result ?? ""),
                }),
              })
              if (target === "add") setForm((f) => ({ ...f, image_url: r.url }))
              else setEditForm((f) => ({ ...f, image_url: r.url }))
              notify?.("主图已上传")
            } catch (e) {
              setErr(e?.message ?? String(e))
            } finally {
              setUploading(false)
            }
          }
          reader.onerror = () => { setUploading(false); setErr("读取图片失败") }
          reader.readAsDataURL(file)
        }

        const list = items ?? []
        const openCard = (id) => window.open(SHOP_ROOT + "/" + encodeURIComponent(id), "_blank", "noopener")
        const copyCardLink = async (id) => {
          const url = readableUrl(SHOP_PATH + "/" + encodeURIComponent(id), publicBase)
          try {
            await navigator.clipboard.writeText(url)
            notify?.("已复制商品链接")
          } catch {
            setErr("复制商品链接失败，请重试")
          }
        }
        const copyCard = async (id) => {
          try {
            let txt = cardJson[id]
            if (!txt) {
              const r = await api("/cards/" + encodeURIComponent(id))
              txt = JSON.stringify(r.card, null, 2)
              setCardJson((prev) => ({ ...prev, [id]: txt }))
            }
            await navigator.clipboard.writeText(txt)
            notify?.("已复制商品卡 JSON")
          } catch {
            setErr("复制商品卡失败，请重试")
          }
        }
        const startEdit = (item) => {
          setErr(null)
          setAdding(false)
          setEditingId(item.item_id)
          setEditForm({
            name: item.name ?? "",
            price: item.price?.amount ?? "",
            stock: item.stock === null || item.stock === undefined ? "" : String(item.stock),
            status: item.status ?? "active",
            delivery_url: item.delivery_url ?? "",
            image_url: item.image_url ?? "",
          })
        }
        const saveEdit = async (item) => {
          setErr(null)
          if (!editForm.name.trim()) return setErr("商品名必填")
          if (!String(editForm.price).trim()) return setErr("价格必填")
          setSaving(true)
          try {
            const patch = {
              name: editForm.name.trim(),
              price: String(editForm.price).trim(),
              stock: editForm.stock.trim() === "" ? null : Number(editForm.stock),
              status: editForm.status,
              image_url: editForm.image_url.trim(),
            }
            if (item.fulfillment === "download" || editForm.delivery_url.trim() !== "") {
              patch.delivery_url = editForm.delivery_url.trim()
            }
            await api("/catalog/items/" + encodeURIComponent(item.item_id), { method: "PATCH", body: JSON.stringify(patch) })
            setEditingId(null)
            notify?.("商品已更新并热生效")
            await onChanged()
          } catch (e) {
            setErr(e?.message ?? String(e))
          } finally {
            setSaving(false)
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
            if (form.image_url.trim()) body.image_url = form.image_url.trim()
            await api("/catalog/items", { method: "POST", body: JSON.stringify(body) })
            setForm({ name: "", price: "", stock: "", kind: "physical", file_url: "", image_url: "" })
            setAdding(false)
            notify?.("商品已上架")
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

        const q = query.trim().toLowerCase()
        const shown = list.filter((i) => {
          if (statusFilter === "active" && i.status !== "active") return false
          if (statusFilter === "inactive" && i.status === "active") return false
          if (!q) return true
          return String(i.name ?? "").toLowerCase().includes(q) || String(i.item_id ?? "").toLowerCase().includes(q)
        })

        return h("div", { className: "mam-stack" },
          h(PageHead, { title: "商品", desc: list.length > 0 ? `${list.length} 个商品` : "管理在售商品与库存" },
            list.length > 0 || adding
              ? h("button", { className: "mam-btn mam-btn-primary mam-btn-sm", type: "button", onClick: () => { setAdding((v) => !v); setEditingId(null); setErr(null) } },
                  h(Icon, { name: adding ? "x" : "plus", size: 14 }), adding ? "取消" : "上新")
              : null),

          !adding && err ? h(Banner, { kind: "err", onClose: () => setErr(null) }, err) : null,

          adding
            ? h(Card, { title: "上新品", desc: "上架后立刻能卖，不用重启。" },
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
                    h(Field, { label: "商品主图（选填）", hint: "填写 http(s) 图片链接，或上传本地图片（PNG/JPEG/WebP/GIF，≤700KB）", full: true },
                      h("div", { style: { display: "flex", gap: 6, alignItems: "center" } },
                        h("input", { className: "mam-input", style: { flex: 1 }, value: form.image_url, placeholder: "https://cdn.example.com/cover.jpg", onChange: (e) => setForm({ ...form, image_url: e.target.value }) }),
                        h("label", { className: "mam-btn mam-btn-sm", style: { cursor: uploading ? "default" : "pointer", whiteSpace: "nowrap" } },
                          uploading ? "上传中…" : "上传图片",
                          h("input", { type: "file", accept: "image/png,image/jpeg,image/webp,image/gif", style: { display: "none" }, disabled: uploading, onChange: (e) => { uploadImage(e.target.files?.[0], "add"); e.target.value = "" } })))),
                    form.kind === "digital"
                      ? h(Field, { label: "文件放在哪", hint: "你的网盘 / CDN 直链", full: true },
                          h("input", { className: "mam-input", value: form.file_url, placeholder: "https://cdn.example.com/file.pdf", onChange: (e) => setForm({ ...form, file_url: e.target.value }) }))
                      : null,
                    err ? h("div", { className: "mam-full" }, h(Banner, { kind: "err" }, err)) : null,
                    h("div", { className: "mam-form-actions mam-full" },
                      h("button", { className: "mam-btn", type: "button", onClick: () => { setAdding(false); setErr(null) } }, "取消"),
                      h("button", { className: "mam-btn mam-btn-primary", type: "button", disabled: saving, onClick: submit }, saving ? "保存中…" : "上架")))))
            : null,

          list.length === 0
            ? (!adding
                ? h(Card, null, h(Empty, { icon: "package", title: "还没有商品", desc: "添加第一个商品，或直接跟 Agent 说「上一个 XX，卖多少钱」。" },
                    h("button", { className: "mam-btn mam-btn-primary mam-btn-sm", type: "button", style: { marginTop: 10 }, onClick: () => setAdding(true) },
                      h(Icon, { name: "plus", size: 14 }), "上第一个商品")))
                : null)
            : h("div", { className: "mam-stack" },
                h("div", { className: "mam-searchbar" },
                  h("div", { className: "mam-fchips", role: "tablist", "aria-label": "按状态筛选商品" },
                    [
                      { id: "all", label: "全部", n: list.length },
                      { id: "active", label: "在售", n: list.filter((i) => i.status === "active").length },
                      { id: "inactive", label: "已下架", n: list.filter((i) => i.status !== "active").length },
                    ].map((f) =>
                      h("button", {
                        key: f.id,
                        type: "button",
                        role: "tab",
                        "aria-selected": statusFilter === f.id,
                        className: "mam-fchip" + (statusFilter === f.id ? " is-active" : ""),
                        onClick: () => setStatusFilter(f.id),
                      }, f.label, h("span", { className: "mam-fchip-n" }, f.n)))),
                  h("input", {
                    className: "mam-search",
                    type: "search",
                    value: query,
                    placeholder: "搜索商品名或 ID",
                    onChange: (e) => setQuery(e.target.value),
                  })),
                shown.length === 0
                  ? h(Card, null, h(Empty, { icon: "package", title: "没有匹配的商品", desc: "换个筛选条件或关键词试试。" }))
                  : h("div", { className: "mam-grid" },
                      shown.map((i) =>
                        h("article", { className: "mam-card mam-prod", key: i.item_id },
                          i.image_url ? h("img", { className: "mam-prod-thumb", src: i.image_url, alt: i.name ?? "", loading: "lazy" }) : null,
                          h("div", { className: "mam-prod-top" },
                            h("div", { className: "mam-prod-name" }, i.name),
                            h("div", { className: "mam-prod-price" }, money(i.price?.amount, i.currency))),
                          h("div", { className: "mam-chips" },
                            h(Chip, null, t("typ", i.type)),
                            h(Chip, null, t("ful", i.fulfillment)),
                            i.status !== "active" ? h(Status, { group: "item", value: i.status }) : null),
                          stockBar(i),
                          editingId === i.item_id
                            ? h("div", { className: "mam-ship" },
                                h("div", { className: "mam-form" },
                                  h(Field, { label: "商品名 *", full: true },
                                    h("input", { className: "mam-input", value: editForm.name, onChange: (e) => setEditForm({ ...editForm, name: e.target.value }) })),
                                  h(Field, { label: "价格（元） *" },
                                    h("input", { className: "mam-input", value: editForm.price, onChange: (e) => setEditForm({ ...editForm, price: e.target.value }) })),
                                  h(Field, { label: "库存", hint: "留空 = 不限量" },
                                    h("input", { className: "mam-input", value: editForm.stock, placeholder: "不限量", onChange: (e) => setEditForm({ ...editForm, stock: e.target.value }) })),
                                  h(Field, { label: "状态", full: true },
                                    h("select", { className: "mam-select", value: editForm.status, onChange: (e) => setEditForm({ ...editForm, status: e.target.value }) },
                                      h("option", { value: "active" }, "在售"),
                                      h("option", { value: "inactive" }, "已下架"))),
                                  h(Field, { label: "商品主图", hint: "留空清除，或直接上传本地图（≤700KB）", full: true },
                                    h("div", { style: { display: "flex", gap: 6, alignItems: "center" } },
                                      h("input", { className: "mam-input", style: { flex: 1 }, value: editForm.image_url, placeholder: "https://cdn.example.com/cover.jpg", onChange: (e) => setEditForm({ ...editForm, image_url: e.target.value }) }),
                                      h("label", { className: "mam-btn mam-btn-xs", style: { cursor: uploading ? "default" : "pointer", whiteSpace: "nowrap" } },
                                        uploading ? "上传中…" : "上传",
                                        h("input", { type: "file", accept: "image/png,image/jpeg,image/webp,image/gif", style: { display: "none" }, disabled: uploading, onChange: (e) => { uploadImage(e.target.files?.[0], "edit"); e.target.value = "" } })))),
                                  i.fulfillment === "download"
                                    ? h(Field, { label: "文件地址", hint: "留空清除", full: true },
                                        h("input", { className: "mam-input", value: editForm.delivery_url, placeholder: "https://cdn.example.com/file.pdf", onChange: (e) => setEditForm({ ...editForm, delivery_url: e.target.value }) }))
                                    : null,
                                  h("div", { className: "mam-form-actions mam-full" },
                                    h("button", { className: "mam-btn mam-btn-xs", type: "button", onClick: () => setEditingId(null) }, "取消"),
                                    h("button", { className: "mam-btn mam-btn-primary mam-btn-xs", type: "button", disabled: saving, onClick: () => saveEdit(i) }, saving ? "保存中…" : "保存"))))
                            : null,
                          h("div", { className: "mam-prod-foot" },
                            h("span", { className: "mam-mono mam-muted" }, short(i.item_id, 14)),
                            h("span", { className: "mam-actions" },
                              h("button", { className: "mam-btn mam-btn-xs", type: "button", onClick: () => (editingId === i.item_id ? setEditingId(null) : startEdit(i)), title: "编辑价格、库存、上下架" }, h(Icon, { name: "edit", size: 13 }), editingId === i.item_id ? "收起" : "编辑"),
                              h("button", { className: "mam-btn mam-btn-xs", type: "button", onClick: () => openCard(i.item_id), title: "打开买家看到的商品页" }, h(Icon, { name: "eye", size: 13 }), "商品页"),
                              h("button", { className: "mam-btn mam-btn-xs", type: "button", onClick: () => copyCardLink(i.item_id), title: "复制可发给买家的商品链接" }, h(Icon, { name: "copy", size: 13 }), "链接"),
                              h("button", { className: "mam-btn mam-btn-xs", type: "button", onClick: () => copyCard(i.item_id), title: "复制给 Agent 用的商品卡 JSON" }, h(Icon, { name: "copy", size: 13 }), "JSON"))))))))
      }

      function OrdersListSection({ rows: items, initialFilter = "all", onChanged, notify }) {
        const [busy, setBusy] = useState(null)
        const [err, setErr] = useState(null)
        const [filter, setFilter] = useState(initialFilter)
        const [shipId, setShipId] = useState(null)
        const [shipForm, setShipForm] = useState({ tracking_no: "", carrier: "顺丰" })
        const [bankId, setBankId] = useState(null)
        const [bankRef, setBankRef] = useState("")
        const [confirming, setConfirming] = useState(null)
        const list = items ?? []

        useEffect(() => {
          if (initialFilter) setFilter(initialFilter)
        }, [initialFilter])

        const run = async (key, path, body, okText) => {
          setBusy(key)
          setErr(null)
          try {
            await api(path, { method: "POST", body: body ? JSON.stringify(body) : undefined })
            if (okText) notify?.(okText)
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
          setBankId(null); setConfirming(null)
          setShipId(o.order_id); setShipForm({ tracking_no: "", carrier: "顺丰" }); setErr(null)
        }
        const submitShip = async (o) => {
          if (!shipForm.tracking_no.trim()) return setErr("请填快递单号")
          const ok = await run(o.order_id, `/orders/${encodeURIComponent(o.order_id)}/ship`, {
            tracking_no: shipForm.tracking_no.trim(),
            carrier: shipForm.carrier.trim() || undefined,
          }, "已登记发货")
          if (ok) setShipId(null)
        }
        const openBank = (o) => {
          setShipId(null); setConfirming(null)
          setBankId(o.order_id); setBankRef(""); setErr(null)
        }
        const submitBank = async (o) => {
          if (!bankRef.trim()) return setErr("请填写银行流水号")
          const ok = await run(o.order_id, `/orders/${encodeURIComponent(o.order_id)}/confirm-bank-transfer`, {
            bank_ref: bankRef.trim(),
            amount: o.total,
          }, "对公转账已入账")
          if (ok) { setBankId(null); setBankRef("") }
        }
        const deliverDigital = (o) => run(o.order_id, `/orders/${encodeURIComponent(o.order_id)}/deliver-digital`, {}, "下载链接已签发")

        const canShip = (o) => o.status === "paid" && (!o.item_fulfillment || o.item_fulfillment === "shipment") && (!o.delivery || o.delivery.status === "pending")
        const canDeliverDigital = (o) => o.status === "paid" && o.item_fulfillment === "download" && (!o.delivery || o.delivery.status === "pending")
        const canConfirmBank = (o) => o.status === "created" && o.checkout?.kind === "bank_transfer"
        const canSyncPay = (o) => o.status === "created" && (o.checkout?.kind === "alipay_aipay" || o.checkout?.kind === "wechat_aipay")
        const canClosePay = (o) => (o.status === "created" || o.status === "draft") && o.checkout?.kind === "alipay_aipay"
        const canCancel = (o) => o.status === "created" || o.status === "draft"
        const canConfirm = (o) => o.status === "paid" && o.delivery && o.delivery.status === "issued"

        const syncPay = async (o) => {
          setBusy(o.order_id)
          setErr(null)
          try {
            const r = await api(`/orders/${encodeURIComponent(o.order_id)}/sync-payment`, { method: "POST", body: "{}" })
            notify?.(r?.synced ? `已同步支付状态（${r.trade_state ?? "已更新"}）` : (r?.message ?? `渠道状态：${r?.trade_state ?? "未付款"}`))
            await onChanged()
          } catch (e) {
            setErr(e?.message ?? String(e))
          } finally {
            setBusy(null)
          }
        }

        const FILTERS = [
          { id: "all", label: "全部", match: () => true },
          { id: "created", label: "待付款", match: (o) => o.status === "created" || o.status === "draft" },
          { id: "paid", label: "已付款", match: (o) => o.status === "paid" },
          { id: "done", label: "已完结", match: (o) => ["completed", "cancelled", "refunded", "expired"].includes(o.status) },
        ]
        const cur = FILTERS.find((f) => f.id === filter) ?? FILTERS[0]
        const shown = list.filter(cur.match)

        return h("div", { className: "mam-stack" },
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
                      shown.map((o) => {
                        const cfm = confirming && confirming.id === o.order_id ? confirming.kind : null
                        return h("article", { className: "mam-card mam-order", key: o.order_id },
                          h("div", { className: "mam-order-top" },
                            h("div", { className: "mam-order-main" },
                              h("div", { className: "mam-order-title" },
                                Array.isArray(o.items) && o.items.length > 1
                                  ? `${o.items[0].name ?? short(o.item_id, 14)} 等 ${o.items.length} 种（共 ${o.quantity} 件）`
                                  : `${o.item_name ?? short(o.item_id, 14)} × ${o.quantity}`),
                              h("div", { className: "mam-order-meta" },
                                h(Status, { group: "order", value: o.status }),
                                o.delivery ? h(Status, { group: "deliv", value: o.delivery.status }) : null,
                                h(Chip, null, t("chan", o.channel)),
                                Array.isArray(o.items) && o.items.length > 1 ? h(Chip, null, `共 ${o.items.length} 种商品`) : null,
                                o.coupon?.code ? h(Badge, { tone: "ok" }, `券 ${o.coupon.code} -${o.coupon.discount}`) : null,
                                o.shipping_fee && o.shipping_fee !== "0.00" ? h(Chip, null, `运费 ${money(o.shipping_fee, o.currency)}`) : null,
                                o.invoice_request ? h(Badge, { tone: "wait" }, "需开票") : null,
                                o.contract_ref ? h(Chip, null, "合同 " + short(o.contract_ref, 14)) : null,
                                o.checkout?.kind === "bank_transfer" ? h(Chip, null, "对公转账") : null,
                                o.buyer?.contact ? h("span", { className: "mam-xs mam-muted" }, o.buyer.contact) : null)),
                            h("div", { className: "mam-order-side" },
                              h("div", { className: "mam-order-amt" }, money(o.total, o.currency)),
                              h("div", { className: "mam-order-time" }, ago(o.created_at)))),
                          h("div", { className: "mam-order-foot" },
                            h("span", { className: "mam-mono mam-muted mam-xs" }, short(o.order_id, 18)),
                            h("span", { className: "mam-actions" },
                              canConfirmBank(o) && bankId !== o.order_id
                                ? h("button", { className: "mam-btn mam-btn-primary mam-btn-sm", type: "button", disabled: busy === o.order_id, onClick: () => openBank(o) }, "登记入账")
                                : null,
                              canSyncPay(o)
                                ? h("button", { className: "mam-btn mam-btn-sm", type: "button", disabled: busy === o.order_id, onClick: () => syncPay(o) }, busy === o.order_id ? "查单中…" : "查单同步")
                                : null,
                              canClosePay(o) && cfm !== "closePay"
                                ? h("button", { className: "mam-btn mam-btn-sm", type: "button", disabled: busy === o.order_id, onClick: () => { setShipId(null); setBankId(null); setConfirming({ id: o.order_id, kind: "closePay" }) } }, "关单")
                                : null,
                              canShip(o) && shipId !== o.order_id
                                ? h("button", { className: "mam-btn mam-btn-primary mam-btn-sm", type: "button", disabled: busy === o.order_id, onClick: () => openShip(o) },
                                    busy === o.order_id ? "处理中…" : "去发货")
                                : null,
                              canDeliverDigital(o)
                                ? h("button", { className: "mam-btn mam-btn-primary mam-btn-sm", type: "button", disabled: busy === o.order_id, onClick: () => deliverDigital(o) },
                                    busy === o.order_id ? "签发中…" : "签发下载")
                                : null,
                              canConfirm(o) && cfm !== "confirm"
                                ? h("button", { className: "mam-btn mam-btn-sm", type: "button", disabled: busy === o.order_id, onClick: () => { setShipId(null); setBankId(null); setConfirming({ id: o.order_id, kind: "confirm" }) } }, "确认收货")
                                : null,
                              canCancel(o) && cfm !== "cancel"
                                ? h("button", { className: "mam-btn mam-btn-danger mam-btn-sm", type: "button", disabled: busy === o.order_id, onClick: () => { setShipId(null); setBankId(null); setConfirming({ id: o.order_id, kind: "cancel" }) } }, "取消订单")
                                : null)),
                          cfm === "cancel"
                            ? h(InlineConfirm, {
                                title: "取消这笔订单？",
                                desc: `订单 ${short(o.order_id, 18)} 还未付款，取消后库存将释放。`,
                                confirmLabel: "确认取消",
                                danger: true,
                                busy: busy === o.order_id,
                                onCancel: () => setConfirming(null),
                                onConfirm: async () => {
                                  const ok = await run(o.order_id, `/orders/${encodeURIComponent(o.order_id)}/cancel`, {}, "订单已取消，库存已释放")
                                  if (ok) setConfirming(null)
                                },
                              })
                            : null,
                          cfm === "closePay"
                            ? h(InlineConfirm, {
                                title: "关闭支付宝未付款交易并取消订单？",
                                desc: `将调用 alipay.trade.close 关闭收银台，防止买家继续支付，并释放该笔库存。`,
                                confirmLabel: "确认关单",
                                danger: true,
                                busy: busy === o.order_id,
                                onCancel: () => setConfirming(null),
                                onConfirm: async () => {
                                  const ok = await run(o.order_id, `/orders/${encodeURIComponent(o.order_id)}/close-payment`, { cancel_order: true }, "支付宝交易已关闭，订单已取消")
                                  if (ok) setConfirming(null)
                                },
                              })
                            : null,
                          cfm === "confirm"
                            ? h(InlineConfirm, {
                                title: "确认买家已收到货？",
                                desc: `订单 ${short(o.order_id, 18)} 确认后将完结。`,
                                confirmLabel: "确认收货",
                                danger: false,
                                busy: busy === o.order_id,
                                onCancel: () => setConfirming(null),
                                onConfirm: async () => {
                                  const ok = await run(o.order_id, `/orders/${encodeURIComponent(o.order_id)}/confirm`, undefined, "已确认收货，订单完结")
                                  if (ok) setConfirming(null)
                                },
                              })
                            : null,
                          bankId === o.order_id
                            ? h("div", { className: "mam-ship" },
                                h("div", { className: "mam-ship-title" }, "登记对公转账入账"),
                                h("div", { className: "mam-form" },
                                  h(Field, { label: "银行流水号 *", hint: "幂等键：同一流水不能重复入账或跨单复用", full: true },
                                    h("input", { className: "mam-input", value: bankRef, placeholder: "如 CMB202612240001", autoFocus: true, onChange: (e) => setBankRef(e.target.value) })),
                                  h("div", { className: "mam-form-actions mam-full" },
                                    h("button", { className: "mam-btn mam-btn-sm", type: "button", onClick: () => setBankId(null) }, "取消"),
                                    h("button", { className: "mam-btn mam-btn-primary mam-btn-sm", type: "button", disabled: busy === o.order_id, onClick: () => submitBank(o) },
                                      busy === o.order_id ? "入账中…" : "确认入账"))))
                            : null,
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
                            : null)
                      }))))
      }

      function PaymentsSection({ checkouts, events }) {
        return h("div", { className: "mam-stack" },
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

      function DeliveriesSection({ rows: items, onChanged, notify }) {
        const [editId, setEditId] = useState(null)
        const [form, setForm] = useState({ status: "in_transit", location: "", note: "" })
        const [busy, setBusy] = useState(null)
        const [err, setErr] = useState(null)

        const submitTrack = async (d) => {
          setBusy(d.delivery_id)
          setErr(null)
          try {
            await api(`/orders/${encodeURIComponent(d.order_id)}/ship`, {
              method: "POST",
              body: JSON.stringify({
                tracking_no: d.tracking_no,
                carrier: d.carrier || undefined,
                status: form.status,
                location: form.location.trim() || undefined,
                note: form.note.trim() || undefined,
              }),
            })
            setEditId(null)
            setForm({ status: "in_transit", location: "", note: "" })
            notify?.("物流轨迹已更新")
            await onChanged?.()
          } catch (e) {
            setErr(e?.message ?? String(e))
          } finally {
            setBusy(null)
          }
        }

        return h("div", { className: "mam-stack-sm" },
          err ? h(Banner, { kind: "err", onClose: () => setErr(null) }, err) : null,
          (items ?? []).length === 0
            ? h(Card, null, h(Empty, { icon: "truck", title: "还没有交付", desc: "数字商品付款后可签发下载链接；实物订单在「订单」里登记发货。" }))
            : (items ?? []).map((d) =>
                h("article", { className: "mam-card mam-item mam-item-col", key: d.delivery_id },
                  h("div", { className: "mam-item-top" },
                    h("span", { className: "mam-item-title" }, t("ful", d.mode, d.mode)),
                    h("span", { className: "mam-actions" },
                      h(Status, { group: "deliv", value: d.status }),
                      d.mode === "shipment" && d.tracking_no
                        ? h("button", {
                            className: "mam-btn mam-btn-xs",
                            type: "button",
                            onClick: () => {
                              setErr(null)
                              if (editId === d.delivery_id) setEditId(null)
                              else {
                                setEditId(d.delivery_id)
                                setForm({ status: d.tracking_status || "in_transit", location: "", note: "" })
                              }
                            },
                          }, editId === d.delivery_id ? "收起" : "更新物流")
                        : null)),
                  h("div", { className: "mam-chips" },
                    h(Chip, null, "订单 " + short(d.order_id, 12)),
                    d.tracking_no ? h(Chip, null, `${d.carrier ?? ""} ${d.tracking_no}`.trim()) : null,
                    d.tracking_status ? h(Badge, { tone: toneOf(d.tracking_status) }, t("track", d.tracking_status)) : null,
                    d.max_redemptions ? h(Chip, null, `已下载 ${d.redemptions}/${d.max_redemptions} 次`) : null),
                  editId === d.delivery_id
                    ? h("div", { className: "mam-ship" },
                        h("div", { className: "mam-ship-title" }, "更新物流轨迹"),
                        h("div", { className: "mam-form" },
                          h(Field, { label: "物流状态" },
                            h("select", { className: "mam-select", value: form.status, onChange: (e) => setForm({ ...form, status: e.target.value }) },
                              h("option", { value: "picked_up" }, "已揽收"),
                              h("option", { value: "in_transit" }, "运输中"),
                              h("option", { value: "out_for_delivery" }, "派送中"),
                              h("option", { value: "delivered" }, "已送达"),
                              h("option", { value: "exception" }, "物流异常"))),
                          h(Field, { label: "当前位置（可选）" },
                            h("input", { className: "mam-input", value: form.location, placeholder: "例如：上海转运中心", onChange: (e) => setForm({ ...form, location: e.target.value }) })),
                          h(Field, { label: "备注（可选）", full: true },
                            h("input", { className: "mam-input", value: form.note, placeholder: "例如：已交由驿站代收", onChange: (e) => setForm({ ...form, note: e.target.value }) })),
                          h("div", { className: "mam-form-actions mam-full" },
                            h("button", { className: "mam-btn mam-btn-xs", type: "button", onClick: () => setEditId(null) }, "取消"),
                            h("button", { className: "mam-btn mam-btn-primary mam-btn-xs", type: "button", disabled: busy === d.delivery_id, onClick: () => submitTrack(d) }, busy === d.delivery_id ? "保存中…" : "确认更新"))))
                    : null,
                  Array.isArray(d.tracking_events) && d.tracking_events.length > 0
                    ? h("div", { className: "mam-timeline" },
                        d.tracking_events.map((ev, idx) =>
                          h("div", { className: "mam-tlev", key: idx },
                            h("span", { className: "mam-tlev-time" }, ev.at ? timeStr(ev.at) : "—"),
                            t("track", ev.status, ev.status),
                            ev.location ? " · " + ev.location : "",
                            ev.note ? " · " + ev.note : "")))
                    : null,
                  d.proof_of_delivery
                    ? h("div", { className: "mam-item-note mam-xs" },
                        "签收回执：" + [
                          d.proof_of_delivery.received_by,
                          d.proof_of_delivery.received_at ? timeStr(d.proof_of_delivery.received_at) : null,
                          d.proof_of_delivery.note,
                        ].filter(Boolean).join(" · "))
                    : null,
                  d.rejection
                    ? h(Banner, { kind: "warn" }, "买家已拒收：" + (d.rejection.reason ?? "未说明原因"))
                    : null,
                  d.expires_at ? h("div", { className: "mam-item-note mam-xs" }, "链接有效至 " + timeStr(d.expires_at)) : null)))
      }

      function QuotesSection({ rows: items, onChanged, notify }) {
        const [counterId, setCounterId] = useState(null)
        const [counterForm, setCounterForm] = useState({ price: "", note: "" })
        const [busy, setBusy] = useState(null)
        const [err, setErr] = useState(null)
        const list = items ?? []

        const submitCounter = async (q) => {
          if (!counterForm.price.trim()) return setErr("请填写还价单价")
          setBusy(q.quote_id); setErr(null)
          try {
            await api(`/quotes/${encodeURIComponent(q.quote_id)}/counter`, {
              method: "POST",
              body: JSON.stringify({ side: "seller", price: counterForm.price.trim(), note: counterForm.note.trim() || undefined }),
            })
            setCounterId(null); setCounterForm({ price: "", note: "" })
            notify?.("已发送卖方还价")
            await onChanged?.()
          } catch (e) { setErr(e?.message ?? String(e)) } finally { setBusy(null) }
        }
        const bindQuote = async (q) => {
          setBusy(q.quote_id); setErr(null)
          try {
            await api(`/quotes/${encodeURIComponent(q.quote_id)}/bind`, { method: "POST", body: JSON.stringify({ expires_in_seconds: 900 }) })
            notify?.("报价条款已锁定（15 分钟有效）")
            await onChanged?.()
          } catch (e) { setErr(e?.message ?? String(e)) } finally { setBusy(null) }
        }

        return h("div", { className: "mam-stack-sm" },
          err ? h(Banner, { kind: "err", onClose: () => setErr(null) }, err) : null,
          list.length === 0
            ? h(Card, null, h(Empty, { icon: "message", title: "没有议价单", desc: "买家或 Agent 发起询盘/议价后会出现在这里。" }))
            : list.map((q) => {
                const lastRound = Array.isArray(q.rounds) && q.rounds.length > 0 ? q.rounds[q.rounds.length - 1] : null
                const open = q.status === "inquiry" || q.status === "countered"
                return h("article", { className: "mam-card mam-item mam-item-col", key: q.quote_id },
                  h("div", { className: "mam-item-top" },
                    h("span", { className: "mam-item-title" }, `${short(q.item_id, 18)} × ${q.quantity}`),
                    h(Badge, { tone: toneOf(q.status) }, t("quote", q.status, q.status))),
                  h("div", { className: "mam-chips" },
                    q.list_price ? h(Chip, null, "挂牌 " + money(q.list_price)) : null,
                    lastRound ? h(Chip, null, `${lastRound.side === "seller" ? "卖方" : "买方"}最新 ${money(lastRound.price)}`) : null,
                    q.binding_terms?.unit_price ? h(Badge, { tone: "ok" }, "锁定单价 " + money(q.binding_terms.unit_price)) : null,
                    q.created_at ? h("span", { className: "mam-xs mam-muted" }, ago(q.created_at)) : null),
                  Array.isArray(q.rounds) && q.rounds.length > 0
                    ? h("div", { className: "mam-timeline" },
                        q.rounds.map((r, idx) =>
                          h("div", { className: "mam-tlev", key: idx },
                            h("span", { className: "mam-tlev-time" }, r.at ? timeStr(r.at) : "—"),
                            `${r.side === "seller" ? "卖方" : "买方"}报价 ${money(r.price)}` + (r.note ? ` · ${r.note}` : ""))))
                    : null,
                  q.binding_terms?.expires_at ? h("div", { className: "mam-item-note mam-xs" }, "条款有效至 " + timeStr(q.binding_terms.expires_at)) : null,
                  h("div", { className: "mam-order-foot" },
                    h("span", { className: "mam-mono mam-muted mam-xs" }, short(q.quote_id, 18)),
                    open
                      ? h("span", { className: "mam-actions" },
                          h("button", { className: "mam-btn mam-btn-xs", type: "button", disabled: busy === q.quote_id, onClick: () => { setCounterId(counterId === q.quote_id ? null : q.quote_id); setCounterForm({ price: lastRound?.price ?? q.list_price ?? "", note: "" }); setErr(null) } }, counterId === q.quote_id ? "收起" : "还价"),
                          h("button", { className: "mam-btn mam-btn-primary mam-btn-xs", type: "button", disabled: busy === q.quote_id, onClick: () => bindQuote(q) }, "锁定条款"))
                      : null),
                  counterId === q.quote_id
                    ? h("div", { className: "mam-ship" },
                        h("div", { className: "mam-ship-title" }, "卖方还价"),
                        h("div", { className: "mam-form" },
                          h(Field, { label: "还价单价（元） *" },
                            h("input", { className: "mam-input", value: counterForm.price, placeholder: "例如：88.00", onChange: (e) => setCounterForm({ ...counterForm, price: e.target.value }) })),
                          h(Field, { label: "备注（可选）" },
                            h("input", { className: "mam-input", value: counterForm.note, placeholder: "例如：满 10 件可此价", onChange: (e) => setCounterForm({ ...counterForm, note: e.target.value }) })),
                          h("div", { className: "mam-form-actions mam-full" },
                            h("button", { className: "mam-btn mam-btn-xs", type: "button", onClick: () => setCounterId(null) }, "取消"),
                            h("button", { className: "mam-btn mam-btn-primary mam-btn-xs", type: "button", disabled: busy === q.quote_id, onClick: () => submitCounter(q) }, busy === q.quote_id ? "提交中…" : "发送还价"))))
                    : null)
              }))
      }

      function OrdersHubView({ sub, setSub, filter, stats, lists, onChanged, notify }) {
        const orderBadge = (stats?.to_ship || 0) + (stats?.bank_transfer_pending || 0)
        return h("div", { className: "mam-stack" },
          h(PageHead, { title: "订单", desc: "处理订单、议价报价、收款与回调、跟踪交付" },
            h("button", { className: "mam-btn mam-btn-sm", type: "button", onClick: () => downloadCsv("/export/orders.csv", "orders.csv", notify) }, "导出 CSV")),
          h(Segmented, {
            label: "订单子视图",
            value: sub,
            onChange: setSub,
            items: [
              { id: "orders", label: "订单", count: orderBadge },
              { id: "quotes", label: "议价", count: stats?.quotes_open || 0 },
              { id: "payments", label: "收款与回调" },
              { id: "deliveries", label: "交付进度" },
            ],
          }),
          sub === "quotes"
            ? h(QuotesSection, { rows: lists.quotes?.items, onChanged, notify })
            : sub === "payments"
              ? h(PaymentsSection, { checkouts: lists.checkouts?.items, events: lists.events?.items })
              : sub === "deliveries"
                ? h(DeliveriesSection, { rows: lists.deliveries?.items, onChanged, notify })
                : h(OrdersListSection, { rows: lists.orders?.items, initialFilter: filter, onChanged, notify }))
      }

      function RefundsSection({ rows: items, onChanged, notify }) {
        const [busy, setBusy] = useState(null)
        const [confirmId, setConfirmId] = useState(null)
        const [err, setErr] = useState(null)
        const issue = async (r, opts = {}) => {
          setBusy(r.refund_id)
          setErr(null)
          try {
            const res = await api(`/refunds/${encodeURIComponent(r.refund_id)}/issue`, {
              method: "POST",
              body: JSON.stringify(opts),
            })
            setConfirmId(null)
            notify?.(res?.pending_query ? "渠道已受理，请 ≥10 秒后点「查退款结果」确认" : "退款已出账")
            await onChanged()
          } catch (e) {
            setErr(e?.message ?? String(e))
          } finally {
            setBusy(null)
          }
        }
        const syncRefund = async (r) => {
          setBusy(r.refund_id)
          setErr(null)
          try {
            const res = await api(`/refunds/${encodeURIComponent(r.refund_id)}/sync-refund`, { method: "POST", body: "{}" })
            notify?.(res?.settled ? "渠道已确认退款到账并完成出账" : `当前状态：${res?.refund_status ?? "处理中"}`)
            await onChanged()
          } catch (e) {
            setErr(e?.message ?? String(e))
          } finally {
            setBusy(null)
          }
        }
        const chBadge = (ch) => {
          if (!ch?.status) return null
          const map = { settled: ["ok", "渠道已退"], pending_query: ["warn", "待查退款结果"], failed: ["bad", "渠道退款失败"] }
          const [tone, label] = map[ch.status] ?? ["mute", ch.status]
          return h(Badge, { tone }, label)
        }
        return h("div", { className: "mam-stack-sm" },
          err ? h(Banner, { kind: "err", onClose: () => setErr(null) }, err) : null,
          (items ?? []).length === 0
            ? h(Card, null, h(Empty, { icon: "refund", title: "没有退款", desc: "买家申请退款后会出现在这里，你确认后出账。" }))
            : (items ?? []).map((r) =>
                h("article", { className: "mam-card mam-item mam-item-col", key: r.refund_id },
                  h("div", { className: "mam-item", style: { padding: 0, border: "none", background: "transparent" } },
                    h("div", { className: "mam-item-main" },
                      h("div", { className: "mam-item-top" },
                        h("span", { className: "mam-item-title" }, "退款 · 订单 " + short(r.order_id, 14)),
                        h("span", { className: "mam-item-amt" }, money(r.amount, r.currency))),
                      h("div", { className: "mam-chips" },
                        h(Status, { group: "refund", value: r.status }),
                        chBadge(r.channel_refund),
                        r.rail_kind ? h(Chip, null, t("rail", r.rail_kind)) : null,
                        r.approval_required ? h(Badge, { tone: "warn" }, "需要你确认") : null,
                        h("span", { className: "mam-xs mam-muted" }, ago(r.created_at))),
                      r.reason ? h("div", { className: "mam-item-note" }, "原因：" + r.reason) : null,
                      r.channel_refund?.message ? h("div", { className: "mam-hint" }, "渠道反馈：" + r.channel_refund.message) : null),
                    h("span", { className: "mam-actions" },
                      r.status === "requested" && r.channel_refund?.status === "pending_query"
                        ? h("button", { className: "mam-btn mam-btn-sm", type: "button", disabled: busy === r.refund_id, onClick: () => syncRefund(r) }, busy === r.refund_id ? "查询中…" : "查退款结果")
                        : null,
                      r.status === "requested" && confirmId !== r.refund_id
                        ? h("button", { className: "mam-btn mam-btn-danger mam-btn-sm", type: "button", disabled: busy === r.refund_id, onClick: () => setConfirmId(r.refund_id) },
                            "同意退款")
                        : null)),
                  confirmId === r.refund_id
                    ? (r.can_channel_refund
                        ? h("div", { className: "mam-ship" },
                            h("div", { className: "mam-ship-title" }, `确认退款 ${money(r.amount, r.currency)}`),
                            h("div", { className: "mam-hint", style: { marginBottom: 8 } }, "已配置真实支付渠道：推荐直接发起原路退款（仅当渠道确认资金变动后才记账为已退款）；若已在商户后台线下退回，可选「仅账本记账」。"),
                            h("div", { className: "mam-form-actions" },
                              h("button", { className: "mam-btn mam-btn-xs", type: "button", disabled: busy === r.refund_id, onClick: () => setConfirmId(null) }, "取消"),
                              h("button", { className: "mam-btn mam-btn-xs", type: "button", disabled: busy === r.refund_id, onClick: () => issue(r, { ledger_only: true }) }, "仅账本记账"),
                              h("button", { className: "mam-btn mam-btn-danger mam-btn-xs", type: "button", disabled: busy === r.refund_id, onClick: () => issue(r, { execute_channel: true }) }, busy === r.refund_id ? "发起中…" : "原路退款并出账")))
                        : h(InlineConfirm, {
                            title: `确认退款出账 ${money(r.amount, r.currency)}？`,
                            desc: "出账后订单变为「已退款」，已交付的下载/权益会被撤销。真实资金退回由支付渠道完成，插件只记账。",
                            confirmLabel: "确认出账",
                            danger: true,
                            busy: busy === r.refund_id,
                            onCancel: () => setConfirmId(null),
                            onConfirm: () => issue(r, { ledger_only: true }),
                          }))
                    : null)))
      }

      function DisputesSection({ rows: items, onChanged, notify }) {
        const [busy, setBusy] = useState(null)
        const [err, setErr] = useState(null)
        const [evidenceMap, setEvidenceMap] = useState({})
        const [panelMode, setPanelMode] = useState(null)
        const [confirmArb, setConfirmArb] = useState(null)
        const [medForm, setMedForm] = useState({ resolution: "", compensation_amount: "" })
        const [arbForm, setArbForm] = useState({ ruling: "seller", note: "" })
        const list = items ?? []

        const inspectBundle = async (bundleId) => {
          if (!bundleId) return
          if (evidenceMap[bundleId]) {
            setEvidenceMap((m) => { const next = { ...m }; delete next[bundleId]; return next })
            return
          }
          setErr(null)
          try {
            const r = await api("/evidence/" + encodeURIComponent(bundleId))
            setEvidenceMap((m) => ({ ...m, [bundleId]: r }))
          } catch (e) {
            setErr(e?.message ?? String(e))
          }
        }
        const submitMediate = async (d) => {
          setBusy(d.dispute_id)
          setErr(null)
          try {
            const body = { resolution: medForm.resolution.trim() || undefined }
            if (medForm.compensation_amount.trim() !== "") body.compensation_amount = medForm.compensation_amount.trim()
            await api(`/disputes/${encodeURIComponent(d.dispute_id)}/mediate`, { method: "POST", body: JSON.stringify(body) })
            setPanelMode(null)
            notify?.("争议已调解结案")
            await onChanged()
          } catch (e) {
            setErr(e?.message ?? String(e))
          } finally {
            setBusy(null)
          }
        }
        const submitArbitrate = async (d) => {
          setBusy(d.dispute_id)
          setErr(null)
          try {
            await api(`/disputes/${encodeURIComponent(d.dispute_id)}/arbitrate`, {
              method: "POST",
              body: JSON.stringify({ ruling: arbForm.ruling, note: arbForm.note.trim() || undefined }),
            })
            setPanelMode(null)
            setConfirmArb(null)
            notify?.("仲裁裁决已执行")
            await onChanged()
          } catch (e) {
            setErr(e?.message ?? String(e))
          } finally {
            setBusy(null)
          }
        }

        return h("div", { className: "mam-stack-sm" },
          err ? h(Banner, { kind: "err", onClose: () => setErr(null) }, err) : null,
          list.length === 0
            ? h(Card, null, h(Empty, { icon: "shield", title: "没有争议", desc: "买家发起争议后会自动打包证据并落盘签章，在这里查验并调解或仲裁。" }))
            : list.map((d) => {
                const ev = d.bundle_id ? evidenceMap[d.bundle_id] : null
                const mode = panelMode && panelMode.id === d.dispute_id ? panelMode.kind : null
                return h("article", { className: "mam-card mam-item mam-item-col", key: d.dispute_id },
                  h("div", { className: "mam-item-top" },
                    h("span", { className: "mam-item-title" }, "争议 · 订单 " + short(d.order_id, 14)),
                    h(Status, { group: "dispute", value: d.status })),
                  h("div", { className: "mam-chips" },
                    d.claim_amount ? h(Chip, null, "索赔 " + money(d.claim_amount)) : null,
                    d.ruling ? h(Badge, { tone: d.ruling === "buyer" ? "warn" : "ok" }, t("ruling", d.ruling)) : null,
                    h(Chip, null, `证据 ${d.evidence_count ?? 0} 条`),
                    d.raised_at ? h("span", { className: "mam-xs mam-muted" }, ago(d.raised_at)) : null),
                  d.reason ? h("div", { className: "mam-item-note" }, "原因：" + d.reason) : null,
                  d.resolution ? h("div", { className: "mam-item-note" }, "调解结论：" + d.resolution + (d.compensation_amount ? `（补偿 ${money(d.compensation_amount)}）` : "")) : null,
                  d.note ? h("div", { className: "mam-item-note" }, "仲裁备注：" + d.note) : null,
                  h("div", { className: "mam-order-foot" },
                    h("span", { className: "mam-mono mam-muted mam-xs" }, short(d.dispute_id, 18)),
                    h("span", { className: "mam-actions" },
                      d.bundle_id
                        ? h("button", { className: "mam-btn mam-btn-xs", type: "button", onClick: () => inspectBundle(d.bundle_id) },
                            ev ? "收起证据包" : "查验证据包")
                        : null,
                      d.status === "raised"
                        ? h("button", { className: "mam-btn mam-btn-xs", type: "button", onClick: () => { setConfirmArb(null); setPanelMode(mode === "mediate" ? null : { id: d.dispute_id, kind: "mediate" }); setMedForm({ resolution: "", compensation_amount: "" }); setErr(null) } }, "调解")
                        : null,
                      d.status === "raised"
                        ? h("button", { className: "mam-btn mam-btn-danger mam-btn-xs", type: "button", onClick: () => { setConfirmArb(null); setPanelMode(mode === "arbitrate" ? null : { id: d.dispute_id, kind: "arbitrate" }); setArbForm({ ruling: "seller", note: "" }); setErr(null) } }, "仲裁")
                        : null)),
                  ev
                    ? h("div", { className: "mam-alipay-state" },
                        h("div", { className: "mam-chips" },
                          h(Badge, { tone: ev.verify?.ok ? "ok" : "bad" }, ev.verify?.ok ? "HMAC 验签通过（未被篡改）" : "验签失败"),
                          h("span", { className: "mam-mono mam-xs mam-muted" }, short(ev.bundle?.bundle_hash, 22))),
                        (ev.bundle?.items ?? []).length > 0
                          ? h("div", { className: "mam-timeline" },
                              ev.bundle.items.map((it, idx) =>
                                h("div", { className: "mam-tlev", key: idx },
                                  `[${it.kind ?? "ref"}] ${it.ref ?? "—"}` + (it.note ? ` · ${it.note}` : ""))))
                          : h("div", { className: "mam-hint" }, "该证据包暂无条目。"))
                    : null,
                  mode === "mediate"
                    ? h("div", { className: "mam-ship" },
                        h("div", { className: "mam-ship-title" }, "调解结案"),
                        h("div", { className: "mam-form" },
                          h(Field, { label: "调解结论", full: true },
                            h("input", { className: "mam-input", value: medForm.resolution, placeholder: "例如：部分补偿后继续履约", onChange: (e) => setMedForm({ ...medForm, resolution: e.target.value }) })),
                          h(Field, { label: "补偿金额（元，可选）", full: true },
                            h("input", { className: "mam-input", value: medForm.compensation_amount, placeholder: "0.00", onChange: (e) => setMedForm({ ...medForm, compensation_amount: e.target.value }) })),
                          h("div", { className: "mam-form-actions mam-full" },
                            h("button", { className: "mam-btn mam-btn-xs", type: "button", onClick: () => setPanelMode(null) }, "取消"),
                            h("button", { className: "mam-btn mam-btn-primary mam-btn-xs", type: "button", disabled: busy === d.dispute_id, onClick: () => submitMediate(d) }, busy === d.dispute_id ? "提交中…" : "确认调解"))))
                    : null,
                  mode === "arbitrate"
                    ? h("div", { className: "mam-ship" },
                        h("div", { className: "mam-ship-title" }, "仲裁裁决（终局）"),
                        h("div", { className: "mam-form" },
                          h(Field, { label: "裁决结果", full: true },
                            h("select", { className: "mam-select", value: arbForm.ruling, onChange: (e) => { setConfirmArb(null); setArbForm({ ...arbForm, ruling: e.target.value }) } },
                              h("option", { value: "seller" }, "卖家胜诉（恢复争议前状态）"),
                              h("option", { value: "buyer" }, "买家胜诉（订单标记已退款并取消）"))),
                          h(Field, { label: "裁决备注", full: true },
                            h("input", { className: "mam-input", value: arbForm.note, placeholder: "简要说明依据", onChange: (e) => setArbForm({ ...arbForm, note: e.target.value }) })),
                          confirmArb === d.dispute_id
                            ? h("div", { className: "mam-full" },
                                h(InlineConfirm, {
                                  title: `确认终局裁决：${arbForm.ruling === "buyer" ? "买家胜诉" : "卖家胜诉"}？`,
                                  desc: arbForm.ruling === "buyer" ? "订单将被标记为已退款并取消，操作无法撤销。" : "订单将恢复争议前状态，操作无法撤销。",
                                  confirmLabel: "确认执行",
                                  danger: true,
                                  busy: busy === d.dispute_id,
                                  onCancel: () => setConfirmArb(null),
                                  onConfirm: () => submitArbitrate(d),
                                }))
                            : h("div", { className: "mam-form-actions mam-full" },
                                h("button", { className: "mam-btn mam-btn-xs", type: "button", onClick: () => setPanelMode(null) }, "取消"),
                                h("button", { className: "mam-btn mam-btn-danger mam-btn-xs", type: "button", onClick: () => setConfirmArb(d.dispute_id) }, "执行裁决"))))
                    : null)
              }))
      }

      function TicketsSection({ rows: items, onChanged, notify }) {
        const [closingId, setClosingId] = useState(null)
        const [resolution, setResolution] = useState("")
        const [busy, setBusy] = useState(null)
        const [err, setErr] = useState(null)

        const submitClose = async (tk) => {
          setBusy(tk.ticket_id)
          setErr(null)
          try {
            await api(`/tickets/${encodeURIComponent(tk.ticket_id)}/close`, {
              method: "POST",
              body: JSON.stringify({ resolution: resolution.trim() || undefined }),
            })
            setClosingId(null)
            setResolution("")
            notify?.("工单已关闭")
            await onChanged()
          } catch (e) {
            setErr(e?.message ?? String(e))
          } finally {
            setBusy(null)
          }
        }

        return h("div", { className: "mam-stack-sm" },
          err ? h(Banner, { kind: "err", onClose: () => setErr(null) }, err) : null,
          (items ?? []).length === 0
            ? h(Card, null, h(Empty, { icon: "message", title: "没有工单", desc: "买家或 Agent 要求转人工时会自动建单。" }))
            : (items ?? []).map((tk) =>
                h("article", { className: "mam-card mam-item mam-item-col", key: tk.ticket_id },
                  h("div", { className: "mam-item-top" },
                    h("span", { className: "mam-item-title" }, tk.subject ?? "工单"),
                    h(Status, { group: "ticket", value: tk.status })),
                  tk.body ? h("div", { className: "mam-item-note mam-clamp2" }, tk.body) : null,
                  tk.resolution ? h("div", { className: "mam-item-note" }, "处理结果：" + tk.resolution) : null,
                  h("div", { className: "mam-order-foot" },
                    h("div", { className: "mam-chips" },
                      h(Chip, null, tk.order_id ? "订单 " + short(tk.order_id, 12) : "无关联订单"),
                      tk.contact ? h(Chip, null, short(tk.contact, 20)) : null,
                      h("span", { className: "mam-xs mam-muted" }, ago(tk.created_at))),
                    tk.status === "open" && closingId !== tk.ticket_id
                      ? h("button", { className: "mam-btn mam-btn-xs", type: "button", onClick: () => { setClosingId(tk.ticket_id); setResolution(""); setErr(null) } }, "关闭工单")
                      : null),
                  closingId === tk.ticket_id
                    ? h("div", { className: "mam-ship" },
                        h("div", { className: "mam-form" },
                          h(Field, { label: "处理说明（可选）", full: true },
                            h("input", { className: "mam-input", value: resolution, placeholder: "已联系买家并妥善处理", autoFocus: true, onChange: (e) => setResolution(e.target.value) })),
                          h("div", { className: "mam-form-actions mam-full" },
                            h("button", { className: "mam-btn mam-btn-xs", type: "button", onClick: () => setClosingId(null) }, "取消"),
                            h("button", { className: "mam-btn mam-btn-primary mam-btn-xs", type: "button", disabled: busy === tk.ticket_id, onClick: () => submitClose(tk) }, busy === tk.ticket_id ? "提交中…" : "确认关闭"))))
                    : null)))
      }

      function AftersalesHubView({ sub, setSub, stats, lists, onChanged, notify }) {
        return h("div", { className: "mam-stack" },
          h(PageHead, { title: "售后", desc: "集中处理退款审批、争议与人工工单" },
            h("button", { className: "mam-btn mam-btn-sm", type: "button", onClick: () => downloadCsv("/export/refunds.csv", "refunds.csv", notify) }, "导出退款 CSV")),
          h(Segmented, {
            label: "售后子视图",
            value: sub,
            onChange: setSub,
            items: [
              { id: "refunds", label: "退款", count: stats?.refunds_pending || 0 },
              { id: "disputes", label: "争议", count: stats?.disputes_open || 0 },
              { id: "tickets", label: "工单", count: stats?.tickets_open || 0 },
            ],
          }),
          sub === "disputes"
            ? h(DisputesSection, { rows: lists.disputes?.items, onChanged, notify })
            : sub === "tickets"
              ? h(TicketsSection, { rows: lists.tickets?.items, onChanged, notify })
              : h(RefundsSection, { rows: lists.refunds?.items, onChanged, notify }))
      }

      function AuditView({ rows: items }) {
        const [cat, setCat] = useState("all")
        const label = {
          "order.created": "新建订单", "order.completed": "确认交易", "order.cancelled": "取消订单", "order.expired": "超时释放",
          "payment.verified": "收到付款", "payment.rejected": "付款被拒", "checkout.created": "发起收款",
          "delivery.issued": "交付完成", "delivery.redeemed": "买家下载", "delivery.confirmed": "确认签收", "delivery.rejected": "买家拒收",
          "refund.requested": "申请退款", "refund.issued": "退款出账", "refund.channel_submitted": "原路退款请求",
          "dispute.raised": "发起争议", "dispute.mediated": "争议调解", "dispute.arbitrated": "争议仲裁",
          "payment.bank_transfer_confirmed": "对公转账入账",
          "merchant.refreshed": "重读档案", "catalog.item_added": "上新品", "catalog.item_updated": "修改商品",
          "ticket.closed": "关闭工单", "settings.updated": "更新设置", "pii.purged": "清理过期数据",
        }
        const catOf = (action) => {
          const a = String(action ?? "")
          if (a.startsWith("order.")) return "order"
          if (a.startsWith("payment.") || a.startsWith("checkout.") || a.startsWith("refund.")) return "money"
          if (a.startsWith("delivery.") || a.startsWith("dispute.") || a.startsWith("ticket.")) return "fulfill"
          return "sys"
        }
        const list = items ?? []
        const filtered = cat === "all" ? list : list.filter((a) => catOf(a.action) === cat)
        const groups = []
        for (const a of filtered) {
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
          h(PageHead, { title: "流水", desc: "只增不改，不含买家隐私" },
            h("button", { className: "mam-btn mam-btn-sm", type: "button", onClick: () => downloadCsv("/export/audit.csv", "audit.csv", notify) }, "导出 CSV")),
          list.length === 0
            ? h(Card, null, h(Empty, { icon: "list", title: "还没有流水", desc: "建单、收款、退款、交付都会自动记一条。" }))
            : h("div", { className: "mam-stack" },
                h("div", { className: "mam-fchips", role: "tablist", "aria-label": "按类别筛选流水" },
                  [
                    { id: "all", label: "全部" },
                    { id: "order", label: "订单" },
                    { id: "money", label: "资金" },
                    { id: "fulfill", label: "履约与售后" },
                    { id: "sys", label: "系统" },
                  ].map((f) =>
                    h("button", {
                      key: f.id,
                      type: "button",
                      role: "tab",
                      "aria-selected": cat === f.id,
                      className: "mam-fchip" + (cat === f.id ? " is-active" : ""),
                      onClick: () => setCat(f.id),
                    }, f.label))),
                groups.length === 0
                  ? h(Card, null, h(Empty, { icon: "list", title: "该类别下暂无流水", desc: "换个筛选看看。" }))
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
                                h("div", { className: "mam-lrow-sub" }, ago(a.ts))))))))))
      }

      /** 配置中心（合并原「设置」与「接入」：收款 / 风控与通知 / 协议与目录，零重复入口）。 */
      function SettingsHubView({ sub, setSub, settings, setup, onChanged, notify }) {
        const stripEnv = (v) => (typeof v === "string" && v.startsWith("env://") ? v.slice("env://".length) : (v ?? ""))
        const [railForm, setRailForm] = useState({ app_id: "", private_key_ref: "", alipay_public_key_ref: "", notify_url: "", return_url: "", bridge_url: "", bridge_token_ref: "", seller_id: "", sandbox: false })
        const [railDirty, setRailDirty] = useState(false)
        const [railBusy, setRailBusy] = useState(false)
        const [aliTest, setAliTest] = useState(null)
        const [aliTesting, setAliTesting] = useState(false)

        const [wxForm, setWxForm] = useState({ mchid: "", appid: "", serial_no: "", private_key_ref: "", apiv3_key_ref: "", platform_cert_ref: "", notify_url: "", bridge_url: "", bridge_token_ref: "" })
        const [wxDirty, setWxDirty] = useState(false)
        const [wxBusy, setWxBusy] = useState(false)

        const [autoForm, setAutoForm] = useState({
          auto_refund_max: "0.00",
          notify_webhook_url: "",
          notify_events: ["refund.requested", "delivery.rejected", "stock.low"],
          stock_display: "exact",
          unpaid_order_ttl_minutes: "30",
        })
        const [autoDirty, setAutoDirty] = useState(false)
        const [autoBusy, setAutoBusy] = useState(false)
        const [testing, setTesting] = useState(false)

        const [protoForm, setProtoForm] = useState({ public_base_url: "", mcp_enabled: false })
        const [protoDirty, setProtoDirty] = useState(false)
        const [protoBusy, setProtoBusy] = useState(false)

        const [mktUrl, setMktUrl] = useState("")
        const [mktDirty, setMktDirty] = useState(false)
        const [mktBusy, setMktBusy] = useState(false)

        const [coupons, setCoupons] = useState([])
        const [newCoupon, setNewCoupon] = useState({ code: "", type: "fixed", value: "", min_spend: "", max_uses: "", expires_at: "" })
        const [shipForm, setShipForm] = useState({ default_fee: "0.00", free_shipping_above: "", regions: [] })
        const [commerceDirty, setCommerceDirty] = useState(false)
        const [commerceBusy, setCommerceBusy] = useState(false)

        const [err, setErr] = useState(null)

        useEffect(() => {
          if (!setup || railDirty) return
          const a = setup.alipay ?? {}
          setRailForm({
            app_id: a.app_id ?? "",
            private_key_ref: stripEnv(a.private_key_ref),
            alipay_public_key_ref: stripEnv(a.alipay_public_key_ref),
            notify_url: a.notify_url ?? setup.notify_url_suggestion ?? "",
            return_url: a.return_url ?? setup.return_url_suggestion ?? "",
            bridge_url: a.bridge_url ?? "",
            bridge_token_ref: stripEnv(a.bridge_token_ref),
            seller_id: a.seller_id ?? "",
            sandbox: a.sandbox === true,
          })
        }, [setup, railDirty])

        useEffect(() => {
          if (!setup || wxDirty) return
          const w = setup.wechat ?? {}
          setWxForm({
            mchid: w.mchid ?? "",
            appid: w.appid ?? "",
            serial_no: w.serial_no ?? "",
            private_key_ref: stripEnv(w.private_key_ref),
            apiv3_key_ref: stripEnv(w.apiv3_key_ref),
            platform_cert_ref: stripEnv(w.platform_cert_ref),
            notify_url: w.notify_url ?? setup.notify_url_suggestion ?? "",
            bridge_url: w.bridge_url ?? "",
            bridge_token_ref: stripEnv(w.bridge_token_ref),
          })
        }, [setup, wxDirty])

        useEffect(() => {
          if (!settings || autoDirty) return
          setAutoForm({
            auto_refund_max: settings.autonomy?.auto_refund_max ?? "0.00",
            notify_webhook_url: settings.autonomy?.notify_webhook_url ?? "",
            notify_events: Array.isArray(settings.autonomy?.notify_events) ? settings.autonomy.notify_events : ["refund.requested", "delivery.rejected", "stock.low"],
            stock_display: settings.privacy?.stock_display ?? "exact",
            unpaid_order_ttl_minutes: String(settings.limits?.unpaid_order_ttl_minutes ?? 30),
          })
        }, [settings, autoDirty])

        useEffect(() => {
          if (!settings || protoDirty) return
          setProtoForm({
            public_base_url: settings.public_base_url ?? "",
            mcp_enabled: settings.mcp?.enabled === true,
          })
        }, [settings, protoDirty])

        useEffect(() => {
          if (!setup || mktDirty) return
          setMktUrl(setup.market?.status?.market_url ?? setup.market?.config?.url ?? "")
        }, [setup, mktDirty])

        useEffect(() => {
          if (!settings || commerceDirty) return
          setCoupons(Array.isArray(settings.promotions?.coupons) ? settings.promotions.coupons : [])
          const sh = settings.shipping ?? {}
          setShipForm({
            default_fee: sh.default_fee ?? "0.00",
            free_shipping_above: sh.free_shipping_above ?? "",
            regions: Array.isArray(sh.regions) ? sh.regions : [],
          })
        }, [settings, commerceDirty])

        if (!settings || !setup) return h("div", { className: "mam-loading" }, h("div", { className: "mam-spinner" }), "加载配置中…")

        const steps = Array.isArray(setup.steps) ? setup.steps : []
        const rails = Array.isArray(setup.rails) ? setup.rails : []
        const liveRails = rails.filter((r) => r.live)
        const alipay = setup.alipay ?? null
        const guide = setup.alipay_guide ?? {}
        const checks = Array.isArray(alipay?.env_checks) ? alipay.env_checks : []
        const wechat = setup.wechat ?? null
        const wxGuide = setup.wechat_guide ?? {}
        const wxChecks = Array.isArray(wechat?.env_checks) ? wechat.env_checks : []
        const mktStatus = setup.market?.status ?? { listed: false }
        const mktVer = mktStatus.verification ?? null
        const endpoints = setup.endpoints ?? {}
        const availEvents = Array.isArray(settings.autonomy?.available_events)
          ? settings.autonomy.available_events
          : ["refund.requested", "refund.issued", "delivery.rejected", "stock.low"]

        const saveRail = async () => {
          setRailBusy(true); setErr(null)
          try {
            const r = await api("/setup/rail", { method: "POST", body: JSON.stringify({ rail_id: "alipay", kind: "alipay_aipay", ...railForm }) })
            setRailDirty(false)
            notify?.(r?.connected ? "支付宝 AI 付配置已保存并热生效" : "已保存，还缺：" + (r?.missing ?? []).join("、"))
            await onChanged?.()
          } catch (e) { setErr(e?.message ?? String(e)) } finally { setRailBusy(false) }
        }

        const runAliTest = async () => {
          setAliTesting(true); setErr(null)
          try {
            const r = await api("/setup/alipay-test", { method: "POST", body: "{}" })
            setAliTest(r)
            notify?.(r?.ok ? "支付宝密钥与环境体检通过" : "体检发现待修复项")
          } catch (e) { setErr(e?.message ?? String(e)) } finally { setAliTesting(false) }
        }

        const saveWechat = async () => {
          setWxBusy(true); setErr(null)
          try {
            const r = await api("/setup/rail", { method: "POST", body: JSON.stringify({ rail_id: "wechat", kind: "wechat_aipay", ...wxForm }) })
            setWxDirty(false)
            notify?.(r?.connected ? "微信支付配置已保存并热生效" : "已保存，还缺：" + (r?.missing ?? []).join("、"))
            await onChanged?.()
          } catch (e) { setErr(e?.message ?? String(e)) } finally { setWxBusy(false) }
        }

        const saveAuto = async () => {
          setAutoBusy(true); setErr(null)
          try {
            await api("/settings", {
              method: "POST",
              body: JSON.stringify({
                autonomy: {
                  auto_refund_max: String(autoForm.auto_refund_max).trim() || "0.00",
                  notify_webhook_url: autoForm.notify_webhook_url.trim(),
                  notify_events: autoForm.notify_events,
                },
                stock_display: autoForm.stock_display,
                unpaid_order_ttl_minutes: Number(autoForm.unpaid_order_ttl_minutes) || 30,
              }),
            })
            setAutoDirty(false)
            notify?.("风控与通知设置已保存并热生效")
            await onChanged?.()
          } catch (e) { setErr(e?.message ?? String(e)) } finally { setAutoBusy(false) }
        }

        const testNotify = async () => {
          setTesting(true); setErr(null)
          try {
            const r = await api("/settings/test-notify", { method: "POST" })
            notify?.(r?.message ?? "测试通知已发送")
          } catch (e) { setErr(e?.message ?? String(e)) } finally { setTesting(false) }
        }

        const saveProto = async () => {
          setProtoBusy(true); setErr(null)
          try {
            await api("/settings", {
              method: "POST",
              body: JSON.stringify({
                public_base_url: protoForm.public_base_url.trim(),
                mcp_enabled: protoForm.mcp_enabled === true,
              }),
            })
            setProtoDirty(false)
            notify?.("公网地址与协议设置已保存并热生效")
            await onChanged?.()
          } catch (e) { setErr(e?.message ?? String(e)) } finally { setProtoBusy(false) }
        }

        const marketAct = async (path, body, okMsg) => {
          setMktBusy(true); setErr(null)
          try {
            const r = await api(path, { method: "POST", body: JSON.stringify(body ?? {}) })
            notify?.(r?.next ?? r?.message ?? okMsg)
            await onChanged?.()
          } catch (e) { setErr(e?.message ?? String(e)) } finally { setMktBusy(false) }
        }

        const saveCommerce = async (nextCoupons = coupons, nextShip = shipForm) => {
          setCommerceBusy(true); setErr(null)
          try {
            const cleanedShip = {
              default_fee: String(nextShip.default_fee ?? "0.00").trim() || "0.00",
              ...(String(nextShip.free_shipping_above ?? "").trim() !== "" ? { free_shipping_above: String(nextShip.free_shipping_above).trim() } : {}),
              regions: (nextShip.regions ?? [])
                .filter((r) => String(r?.region ?? "").trim() !== "")
                .map((r) => ({
                  region: String(r.region).trim(),
                  fee: String(r.fee ?? "0.00").trim() || "0.00",
                  ...(String(r.free_above ?? "").trim() !== "" ? { free_above: String(r.free_above).trim() } : {}),
                })),
            }
            await api("/settings", {
              method: "POST",
              body: JSON.stringify({
                promotions: { coupons: nextCoupons },
                shipping: cleanedShip,
              }),
            })
            setCommerceDirty(false)
            notify?.("营销与运费模板已保存并热生效")
            await onChanged?.()
          } catch (e) { setErr(e?.message ?? String(e)) } finally { setCommerceBusy(false) }
        }

        const addCoupon = () => {
          const code = newCoupon.code.trim().toUpperCase()
          if (!code || !String(newCoupon.value).trim()) return setErr("请填写优惠码和优惠值")
          const item = {
            code,
            type: newCoupon.type,
            value: newCoupon.type === "percent" ? Number(newCoupon.value) : String(newCoupon.value).trim(),
            active: true,
            ...(newCoupon.min_spend.trim() ? { min_spend: newCoupon.min_spend.trim() } : {}),
            ...(newCoupon.max_uses.trim() ? { max_uses: Number(newCoupon.max_uses) } : {}),
            ...(newCoupon.expires_at.trim() ? { expires_at: newCoupon.expires_at.trim() } : {}),
          }
          setCommerceDirty(true)
          setCoupons((prev) => [...prev, item])
          setNewCoupon({ code: "", type: "fixed", value: "", min_spend: "", max_uses: "", expires_at: "" })
          setErr(null)
        }

        const setRailField = (k) => (e) => { setRailDirty(true); setRailForm((f) => ({ ...f, [k]: e.target.value })) }
        const setWxField = (k) => (e) => { setWxDirty(true); setWxForm((f) => ({ ...f, [k]: e.target.value })) }
        const toggleEvent = (evName) => {
          setAutoDirty(true)
          setAutoForm((f) => ({
            ...f,
            notify_events: f.notify_events.includes(evName)
              ? f.notify_events.filter((x) => x !== evName)
              : [...f.notify_events, evName],
          }))
        }

        return h("div", { className: "mam-stack" },
          h(PageHead, { title: "配置", desc: "收款、风控通知、公网地址与目录协议" }),

          h("div", { className: "mam-step-strip", "aria-label": "上线进度" },
            steps.map((s, i) =>
              h("span", { key: s.id, style: { display: "inline-flex", alignItems: "center", gap: 6 } },
                h("span", { className: "mam-step-pill" + (s.done ? " is-done" : ""), title: s.detail },
                  h("i", null, s.done ? "✓" : String(i + 1)),
                  s.title),
                i < steps.length - 1 ? h("span", { className: "mam-step-sep" }, "›") : null))),

          err ? h(Banner, { kind: "err", onClose: () => setErr(null) }, err) : null,

          h(Segmented, {
            label: "配置子视图",
            value: sub,
            onChange: (v) => { setErr(null); setSub(v) },
            items: [
              { id: "payment", label: "收款" },
              { id: "autonomy", label: "风控与通知" },
              { id: "commerce", label: "营销与运费" },
              { id: "protocol", label: "协议与目录" },
            ],
          }),

          sub === "payment"
            ? h(Card, {
                title: "收款通道",
                right: liveRails.length > 0 ? h(Badge, { tone: "ok" }, "已接真实收款") : h(Badge, { tone: "warn" }, "联调模式"),
              },
                h(CardBody, null,
                  rails.length > 0
                    ? h("div", { className: "mam-list-inline" },
                        rails.map((r) =>
                          h("div", { key: r.rail_id ?? r.kind, className: "mam-rail" },
                            h(Dot, { tone: r.live ? (r.callback_verified ? "ok" : "warn") : "warn" }),
                            h("span", { className: "mam-rail-name" }, t("rail", r.kind)),
                            h(Badge, { tone: r.live ? (r.callback_verified ? "ok" : "warn") : "mute" },
                              r.live ? (r.callback_verified ? "可收款" : "待回调联调") : "模拟支付"))))
                    : h("div", { className: "mam-hint" }, "尚未配置支付通道。"),

                  alipay && ((alipay.missing ?? []).length > 0 || checks.length > 0)
                    ? h("div", { className: "mam-alipay-state" },
                        (alipay.missing ?? []).length > 0 ? h(Banner, { kind: "err" }, "缺少字段：" + alipay.missing.join("、")) : null,
                        checks.length > 0
                          ? h("div", { className: "mam-hint" },
                              "环境变量：" + checks.map((c) => c.name + (c.present ? " ✓" : " ✗")).join(" · "))
                          : null)
                    : null,

                  h("div", { className: "mam-subhead" }, "配置支付宝 AI 付（alipay_aipay）"),
                  h("div", { className: "mam-form" },
                    h(Field, { label: "app_id" },
                      h("input", { className: "mam-input", value: railForm.app_id, onChange: setRailField("app_id"), placeholder: "支付宝应用 APPID", spellCheck: false })),
                    h(Field, { label: "卖家账号（选填）" },
                      h("input", { className: "mam-input", value: railForm.seller_id, onChange: setRailField("seller_id"), placeholder: "seller_id / PID", spellCheck: false })),
                    h(Field, { label: "应用私钥环境变量名" },
                      h("input", { className: "mam-input", value: railForm.private_key_ref, onChange: setRailField("private_key_ref"), placeholder: "ALIPAY_PRIVATE_KEY", spellCheck: false })),
                    h(Field, { label: "支付宝公钥环境变量名" },
                      h("input", { className: "mam-input", value: railForm.alipay_public_key_ref, onChange: setRailField("alipay_public_key_ref"), placeholder: "ALIPAY_PUBLIC_KEY", spellCheck: false })),
                    h(Field, { label: "异步通知地址 notify_url", hint: "密钥只写环境变量名，不写密钥原文", full: true },
                      h("input", { className: "mam-input", value: railForm.notify_url, onChange: setRailField("notify_url"), placeholder: setup.notify_url_suggestion ?? "https://你的域名/webhook/payments", spellCheck: false })),
                    h(Field, { label: "付款后跳回地址 return_url（选填）", hint: "默认指向本店中性回跳结果页（仅提示，不作付款成功依据）", full: true },
                      h("input", { className: "mam-input", value: railForm.return_url, onChange: setRailField("return_url"), placeholder: setup.return_url_suggestion ?? "https://你的域名/shop/payment-return", spellCheck: false })),
                    h(Field, { label: "联调环境", full: true },
                      h("label", { className: "mam-checkrow" },
                        h("input", { type: "checkbox", checked: railForm.sandbox === true, onChange: (e) => { setRailDirty(true); setRailForm((f) => ({ ...f, sandbox: e.target.checked })) } }),
                        "使用支付宝开放平台沙箱网关（仅 Vibe Pay 联调；沙箱通过不代表正式上线）")),
                    h(Field, { label: "支付宝桥接器地址 bridge_url（选填）" },
                      h("input", { className: "mam-input", value: railForm.bridge_url, onChange: setRailField("bridge_url"), placeholder: "http://127.0.0.1:8788", spellCheck: false })),
                    h(Field, { label: "桥接器令牌环境变量名（选填）" },
                      h("input", { className: "mam-input", value: railForm.bridge_token_ref, onChange: setRailField("bridge_token_ref"), placeholder: "BRIDGE_TOKEN", spellCheck: false })),
                    h("div", { className: "mam-form-actions mam-full" },
                      h(CopyBtn, { text: railForm.notify_url || setup.notify_url_suggestion, label: "复制回调地址", size: "sm" }),
                      railForm.return_url || setup.return_url_suggestion
                        ? h(CopyBtn, { text: railForm.return_url || setup.return_url_suggestion, label: "复制回跳地址", size: "sm" })
                        : null,
                      h("button", { className: "mam-btn mam-btn-sm", type: "button", onClick: runAliTest, disabled: aliTesting }, aliTesting ? "体检中…" : "一键体检"),
                      h("button", { className: "mam-btn mam-btn-primary mam-btn-sm", type: "button", onClick: saveRail, disabled: railBusy }, railBusy ? "保存中…" : "保存配置"))),

                  aliTest
                    ? h("div", { className: "mam-alipay-state" },
                        (aliTest.checks ?? []).map((c) =>
                          h("div", { className: "mam-hint", key: c.id, style: { color: c.ok ? "var(--m-ok)" : "var(--m-bad)" } },
                            (c.ok ? "✓ " : "✗ ") + c.label + "：" + c.detail)),
                        (aliTest.warnings ?? []).map((w, idx) =>
                          h("div", { className: "mam-hint", key: "w" + idx }, "⚠ " + w)),
                        aliTest.sandbox && aliTest.sample_payment_link
                          ? h("a", { className: "mam-btn mam-btn-sm", href: aliTest.sample_payment_link, target: "_blank", rel: "noopener", style: { marginTop: 6, width: "fit-content" } }, "打开 0.01 元沙箱测试链接")
                          : null)
                    : null,

                  h("details", { className: "mam-details" },
                    h("summary", { className: "mam-summary" }, h(Icon, { name: "chevronRight", size: 14 }), "查看支付宝 AI 付开通步骤与材料清单"),
                    h("div", { className: "mam-details-body" },
                      h("div", { className: "mam-actions-row" },
                        h("button", { className: "mam-btn mam-btn-sm", type: "button", onClick: () => window.open(guide.console_url ?? "https://aipay.alipay.com/", "_blank", "noopener") },
                          "打开控制台", h(Icon, { name: "external", size: 13 })),
                        h("button", { className: "mam-btn mam-btn-sm", type: "button", onClick: () => window.open(guide.docs_url ?? "https://aipay.alipay.com/", "_blank", "noopener") }, "接入文档"),
                        guide.sales_code ? h("span", { className: "mam-muted mam-xs" }, (guide.sales_code_label ?? "销售码") + " " + guide.sales_code) : null),
                      h("ol", { className: "mam-ol" }, (guide.steps ?? []).map((x, i) => h("li", { key: i }, x))),
                      h("div", { className: "mam-subhead" }, "材料清单"),
                      h("ul", { className: "mam-ol" }, (guide.requirements ?? []).map((x, i) => h("li", { key: i }, x))),
                      h("div", { className: "mam-hint" }, "主动查单与通知中继可使用仓库 extensions/bridge-alipay 桥接器。"))),

                  h("details", { className: "mam-details", open: Boolean(wechat) },
                    h("summary", { className: "mam-summary" }, h(Icon, { name: "chevronRight", size: 14 }), "可选：配置微信支付（API v3 Native）"),
                    h("div", { className: "mam-details-body" },
                      wechat && ((wechat.missing ?? []).length > 0 || wxChecks.length > 0)
                        ? h("div", { className: "mam-alipay-state" },
                            (wechat.missing ?? []).length > 0 ? h(Banner, { kind: "err" }, "缺少字段：" + wechat.missing.join("、")) : null,
                            wxChecks.length > 0
                              ? h("div", { className: "mam-hint" }, "环境变量：" + wxChecks.map((c) => c.name + (c.present ? " ✓" : " ✗")).join(" · "))
                              : null)
                        : null,
                      h("div", { className: "mam-form" },
                        h(Field, { label: "商户号 mchid" },
                          h("input", { className: "mam-input", value: wxForm.mchid, onChange: setWxField("mchid"), placeholder: "微信商户号", spellCheck: false })),
                        h(Field, { label: "应用 appid" },
                          h("input", { className: "mam-input", value: wxForm.appid, onChange: setWxField("appid"), placeholder: "wx...", spellCheck: false })),
                        h(Field, { label: "证书序列号 serial_no", full: true },
                          h("input", { className: "mam-input", value: wxForm.serial_no, onChange: setWxField("serial_no"), placeholder: "商户 API 证书序列号", spellCheck: false })),
                        h(Field, { label: "商户私钥环境变量名" },
                          h("input", { className: "mam-input", value: wxForm.private_key_ref, onChange: setWxField("private_key_ref"), placeholder: "WECHAT_PRIVATE_KEY", spellCheck: false })),
                        h(Field, { label: "APIv3 密钥环境变量名" },
                          h("input", { className: "mam-input", value: wxForm.apiv3_key_ref, onChange: setWxField("apiv3_key_ref"), placeholder: "WECHAT_APIV3_KEY", spellCheck: false })),
                        h(Field, { label: "平台证书/公钥环境变量名", full: true },
                          h("input", { className: "mam-input", value: wxForm.platform_cert_ref, onChange: setWxField("platform_cert_ref"), placeholder: "WECHAT_PLATFORM_CERT", spellCheck: false })),
                        h(Field, { label: "异步通知地址 notify_url", full: true },
                          h("input", { className: "mam-input", value: wxForm.notify_url, onChange: setWxField("notify_url"), placeholder: setup.notify_url_suggestion ?? "https://你的域名/webhook/payments", spellCheck: false })),
                        h(Field, { label: "微信桥接器地址 bridge_url（选填）" },
                          h("input", { className: "mam-input", value: wxForm.bridge_url, onChange: setWxField("bridge_url"), placeholder: "http://127.0.0.1:8789", spellCheck: false })),
                        h(Field, { label: "桥接器令牌环境变量名（选填）" },
                          h("input", { className: "mam-input", value: wxForm.bridge_token_ref, onChange: setWxField("bridge_token_ref"), placeholder: "WECHAT_BRIDGE_TOKEN", spellCheck: false })),
                        h("div", { className: "mam-form-actions mam-full" },
                          h("button", { className: "mam-btn mam-btn-primary mam-btn-sm", type: "button", onClick: saveWechat, disabled: wxBusy }, wxBusy ? "保存中…" : "保存微信支付"))),
                      (wxGuide.steps ?? []).length > 0
                        ? h("ol", { className: "mam-ol" }, wxGuide.steps.map((x, i) => h("li", { key: i }, x)))
                        : null,
                      (wxGuide.requirements ?? []).length > 0
                        ? h("ul", { className: "mam-ol" }, wxGuide.requirements.map((x, i) => h("li", { key: i }, x)))
                        : null,
                      h("div", { className: "mam-hint" }, "下单返回二维码与查单中继可使用仓库 extensions/bridge-wechat 桥接器。")))))
            : sub === "autonomy"
              ? h(Card, { title: "风控与店主通知", desc: "保存后立即写入 merchant.json 并热生效。" },
                  h(CardBody, null,
                    h("div", { className: "mam-form" },
                      h(Field, { label: "小额退款自动放行（元）", hint: `实际生效 ${money(settings.autonomy?.effective_auto_refund_max)}（上限 ${money(settings.autonomy?.hard_limit)}）` },
                        h("input", { className: "mam-input", value: autoForm.auto_refund_max, onChange: (e) => { setAutoDirty(true); setAutoForm({ ...autoForm, auto_refund_max: e.target.value }) } })),
                      h(Field, { label: "未付款占库存（分钟）" },
                        h("input", { className: "mam-input", value: autoForm.unpaid_order_ttl_minutes, onChange: (e) => { setAutoDirty(true); setAutoForm({ ...autoForm, unpaid_order_ttl_minutes: e.target.value }) } })),
                      h(Field, { label: "库存怎么显示", full: true },
                        h("select", { className: "mam-select", value: autoForm.stock_display, onChange: (e) => { setAutoDirty(true); setAutoForm({ ...autoForm, stock_display: e.target.value }) } },
                          h("option", { value: "exact" }, "精确数字"),
                          h("option", { value: "coarse" }, "只显示有货/售罄"),
                          h("option", { value: "hidden" }, "不显示"))),
                      h(Field, { label: "店主通知 Webhook", hint: "支持 https:// 或 env:// 变量名；带 x-dsh-signature 签名", full: true },
                        h("input", { className: "mam-input", value: autoForm.notify_webhook_url, placeholder: "https://ops.example.com/hook", onChange: (e) => { setAutoDirty(true); setAutoForm({ ...autoForm, notify_webhook_url: e.target.value }) } })),
                      h(Field, { label: "订阅事件", full: true },
                        h("div", { className: "mam-checks" },
                          availEvents.map((evName) =>
                            h("label", { className: "mam-checkrow", key: evName },
                              h("input", { type: "checkbox", checked: autoForm.notify_events.includes(evName), onChange: () => toggleEvent(evName) }),
                              t("notifyEvent", evName, evName))))),
                      h("div", { className: "mam-form-actions mam-full" },
                        h("button", { className: "mam-btn mam-btn-sm", type: "button", disabled: testing || !settings.autonomy?.notify_webhook_configured, onClick: testNotify }, testing ? "发送中…" : "发送测试通知"),
                        h("button", { className: "mam-btn mam-btn-primary mam-btn-sm", type: "button", disabled: autoBusy, onClick: saveAuto }, autoBusy ? "保存中…" : "保存设置")))))
              : sub === "commerce"
                ? h("div", { className: "mam-stack" },
                    h(Card, { title: "优惠券", desc: "支持固定立减与百分比折扣，可设满减门槛、使用上限和有效期；与议价条款、手工折扣互斥。" },
                      h(CardBody, null,
                        coupons.length === 0
                          ? h("div", { className: "mam-hint", style: { marginBottom: 10 } }, "暂无优惠券。")
                          : h("div", { className: "mam-stack-sm", style: { marginBottom: 12 } },
                              coupons.map((c, idx) =>
                                h("div", { className: "mam-copybox", key: `${c.code}-${idx}` },
                                  h("span", { className: "mam-mono mam-xs", style: { fontWeight: 600 } }, c.code),
                                  h("span", { className: "mam-xs mam-muted", style: { flex: 1 } },
                                    `${c.type === "percent" ? `减 ${c.value}%` : `立减 ${money(c.value)}`}` +
                                    (c.min_spend ? ` · 满 ${money(c.min_spend)}` : "") +
                                    (c.max_uses ? ` · 限 ${c.max_uses} 次` : "") +
                                    (c.active === false ? "（已停用）" : "")),
                                  h("button", { className: "mam-btn mam-btn-xs", type: "button", onClick: () => { setCommerceDirty(true); setCoupons((prev) => prev.map((x, i) => (i === idx ? { ...x, active: x.active === false } : x))) } }, c.active === false ? "启用" : "停用"),
                                  h("button", { className: "mam-btn mam-btn-danger mam-btn-xs", type: "button", onClick: () => { setCommerceDirty(true); setCoupons((prev) => prev.filter((_, i) => i !== idx)) } }, "删除")))),
                        h("div", { className: "mam-form" },
                          h(Field, { label: "优惠码" }, h("input", { className: "mam-input", value: newCoupon.code, placeholder: "WELCOME10", onChange: (e) => setNewCoupon({ ...newCoupon, code: e.target.value }) })),
                          h(Field, { label: "类型" }, h("select", { className: "mam-select", value: newCoupon.type, onChange: (e) => setNewCoupon({ ...newCoupon, type: e.target.value }) },
                            h("option", { value: "fixed" }, "固定立减（元）"),
                            h("option", { value: "percent" }, "百分比折扣（%）"))),
                          h(Field, { label: newCoupon.type === "percent" ? "折扣百分比" : "立减金额（元）" }, h("input", { className: "mam-input", value: newCoupon.value, placeholder: newCoupon.type === "percent" ? "10" : "20.00", onChange: (e) => setNewCoupon({ ...newCoupon, value: e.target.value }) })),
                          h(Field, { label: "最低消费（选填）" }, h("input", { className: "mam-input", value: newCoupon.min_spend, placeholder: "100.00", onChange: (e) => setNewCoupon({ ...newCoupon, min_spend: e.target.value }) })),
                          h(Field, { label: "最多使用次数（选填）" }, h("input", { className: "mam-input", value: newCoupon.max_uses, placeholder: "100", onChange: (e) => setNewCoupon({ ...newCoupon, max_uses: e.target.value }) })),
                          h(Field, { label: "过期日期（选填）" }, h("input", { className: "mam-input", value: newCoupon.expires_at, placeholder: "2027-12-31", onChange: (e) => setNewCoupon({ ...newCoupon, expires_at: e.target.value }) })),
                          h("div", { className: "mam-form-actions mam-full" },
                            h("button", { className: "mam-btn mam-btn-sm", type: "button", onClick: addCoupon }, "添加优惠券"))))),
                    h(Card, { title: "运费模板", desc: "仅对实物（物流发货）商品生效；数字商品与服务自动免运费。" },
                      h(CardBody, null,
                        h("div", { className: "mam-form" },
                          h(Field, { label: "默认运费（元）" }, h("input", { className: "mam-input", value: shipForm.default_fee, placeholder: "10.00", onChange: (e) => { setCommerceDirty(true); setShipForm({ ...shipForm, default_fee: e.target.value }) } })),
                          h(Field, { label: "满多少包邮（选填）" }, h("input", { className: "mam-input", value: shipForm.free_shipping_above, placeholder: "199.00", onChange: (e) => { setCommerceDirty(true); setShipForm({ ...shipForm, free_shipping_above: e.target.value }) } })),
                          h("div", { className: "mam-full mam-stack-sm" },
                            h("div", { className: "mam-subhead" }, "地区差异运费（选填）"),
                            (shipForm.regions ?? []).map((r, idx) =>
                              h("div", { key: idx, style: { display: "grid", gridTemplateColumns: "1.2fr 0.8fr 1fr auto", gap: 6, alignItems: "center" } },
                                h("input", { className: "mam-input", value: r.region ?? "", placeholder: "如：新疆", onChange: (e) => { setCommerceDirty(true); setShipForm((s) => ({ ...s, regions: s.regions.map((x, i) => (i === idx ? { ...x, region: e.target.value } : x)) })) } }),
                                h("input", { className: "mam-input", value: r.fee ?? "", placeholder: "运费", onChange: (e) => { setCommerceDirty(true); setShipForm((s) => ({ ...s, regions: s.regions.map((x, i) => (i === idx ? { ...x, fee: e.target.value } : x)) })) } }),
                                h("input", { className: "mam-input", value: r.free_above ?? "", placeholder: "包邮门槛(选填)", onChange: (e) => { setCommerceDirty(true); setShipForm((s) => ({ ...s, regions: s.regions.map((x, i) => (i === idx ? { ...x, free_above: e.target.value } : x)) })) } }),
                                h("button", { className: "mam-btn mam-btn-xs", type: "button", onClick: () => { setCommerceDirty(true); setShipForm((s) => ({ ...s, regions: s.regions.filter((_, i) => i !== idx) })) } }, "删除"))),
                            h("button", { className: "mam-btn mam-btn-xs", type: "button", style: { alignSelf: "flex-start" }, onClick: () => { setCommerceDirty(true); setShipForm((s) => ({ ...s, regions: [...(s.regions ?? []), { region: "", fee: "0.00", free_above: "" }] })) } }, h(Icon, { name: "plus", size: 12 }), "新增地区规则")),
                          h("div", { className: "mam-form-actions mam-full" },
                            h("button", { className: "mam-btn mam-btn-primary mam-btn-sm", type: "button", disabled: commerceBusy, onClick: () => saveCommerce() }, commerceBusy ? "保存中…" : "保存营销与运费"))))))
                : h("div", { className: "mam-stack" },
                  h(Card, { title: "公网地址与 MCP 声明" },
                    h(CardBody, null,
                      h("div", { className: "mam-form" },
                        h(Field, { label: "公网地址", hint: "dsh.agent.public_base_url", full: true },
                          h("input", { className: "mam-input", value: protoForm.public_base_url, placeholder: "https://shop.example.com", onChange: (e) => { setProtoDirty(true); setProtoForm({ ...protoForm, public_base_url: e.target.value }) } })),
                        h(Field, { label: "店头 MCP 端点", hint: "开启后写入 UTP Profile 与目录声明", full: true },
                          h("label", { className: "mam-checkrow" },
                            h("input", { type: "checkbox", checked: protoForm.mcp_enabled, onChange: (e) => { setProtoDirty(true); setProtoForm({ ...protoForm, mcp_enabled: e.target.checked }) } }),
                            "对外声明支持 /mcp")),
                        h("div", { className: "mam-form-actions mam-full" },
                          h("button", { className: "mam-btn mam-btn-primary mam-btn-sm", type: "button", disabled: protoBusy, onClick: saveProto }, protoBusy ? "保存中…" : "保存"))))),

                  h(Card, {
                    title: "发现目录（可选）",
                    right: mktStatus.listed
                      ? h(Badge, { tone: "ok" }, "已上架")
                      : mktVer
                        ? h(Badge, { tone: "warn" }, "待验证控制权")
                        : h(Badge, { tone: "mute" }, "未提交"),
                  },
                    h(CardBody, null,
                      h("div", { className: "mam-hint" }, "不上架任何目录也完全不影响营业。兼容 0.5（DNS TXT + 站点验证文件）与 0.3（自助下架）。"),
                      h("div", { className: "mam-form" },
                        h(Field, { label: "目录服务地址", full: true },
                          h("input", { className: "mam-input", value: mktUrl, onChange: (e) => { setMktDirty(true); setMktUrl(e.target.value) }, placeholder: "https://目录域名", spellCheck: false })),
                        h("div", { className: "mam-form-actions mam-full" },
                          h("button", { className: "mam-btn mam-btn-primary mam-btn-sm", type: "button", disabled: mktBusy || !mktUrl.trim(), onClick: () => marketAct("/market/list", { market_url: mktUrl.trim() }, "已提交目录入驻") }, mktBusy ? "处理中…" : (mktStatus.submitted ? "重新提交" : "提交入驻")),
                          mktVer
                            ? h("button", { className: "mam-btn mam-btn-sm", type: "button", disabled: mktBusy, onClick: () => marketAct("/market/verify", { market_url: mktUrl.trim() || undefined }, "验证通过，已公开上架") }, "提交验证")
                            : null,
                          mktStatus.listed
                            ? h("button", { className: "mam-btn mam-btn-sm", type: "button", disabled: mktBusy, onClick: () => marketAct("/market/sync", { market_url: mktUrl.trim() || undefined }, "已触发目录重新同步") }, "同步快照")
                            : null,
                          mktStatus.listed || mktStatus.submitted
                            ? h("button", { className: "mam-btn mam-btn-danger mam-btn-sm", type: "button", disabled: mktBusy, onClick: () => marketAct("/market/unlist", { market_url: mktUrl.trim() || undefined }, "已下架") }, "下架 / 指引")
                            : null)),
                      mktVer
                        ? h("div", { className: "mam-alipay-state" },
                            h("div", { className: "mam-subhead" }, "完成以下验证后再点「提交验证」"),
                            mktVer.dns_name
                              ? h("div", { className: "mam-copybox" },
                                  h("span", { className: "mam-mono mam-xs mam-copybox-txt" }, `DNS TXT: ${mktVer.dns_name} = ${mktVer.dns_value ?? ""}`),
                                  h(CopyBtn, { text: mktVer.dns_value ?? "", label: "复制值" }))
                              : null,
                            mktVer.agent_file_url
                              ? h("div", { className: "mam-copybox" },
                                  h("span", { className: "mam-mono mam-xs mam-copybox-txt" }, `文件: ${mktVer.agent_file_url}`),
                                  h(CopyBtn, { text: mktVer.agent_file_contents ?? "", label: "复制内容" }))
                              : null,
                            mktVer.expires_at ? h("div", { className: "mam-hint" }, "挑战有效至 " + timeStr(mktVer.expires_at)) : null)
                        : null)),

                  h(Card, { title: "店铺分享链接（发给客户）" },
                    h(CardBody, null,
                      h("div", { className: "mam-stack-sm" },
                        [
                          ["店铺主页", endpoints.storefront],
                          ["支付宝付款回跳页", endpoints.alipay_return],
                        ].filter(([, url]) => Boolean(url)).map(([lbl, url]) => {
                          const full = readableUrl(url, setup.public_base_url)
                          return h("div", { className: "mam-copybox", key: lbl },
                            h("span", { className: "mam-xs mam-muted", style: { flex: "none", width: 112 } }, lbl),
                            h("a", { className: "mam-mono mam-xs mam-copybox-txt", href: full, target: "_blank", rel: "noopener", style: { color: "inherit", textDecoration: "none" } }, full),
                            h(CopyBtn, { text: full }))
                        })))),

                  h(Card, { title: "对外协议端点（给外部 AI / Agent 与支付网关）" },
                    h(CardBody, null,
                      h("div", { className: "mam-stack-sm" },
                        [
                          ["商品卡目录", endpoints.catalog_json, true],
                          ["A2A Agent Card", endpoints.agent_card, true],
                          ["UTP Profile", endpoints.utp_profile, true],
                          ["GB/Z 185 描述", endpoints.agent_description, true],
                          ["AIP/ACPs ACS", endpoints.acs, true],
                          ["ACT 2.1 信任声明", endpoints.act_profile, true],
                          ["A2A JSON-RPC", endpoints.a2a, false],
                          ["MCP 端点", endpoints.mcp, false],
                          ["UTP REST 投影", endpoints.utp_rest, false],
                          ["支付回调", endpoints.webhook, false],
                        ].filter(([, url]) => Boolean(url)).map(([lbl, url, isLink]) => {
                          const full = readableUrl(url, setup.public_base_url)
                          return h("div", { className: "mam-copybox", key: lbl },
                            h("span", { className: "mam-xs mam-muted", style: { flex: "none", width: 112 } }, lbl),
                            isLink
                              ? h("a", { className: "mam-mono mam-xs mam-copybox-txt", href: full, target: "_blank", rel: "noopener", style: { color: "inherit", textDecoration: "none" } }, full)
                              : h("span", { className: "mam-mono mam-xs mam-copybox-txt" }, full),
                            h(CopyBtn, { text: full }))
                        })))),

                  h("details", { className: "mam-card" },
                    h("summary", { className: "mam-summary", style: { padding: "12px 15px", display: "flex", width: "100%" } },
                      h(Icon, { name: "chevronRight", size: 14 }),
                      "系统、鉴权与身份信息",
                      h("span", { className: "mam-muted mam-xs", style: { marginLeft: "auto" } }, "只读")),
                    h("div", { className: "mam-card-b", style: { paddingTop: 0 } },
                      h("div", { className: "mam-kvs" },
                        h(Kv, { k: "能力档位", v: t("tier", settings.tier) }),
                        h(Kv, { k: "单笔上限", v: money(settings.limits?.max_order_amount) }),
                        h(Kv, { k: "最大折扣", v: settings.limits?.max_discount_pct !== undefined ? `${settings.limits.max_discount_pct}%` : "—" }),
                        h(Kv, { k: "管理口令", v: settings.auth?.admin_token_configured ? "已设置" : "未设置（反代必配 DSH_ADMIN_TOKEN）" }),
                        h(Kv, { k: "写接口密钥", v: settings.auth?.write_key_configured ? "已设置" : "未设置（/mcp、/utp 写动作 fail-closed）" }),
                        h(Kv, { k: "双向身份鉴别", v: settings.auth?.require_agent_identity ? "已开启" : "未开启" }),
                        h(Kv, { k: "国标身份码", v: settings.identity?.national_agent_id ?? "未关联（插件不发放、不伪造）", mono: Boolean(settings.identity?.national_agent_id) }),
                        h(Kv, { k: "核验状态", v: settings.identity?.national_agent_id ? t("idVerify", settings.identity?.verification) : "—" }),
                        h(Kv, { k: "B2B 发票", v: settings.b2b?.invoice_enabled ? "已启用" : "未启用" }),
                        h(Kv, { k: "对公转账", v: settings.b2b?.bank_transfer_enabled ? "已启用" : "未启用" }),
                        h(Kv, { k: "数据保留", v: settings.retention_days ? `${settings.retention_days} 天` : "永久保留" }),
                        h(Kv, { k: "档案文件", v: settings.merchant_file, mono: true }),
                        h(Kv, { k: "数据目录", v: settings.data_dir, mono: true })),
                      h("div", { className: "mam-hint" }, "一键云端部署见仓库 deploy/（Docker Compose + Caddy 自动 HTTPS）。")))))
      }

      /** 还没开店时的引导页（支持表单快速开店并热切换至 live）。 */
      function BootstrapCard({ busy, onRefresh, onCreated }) {
        const [shopName, setShopName] = useState("")
        const [intro, setIntro] = useState("")
        const [rows, setRows] = useState([{ name: "", price: "", stock: "", kind: "physical" }])
        const [creating, setCreating] = useState(false)
        const [err, setErr] = useState(null)

        const updateRow = (idx, k, v) => setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, [k]: v } : r)))
        const addRow = () => setRows((prev) => [...prev, { name: "", price: "", stock: "", kind: "physical" }])
        const removeRow = (idx) => setRows((prev) => (prev.length > 1 ? prev.filter((_, i) => i !== idx) : prev))

        const submit = async () => {
          setErr(null)
          if (!shopName.trim()) return setErr("请填写店名")
          const items = rows
            .filter((r) => r.name.trim() && String(r.price).trim())
            .map((r) => ({
              name: r.name.trim(),
              price: String(r.price).trim(),
              kind: r.kind,
              ...(String(r.stock).trim() !== "" ? { stock: Number(r.stock) } : {}),
            }))
          if (items.length === 0) return setErr("请至少填写一个商品的名称和价格")
          setCreating(true)
          try {
            await api("/setup/create", {
              method: "POST",
              body: JSON.stringify({ shop_name: shopName.trim(), description: intro.trim() || undefined, items }),
            })
            await onCreated?.()
          } catch (e) {
            setErr(e?.message ?? String(e))
          } finally {
            setCreating(false)
          }
        }

        return h("div", { className: "mam-onboard" },
          h("div", { className: "mam-onboard-ico" }, h(Icon, { name: "store", size: 26 })),
          h("h1", { className: "mam-onboard-title" }, "快速开店"),
          h("p", { className: "mam-onboard-desc" }, "填好店名和至少一个商品，提交后立即生成档案并进入营业状态（默认联调模式，稍后在「配置」接真实收款）。"),
          h(Card, null,
            h(CardBody, null,
              h("div", { className: "mam-form" },
                h(Field, { label: "店名 *", full: true },
                  h("input", { className: "mam-input", value: shopName, placeholder: "例如：山野咖啡馆", onChange: (e) => setShopName(e.target.value) })),
                h(Field, { label: "简介（选填）", full: true },
                  h("input", { className: "mam-input", value: intro, placeholder: "一句话介绍你卖什么", onChange: (e) => setIntro(e.target.value) })),
                h("div", { className: "mam-full mam-stack-sm" },
                  h("div", { className: "mam-subhead" }, "商品清单"),
                  rows.map((r, idx) =>
                    h("div", { key: idx, style: { display: "grid", gridTemplateColumns: "1.4fr 0.8fr 0.7fr 1fr auto", gap: 6, alignItems: "center" } },
                      h("input", { className: "mam-input", value: r.name, placeholder: "商品名 *", onChange: (e) => updateRow(idx, "name", e.target.value) }),
                      h("input", { className: "mam-input", value: r.price, placeholder: "价格 *", onChange: (e) => updateRow(idx, "price", e.target.value) }),
                      h("input", { className: "mam-input", value: r.stock, placeholder: "库存", onChange: (e) => updateRow(idx, "stock", e.target.value) }),
                      h("select", { className: "mam-select", value: r.kind, onChange: (e) => updateRow(idx, "kind", e.target.value) },
                        h("option", { value: "physical" }, "实物"),
                        h("option", { value: "digital" }, "数字"),
                        h("option", { value: "service" }, "服务"),
                        h("option", { value: "subscription" }, "订阅")),
                      rows.length > 1
                        ? h("button", { className: "mam-btn mam-btn-xs", type: "button", onClick: () => removeRow(idx), "aria-label": "删除该商品" }, "×")
                        : null)),
                  h("button", { className: "mam-btn mam-btn-xs", type: "button", style: { alignSelf: "flex-start" }, onClick: addRow },
                    h(Icon, { name: "plus", size: 12 }), "再加一行")),
                err ? h("div", { className: "mam-full" }, h(Banner, { kind: "err" }, err)) : null,
                h("div", { className: "mam-form-actions mam-full" },
                  h("button", { className: "mam-btn mam-btn-primary", type: "button", disabled: creating, onClick: submit },
                    creating ? "创建中…" : "立即开店"))))),
          h("details", { className: "mam-details", style: { width: "100%", textAlign: "left" } },
            h("summary", { className: "mam-summary" }, h(Icon, { name: "chevronRight", size: 14 }), "改用 Agent 对话或已有 merchant.json"),
            h("div", { className: "mam-details-body" },
              h("div", { className: "mam-onboard-opts" },
                h("div", { className: "mam-onboard-opt" },
                  h("span", { className: "mam-onboard-opt-n" }, "1"),
                  h("div", null,
                    h("div", { className: "mam-onboard-opt-title" }, "跟 Agent 说"),
                    h("div", { className: "mam-onboard-opt-desc" }, "在对话里说「帮我开店」，告诉它店名和商品清单，它会把档案建好。"))),
                h("div", { className: "mam-onboard-opt" },
                  h("span", { className: "mam-onboard-opt-n" }, "2"),
                  h("div", null,
                    h("div", { className: "mam-onboard-opt-title" }, "已经有 merchant.json"),
                    h("div", { className: "mam-onboard-opt-desc" }, "把它放到 ", h("code", { className: "mam-code" }, "DSH_MERCHANT_FILE"), " 指向的位置，然后点下面的按钮。")))),
              h("button", { className: "mam-btn mam-btn-sm", type: "button", disabled: busy, onClick: onRefresh },
                busy ? "读取中…" : "读取档案"))))
      }

      // ---------- 主面板 ----------
      function MerchantAdminPanel() {
        useStyle()
        const [data, setData] = useState(null)
        const [lists, setLists] = useState({})
        const [view, setView] = useState("overview")
        const [ordersSub, setOrdersSub] = useState("orders")
        const [ordersFilter, setOrdersFilter] = useState("all")
        const [afterSub, setAfterSub] = useState("refunds")
        const [settingsSub, setSettingsSub] = useState("payment")
        const [error, setError] = useState(null)
        const [toast, setToast] = useState(null)
        const [busy, setBusy] = useState(false)
        const navRef = useRef(null)

        const notify = (text) => setToast(text)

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
        const needList = (v, oSub, aSub) => {
          if (v === "overview") return []
          if (v === "catalog") return ["catalog"]
          if (v === "orders") {
            if (oSub === "quotes") return ["quotes"]
            if (oSub === "payments") return ["checkouts", "events"]
            if (oSub === "deliveries") return ["deliveries"]
            return ["orders"]
          }
          if (v === "aftersales") {
            if (aSub === "disputes") return ["disputes"]
            if (aSub === "tickets") return ["tickets"]
            return ["refunds"]
          }
          if (v === "audit") return ["audit"]
          if (v === "settings") return ["settings", "setup"]
          return []
        }
        const reloadCurrent = async (v = view, oSub = ordersSub, aSub = afterSub) => {
          for (const n of needList(v, oSub, aSub)) await loadList(n)
        }

        useEffect(() => {
          load()
          const timer = setInterval(load, 5000)
          return () => clearInterval(timer)
        }, [])

        useEffect(() => {
          reloadCurrent(view, ordersSub, afterSub)
          if (needList(view, ordersSub, afterSub).length === 0) return undefined
          const timer = setInterval(() => reloadCurrent(view, ordersSub, afterSub), 10000)
          return () => clearInterval(timer)
        }, [view, ordersSub, afterSub])

        useEffect(() => {
          if (!toast) return undefined
          const timer = setTimeout(() => setToast(null), 3500)
          return () => clearTimeout(timer)
        }, [toast])

        useEffect(() => {
          const el = navRef.current
          if (!el || typeof el.querySelector !== "function") return
          const active = el.querySelector(".mam-nav-item.is-active")
          if (active && typeof active.scrollIntoView === "function") {
            try { active.scrollIntoView({ inline: "nearest", block: "nearest" }) } catch { /* 忽略 */ }
          }
        }, [view, data])

        const act = async (path) => {
          setBusy(true)
          setError(null)
          try {
            const r = await api(path, { method: "POST" })
            notify(r?.note ?? "已重新读取商家档案")
            await load()
            await reloadCurrent()
          } catch (err) {
            setError(err?.message ?? String(err))
          } finally {
            setBusy(false)
          }
        }
        const go = (id, opts = {}) => {
          setView(id)
          if (id === "orders") {
            if (opts.sub) setOrdersSub(opts.sub)
            if (opts.filter) setOrdersFilter(opts.filter)
          } else if (id === "aftersales" && opts.sub) {
            setAfterSub(opts.sub)
          } else if (id === "settings" && opts.sub) {
            setSettingsSub(opts.sub)
          }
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
          orders: (stats?.to_ship || 0) + (stats?.bank_transfer_pending || 0),
          aftersales: (stats?.refunds_pending || 0) + (stats?.disputes_open || 0) + (stats?.tickets_open || 0),
          catalog: stats?.low_stock || 0,
        }
        const initial = (idn?.name ?? "店").trim().slice(0, 1).toUpperCase() || "店"
        const refreshAll = async () => { await reloadCurrent(); await load() }

        const renderView = () =>
          view === "overview"
            ? h(OverviewView, { data, go })
            : view === "catalog"
              ? h(CatalogView, { rows: lists.catalog?.items, publicBase: idn?.service_endpoint || lists.setup?.public_base_url || "", onChanged: refreshAll, notify })
              : view === "orders"
                ? h(OrdersHubView, { sub: ordersSub, setSub: setOrdersSub, filter: ordersFilter, stats, lists, onChanged: refreshAll, notify })
                : view === "aftersales"
                  ? h(AftersalesHubView, { sub: afterSub, setSub: setAfterSub, stats, lists, onChanged: refreshAll, notify })
                  : view === "audit"
                    ? h(AuditView, { rows: lists.audit?.items })
                    : h(SettingsHubView, { sub: settingsSub, setSub: setSettingsSub, settings: lists.settings ?? null, setup: lists.setup ?? null, onChanged: refreshAll, notify })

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
              h("button", { className: "mam-iconbtn", type: "button", title: "看店铺（买家视角）", "aria-label": "看店铺",
                onClick: () => window.open(SHOP_ROOT, "_blank", "noopener") }, h(Icon, { name: "store", size: 16 })),
              h("button", { className: "mam-iconbtn", type: "button", title: "重读档案", "aria-label": "重读档案", disabled: busy, onClick: () => act("/refresh") },
                h(Icon, { name: "refresh", size: 16 })))),

          bootstrap
            ? h("main", { className: "mam-content" },
                h("div", { className: "mam-page" },
                  error ? h(Banner, { kind: "err", onClose: () => setError(null) }, error) : null,
                  h(BootstrapCard, { busy, onRefresh: () => act("/refresh"), onCreated: refreshAll })))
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
                          badges[id] > 0
                            ? h("span", { className: "mam-nav-count" }, badges[id])
                            : (id === "settings" && needSetup ? h("span", { className: "mam-nav-dot", "aria-label": "有待完成配置" }) : null)))))),
                h("main", { className: "mam-content" },
                  h("div", { className: "mam-page" },
                    error ? h(Banner, { kind: "err", onClose: () => setError(null) }, error) : null,
                    renderView()))),

          toast
            ? h("div", { className: "mam-toast", role: "status" }, h(Icon, { name: "check", size: 14 }), toast)
            : null)
      }

      // ---------- 客户端插件装配 ----------
      const name = "dsh-agent-business"
      const inject = ["slots", "sidebarRightTabs"]
      // 插件 logo（32×32 PNG，内联避免额外请求）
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
