/**
 * 独立部署（standalone-server.mjs）的 Web 商家后台管理页（GET /admin）。
 * 零外部依赖、无 CDN；支持输入 DSH_ADMIN_TOKEN（保存在 sessionStorage，可退出），
 * 直接调用同源 /dsh-agent-business-api/*。
 */
export function renderStandaloneAdminHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>DSH 商家后台</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
:root{--bg:#f5f6f8;--card:#fff;--text:#1b1b1f;--muted:#6b7280;--line:#e4e6eb;--accent:#c25708;--ok:#16a34a;--warn:#d97706;--bad:#dc2626}
@media(prefers-color-scheme:dark){:root{--bg:#111214;--card:#1a1c20;--text:#f3f4f6;--muted:#9ca3af;--line:#2b2e35}}
body{font:13.5px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;background:var(--bg);color:var(--text)}
.wrap{max-width:1040px;margin:0 auto;padding:18px 16px 48px}
.top{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:14px}
.brand{display:flex;align-items:center;gap:10px}
.logo{width:34px;height:34px;border-radius:10px;background:var(--accent);color:#fff;display:flex;align-items:center;justify-content:center;font-weight:700}
.title{font-size:16px;font-weight:650}
.sub{font-size:12px;color:var(--muted)}
.tabs{display:flex;gap:4px;flex-wrap:wrap;margin-bottom:14px;background:var(--card);padding:4px;border:1px solid var(--line);border-radius:10px}
.tab{border:none;background:transparent;color:var(--muted);padding:7px 14px;border-radius:7px;font-size:13px;font-weight:500;cursor:pointer}
.tab.on{background:var(--accent);color:#fff}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;margin-bottom:12px}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px;margin-bottom:12px}
.kpi-l{font-size:12px;color:var(--muted)}.kpi-v{font-size:24px;font-weight:700;margin-top:4px;font-variant-numeric:tabular-nums}
.row{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px 0;border-bottom:1px solid var(--line)}
.row:last-child{border-bottom:none}
.btn{height:32px;padding:0 12px;border:1px solid var(--line);background:var(--card);color:var(--text);border-radius:8px;cursor:pointer;font-size:12.5px}
.btn-p{background:var(--accent);border-color:var(--accent);color:#fff}
.btn-d{color:var(--bad);border-color:color-mix(in srgb,var(--bad) 35%,transparent)}
.inp{height:34px;padding:0 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--text);font-size:13px;width:100%}
.mono{font-family:ui-monospace,Menlo,monospace;font-size:11.5px;color:var(--muted)}
.login{max-width:420px;margin:72px auto}
.err{color:var(--bad);font-size:12.5px;margin-top:8px}
.badge{display:inline-flex;padding:2px 8px;border-radius:999px;font-size:11.5px;font-weight:500;background:color-mix(in srgb,var(--accent) 12%,transparent);color:var(--accent)}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:10px}
</style>
</head>
<body>
<div class="wrap" id="app"></div>
<script>
(function(){
  var API='/dsh-agent-business-api';
  var app=document.getElementById('app');
  var token='';try{token=sessionStorage.getItem('dsh_admin_token')||''}catch(e){}
  var view='overview';var err='';
  function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
  function api(path,opt){
    opt=opt||{};
    var h={'content-type':'application/json'};
    if(token)h.authorization='Bearer '+token;
    return fetch(API+path,{method:opt.method||'GET',headers:h,body:opt.body?JSON.stringify(opt.body):undefined})
      .then(function(r){return r.json().then(function(d){if(!r.ok){var e=new Error((d&&d.message)||('HTTP '+r.status));e.status=r.status;throw e}return d})});
  }
  function renderLogin(msg){
    app.innerHTML='<div class="card login"><div class="title" style="margin-bottom:6px">登录商家后台</div>'+
      '<div class="sub" style="margin-bottom:14px">经反代或公网访问须输入 DSH_ADMIN_TOKEN；本机直连可留空。</div>'+
      '<input id="tk" class="inp" type="password" placeholder="DSH_ADMIN_TOKEN" value="'+esc(token)+'">'+
      '<div style="display:flex;gap:8px;margin-top:12px;justify-content:flex-end">'+
      '<button id="go" class="btn btn-p" type="button">进入后台</button></div>'+
      (msg?'<div class="err">'+esc(msg)+'</div>':'')+'</div>';
    document.getElementById('go').onclick=function(){
      token=document.getElementById('tk').value.trim();
      try{sessionStorage.setItem('dsh_admin_token',token)}catch(e){}
      load();
    };
  }
  function renderShell(ov,content){
    var tabs=[['overview','概览'],['catalog','商品'],['orders','订单'],['aftersales','售后'],['audit','流水'],['settings','配置']];
    var nav=tabs.map(function(t){return '<button class="tab'+(view===t[0]?' on':'')+'" data-v="'+t[0]+'" type="button">'+t[1]+'</button>'}).join('');
    var name=(ov.identity&&ov.identity.name)||'我的店';
    app.innerHTML='<div class="top"><div class="brand"><div class="logo">'+esc(name.slice(0,1))+'</div>'+
      '<div><div class="title">'+esc(name)+'</div><div class="sub">'+(ov.mode==='live'?'营业中':'引导模式')+'</div></div></div>'+
      '<div style="display:flex;gap:6px"><a class="btn" style="display:inline-flex;align-items:center;text-decoration:none" href="'+API+'/storefront" target="_blank" rel="noopener">看店铺</a>'+
      '<button id="rf" class="btn" type="button">重读档案</button><button id="lo" class="btn" type="button">退出</button></div></div>'+
      '<div class="tabs">'+nav+'</div>'+(err?'<div class="card err">'+esc(err)+'</div>':'')+content;
    app.querySelectorAll('[data-v]').forEach(function(b){b.onclick=function(){view=b.getAttribute('data-v');err='';load()}});
    document.getElementById('rf').onclick=function(){api('/refresh',{method:'POST'}).then(load).catch(function(e){err=e.message;load()})};
    document.getElementById('lo').onclick=function(){token='';try{sessionStorage.removeItem('dsh_admin_token')}catch(e){}renderLogin('')};
  }
  function load(){
    api('/overview').then(function(ov){
      if(ov.mode!=='live'){
        renderShell(ov,'<div class="card"><div class="title">尚未建档</div><div class="sub" style="margin-top:6px">请放入 merchant.json 或调用 POST /dsh-agent-business-api/setup/create 快速开店。</div></div>');
        return;
      }
      if(view==='overview'){
        var d=ov.daily||[];var td=d.length?d[d.length-1]:{revenue:'0.00',orders:0};
        var s=ov.stats||{};
        var todo=(s.to_ship||0)+(s.bank_transfer_pending||0)+(s.refunds_pending||0)+(s.disputes_open||0)+(s.tickets_open||0);
        renderShell(ov,'<div class="kpis"><div class="card"><div class="kpi-l">今日营收</div><div class="kpi-v">¥'+esc(td.revenue)+'</div></div>'+
          '<div class="card"><div class="kpi-l">今日订单</div><div class="kpi-v">'+esc(td.orders)+'</div></div>'+
          '<div class="card"><div class="kpi-l">待处理</div><div class="kpi-v">'+todo+'</div></div>'+
          '<div class="card"><div class="kpi-l">待处理议价</div><div class="kpi-v">'+(s.quotes_open||0)+'</div></div></div>'+
          '<div class="card"><div class="row"><span>待发货</span><b>'+(s.to_ship||0)+'</b></div>'+
          '<div class="row"><span>对公转账待核账</span><b>'+(s.bank_transfer_pending||0)+'</b></div>'+
          '<div class="row"><span>退款待批 / 争议待处理 / 工单待回</span><b>'+(s.refunds_pending||0)+' / '+(s.disputes_open||0)+' / '+(s.tickets_open||0)+'</b></div></div>');
      }else if(view==='catalog'){
        api('/catalog').then(function(r){
          var html=(r.items||[]).map(function(i){return '<div class="card"><div style="display:flex;justify-content:space-between;gap:8px"><b>'+esc(i.name)+'</b><b>¥'+esc(i.price&&i.price.amount)+'</b></div>'+
            '<div class="sub" style="margin-top:4px">'+esc(i.item_id)+' · '+(i.stock==null?'不限量':'可售 '+i.available+'/'+i.stock)+'</div>'+
            '<a class="btn" style="margin-top:10px;display:inline-flex;align-items:center;text-decoration:none" href="'+API+'/cards/'+encodeURIComponent(i.item_id)+'.html" target="_blank" rel="noopener">看卡页</a></div>'}).join('');
          renderShell(ov,'<div class="grid">'+(html||'<div class="card sub">暂无商品</div>')+'</div>');
        });
      }else if(view==='orders'){
        api('/orders').then(function(r){
          var rows=(r.items||[]).map(function(o){return '<div class="row"><div><b>'+esc(o.item_name||o.item_id)+' × '+o.quantity+'</b> <span class="badge">'+esc(o.status)+'</span><div class="mono">'+esc(o.order_id)+'</div></div><b>¥'+esc(o.total)+'</b></div>'}).join('');
          renderShell(ov,'<div class="card">'+(rows||'<div class="sub">暂无订单</div>')+'</div>');
        });
      }else if(view==='aftersales'){
        Promise.all([api('/refunds'),api('/disputes'),api('/tickets')]).then(function(rs){
          renderShell(ov,'<div class="card"><div class="title" style="margin-bottom:6px">退款 / 争议 / 工单</div>'+
            '<div class="row"><span>退款申请</span><b>'+(rs[0].items||[]).length+'</b></div>'+
            '<div class="row"><span>争议记录</span><b>'+(rs[1].items||[]).length+'</b></div>'+
            '<div class="row"><span>工单记录</span><b>'+(rs[2].items||[]).length+'</b></div></div>');
        });
      }else if(view==='audit'){
        api('/audit').then(function(r){
          var rows=(r.items||[]).slice(0,40).map(function(a){return '<div class="row"><div><b>'+esc(a.action)+'</b><div class="mono">'+esc(a.order_id||'—')+'</div></div><span class="sub">'+esc((a.ts||'').slice(0,19).replace('T',' '))+'</span></div>'}).join('');
          renderShell(ov,'<div class="card">'+(rows||'<div class="sub">暂无流水</div>')+'</div>');
        });
      }else{
        api('/setup').then(function(st){
          var eps=st.endpoints||{};
          var rows=Object.keys(eps).map(function(k){return '<div class="row"><span>'+esc(k)+'</span><span class="mono">'+esc(eps[k])+'</span></div>'}).join('');
          renderShell(ov,'<div class="card"><div class="title" style="margin-bottom:8px">对外端点</div>'+rows+'</div>');
        });
      }
    }).catch(function(e){
      if(e.status===401||e.status===403)renderLogin(e.message);
      else{app.innerHTML='<div class="card login err">'+esc(e.message)+'</div>'}
    });
  }
  load();
})();
</script>
</body>
</html>`
}
