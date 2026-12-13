const pid=document.body.dataset.pid;let timer=null,view=null,overview=null;
function stop(){clearInterval(timer);timer=null}
function render(){
  const v=view,b=$('body');b.replaceChildren();const done=v.status==='PAID'&&v.assignment==='ASSIGNED';
  const n=$('notice');n.replaceChildren();
  if(!done&&overview&&overview.current&&v.status!=='FAILED'){const a=el('div','alert');a.append('You already have an active plan until ',el('b','',day(overview.current.expiresAt)),'. This plan will be queued and starts automatically when the current one ends.');n.append(a)}
  const head=el('div','row');head.style.justifyContent='space-between';head.append(el('div','big',v.planName),badge(v.status));b.append(head);
  b.append(el('p','note',v.durationDays+' days · plan price '+money(v.amount)));
  if(done||v.status==='PAID'){
    const a=el('div','alert '+(done?'ok':'warn'));a.style.marginTop='16px';a.append(v.message);
    if(v.subscription)a.append(' '+(v.subscription.status==='QUEUED'?'It is queued and will start when your current plan ends.':'It is active until '+day(v.subscription.expiresAt)+'.'));
    b.append(a);const r=el('div','row');r.style.marginTop='16px';const l=el('a','btn','Go to my subscription');l.href='/account';r.append(l);b.append(r);
    b.append(el('p','note','Transaction ID: '+v.transactionId));if(done)stop();return}
  const g=el('div','grid2');g.style.marginTop='18px';
  const left=el('div');left.append(el('div','note','Amount to pay'),el('div','pay',money(v.payable)),el('p','note','Pay exactly this amount so the gateway can match your payment.'));
  left.append(el('div','note','Transaction ID'));const tx=el('code','tx',v.transactionId);tx.style.margin='6px 0 12px';left.append(tx);
  const row=el('div','row');
  const open=el('a','btn','Open payment link');open.href=v.paymentLink;open.target='_blank';open.rel='noopener noreferrer';
  const cp=el('button','btn ghost','Copy transaction ID');cp.type='button';cp.onclick=async()=>{try{await navigator.clipboard.writeText(v.transactionId);toast('Transaction ID copied')}catch{toast('Copy failed')}};
  const ck=el('button','btn ghost','Check payment status');ck.type='button';ck.id='ck';ck.onclick=()=>check(true);
  row.append(open,cp,ck);left.append(row);
  const right=el('div');right.style.textAlign='center';
  if(v.qrLink){const im=el('img','qr');im.alt='Payment QR code';im.src=v.qrLink;im.referrerPolicy='no-referrer';im.onerror=()=>{const a=el('a','btn ghost','Open QR code');a.href=v.qrLink;a.target='_blank';a.rel='noopener noreferrer';im.replaceWith(a)};right.append(im,el('p','note','Scan with any UPI app'))}
  g.append(left,right);b.append(g);
  const m=el('div','alert '+(v.status==='FAILED'||v.status==='MISMATCH'?'bad':v.status==='EXPIRED'?'warn':''));m.style.marginTop='18px';m.id='msg';m.textContent=v.message;b.append(m);
}
async function load(){try{view=await api('/api/subscription/payments/'+pid);try{overview=await api('/api/subscription')}catch{}render();if(view.status==='PENDING'||(view.status==='PAID'&&view.assignment!=='ASSIGNED')){if(!timer)timer=setInterval(()=>check(false),10000)}else stop()}
  catch(e){if(e.message==='login')return;$('body').textContent=e.data&&e.data.error==='payment_not_found'?'This order was not found on your account.':'Could not load this order. Please refresh.'}}
async function check(manual){
  const ck=$('ck');if(ck)ck.disabled=true;
  try{const r=await api('/api/subscription/payments/'+pid+'/check','POST',{});view=r;try{overview=await api('/api/subscription')}catch{}render();
    if(r.gatewayAvailable===false)$('msg')&&($('msg').textContent='The payment gateway could not be reached. Your order is unchanged - try again in a moment.');
    else if(manual&&r.status==='PENDING')toast('Not paid yet');
    if(r.status==='PAID'&&r.assignment==='ASSIGNED'||r.status==='FAILED')stop();
  }catch(e){if(e.message!=='login'&&manual)toast(e.message)}finally{const c=$('ck');if(c)c.disabled=false}}
load();
