/**
 * 购物卡（Product Card）：把 merchant.json 里的商品渲染成买家可看、可买的卡片。
 *
 * 三种形态，全部自包含、零 dsh 依赖：
 * 1. 卡片 JSON（机器可读协议，供 AI 工作台 / 外部 Agent 引用）→ buildProductCard；
 * 2. 单商品购物卡页（自包含 HTML，可 iframe 嵌入任何页面）→ renderProductCardPage；
 * 3. 商家店铺页（全部商品的卡片墙，人类买家直达）→ renderStorefrontHtml。
 *
 * 设计要点（与 docs/references 口径一致）：
 * - 卡片只是展示层：价格、库存、政策全部来自 merchant.json，绝不另设数据源；
 * - 卡片页不直接收钱：购买按钮 POST /cards/:id/order 走账本建单 + 收银台，
 *   支付链接由支付轨道（dry_run / 桥接器）给出；
 * - 卡片不依赖任何平台：单文件 HTML + JSON 协议，商家可自由分发。
 * @module dsh-agent-business/lib/cards
 */

export const CARD_SCHEMA = 'dsh-product-card/1.0'

import { createHmac, timingSafeEqual } from 'node:crypto'
import { isValidImageUrl } from './constants.js'

/** HTML 转义。 */
export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

/**
 * 机器可读的交易指引。
 *
 * 为什么要有：买家侧是"零配置的通用 Agent"，它拿到一张卡片 JSON 时
 * 不知道要 POST、要带 card_token、付款链接在下单响应里。靠猜就会失败。
 * 把这条流程写进卡片本身，任何 Agent 读一遍就能走完，不需要看文档。
 */
export const ORDER_REQUEST_GUIDE = {
  method: 'POST',
  content_type: 'application/json',
  body: {
    card_token: '必填。取自本卡 order_token（2 小时有效；过期就重新 GET 本卡拿新的）',
    quantity: '整数 ≥ 1，默认 1',
    variant_id: '可选。规格 ID，取自 product.variants[].variant_id',
    contact: '可选。买家联系方式，商家客服回访用',
    client_order_id: '可选。幂等键，重试务必沿用同一个，避免重复建单',
  },
  returns: {
    order: '{ order_id, total, currency, status, channel }',
    checkout: '{ checkout_id, kind, payload.kind_payload }',
  },
  payment:
    '若响应里 checkout.payload.kind_payload.payment_link 存在，把该链接给用户点开付款；若只有 prepay_request，说明支付由商家/平台桥接器完成，把链接或二维码转给用户',
  rules: [
    '下单前先看 product.stock：0 表示已售罄，不要继续下单',
    '价格以 product.price.amount 为准，不得自行改价、估算或承诺折扣',
    'card_token 只是下单凭证，不要展示给用户',
    '下单成功后用 order.total 和 checkout 里的支付方式回答用户，不要编造',
  ],
}

/**
 * 购物卡下单令牌。
 *
 * 为什么需要：卡片是发给买家点的，买家浏览器不会带商家 API key。
 * 若把 /cards/:id/order 归入「写接口需 Bearer」，公网部署后买家一点就 401——
 * 商家配得再对也卖不出去。所以改成「卡页自带短期令牌」：
 * 服务端渲染卡页时签发，令牌绑定商品且 2 小时过期，防的是跨商品刷单，
 * 不是防买家——购物卡本来就是给陌生人点的。
 */
export function signCardToken(secret, itemId, ttlSeconds = 7200, now = Date.now()) {
  const exp = Math.floor(now / 1000) + ttlSeconds
  const mac = createHmac('sha256', secret).update(`${itemId}:${exp}`).digest('base64url')
  return `${exp}.${mac}`
}

/** 校验卡令牌；返回 { ok, reason? }，reason 只用于日志，不回给买家。 */
export function verifyCardToken(secret, itemId, token, now = Date.now()) {
  if (typeof token !== 'string' || token.length === 0) return { ok: false, reason: 'missing' }
  const dot = token.indexOf('.')
  if (dot <= 0) return { ok: false, reason: 'malformed' }
  const exp = Number(token.slice(0, dot))
  const mac = token.slice(dot + 1)
  if (!Number.isFinite(exp)) return { ok: false, reason: 'malformed' }
  if (exp * 1000 < now) return { ok: false, reason: 'expired' }
  const expected = createHmac('sha256', secret).update(`${itemId}:${exp}`).digest('base64url')
  const a = Buffer.from(mac)
  const b = Buffer.from(expected)
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: 'bad-signature' }
  return { ok: true }
}

/**
 * 订单状态查询令牌（给买家 Agent 用）。
 *
 * 买家付完钱会问「我的单怎么样了」，但 /orders 是店主管理面。
 * 这里给一个只读、只对单笔订单生效、7 天有效的令牌，
 * 买家凭它查状态，查不到别人的单，也看不到买家联系方式。
 */
export function signOrderStatusToken(secret, orderId, ttlSeconds = 7 * 86400, now = Date.now()) {
  return signCardToken(secret, `order:${orderId}`, ttlSeconds, now)
}

export function verifyOrderStatusToken(secret, orderId, token, now = Date.now()) {
  return verifyCardToken(secret, `order:${orderId}`, token, now)
}

const FULFILLMENT_LABEL = {
  download: '数字下载（付款后自动交付）',
  account_activation: '权益开通（付款后自动生效）',
  manual_service: '人工服务（商家履约）',
  shipment: '物流发货',
}
const TYPE_LABEL = {
  digital: '数字商品',
  physical: '实物商品',
  service: '服务',
  subscription: '订阅',
}

/** 按 terms_ref 找政策摘要。 */
function policySummary(merchant, termsRef) {
  const p = merchant?.policies?.find((x) => x.policy_id === termsRef)
  return p?.summary ?? null
}

/**
 * 卡片 JSON（协议）。
 * @param {object} merchant 归一化 merchant
 * @param {object} item catalog 项
 * @param {{basePath?: string, availableStock?: number|null}} [opts]
 *   basePath 为 API 前缀（含宿主挂载前缀）；
 *   availableStock 为账本算出的可售量（stock − 已占用）。传了就优先用它，
 *   否则卡片会把商家申报总量当成可卖量，买家看到有货却下不了单。
 */
export function buildProductCard(merchant, item, { basePath = '', availableStock } = {}) {
  const m = merchant?.merchant ?? {}
  const price = item?.price ?? {}
  const terms = policySummary(merchant, item?.terms_ref)
  const rawStock =
    availableStock !== undefined
      ? availableStock
      : item?.availability?.source === 'fixed'
        ? (item.availability.stock ?? null)
        : null
  // 库存展示策略：exact（默认，给数字）/ coarse（只给有货/售罄）/ hidden（不给）
  // 精确库存会被竞品拿来推算销量，商家可以自己关掉。
  const stockDisplay = merchant?.dsh?.privacy?.stock_display ?? 'exact'
  const stockOut = stockDisplay === 'exact' ? rawStock : null
  const availabilityOut =
    stockDisplay === 'coarse' && rawStock !== null ? (rawStock > 0 ? 'in_stock' : 'sold_out') : null
  return {
    schema: CARD_SCHEMA,
    card_id: `${m.id ?? 'unknown'}:${item?.item_id ?? 'unknown'}`,
    merchant: {
      id: m.id ?? null,
      name: m.name ?? null,
      currency: m.currency ?? null,
      timezone: m.timezone ?? null,
      support: m.support?.human_channel ?? null,
    },
    product: {
      item_id: item?.item_id ?? null,
      name: item?.name ?? null,
      type: item?.type ?? null,
      type_label: TYPE_LABEL[item?.type] ?? item?.type ?? null,
      description: item?.description ?? null,
      image_url: isValidImageUrl(item?.image_url) ? item.image_url : null,
      status: item?.status ?? 'active',
      price: {
        amount: price.amount ?? null,
        currency: price.currency ?? m.currency ?? null,
        pricing_type: price.pricing_type ?? 'fixed',
      },
      variants: Array.isArray(item?.variants)
        ? item.variants.map((v) => ({ variant_id: v.variant_id, name: v.name ?? v.variant_id, price: v.price ?? null, price_delta: v.price_delta ?? null }))
        : [],
      stock: stockOut,
      stock_display: stockDisplay,
      availability: availabilityOut,
      fulfillment: item?.fulfillment ?? null,
      fulfillment_label: FULFILLMENT_LABEL[item?.fulfillment] ?? item?.fulfillment ?? null,
      terms: terms,
    },
    b2b: {
      invoice_enabled: Boolean(merchant?.b2b?.invoice?.enabled),
      contract_required_above: merchant?.b2b?.contract?.required_above ?? null,
    },
    commerce: {
      has_coupons: Array.isArray(merchant?.promotions?.coupons) && merchant.promotions.coupons.some((c) => c?.active !== false),
      has_shipping: Boolean(merchant?.shipping && (merchant.shipping.default_fee || (Array.isArray(merchant.shipping.regions) && merchant.shipping.regions.length > 0))),
      shipping_default_fee: merchant?.shipping?.default_fee ?? null,
      free_shipping_above: merchant?.shipping?.free_shipping_above ?? null,
    },
    actions: {
      card_html: `${basePath}/cards/${encodeURIComponent(item?.item_id ?? '')}.html`,
      order: `${basePath}/cards/${encodeURIComponent(item?.item_id ?? '')}/order`,
      storefront: `${basePath}/storefront`,
    },
    footer: 'generated by dsh-agent-business',
  }
}

/**
 * 注入到 <script> 里的 JSON。
 *
 * JSON.stringify 不转义 `<`，一个含 `</script>` 的字符串就能提前闭合脚本块，
 * 后面的内容会被当成 HTML 执行——存储型 XSS。这里把 `<` `>` `&` 和
 * U+2028/2029 一并转成 \u 形式，语义不变、无法闭合标签。
 */
function jsonForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

/** 买家侧内联脚本：数量、变体、下单（POST order 端点）、展示支付链接。 */
function cardScript(orderPath, orderToken, card, quotePath = 'quote') {
  const op = jsonForScript(orderPath)
  const qp = jsonForScript(quotePath)
  const tok = jsonForScript(orderToken ?? null)
  const itemId = jsonForScript(card?.product?.item_id ?? '')
  const baseAmt = jsonForScript(card?.product?.price?.amount ?? '')
  const variants = jsonForScript(card?.product?.variants ?? [])
  return `(function(){
  var root=document.getElementById('dpc-root');
  if(!root)return;
  var ORDER=${op};
  var QUOTE=${qp};
  var ITEM_ID=${itemId};
  var CARD_TOKEN=${tok};
  var BASE_AMT=${baseAmt};
  var VARIANTS=${variants};
  var amtEl=root.querySelector('.dpc-amt');
  var sel=document.getElementById('dpc-variant');
  var qbox=document.getElementById('dpc-quote');
  var state={qty:1,variant:sel?sel.value:null,contact:'',coupon:'',region:'',invTitle:'',invTax:'',invEmail:'',contractRef:'',busy:false,key:null};
  try{state.key=sessionStorage.getItem('dpc-key')||(function(){var s='card_'+Math.random().toString(36).slice(2)+Date.now().toString(36);sessionStorage.setItem('dpc-key',s);return s})()}catch(e){state.key='card_'+Math.random().toString(36).slice(2)+Date.now().toString(36)}
  function escH(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
  function updatePrice(){
    if(!amtEl)return;
    var v=VARIANTS.find(function(x){return x.variant_id===state.variant});
    if(v&&v.price&&v.price.amount){amtEl.textContent=v.price.amount;return}
    if(v&&v.price_delta!=null){var n=Number(BASE_AMT)+Number(v.price_delta);if(isFinite(n))amtEl.textContent=n.toFixed(2);return}
    amtEl.textContent=BASE_AMT;
  }
  var qTimer=null;
  function refreshQuote(){
    if(!qbox||!QUOTE||!ITEM_ID)return;
    if(!state.coupon&&!state.region&&state.qty<=1){qbox.style.display='none';qbox.textContent='';return}
    clearTimeout(qTimer);
    qTimer=setTimeout(function(){
      var payload={item_id:ITEM_ID,quantity:state.qty};
      if(state.variant)payload.variant_id=state.variant;
      if(state.coupon)payload.coupon_code=state.coupon;
      if(state.region)payload.shipping_region=state.region;
      fetch(QUOTE,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)})
        .then(function(r){return r.json().then(function(d){return {ok:r.ok,d:d}})})
        .then(function(res){
          qbox.style.display='block';
          if(!res.ok||!res.d.ok){qbox.className='dpc-result dpc-result-err';qbox.textContent=(res.d&&res.d.message)||'试算失败';return}
          var q=res.d.quote;
          qbox.className='dpc-result';
          qbox.innerHTML='<div class="dpc-ok-row"><span>小计</span><b>'+escH(q.subtotal)+' '+escH(q.currency)+'</b></div>'+
            (q.discount&&q.discount!=='0.00'?'<div class="dpc-ok-row"><span>优惠'+(q.coupon?'（'+escH(q.coupon.code)+'）':'')+'</span><b>-'+escH(q.discount)+'</b></div>':'')+
            (q.shipping_fee&&q.shipping_fee!=='0.00'?'<div class="dpc-ok-row"><span>运费</span><b>'+escH(q.shipping_fee)+'</b></div>':'')+
            '<div class="dpc-ok-row"><span>预计应付</span><b>'+escH(q.total)+' '+escH(q.currency)+'</b></div>';
        }).catch(function(){});
    },250);
  }
  var out=root.querySelector('.dpc-result');
  function setErr(msg){out.className='dpc-result dpc-result-err';out.textContent=msg}
  function fmt(o){return (o&&o.total?o.total+' '+(o.currency||''):'—')}
  root.addEventListener('input',function(e){
    var id=e.target.id;
    if(id==='dpc-qty'){state.qty=Math.max(1,parseInt(e.target.value,10)||1);refreshQuote()}
    if(id==='dpc-contact'){state.contact=e.target.value.trim()}
    if(id==='dpc-coupon'){state.coupon=e.target.value.trim();refreshQuote()}
    if(id==='dpc-region'){state.region=e.target.value.trim();refreshQuote()}
    if(id==='dpc-inv-title'){state.invTitle=e.target.value.trim()}
    if(id==='dpc-inv-tax'){state.invTax=e.target.value.trim()}
    if(id==='dpc-inv-email'){state.invEmail=e.target.value.trim()}
    if(id==='dpc-contract'){state.contractRef=e.target.value.trim()}
  });
  root.addEventListener('change',function(e){
    if(e.target.id==='dpc-variant'){state.variant=e.target.value||null;updatePrice();refreshQuote()}
  });
  var buy=root.querySelector('.dpc-buy');
  if(buy)buy.addEventListener('click',function(){
    if(state.busy)return;state.busy=true;buy.disabled=true;buy.textContent='下单中…';out.className='dpc-result';out.textContent='';
    var body={client_order_id:state.key,quantity:state.qty,contact:state.contact||null};
    if(CARD_TOKEN)body.card_token=CARD_TOKEN;
    if(state.variant)body.variant_id=state.variant;
    if(state.coupon)body.coupon_code=state.coupon;
    if(state.region)body.shipping_region=state.region;
    if(state.invTitle)body.invoice={title:state.invTitle,tax_no:state.invTax||undefined,email:state.invEmail||undefined};
    if(state.contractRef)body.contract_ref=state.contractRef;
    fetch(ORDER,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})
      .then(function(r){return r.json().then(function(d){return {ok:r.ok,d:d}})})
      .then(function(res){
        buy.disabled=false;buy.textContent='立即购买';
        if(!res.ok||!res.d.ok){setErr(res.d&&res.d.message?res.d.message:'下单失败，请稍后再试');return}
        var d=res.d;
        var html='<div class="dpc-ok-title">订单已创建</div>'+
          '<div class="dpc-ok-row"><span>订单号</span><b>'+escH(d.order.order_id)+'</b></div>'+
          (d.order.coupon?'<div class="dpc-ok-row"><span>优惠抵扣（'+escH(d.order.coupon.code)+'）</span><b>-'+escH(d.order.coupon.discount)+'</b></div>':'')+
          (d.order.shipping_fee&&d.order.shipping_fee!=='0.00'?'<div class="dpc-ok-row"><span>运费</span><b>'+escH(d.order.shipping_fee)+'</b></div>':'')+
          '<div class="dpc-ok-row"><span>应付金额</span><b>'+escH(fmt(d.order))+'</b></div>';
        var pay=d.checkout&&d.checkout.payload&&d.checkout.payload.kind_payload;
        if(pay&&pay.payment_link){
          var payLbl=d.checkout.kind==='alipay_aipay'?'去支付宝付款 →':(d.checkout.kind==='dry_run'?'模拟支付（dry_run）→':'去支付 →');
          html+='<a class="dpc-pay" href="'+escH(pay.payment_link)+'" target="_blank" rel="noopener">'+payLbl+'</a>';
        }else if(pay&&pay.code_url){
          html+='<div class="dpc-ok-note">请使用微信扫码或复制以下付款链接（weixin://）：</div>'+
            '<div class="dpc-codebox">'+escH(pay.code_url)+'</div>';
        }else if(pay&&pay.method==='bank_transfer'&&pay.payee){
          html+='<div class="dpc-ok-note"><b>对公转账信息：</b>'+escH(pay.payee.account_name)+' / '+escH(pay.payee.bank_name)+' / '+escH(pay.payee.account_no)+'（备注订单号 '+escH(d.order.order_id)+'）</div>';
        }else{
          html+='<div class="dpc-ok-note">'+escH((pay&&(pay.blocked||pay.next_step||pay.bridge))||'待商家配置支付通道或注入付款链接')+'</div>';
        }
        if(d.order_status&&d.order_status.token&&(d.order_status.html_url||d.order_status.url)){
          var pUrl=d.order_status.html_url?d.order_status.html_url+'?token='+encodeURIComponent(d.order_status.token):d.order_status.url+'.html?token='+encodeURIComponent(d.order_status.token);
          html+='<a class="dpc-card-link" style="display:block;margin-top:10px" href="'+escH(pUrl)+'">查看订单进度与下载 →</a>';
        }
        html+='<div class="dpc-ok-note">付款核验通过后，商家将按订单履约交付。</div>';
        out.innerHTML=html;
      })
      .catch(function(){buy.disabled=false;buy.textContent='立即购买';setErr('网络异常，下单失败')})
  });
})();`
}

/** 卡片通用样式（高级感极简：白卡片、细边框、价格突出）。 */
const CARD_CSS = `
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;background:#f4f6fa;color:#1a2233;padding:24px 14px}
.dpc-wrap{max-width:520px;margin:0 auto}
.dpc-card{background:#fff;border:1px solid #e6e9f0;border-radius:16px;padding:24px;box-shadow:0 6px 24px rgba(20,32,72,.06)}
.dpc-merchant{display:flex;align-items:center;gap:8px;margin-bottom:14px}
.dpc-merchant .dpc-dot{width:8px;height:8px;border-radius:50%;background:#3b62f6}
.dpc-merchant-name{font-size:13px;font-weight:600;color:#3b62f6;letter-spacing:.2px}
.dpc-name{font-size:20px;font-weight:700;line-height:1.4}
.dpc-desc{font-size:13px;color:#5b6472;line-height:1.7;margin-top:8px}
.dpc-price{display:flex;align-items:baseline;gap:6px;margin-top:16px}
.dpc-price .dpc-cur{font-size:14px;color:#3b62f6;font-weight:600}
.dpc-price .dpc-amt{font-size:30px;font-weight:700;color:#1a2233;letter-spacing:-.5px}
.dpc-meta{display:flex;flex-wrap:wrap;gap:6px;margin-top:14px}
.dpc-chip{font-size:11px;color:#5b6472;background:#f4f6fa;border-radius:20px;padding:3px 10px}
.dpc-terms{font-size:12px;color:#8a93a3;line-height:1.6;margin-top:14px;border-left:2px solid #e6e9f0;padding-left:10px}
.dpc-actions{margin-top:18px;display:flex;flex-direction:column;gap:10px}
.dpc-row{display:flex;align-items:center;gap:10px}
.dpc-row label{font-size:12px;color:#5b6472;min-width:52px}
.dpc-input{border:1px solid #d9dee8;border-radius:10px;padding:8px 10px;font-size:13px;width:100%;background:#fff;color:#1a2233}
.dpc-buy{background:#1a2233;color:#fff;border:none;border-radius:12px;padding:13px;font-size:15px;font-weight:600;cursor:pointer;transition:opacity .15s}
.dpc-buy:hover{opacity:.88}
.dpc-buy:disabled{opacity:.55;cursor:default}
.dpc-result{margin-top:14px;font-size:13px;background:#f4f6fa;border-radius:12px;padding:12px 14px;display:none}
.dpc-result:not(:empty){display:block}
.dpc-result-err{background:#fff1f0;color:#cf1322}
.dpc-ok-title{font-weight:700;font-size:14px;margin-bottom:8px}
.dpc-ok-row{display:flex;justify-content:space-between;gap:10px;padding:3px 0;color:#5b6472}
.dpc-ok-row b{color:#1a2233;word-break:break-all;text-align:right}
.dpc-ok-note{font-size:12px;color:#8a93a3;margin-top:4px;line-height:1.5}
.dpc-pay{display:block;margin-top:12px;background:#3b62f6;color:#fff;text-align:center;text-decoration:none;border-radius:12px;padding:12px;font-weight:600}
.dpc-foot{text-align:center;font-size:11px;color:#a4abb8;margin-top:14px}
.dpc-store{max-width:960px;margin:0 auto}
.dpc-store-head{margin-bottom:16px}
.dpc-store-name{font-size:22px;font-weight:700}
.dpc-store-intro{font-size:13px;color:#5b6472;line-height:1.7;margin-top:6px}
.dpc-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:14px}
.dpc-grid .dpc-card{display:flex;flex-direction:column;padding:18px}
.dpc-grid .dpc-price{margin-top:auto}
.dpc-card-link{margin-top:14px;text-align:center;background:#fff;border:1px solid #1a2233;color:#1a2233;text-decoration:none;border-radius:12px;padding:10px;font-size:13px;font-weight:600}
.dpc-cover{width:100%;aspect-ratio:16/10;object-fit:cover;border-radius:12px;margin-bottom:14px;background:#f4f6fa;display:block}
.dpc-codebox{margin-top:6px;padding:8px 10px;background:#fff;border:1px solid #d9dee8;border-radius:8px;font-family:ui-monospace,Menlo,monospace;font-size:11px;word-break:break-all}
.dpc-details{border-top:1px dashed #e6e9f0;padding-top:10px;margin-top:4px}
.dpc-details summary{font-size:12px;color:#5b6472;cursor:pointer;font-weight:500}
.dpc-tl{margin-top:10px;border-left:2px solid #e6e9f0;padding-left:12px;display:flex;flex-direction:column;gap:8px}
.dpc-tli{font-size:12.5px;color:#1a2233}
.dpc-tli span{color:#8a93a3;font-size:11px;display:block}
.dpc-badge{display:inline-flex;align-items:center;padding:3px 9px;border-radius:999px;font-size:11.5px;font-weight:600;background:#eef2ff;color:#3b62f6}
.dpc-badge-ok{background:#e8f7ee;color:#1a7f37}
.dpc-badge-warn{background:#fff7e6;color:#ad6800}
.dpc-badge-bad{background:#fff1f0;color:#cf1322}
`

/**
 * 单商品购物卡页（自包含 HTML）。购买走 orderEndpoint（同源 POST）。
 * @param {object} card buildProductCard 的输出
 * @param {{orderEndpoint: string}} opts
 */
export function renderProductCardPage(card, { orderEndpoint, orderToken, quoteEndpoint = 'quote' }) {
  const p = card.product
  const variants = p.variants?.length
    ? `<select id="dpc-variant" class="dpc-input">${p.variants
        .map((v) => `<option value="${esc(v.variant_id)}">${esc(v.name ?? v.variant_id)} · ${esc(v.price?.amount ?? '')} ${esc(v.price?.currency ?? '')}</option>`)
        .join('')}</select>`
    : ''
  const stockChip =
    p.stock_display === 'hidden'
      ? null
      : p.stock_display === 'coarse'
        ? (p.availability === 'in_stock' ? '有货' : p.availability === 'sold_out' ? '已售罄' : '有货')
        : p.stock != null
          ? (p.stock > 0 ? `库存 ${p.stock}` : '已售罄')
          : '有货'
  const chips = [
    p.type_label,
    p.fulfillment_label,
    stockChip,
    `计价 ${p.price.pricing_type === 'fixed' ? '一口价' : p.price.pricing_type}`,
  ]
    .filter(Boolean)
    .map((c) => `<span class="dpc-chip">${esc(c)}</span>`)
    .join('')
  const promoRows = [
    card.commerce?.has_coupons
      ? '<div class="dpc-row"><label>优惠码</label><input id="dpc-coupon" class="dpc-input" placeholder="选填，下单自动核销"></div>'
      : '',
    p.fulfillment === 'shipment' && card.commerce?.has_shipping
      ? `<div class="dpc-row"><label>收货地区</label><input id="dpc-region" class="dpc-input" placeholder="如：上海 / 新疆（用于算运费）"></div>`
      : '',
  ].filter(Boolean).join('')
  const b2bBlock =
    card.b2b?.invoice_enabled || card.b2b?.contract_required_above
      ? `<details class="dpc-details"><summary>企业开票 / 合同号（选填）</summary><div class="dpc-actions" style="margin-top:10px">
          ${card.b2b.invoice_enabled ? '<div class="dpc-row"><label>抬头</label><input id="dpc-inv-title" class="dpc-input" placeholder="公司全称"></div><div class="dpc-row"><label>税号</label><input id="dpc-inv-tax" class="dpc-input" placeholder="统一社会信用代码"></div><div class="dpc-row"><label>邮箱</label><input id="dpc-inv-email" class="dpc-input" placeholder="接收数电发票"></div>' : ''}
          ${card.b2b.contract_required_above ? `<div class="dpc-row"><label>合同号</label><input id="dpc-contract" class="dpc-input" placeholder="满 ${esc(card.b2b.contract_required_above)} 元必填"></div>` : ''}
        </div></details>`
      : ''
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(p.name ?? '商品')} · ${esc(card.merchant.name ?? '')}</title>
<style>${CARD_CSS}</style>
</head>
<body>
<div class="dpc-wrap">
  <div class="dpc-card" id="dpc-root">
    ${p.image_url ? `<img class="dpc-cover" src="${esc(p.image_url)}" alt="${esc(p.name ?? '')}" loading="lazy">` : ''}
    <div class="dpc-merchant"><span class="dpc-dot"></span><span class="dpc-merchant-name">${esc(card.merchant.name ?? '')}</span></div>
    <div class="dpc-name">${esc(p.name ?? '')}</div>
    <div class="dpc-desc">${esc(p.description ?? '')}</div>
    <div class="dpc-price"><span class="dpc-cur">${esc(p.price.currency ?? '')}</span><span class="dpc-amt">${esc(p.price.amount ?? '')}</span></div>
    <div class="dpc-meta">${chips}</div>
    ${p.terms ? `<div class="dpc-terms">${esc(p.terms)}</div>` : ''}
    <div class="dpc-actions">
      <div class="dpc-row"><label>数量</label><input id="dpc-qty" class="dpc-input" type="number" min="1" value="1" style="max-width:120px"></div>
      ${variants ? `<div class="dpc-row"><label>规格</label>${variants}</div>` : ''}
      <div class="dpc-row"><label>联系方式</label><input id="dpc-contact" class="dpc-input" placeholder="选填，用于交付与售后通知"></div>
      ${promoRows}
      ${b2bBlock}
      <div id="dpc-quote" class="dpc-result" style="margin-top:0"></div>
      <button class="dpc-buy" type="button">立即购买</button>
      <div class="dpc-result"></div>
    </div>
  </div>
  <div class="dpc-foot">由商家自持的智能体商店生成 · 数据归商家所有</div>
</div>
<script>${cardScript(orderEndpoint, orderToken, card, quoteEndpoint)}</script>
</body>
</html>`
}

/**
 * 人类买家可读的订单进度页（HTML）。
 * 展示状态、金额、支付状态、物流时间线、数字下载按钮、人工客服与自助「申请退款」表单。
 */
export function renderOrderStatusHtml({ order, payment, delivery, merchant, downloadUrl = null, refundEndpoint = null, orderToken = null }) {
  const statusMap = {
    draft: ['待确认', ''],
    created: ['待付款', 'dpc-badge-warn'],
    paid: ['已付款', 'dpc-badge-ok'],
    completed: ['已完成', 'dpc-badge-ok'],
    cancelled: ['已取消', 'dpc-badge-bad'],
    refunded: ['已退款', 'dpc-badge-warn'],
    expired: ['已超时', 'dpc-badge-bad'],
  }
  const [stLabel, stCls] = statusMap[order?.status] ?? [order?.status ?? '—', '']
  const canRefund = (order?.status === 'paid' || order?.status === 'completed') && (!delivery || ((delivery.redemptions ?? 0) === 0 && delivery.status !== 'confirmed'))
  const trackEvents = Array.isArray(delivery?.tracking_events) ? delivery.tracking_events : []
  const timelineHtml = trackEvents.length
    ? `<div class="dpc-tl">${trackEvents
        .map((ev) => `<div class="dpc-tli"><b>${esc(ev.status ?? '')}</b>${ev.location ? ' · ' + esc(ev.location) : ''}${ev.note ? ' · ' + esc(ev.note) : ''}<span>${esc(ev.at ?? '')}</span></div>`)
        .join('')}</div>`
    : ''
  const refundBlock =
    canRefund && refundEndpoint
      ? `<details class="dpc-details" style="margin-top:16px"><summary>申请退款（提交商家审批）</summary>
          <div class="dpc-actions" style="margin-top:10px">
            <input id="dor-reason" class="dpc-input" placeholder="退款原因（选填）">
            <button id="dor-btn" class="dpc-buy" type="button" style="background:#cf1322;padding:10px;font-size:13.5px">提交退款申请</button>
            <div id="dor-msg" class="dpc-result"></div>
          </div>
        </details>
        <script>(function(){
          var btn=document.getElementById('dor-btn');if(!btn)return;
          var EP=${jsonForScript(refundEndpoint)};var TK=${jsonForScript(orderToken)};
          var msg=document.getElementById('dor-msg');
          btn.addEventListener('click',function(){
            btn.disabled=true;btn.textContent='提交中…';
            var r=document.getElementById('dor-reason').value.trim();
            fetch(EP,{method:'POST',headers:{'content-type':'application/json','x-order-token':TK||''},body:JSON.stringify({token:TK,reason:r||'买家自助申请退款'})})
              .then(function(res){return res.json().then(function(d){return {ok:res.ok,d:d}})})
              .then(function(x){
                if(!x.ok||!x.d.ok){btn.disabled=false;btn.textContent='提交退款申请';msg.className='dpc-result dpc-result-err';msg.textContent=(x.d&&x.d.message)||'提交失败';return}
                msg.className='dpc-result';msg.textContent='已提交退款申请（单号 '+((x.d.refund&&x.d.refund.refund_id)||'')+'），等待商家审批处理。';
                btn.textContent='已提交';
              }).catch(function(){btn.disabled=false;btn.textContent='提交退款申请';msg.className='dpc-result dpc-result-err';msg.textContent='网络异常，请稍后重试'})
          });
        })();</script>`
      : ''

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>订单进度 · ${esc(order?.order_id ?? '')}</title><style>${CARD_CSS}</style></head>
<body><div class="dpc-wrap"><div class="dpc-card">
  <div class="dpc-merchant"><span class="dpc-dot"></span><span class="dpc-merchant-name">${esc(merchant?.merchant?.name ?? '智能体商店')}</span></div>
  <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:14px">
    <div class="dpc-name" style="font-size:18px">${esc(order?.item?.name ?? '订单')}</div>
    <span class="dpc-badge ${stCls}">${esc(stLabel)}</span>
  </div>
  <div class="dpc-ok-row"><span>订单号</span><b>${esc(order?.order_id ?? '—')}</b></div>
  <div class="dpc-ok-row"><span>数量</span><b>${esc(order?.quantity ?? 1)}</b></div>
  <div class="dpc-ok-row"><span>金额</span><b>${esc(order?.total ?? '—')} ${esc(order?.currency ?? '')}</b></div>
  <div class="dpc-ok-row"><span>支付状态</span><b>${esc(payment?.status ?? '未发起')}</b></div>
  ${delivery?.tracking_no ? `<div class="dpc-ok-row"><span>物流单号</span><b>${esc(delivery.carrier ?? '')} ${esc(delivery.tracking_no)}</b></div>` : ''}
  ${delivery?.tracking_url ? `<a class="dpc-card-link" style="display:block" href="${esc(delivery.tracking_url)}" target="_blank" rel="noopener">查询物流轨迹 →</a>` : ''}
  ${timelineHtml}
  ${downloadUrl ? `<a class="dpc-pay" href="${esc(downloadUrl)}" target="_blank" rel="noopener">下载数字商品 →</a>` : ''}
  ${delivery?.proof_of_delivery ? `<div class="dpc-ok-note" style="margin-top:10px">已签收：${esc(delivery.proof_of_delivery.received_at ?? '')}</div>` : ''}
  ${merchant?.merchant?.support?.human_channel ? `<div class="dpc-ok-note" style="margin-top:12px">人工客服：${esc(merchant.merchant.support.human_channel)}</div>` : ''}
  ${refundBlock}
</div><div class="dpc-foot">此链接含本单只读凭证，请勿公开分享</div></div></body></html>`
}

/**
 * 店铺页：商家信息 + 全部在售商品卡片墙。每张卡跳单品购物卡页。
 * @param {object} merchant 归一化 merchant
 * @param {Array<object>} cards buildProductCard 列表
 * @param {{closed?: boolean}} [opts] closed=true 表示引导模式（未开业）
 */
export function renderStorefrontHtml(merchant, cards, { closed = false, cartOrderEndpoint = null, cartQuoteEndpoint = null, cartToken = null, hasCoupons = false, hasShipping = false, cardLinkPrefix = 'cards/', cardLinkSuffix = '.html' } = {}) {
  if (closed) {
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>店铺未开业</title><style>${CARD_CSS}</style></head>
<body><div class="dpc-store"><div class="dpc-card" style="text-align:center;padding:40px 24px">
<div class="dpc-name">店铺筹备中</div>
<div class="dpc-desc" style="margin-top:10px">商家尚未配置 merchant.json。请先在「商家后台 → 引导」一键开店。</div>
</div></div></body></html>`
  }
  const m = merchant.merchant ?? {}
  const activeCards = cards.filter((c) => c.product.status !== 'inactive')
  const grid = activeCards
    .map(
      (c) => `<div class="dpc-card">
    ${c.product.image_url ? `<img class="dpc-cover" src="${esc(c.product.image_url)}" alt="${esc(c.product.name ?? '')}" loading="lazy">` : ''}
    <div class="dpc-merchant"><span class="dpc-dot"></span><span class="dpc-merchant-name">${esc(c.product.type_label ?? '')}</span></div>
    <div class="dpc-name" style="font-size:16px">${esc(c.product.name ?? '')}</div>
    <div class="dpc-desc" style="margin-top:6px">${esc(c.product.description ?? '')}</div>
    <div class="dpc-price"><span class="dpc-cur">${esc(c.product.price.currency ?? '')}</span><span class="dpc-amt" style="font-size:22px">${esc(c.product.price.amount ?? '')}</span></div>
    <div style="display:flex;gap:8px;margin-top:14px">
      <a class="dpc-card-link" style="margin-top:0;flex:1" href="${esc(cardLinkPrefix)}${esc(encodeURIComponent(c.product.item_id ?? ''))}${esc(cardLinkSuffix)}">${cartOrderEndpoint ? '查看并购买' : '查看并购买 →'}</a>
      ${cartOrderEndpoint ? `<button class="dpc-buy dpc-add-cart" type="button" style="flex:1;padding:10px;font-size:13px" data-id="${esc(c.product.item_id ?? '')}" data-name="${esc(c.product.name ?? '')}" data-price="${esc(c.product.price.amount ?? '0')}">加入购物车</button>` : ''}
    </div>
  </div>`
    )
    .join('')
  const cartHtml = cartOrderEndpoint
    ? `<div id="dpc-cart" class="dpc-card" style="position:sticky;bottom:14px;margin-top:16px;display:none">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
          <b id="dpc-cart-title">购物车（0 件）</b>
          <button id="dpc-cart-toggle" class="dpc-card-link" type="button" style="margin-top:0;padding:4px 10px;font-size:12px">展开结算</button>
        </div>
        <div id="dpc-cart-body" style="display:none;margin-top:12px">
          <div id="dpc-cart-items" style="display:flex;flex-direction:column;gap:6px;margin-bottom:10px"></div>
          <div class="dpc-actions" style="margin-top:0">
            <div class="dpc-row"><label>联系方式</label><input id="dpc-c-contact" class="dpc-input" placeholder="选填，用于交付与售后通知"></div>
            ${hasCoupons ? '<div class="dpc-row"><label>优惠码</label><input id="dpc-c-coupon" class="dpc-input" placeholder="选填"></div>' : ''}
            ${hasShipping ? '<div class="dpc-row"><label>收货地区</label><input id="dpc-c-region" class="dpc-input" placeholder="如：上海（用于计算运费）"></div>' : ''}
            <div id="dpc-c-quote" class="dpc-result" style="margin-top:0"></div>
            <button id="dpc-c-submit" class="dpc-buy" type="button">合并下单</button>
            <div id="dpc-c-out" class="dpc-result"></div>
          </div>
        </div>
      </div>
      <script>(function(){
        var EP=${jsonForScript(cartOrderEndpoint)};var QP=${jsonForScript(cartQuoteEndpoint)};var TK=${jsonForScript(cartToken)};
        var cart=[];var box=document.getElementById('dpc-cart');var title=document.getElementById('dpc-cart-title');
        var body=document.getElementById('dpc-cart-body');var list=document.getElementById('dpc-cart-items');
        var toggle=document.getElementById('dpc-cart-toggle');var out=document.getElementById('dpc-c-out');
        var qbox=document.getElementById('dpc-c-quote');var qTimer=null;
        function escH(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
        function refreshCartQuote(){
          if(!qbox||!QP||cart.length===0){if(qbox){qbox.style.display='none';qbox.textContent=''}return}
          clearTimeout(qTimer);
          qTimer=setTimeout(function(){
            var req={items:cart.map(function(x){return {item_id:x.item_id,quantity:x.quantity}})};
            var cp=document.getElementById('dpc-c-coupon');if(cp&&cp.value.trim())req.coupon_code=cp.value.trim();
            var rg=document.getElementById('dpc-c-region');if(rg&&rg.value.trim())req.shipping_region=rg.value.trim();
            fetch(QP,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(req)})
              .then(function(r){return r.json().then(function(d){return {ok:r.ok,d:d}})})
              .then(function(res){
                qbox.style.display='block';
                if(!res.ok||!res.d.ok){qbox.className='dpc-result dpc-result-err';qbox.textContent=(res.d&&res.d.message)||'试算失败';return}
                var q=res.d.quote;qbox.className='dpc-result';
                qbox.innerHTML='<div class="dpc-ok-row"><span>小计</span><b>'+escH(q.subtotal)+' '+escH(q.currency)+'</b></div>'+
                  (q.discount&&q.discount!=='0.00'?'<div class="dpc-ok-row"><span>优惠</span><b>-'+escH(q.discount)+'</b></div>':'')+
                  (q.shipping_fee&&q.shipping_fee!=='0.00'?'<div class="dpc-ok-row"><span>运费</span><b>'+escH(q.shipping_fee)+'</b></div>':'')+
                  '<div class="dpc-ok-row"><span>预计应付</span><b>'+escH(q.total)+' '+escH(q.currency)+'</b></div>';
              }).catch(function(){});
          },250);
        }
        function render(){
          var n=cart.reduce(function(s,x){return s+x.quantity},0);
          var sum=cart.reduce(function(s,x){return s+Number(x.price)*x.quantity},0);
          box.style.display=n>0?'block':'none';
          title.textContent='购物车（'+n+' 件 · 小计 '+sum.toFixed(2)+'）';
          list.innerHTML=cart.map(function(x,i){
            return '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:12.5px">'+
              '<span>'+escH(x.name)+' × '+x.quantity+'</span>'+
              '<span style="display:flex;gap:4px">'+
              '<button type="button" data-op="-" data-i="'+i+'" style="padding:2px 8px;border:1px solid #d9dee8;border-radius:6px;background:#fff;cursor:pointer">-</button>'+
              '<button type="button" data-op="+" data-i="'+i+'" style="padding:2px 8px;border:1px solid #d9dee8;border-radius:6px;background:#fff;cursor:pointer">+</button>'+
              '</span></div>';
          }).join('');
          refreshCartQuote();
        }
        document.addEventListener('input',function(e){if(e.target&&(e.target.id==='dpc-c-coupon'||e.target.id==='dpc-c-region'))refreshCartQuote()});
        document.addEventListener('click',function(e){
          var b=e.target.closest('.dpc-add-cart');
          if(b){
            var id=b.getAttribute('data-id');var found=cart.find(function(x){return x.item_id===id});
            if(found)found.quantity+=1;else cart.push({item_id:id,name:b.getAttribute('data-name'),price:b.getAttribute('data-price'),quantity:1});
            render();return;
          }
          var op=e.target.getAttribute&&e.target.getAttribute('data-op');
          if(op){
            var idx=Number(e.target.getAttribute('data-i'));
            if(op==='+')cart[idx].quantity+=1;else{cart[idx].quantity-=1;if(cart[idx].quantity<=0)cart.splice(idx,1)}
            render();
          }
        });
        toggle.addEventListener('click',function(){var show=body.style.display==='none';body.style.display=show?'block':'none';toggle.textContent=show?'收起':'展开结算'});
        document.getElementById('dpc-c-submit').addEventListener('click',function(){
          if(cart.length===0)return;
          var btn=this;btn.disabled=true;btn.textContent='下单中…';out.className='dpc-result';out.textContent='';
          var req={client_order_id:'cart_'+Date.now().toString(36)+'_'+Math.random().toString(36).slice(2,7),card_token:TK,items:cart.map(function(x){return {item_id:x.item_id,quantity:x.quantity}})};
          var ct=document.getElementById('dpc-c-contact');if(ct&&ct.value.trim())req.contact=ct.value.trim();
          var cp=document.getElementById('dpc-c-coupon');if(cp&&cp.value.trim())req.coupon_code=cp.value.trim();
          var rg=document.getElementById('dpc-c-region');if(rg&&rg.value.trim())req.shipping_region=rg.value.trim();
          fetch(EP,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(req)})
            .then(function(r){return r.json().then(function(d){return {ok:r.ok,d:d}})})
            .then(function(res){
              btn.disabled=false;btn.textContent='合并下单';
              if(!res.ok||!res.d.ok){out.className='dpc-result dpc-result-err';out.textContent=(res.d&&res.d.message)||'下单失败';return}
              var d=res.d;var pay=d.checkout&&d.checkout.payload&&d.checkout.payload.kind_payload;
              var h='<div class="dpc-ok-title">合并订单已创建 · '+escH(d.order.total)+' '+escH(d.order.currency)+'</div>'+
                '<div class="dpc-ok-row"><span>订单号</span><b>'+escH(d.order.order_id)+'</b></div>';
              if(pay&&pay.payment_link)h+='<a class="dpc-pay" href="'+escH(pay.payment_link)+'" target="_blank" rel="noopener">去付款 →</a>';
              else if(pay&&pay.code_url)h+='<div class="dpc-codebox">'+escH(pay.code_url)+'</div>';
              if(d.order_status&&d.order_status.token&&(d.order_status.html_url||d.order_status.url)){var sUrl=d.order_status.html_url?d.order_status.html_url+'?token='+encodeURIComponent(d.order_status.token):d.order_status.url+'.html?token='+encodeURIComponent(d.order_status.token);h+='<a class="dpc-card-link" style="display:block;margin-top:8px" href="'+escH(sUrl)+'">查看订单进度 →</a>';}
              out.innerHTML=h;cart=[];
            }).catch(function(){btn.disabled=false;btn.textContent='合并下单';out.className='dpc-result dpc-result-err';out.textContent='网络异常'});
        });
      })();</script>`
    : ''
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(m.name ?? '店铺')} · 智能体商店</title>
<style>${CARD_CSS}</style>
</head>
<body>
<div class="dpc-store">
  <div class="dpc-store-head">
    <div class="dpc-merchant"><span class="dpc-dot"></span><span class="dpc-merchant-name">${esc(m.name ?? '')}</span></div>
    <div class="dpc-store-name">${esc(m.name ?? '店铺')}</div>
    ${m.intro ? `<div class="dpc-store-intro">${esc(m.intro)}</div>` : ''}
  </div>
  <div class="dpc-grid">${grid}</div>
  ${cartHtml}
  <div class="dpc-foot">由商家自持的智能体商店生成 · 数据归商家所有</div>
</div>
</body>
</html>`
}

