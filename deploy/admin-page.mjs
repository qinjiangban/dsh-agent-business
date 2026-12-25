/**
 * 独立部署（standalone-server.mjs）的 Web 商家后台管理页（GET /admin）。
 * 零外部依赖、无 CDN；口令（DSH_ADMIN_TOKEN）仅存 sessionStorage。
 * 能力与 DSH 右侧栏面板对齐：
 *   - 引导态：表单快速开店（POST /setup/create）；
 *   - 概览：KPI 与待办；
 *   - 商品：主图缩略图、上新/编辑、本地图片上传（POST /catalog/upload-image）；
 *   - 订单：订单（发货/查单同步/关单/对公入账/数字交付/取消/收货/导出 CSV）、议价（还价/锁定）、交付进度（更新物流）；
 *   - 售后：退款（原路退款/仅账本记账/查退款结果/导出 CSV）、争议（证据包验签/调解/仲裁）、工单（关闭）；
 *   - 流水：审计流水与导出 CSV；
 *   - 配置：支付宝 AI 付（含沙箱开关/return_url/一键体检）、可选微信支付 v3、营销与运费模板、风控通知与协议端点。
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
.wrap{max-width:1080px;margin:0 auto;padding:18px 16px 56px}
.top{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:14px;flex-wrap:wrap}
.brand{display:flex;align-items:center;gap:10px}
.logo{width:34px;height:34px;border-radius:10px;background:var(--accent);color:#fff;display:flex;align-items:center;justify-content:center;font-weight:700}
.title{font-size:16px;font-weight:650}
.sub{font-size:12px;color:var(--muted)}
.tabs,.seg{display:flex;gap:4px;flex-wrap:wrap;margin-bottom:12px;background:var(--card);padding:4px;border:1px solid var(--line);border-radius:10px}
.seg{display:inline-flex}
.tab,.sb{border:none;background:transparent;color:var(--muted);padding:6px 13px;border-radius:7px;font-size:12.5px;font-weight:500;cursor:pointer}
.tab.on,.sb.on{background:var(--accent);color:#fff}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;margin-bottom:12px}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px;margin-bottom:12px}
.kpi-l{font-size:12px;color:var(--muted)}.kpi-v{font-size:23px;font-weight:700;margin-top:4px;font-variant-numeric:tabular-nums}
.row{display:flex;justify-content:space-between;align-items:flex-start;gap:10px;padding:10px 0;border-bottom:1px solid var(--line);flex-wrap:wrap}
.row:last-child{border-bottom:none}
.btn{height:30px;padding:0 11px;border:1px solid var(--line);background:var(--card);color:var(--text);border-radius:8px;cursor:pointer;font-size:12px;display:inline-flex;align-items:center;gap:4px;text-decoration:none}
.btn-p{background:var(--accent);border-color:var(--accent);color:#fff}
.btn-d{color:var(--bad);border-color:color-mix(in srgb,var(--bad) 40%,transparent)}
.inp,.sel{height:32px;padding:0 9px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--text);font-size:12.5px;width:100%}
.fg{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:8px;margin:8px 0}
.fl{font-size:11.5px;color:var(--muted);margin-bottom:3px}
.mono{font-family:ui-monospace,Menlo,monospace;font-size:11.5px;color:var(--muted);word-break:break-all}
.login{max-width:420px;margin:72px auto}
.err{color:var(--bad);font-size:12.5px}
.ok{color:var(--ok);font-size:12.5px}
.badge{display:inline-flex;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;background:color-mix(in srgb,var(--accent) 12%,transparent);color:var(--accent)}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:10px}
.thumb{width:100%;height:110px;object-fit:cover;border-radius:8px;margin-bottom:8px;border:1px solid var(--line)}
.acts{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.toast{position:fixed;left:50%;bottom:20px;transform:translateX(-50%);background:#1b1b1f;color:#fff;padding:8px 16px;border-radius:999px;font-size:12.5px;box-shadow:0 6px 20px rgba(0,0,0,.25);z-index:99}
details summary{cursor:pointer;font-weight:600;font-size:13px;padding:4px 0}
.note{font-size:12px;color:var(--muted);margin-top:6px;line-height:1.6}
</style>
</head>
<body>
<div class="wrap" id="app"></div>
<script>
(function(){
  var API='/dsh-agent-business-api';
  var SHOP='/shop';
  var app=document.getElementById('app');
  var token='';try{token=sessionStorage.getItem('dsh_admin_token')||''}catch(e){}
  var view='overview',oSub='orders',aSub='refunds',sSub='payment',err='',lastTest=null,editingItem=null,toastTimer=null;
  function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
  function fullUrl(u,base){if(!u)return '';if(/^https?:\/\//i.test(u))return u;if(base)return String(base).replace(/\/+$/,'')+u;return (location.origin&&/^https?:/i.test(location.origin)?location.origin:'')+u}
  function copyTxt(t,msg){if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(t).then(function(){toast(msg||'已复制')}).catch(function(){toast('复制失败')})}else{toast('当前浏览器不支持自动复制')}}
  function toast(msg){var el=document.getElementById('adm-toast');if(el)el.remove();el=document.createElement('div');el.id='adm-toast';el.className='toast';el.textContent=msg;document.body.appendChild(el);clearTimeout(toastTimer);toastTimer=setTimeout(function(){el.remove()},3200)}
  function api(path,opt){
    opt=opt||{};
    var h={'content-type':'application/json'};
    if(token)h.authorization='Bearer '+token;
    return fetch(API+path,{method:opt.method||'GET',headers:h,body:opt.body!==undefined?JSON.stringify(opt.body):undefined})
      .then(function(r){return r.json().then(function(d){if(!r.ok){var e=new Error((d&&d.message)||('HTTP '+r.status));e.status=r.status;throw e}return d})});
  }
  function dlCsv(path,filename){
    var h={};if(token)h.authorization='Bearer '+token;
    fetch(API+path,{headers:h}).then(function(r){if(!r.ok)throw new Error('HTTP '+r.status);return r.blob()}).then(function(b){
      var u=URL.createObjectURL(b);var a=document.createElement('a');a.href=u;a.download=filename;document.body.appendChild(a);a.click();a.remove();URL.revokeObjectURL(u);toast('已导出 '+filename);
    }).catch(function(e){toast('导出失败：'+e.message)});
  }
  function renderLogin(msg){
    app.innerHTML='<div class="card login"><div class="title" style="margin-bottom:6px">登录商家后台</div>'+
      '<div class="sub" style="margin-bottom:14px">经反代或公网访问须输入 DSH_ADMIN_TOKEN；本机直连可留空。</div>'+
      '<input id="tk" class="inp" type="password" placeholder="DSH_ADMIN_TOKEN" value="'+esc(token)+'">'+
      '<div style="display:flex;gap:8px;margin-top:12px;justify-content:flex-end"><button id="go" class="btn btn-p" type="button">进入后台</button></div>'+
      (msg?'<div class="err" style="margin-top:8px">'+esc(msg)+'</div>':'')+'</div>';
    document.getElementById('go').onclick=function(){token=document.getElementById('tk').value.trim();try{sessionStorage.setItem('dsh_admin_token',token)}catch(e){}load()};
  }
  function renderShell(ov,content){
    var tabs=[['overview','概览'],['catalog','商品'],['orders','订单'],['aftersales','售后'],['audit','流水'],['settings','配置']];
    var nav=tabs.map(function(t){return '<button class="tab'+(view===t[0]?' on':'')+'" data-v="'+t[0]+'" type="button">'+t[1]+'</button>'}).join('');
    var name=(ov.identity&&ov.identity.name)||'我的店';
    app.innerHTML='<div class="top"><div class="brand"><div class="logo">'+esc(name.slice(0,1))+'</div>'+
      '<div><div class="title">'+esc(name)+'</div><div class="sub">'+(ov.mode==='live'?'营业中':'引导模式')+'</div></div></div>'+
      '<div class="acts"><a class="btn" href="'+SHOP+'" target="_blank" rel="noopener">看店铺</a>'+
      '<button id="rf" class="btn" type="button">重读档案</button><button id="lo" class="btn" type="button">退出</button></div></div>'+
      '<div class="tabs">'+nav+'</div>'+(err?'<div class="card err">'+esc(err)+'</div>':'')+content;
    app.querySelectorAll('[data-v]').forEach(function(b){b.onclick=function(){view=b.getAttribute('data-v');err='';load()}});
    document.getElementById('rf').onclick=function(){api('/refresh',{method:'POST'}).then(function(){toast('已重新读取档案');load()}).catch(function(e){err=e.message;load()})};
    document.getElementById('lo').onclick=function(){token='';try{sessionStorage.removeItem('dsh_admin_token')}catch(e){}renderLogin('')};
  }
  function uploadFile(file,cb){
    if(!file)return;if(file.size>700*1024){toast('图片不能超过 700KB');return}
    var fr=new FileReader();
    fr.onload=function(){
      api('/catalog/upload-image',{method:'POST',body:{filename:file.name,content_type:file.type||'image/png',data_base64:String(fr.result||'')}})
        .then(function(r){toast('图片已上传');cb(r.url)}).catch(function(e){toast('上传失败：'+e.message)});
    };
    fr.readAsDataURL(file);
  }
  function load(){
    api('/overview').then(function(ov){
      if(ov.mode!=='live'){
        renderShell(ov,'<div class="card"><div class="title">快速开店</div><div class="sub" style="margin:6px 0 10px">填写店名和第一个商品，提交后立即进入营业模式。</div>'+
          '<div class="fg"><div><div class="fl">店名 *</div><input id="bs-shop" class="inp" placeholder="山野咖啡馆"></div>'+
          '<div><div class="fl">简介</div><input id="bs-desc" class="inp" placeholder="一句话介绍"></div>'+
          '<div><div class="fl">商品名 *</div><input id="bs-name" class="inp" placeholder="耶加雪菲 200g"></div>'+
          '<div><div class="fl">价格 *</div><input id="bs-price" class="inp" placeholder="98.00"></div>'+
          '<div><div class="fl">库存（留空不限量）</div><input id="bs-stock" class="inp" placeholder="20"></div>'+
          '<div><div class="fl">类型</div><select id="bs-kind" class="sel"><option value="physical">实物</option><option value="digital">数字</option><option value="service">服务</option><option value="subscription">订阅</option></select></div></div>'+
          '<button id="bs-go" class="btn btn-p" type="button">立即开店</button></div>');
        document.getElementById('bs-go').onclick=function(){
          var sn=document.getElementById('bs-shop').value.trim(),nm=document.getElementById('bs-name').value.trim(),pr=document.getElementById('bs-price').value.trim(),st=document.getElementById('bs-stock').value.trim();
          if(!sn||!nm||!pr){err='店名、商品名和价格必填';load();return}
          var item={name:nm,price:pr,kind:document.getElementById('bs-kind').value};if(st!=='')item.stock=Number(st);
          api('/setup/create',{method:'POST',body:{shop_name:sn,description:document.getElementById('bs-desc').value.trim()||undefined,items:[item]}})
            .then(function(){err='';toast('开店成功');load()}).catch(function(e){err=e.message;load()});
        };
        return;
      }
      if(view==='overview'){
        var d=ov.daily||[];var td=d.length?d[d.length-1]:{revenue:'0.00',orders:0};var s=ov.stats||{};
        var todo=(s.to_ship||0)+(s.bank_transfer_pending||0)+(s.quotes_open||0)+(s.refunds_pending||0)+(s.disputes_open||0)+(s.tickets_open||0);
        renderShell(ov,'<div class="kpis"><div class="card"><div class="kpi-l">今日营收</div><div class="kpi-v">¥'+esc(td.revenue)+'</div></div>'+
          '<div class="card"><div class="kpi-l">今日订单</div><div class="kpi-v">'+esc(td.orders)+'</div></div>'+
          '<div class="card"><div class="kpi-l">待处理</div><div class="kpi-v">'+todo+'</div></div>'+
          '<div class="card"><div class="kpi-l">待处理议价</div><div class="kpi-v">'+(s.quotes_open||0)+'</div></div></div>'+
          '<div class="card"><div class="row"><span>待发货</span><b>'+(s.to_ship||0)+'</b></div>'+
          '<div class="row"><span>对公转账待核账</span><b>'+(s.bank_transfer_pending||0)+'</b></div>'+
          '<div class="row"><span>退款待批 / 争议待处理 / 工单待回</span><b>'+(s.refunds_pending||0)+' / '+(s.disputes_open||0)+' / '+(s.tickets_open||0)+'</b></div></div>');
      }else if(view==='catalog'){
        api('/catalog').then(function(r){
          var form='<div class="card"><div class="title" style="margin-bottom:6px">上新商品</div><div class="fg">'+
            '<div><div class="fl">商品名 *</div><input id="c-name" class="inp"></div>'+
            '<div><div class="fl">价格 *</div><input id="c-price" class="inp" placeholder="29.00"></div>'+
            '<div><div class="fl">库存（留空不限量）</div><input id="c-stock" class="inp"></div>'+
            '<div><div class="fl">类型</div><select id="c-kind" class="sel"><option value="physical">实物</option><option value="digital">数字</option><option value="service">服务</option><option value="subscription">订阅</option></select></div>'+
            '<div style="grid-column:1/-1"><div class="fl">主图 URL 或上传本地图（≤700KB）</div><div class="acts"><input id="c-img" class="inp" style="flex:1"><label class="btn">上传图片<input id="c-file" type="file" accept="image/png,image/jpeg,image/webp,image/gif" style="display:none"></label></div></div></div>'+
            '<button id="c-add" class="btn btn-p" type="button">上架</button></div>';
          var cards=(r.items||[]).map(function(i){
            var ed=editingItem===i.item_id?'<div style="margin-top:8px;border-top:1px dashed var(--line);padding-top:8px"><div class="fg">'+
              '<input class="inp" data-ef="name" data-id="'+esc(i.item_id)+'" value="'+esc(i.name)+'">'+
              '<input class="inp" data-ef="price" data-id="'+esc(i.item_id)+'" value="'+esc(i.price&&i.price.amount||'')+'">'+
              '<input class="inp" data-ef="stock" data-id="'+esc(i.item_id)+'" value="'+esc(i.stock==null?'':i.stock)+'" placeholder="留空不限量">'+
              '<select class="sel" data-ef="status" data-id="'+esc(i.item_id)+'"><option value="active"'+(i.status==='active'?' selected':'')+'>在售</option><option value="inactive"'+(i.status!=='active'?' selected':'')+'>下架</option></select></div>'+
              '<button class="btn btn-p" type="button" data-save="'+esc(i.item_id)+'">保存修改</button></div>':'';
            return '<div class="card">'+(i.image_url?'<img class="thumb" src="'+esc(i.image_url)+'">':'')+
              '<div style="display:flex;justify-content:space-between;gap:8px"><b>'+esc(i.name)+'</b><b>¥'+esc(i.price&&i.price.amount)+'</b></div>'+
              '<div class="sub" style="margin:4px 0">'+esc(i.item_id)+' · '+(i.stock==null?'不限量':'可售 '+i.available+'/'+i.stock)+' · '+esc(i.status)+'</div>'+
              '<div class="acts"><a class="btn" href="'+SHOP+'/'+encodeURIComponent(i.item_id)+'" target="_blank" rel="noopener">商品页</a>'+
              '<button class="btn" type="button" data-cpl="'+esc(i.item_id)+'">复制链接</button>'+
              '<button class="btn" type="button" data-ed="'+esc(i.item_id)+'">'+(editingItem===i.item_id?'收起':'编辑')+'</button></div>'+ed+'</div>';
          }).join('');
          renderShell(ov,form+'<div class="grid">'+(cards||'<div class="card sub">暂无商品</div>')+'</div>');
          document.getElementById('c-file').onchange=function(e){uploadFile(e.target.files[0],function(u){document.getElementById('c-img').value=u})};
          document.getElementById('c-add').onclick=function(){
            var b={name:document.getElementById('c-name').value.trim(),price:document.getElementById('c-price').value.trim(),kind:document.getElementById('c-kind').value};
            var st=document.getElementById('c-stock').value.trim(),im=document.getElementById('c-img').value.trim();
            if(st!=='')b.stock=Number(st);if(im)b.image_url=im;
            api('/catalog/items',{method:'POST',body:b}).then(function(){toast('商品已上架');load()}).catch(function(e){err=e.message;load()});
          };
          app.querySelectorAll('[data-cpl]').forEach(function(b){b.onclick=function(){var id=b.getAttribute('data-cpl');copyTxt(fullUrl(SHOP+'/'+encodeURIComponent(id),ov.identity&&ov.identity.service_endpoint),'已复制商品链接')}});
          app.querySelectorAll('[data-ed]').forEach(function(b){b.onclick=function(){var id=b.getAttribute('data-ed');editingItem=editingItem===id?null:id;load()}});
          app.querySelectorAll('[data-save]').forEach(function(b){b.onclick=function(){
            var id=b.getAttribute('data-save');var patch={};
            app.querySelectorAll('[data-id="'+id+'"]').forEach(function(inp){var f=inp.getAttribute('data-ef');patch[f]=f==='stock'?(inp.value.trim()===''?null:Number(inp.value)):inp.value});
            api('/catalog/items/'+encodeURIComponent(id),{method:'PATCH',body:patch}).then(function(){editingItem=null;toast('已更新');load()}).catch(function(e){err=e.message;load()});
          }});
        });
      }else if(view==='orders'){
        var seg='<div class="acts" style="justify-content:space-between;margin-bottom:10px"><div class="seg" style="margin:0">'+
          [['orders','订单'],['quotes','议价'],['deliveries','交付进度']].map(function(x){return '<button class="sb'+(oSub===x[0]?' on':'')+'" data-os="'+x[0]+'" type="button">'+x[1]+'</button>'}).join('')+
          '</div><button id="exp-ord" class="btn" type="button">导出订单 CSV</button></div>';
        var path=oSub==='quotes'?'/quotes':oSub==='deliveries'?'/deliveries':'/orders';
        api(path).then(function(r){
          var body='';
          if(oSub==='quotes'){
            body=(r.items||[]).map(function(q){
              var open=q.status==='inquiry'||q.status==='countered';
              return '<div class="row"><div><b>'+esc(q.item_id)+' × '+q.quantity+'</b> <span class="badge">'+esc(q.status)+'</span><div class="mono">'+esc(q.quote_id)+'</div></div>'+
                (open?'<div class="acts"><button class="btn" data-qcnt="'+esc(q.quote_id)+'" type="button">卖方还价</button><button class="btn btn-p" data-qbind="'+esc(q.quote_id)+'" type="button">锁定条款</button></div>':'')+'</div>';
            }).join('');
          }else if(oSub==='deliveries'){
            body=(r.items||[]).map(function(d){
              return '<div class="row"><div><b>'+esc(d.mode)+'</b> <span class="badge">'+esc(d.status)+'</span><div class="mono">'+esc(d.order_id)+' · '+esc(d.carrier||'')+' '+esc(d.tracking_no||'')+'</div></div>'+
                (d.mode==='shipment'&&d.tracking_no?'<button class="btn" data-trk="'+esc(d.order_id)+'" data-tn="'+esc(d.tracking_no)+'" data-cr="'+esc(d.carrier||'')+'" type="button">更新物流</button>':'')+'</div>';
            }).join('');
          }else{
            body=(r.items||[]).map(function(o){
              var btns='';
              if(o.status==='created'&&o.checkout&&o.checkout.kind==='bank_transfer')btns+='<button class="btn btn-p" data-bank="'+esc(o.order_id)+'" data-amt="'+esc(o.total)+'" type="button">登记入账</button>';
              if(o.status==='created'&&o.checkout&&(o.checkout.kind==='alipay_aipay'||o.checkout.kind==='wechat_aipay'))btns+='<button class="btn" data-sync="'+esc(o.order_id)+'" type="button">查单同步</button>';
              if((o.status==='created'||o.status==='draft')&&o.checkout&&o.checkout.kind==='alipay_aipay')btns+='<button class="btn btn-d" data-close="'+esc(o.order_id)+'" type="button">关单</button>';
              if(o.status==='paid'&&(!o.item_fulfillment||o.item_fulfillment==='shipment')&&(!o.delivery||o.delivery.status==='pending'))btns+='<button class="btn btn-p" data-ship="'+esc(o.order_id)+'" type="button">发货</button>';
              if(o.status==='paid'&&o.item_fulfillment==='download'&&(!o.delivery||o.delivery.status==='pending'))btns+='<button class="btn btn-p" data-dlv="'+esc(o.order_id)+'" type="button">签发下载</button>';
              if(o.status==='paid'&&o.delivery&&o.delivery.status==='issued')btns+='<button class="btn" data-cfm="'+esc(o.order_id)+'" type="button">确认收货</button>';
              if(o.status==='created'||o.status==='draft')btns+='<button class="btn btn-d" data-can="'+esc(o.order_id)+'" type="button">取消</button>';
              return '<div class="row"><div><b>'+esc(o.item_name||o.item_id)+' × '+o.quantity+'</b> <span class="badge">'+esc(o.status)+'</span> '+
                (o.coupon?'<span class="badge">券 '+esc(o.coupon.code)+'</span>':'')+
                '<div class="mono">'+esc(o.order_id)+' · ¥'+esc(o.total)+'</div></div><div class="acts">'+btns+'</div></div>';
            }).join('');
          }
          renderShell(ov,seg+'<div class="card">'+(body||'<div class="sub">暂无记录</div>')+'</div>');
          app.querySelectorAll('[data-os]').forEach(function(b){b.onclick=function(){oSub=b.getAttribute('data-os');load()}});
          document.getElementById('exp-ord').onclick=function(){dlCsv('/export/orders.csv','orders.csv')};
          var act=function(sel,fn){app.querySelectorAll(sel).forEach(function(b){b.onclick=function(){fn(b)}})};
          act('[data-sync]',function(b){api('/orders/'+encodeURIComponent(b.getAttribute('data-sync'))+'/sync-payment',{method:'POST',body:{}}).then(function(x){toast(x.synced?'已同步':'状态：'+(x.trade_state||'未付'));load()}).catch(function(e){err=e.message;load()})});
          act('[data-close]',function(b){if(!confirm('关闭支付宝未付款交易并取消订单？'))return;api('/orders/'+encodeURIComponent(b.getAttribute('data-close'))+'/close-payment',{method:'POST',body:{cancel_order:true}}).then(function(){toast('已关单');load()}).catch(function(e){err=e.message;load()})});
          act('[data-ship]',function(b){var tn=prompt('快递单号：');if(!tn)return;var cr=prompt('快递公司：','顺丰')||'顺丰';api('/orders/'+encodeURIComponent(b.getAttribute('data-ship'))+'/ship',{method:'POST',body:{tracking_no:tn,carrier:cr}}).then(function(){toast('已发货');load()}).catch(function(e){err=e.message;load()})});
          act('[data-dlv]',function(b){api('/orders/'+encodeURIComponent(b.getAttribute('data-dlv'))+'/deliver-digital',{method:'POST'}).then(function(){toast('已签发下载链接');load()}).catch(function(e){err=e.message;load()})});
          act('[data-bank]',function(b){var ref=prompt('银行流水号：');if(!ref)return;api('/orders/'+encodeURIComponent(b.getAttribute('data-bank'))+'/confirm-bank-transfer',{method:'POST',body:{bank_ref:ref,amount:b.getAttribute('data-amt')}}).then(function(){toast('已入账');load()}).catch(function(e){err=e.message;load()})});
          act('[data-cfm]',function(b){api('/orders/'+encodeURIComponent(b.getAttribute('data-cfm'))+'/confirm',{method:'POST'}).then(function(){toast('已确认收货');load()}).catch(function(e){err=e.message;load()})});
          act('[data-can]',function(b){if(!confirm('取消订单并释放库存？'))return;api('/orders/'+encodeURIComponent(b.getAttribute('data-can'))+'/cancel',{method:'POST',body:{}}).then(function(){toast('已取消');load()}).catch(function(e){err=e.message;load()})});
          act('[data-qcnt]',function(b){var pr=prompt('卖方还价单价：');if(!pr)return;api('/quotes/'+encodeURIComponent(b.getAttribute('data-qcnt'))+'/counter',{method:'POST',body:{side:'seller',price:pr}}).then(function(){toast('已还价');load()}).catch(function(e){err=e.message;load()})});
          act('[data-qbind]',function(b){api('/quotes/'+encodeURIComponent(b.getAttribute('data-qbind'))+'/bind',{method:'POST',body:{expires_in_seconds:900}}).then(function(){toast('条款已锁定');load()}).catch(function(e){err=e.message;load()})});
          act('[data-trk]',function(b){var st=prompt('状态（picked_up/in_transit/out_for_delivery/delivered/exception）：','in_transit');if(!st)return;var loc=prompt('位置（可选）：')||'';api('/orders/'+encodeURIComponent(b.getAttribute('data-trk'))+'/ship',{method:'POST',body:{tracking_no:b.getAttribute('data-tn'),carrier:b.getAttribute('data-cr')||undefined,status:st,location:loc||undefined}}).then(function(){toast('物流已更新');load()}).catch(function(e){err=e.message;load()})});
        });
      }else if(view==='aftersales'){
        var aseg='<div class="acts" style="justify-content:space-between;margin-bottom:10px"><div class="seg" style="margin:0">'+
          [['refunds','退款'],['disputes','争议'],['tickets','工单']].map(function(x){return '<button class="sb'+(aSub===x[0]?' on':'')+'" data-as="'+x[0]+'" type="button">'+x[1]+'</button>'}).join('')+
          '</div>'+(aSub==='refunds'?'<button id="exp-rf" class="btn" type="button">导出退款 CSV</button>':'')+'</div>';
        api('/'+aSub).then(function(r){
          var body='';
          if(aSub==='refunds'){
            body=(r.items||[]).map(function(x){
              var btns='';
              if(x.status==='requested'&&x.channel_refund&&x.channel_refund.status==='pending_query')btns+='<button class="btn" data-rsyn="'+esc(x.refund_id)+'" type="button">查退款结果</button>';
              if(x.status==='requested'&&x.can_channel_refund)btns+='<button class="btn btn-d" data-rcha="'+esc(x.refund_id)+'" type="button">原路退款</button>';
              if(x.status==='requested')btns+='<button class="btn" data-rled="'+esc(x.refund_id)+'" type="button">仅账本记账</button>';
              return '<div class="row"><div><b>订单 '+esc(x.order_id)+'</b> <span class="badge">'+esc(x.status)+'</span> '+
                (x.channel_refund&&x.channel_refund.status?'<span class="badge">'+esc(x.channel_refund.status)+'</span>':'')+
                '<div class="mono">¥'+esc(x.amount)+' · '+esc(x.reason||'')+'</div></div><div class="acts">'+btns+'</div></div>';
            }).join('');
          }else if(aSub==='disputes'){
            body=(r.items||[]).map(function(d){
              var btns='';
              if(d.bundle_id)btns+='<button class="btn" data-evb="'+esc(d.bundle_id)+'" type="button">验签证据包</button>';
              if(d.status==='raised')btns+='<button class="btn" data-dmed="'+esc(d.dispute_id)+'" type="button">调解</button><button class="btn btn-d" data-darb="'+esc(d.dispute_id)+'" type="button">仲裁</button>';
              return '<div class="row"><div><b>订单 '+esc(d.order_id)+'</b> <span class="badge">'+esc(d.status)+'</span><div class="mono">'+esc(d.reason||'')+'</div></div><div class="acts">'+btns+'</div></div>';
            }).join('');
          }else{
            body=(r.items||[]).map(function(t){
              return '<div class="row"><div><b>'+esc(t.subject)+'</b> <span class="badge">'+esc(t.status)+'</span><div class="mono">'+esc(t.body||'')+'</div></div>'+
                (t.status==='open'?'<button class="btn" data-tcls="'+esc(t.ticket_id)+'" type="button">关闭工单</button>':'')+'</div>';
            }).join('');
          }
          renderShell(ov,aseg+'<div class="card">'+(body||'<div class="sub">暂无记录</div>')+'</div>');
          app.querySelectorAll('[data-as]').forEach(function(b){b.onclick=function(){aSub=b.getAttribute('data-as');load()}});
          var er=document.getElementById('exp-rf');if(er)er.onclick=function(){dlCsv('/export/refunds.csv','refunds.csv')};
          var act=function(sel,fn){app.querySelectorAll(sel).forEach(function(b){b.onclick=function(){fn(b)}})};
          act('[data-rcha]',function(b){if(!confirm('发起渠道原路退款？'))return;api('/refunds/'+encodeURIComponent(b.getAttribute('data-rcha'))+'/issue',{method:'POST',body:{execute_channel:true}}).then(function(x){toast(x.pending_query?'已受理，请稍后查退款结果':'退款已出账');load()}).catch(function(e){err=e.message;load()})});
          act('[data-rled]',function(b){if(!confirm('确认仅在账本标记退款出账？'))return;api('/refunds/'+encodeURIComponent(b.getAttribute('data-rled'))+'/issue',{method:'POST',body:{ledger_only:true}}).then(function(){toast('已记账');load()}).catch(function(e){err=e.message;load()})});
          act('[data-rsyn]',function(b){api('/refunds/'+encodeURIComponent(b.getAttribute('data-rsyn'))+'/sync-refund',{method:'POST',body:{}}).then(function(x){toast(x.settled?'已确认退款到账':'处理中');load()}).catch(function(e){err=e.message;load()})});
          act('[data-evb]',function(b){api('/evidence/'+encodeURIComponent(b.getAttribute('data-evb'))).then(function(x){alert(x.verify&&x.verify.ok?'HMAC 验签通过（hash='+x.bundle.bundle_hash+'）':'验签失败')}).catch(function(e){toast(e.message)})});
          act('[data-dmed]',function(b){var rs=prompt('调解结论：');if(rs===null)return;api('/disputes/'+encodeURIComponent(b.getAttribute('data-dmed'))+'/mediate',{method:'POST',body:{resolution:rs}}).then(function(){toast('已调解');load()}).catch(function(e){err=e.message;load()})});
          act('[data-darb]',function(b){var rl=prompt('裁决（seller 或 buyer）：','seller');if(rl!=='seller'&&rl!=='buyer')return;api('/disputes/'+encodeURIComponent(b.getAttribute('data-darb'))+'/arbitrate',{method:'POST',body:{ruling:rl}}).then(function(){toast('已裁决');load()}).catch(function(e){err=e.message;load()})});
          act('[data-tcls]',function(b){var rs=prompt('处理说明（可选）：')||'';api('/tickets/'+encodeURIComponent(b.getAttribute('data-tcls'))+'/close',{method:'POST',body:{resolution:rs}}).then(function(){toast('工单已关闭');load()}).catch(function(e){err=e.message;load()})});
        });
      }else if(view==='audit'){
        api('/audit').then(function(r){
          var rows=(r.items||[]).slice(0,80).map(function(a){return '<div class="row"><div><b>'+esc(a.action)+'</b><div class="mono">'+esc(a.order_id||'—')+'</div></div><span class="sub">'+esc((a.ts||'').slice(0,19).replace('T',' '))+'</span></div>'}).join('');
          renderShell(ov,'<div class="acts" style="justify-content:flex-end;margin-bottom:10px"><button id="exp-au" class="btn" type="button">导出流水 CSV</button></div><div class="card">'+(rows||'<div class="sub">暂无流水</div>')+'</div>');
          document.getElementById('exp-au').onclick=function(){dlCsv('/export/audit.csv','audit.csv')};
        });
      }else{
        Promise.all([api('/setup'),api('/settings')]).then(function(rs){
          var st=rs[0],cfg=rs[1],a=st.alipay||{},w=st.wechat||{},eps=st.endpoints||{};
          var seg='<div class="seg">'+[['payment','收款'],['commerce','营销与运费'],['protocol','协议端点']].map(function(x){return '<button class="sb'+(sSub===x[0]?' on':'')+'" data-ss="'+x[0]+'" type="button">'+x[1]+'</button>'}).join('')+'</div>';
          var body='';
          if(sSub==='payment'){
            var tHtml=lastTest?'<div class="card" style="background:var(--bg);margin-top:10px">'+(lastTest.checks||[]).map(function(c){return '<div class="'+(c.ok?'ok':'err')+'">'+(c.ok?'✓ ':'✗ ')+esc(c.label)+'：'+esc(c.detail)+'</div>'}).join('')+(lastTest.sample_payment_link&&lastTest.sandbox?'<a class="btn btn-p" style="margin-top:8px" href="'+esc(lastTest.sample_payment_link)+'" target="_blank" rel="noopener">打开 0.01 元沙箱测试链接</a>':'')+'</div>':'';
            body='<div class="card"><div class="title" style="margin-bottom:6px">支付宝 AI 付（alipay_aipay）</div><div class="fg">'+
              '<div><div class="fl">app_id</div><input id="al-app" class="inp" value="'+esc(a.app_id||'')+'"></div>'+
              '<div><div class="fl">private_key_ref（env://）</div><input id="al-pk" class="inp" value="'+esc(a.private_key_ref||'')+'"></div>'+
              '<div><div class="fl">alipay_public_key_ref（env://）</div><input id="al-pub" class="inp" value="'+esc(a.alipay_public_key_ref||'')+'"></div>'+
              '<div><div class="fl">notify_url</div><input id="al-nu" class="inp" value="'+esc(a.notify_url||st.notify_url_suggestion||'')+'"></div>'+
              '<div><div class="fl">return_url</div><input id="al-ru" class="inp" value="'+esc(a.return_url||st.return_url_suggestion||'')+'"></div>'+
              '<div><div class="fl">bridge_url（选填）</div><input id="al-bu" class="inp" value="'+esc(a.bridge_url||'')+'"></div></div>'+
              '<label class="sub" style="display:flex;gap:6px;align-items:center;margin:8px 0"><input id="al-sb" type="checkbox"'+(a.sandbox?' checked':'')+'>使用开放平台沙箱网关（仅 Vibe Pay 联调，沙箱≠上线）</label>'+
              '<div class="acts"><button id="al-save" class="btn btn-p" type="button">保存支付宝配置</button><button id="al-test" class="btn" type="button">一键体检</button></div>'+tHtml+'</div>'+
              '<details class="card"><summary>可选：微信支付（API v3 Native）</summary><div class="fg" style="margin-top:8px">'+
              '<div><div class="fl">mchid</div><input id="wx-m" class="inp" value="'+esc(w.mchid||'')+'"></div>'+
              '<div><div class="fl">appid</div><input id="wx-a" class="inp" value="'+esc(w.appid||'')+'"></div>'+
              '<div><div class="fl">serial_no</div><input id="wx-s" class="inp" value="'+esc(w.serial_no||'')+'"></div>'+
              '<div><div class="fl">private_key_ref</div><input id="wx-p" class="inp" value="'+esc(w.private_key_ref||'')+'"></div>'+
              '<div><div class="fl">apiv3_key_ref</div><input id="wx-v" class="inp" value="'+esc(w.apiv3_key_ref||'')+'"></div>'+
              '<div><div class="fl">platform_cert_ref</div><input id="wx-c" class="inp" value="'+esc(w.platform_cert_ref||'')+'"></div></div>'+
              '<button id="wx-save" class="btn btn-p" type="button">保存微信支付</button></details>';
          }else if(sSub==='commerce'){
            var sh=cfg.shipping||{};var cs=(cfg.promotions&&cfg.promotions.coupons)||[];
            body='<div class="card"><div class="title" style="margin-bottom:6px">优惠券（JSON）</div>'+
              '<textarea id="cm-cp" class="inp" style="height:110px;padding:8px;font-family:ui-monospace,monospace">'+esc(JSON.stringify(cs,null,2))+'</textarea>'+
              '<div class="title" style="margin:12px 0 6px">运费模板</div><div class="fg">'+
              '<div><div class="fl">默认运费</div><input id="cm-df" class="inp" value="'+esc(sh.default_fee||'0.00')+'"></div>'+
              '<div><div class="fl">满多少包邮</div><input id="cm-fs" class="inp" value="'+esc(sh.free_shipping_above||'')+'"></div></div>'+
              '<button id="cm-save" class="btn btn-p" type="button">保存营销与运费</button></div>';
          }else{
            var renderEpRows=function(rows){
              return rows.filter(function(x){return Boolean(x[1])}).map(function(x){
                var u=fullUrl(x[1],st.public_base_url);
                var val=x[2]?'<a class="mono" href="'+esc(u)+'" target="_blank" rel="noopener" style="color:inherit;text-decoration:none">'+esc(u)+'</a>':'<span class="mono">'+esc(u)+'</span>';
                return '<div class="row"><span style="flex:none;min-width:112px">'+esc(x[0])+'</span><div class="acts" style="flex:1;justify-content:flex-end;min-width:0">'+val+'<button class="btn" type="button" data-copy="'+esc(u)+'">复制</button></div></div>';
              }).join('');
            };
            body='<div class="card"><div class="title" style="margin-bottom:8px">店铺分享链接（发给客户）</div>'+
              renderEpRows([
                ['店铺主页',eps.storefront,true],
                ['支付宝付款回跳页',eps.alipay_return,true]
              ])+'</div>'+
              '<div class="card"><div class="title" style="margin-bottom:8px">对外协议端点（给外部 AI / Agent 与支付网关）</div>'+
              renderEpRows([
                ['商品卡目录',eps.catalog_json,true],
                ['A2A Agent Card',eps.agent_card,true],
                ['UTP Profile',eps.utp_profile,true],
                ['GB/Z 185 描述',eps.agent_description,true],
                ['AIP/ACPs ACS',eps.acs,true],
                ['ACT 2.1 信任声明',eps.act_profile,true],
                ['A2A JSON-RPC',eps.a2a,false],
                ['MCP 端点',eps.mcp,false],
                ['UTP REST 投影',eps.utp_rest,false],
                ['支付回调',eps.webhook,false]
              ])+'</div>';
          }
          renderShell(ov,seg+body);
          app.querySelectorAll('[data-ss]').forEach(function(b){b.onclick=function(){sSub=b.getAttribute('data-ss');load()}});
          app.querySelectorAll('[data-copy]').forEach(function(b){b.onclick=function(){copyTxt(b.getAttribute('data-copy'),'已复制链接')}});
          var as=document.getElementById('al-save');if(as)as.onclick=function(){
            api('/setup/rail',{method:'POST',body:{rail_id:'alipay',kind:'alipay_aipay',app_id:document.getElementById('al-app').value,private_key_ref:document.getElementById('al-pk').value,alipay_public_key_ref:document.getElementById('al-pub').value,notify_url:document.getElementById('al-nu').value,return_url:document.getElementById('al-ru').value,bridge_url:document.getElementById('al-bu').value,sandbox:document.getElementById('al-sb').checked}})
              .then(function(){toast('已保存支付宝配置');load()}).catch(function(e){err=e.message;load()});
          };
          var at=document.getElementById('al-test');if(at)at.onclick=function(){api('/setup/alipay-test',{method:'POST'}).then(function(x){lastTest=x;toast(x.ok?'体检通过':'存在待处理项');load()}).catch(function(e){err=e.message;load()})};
          var ws=document.getElementById('wx-save');if(ws)ws.onclick=function(){
            api('/setup/rail',{method:'POST',body:{rail_id:'wechat',kind:'wechat_aipay',mchid:document.getElementById('wx-m').value,appid:document.getElementById('wx-a').value,serial_no:document.getElementById('wx-s').value,private_key_ref:document.getElementById('wx-p').value,apiv3_key_ref:document.getElementById('wx-v').value,platform_cert_ref:document.getElementById('wx-c').value,notify_url:st.notify_url_suggestion||''}})
              .then(function(){toast('已保存微信支付');load()}).catch(function(e){err=e.message;load()});
          };
          var csb=document.getElementById('cm-save');if(csb)csb.onclick=function(){
            var parsed;try{parsed=JSON.parse(document.getElementById('cm-cp').value||'[]')}catch(e){err='优惠券 JSON 格式有误';load();return}
            var ship={default_fee:document.getElementById('cm-df').value.trim()||'0.00',regions:(cfg.shipping&&cfg.shipping.regions)||[]};
            var fs=document.getElementById('cm-fs').value.trim();if(fs)ship.free_shipping_above=fs;
            api('/settings',{method:'POST',body:{promotions:{coupons:parsed},shipping:ship}}).then(function(){toast('已保存营销与运费');load()}).catch(function(e){err=e.message;load()});
          };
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
