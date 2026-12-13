let data=null;
function table(host,heads,rows,empty){host.replaceChildren();if(!rows.length){host.append(el('div','empty',empty));return}
  const t=el('table'),hr=el('tr');heads.forEach(h=>hr.append(el('th','',h)));const th=el('thead');th.append(hr);t.append(th);const b=el('tbody');
  rows.forEach(r=>{const tr=el('tr');r.forEach(c=>{const td=el('td');c instanceof Node?td.append(c):td.textContent=c;tr.append(td)});b.append(tr)});t.append(b);host.append(t)}
function render(){
  const d=data,c=$('cur');c.replaceChildren();const al=$('alerts');al.replaceChildren();
  const pend=d.payments.filter(p=>p.status==='PENDING'||p.status==='MISMATCH');
  pend.forEach(p=>{const a=el('div','alert warn');a.append(el('b','','Unpaid order: '+p.planName+' ('+money(p.payable)+'). '));const l=el('a','','Continue to payment');l.href='/checkout/'+p.id;l.style.textDecoration='underline';a.append(l);al.append(a)});
  const top=el('div','row');top.style.justifyContent='space-between';
  if(d.current){
    const s=d.current;top.append(el('div','big',s.planName),badge('ACTIVE'));c.append(top);
    const total=new Date(s.expiresAt)-new Date(s.startsAt),used=Date.now()-new Date(s.startsAt),pct=Math.min(100,Math.max(0,used/total*100));
    const dl=el('dl');[['Started',when(s.startsAt)],['Expires',when(s.expiresAt)],['Time remaining',remaining(s.expiresAt)],['Plan length',s.durationDays+' days'],['Source',({TRIAL:'Free trial',PURCHASE:'Purchased',ADMIN:'Assigned by admin'})[s.source]||s.source]].forEach(([k,v])=>{const w=el('div');w.append(el('dt','',k),el('dd','',v));if(k==='Time remaining')w.querySelector('dd').id='rem';dl.append(w)});
    const bar=el('div','bar');bar.append(el('i'));bar.firstChild.style.width=pct+'%';c.append(dl,bar);
    c.append(el('p','note','Buying another plan queues it: it starts the moment this one ends and gets its full duration.'));
  }else{
    const st=d.status==='NONE'?'NONE':d.status;
    top.append(el('div','big',d.status==='NONE'?'No subscription yet':d.queued.length?'Waiting for your queued plan':'No active plan'),badge(st==='NONE'?'NONE':st));c.append(top);
    if(!d.enforcement)c.append(el('p','note','Subscription checks are currently switched off by the administrator.'));
    else c.append(el('p','note','Your webstore cannot create new customer payment links until you have an active plan. Existing payments stay available.'));
  }
  const act=el('div','row');act.style.marginTop='16px';
  if(d.trial.eligible){const b=el('button','btn','Start 14-day free trial');b.onclick=async()=>{b.disabled=true;try{await api('/api/subscription/trial','POST',{});toast('Trial started');await load()}catch(e){toast(e.message);b.disabled=false}};act.append(b)}
  else if(d.trial.used)act.append(el('span','note','Free trial already used on this account.'));
  const l=el('a','btn'+(d.trial.eligible?' ghost':''),d.current?'Renew or buy another plan':'View plans');l.href='/#plans';act.append(l);c.append(act);
  const q=$('queue');$('queueBox').hidden=!d.queued.length;q.replaceChildren();
  d.queued.forEach((s,i)=>{const r=el('div','row');r.style.cssText='justify-content:space-between;padding:10px 0;border-bottom:1px solid var(--line)';const n=el('div');n.append(el('b','',(i+1)+'. '+s.planName),el('div','note',s.durationDays+' days · queued '+day(s.queuedAt)+' · starts after '+(i?'the plan above':'your current plan')));r.append(n,badge('QUEUED'));q.append(r)});
  table($('pays'),['Date','Plan','Amount','Transaction ID','Payment','Plan applied',''],d.payments.map(p=>[when(p.createdAt),p.planName,money(p.payable),p.transactionId,badge(p.status),p.status==='PAID'?badge(p.assignment):'—',(()=>{if(p.status==='PENDING'||p.status==='MISMATCH'||p.status==='EXPIRED'){const a=el('a','','Open');a.href='/checkout/'+p.id;a.style.textDecoration='underline';return a}return ''})()]),'No payments yet.');
  table($('hist'),['Plan','Source','Status','Started','Ends','Price'],d.history.map(s=>[s.planName,({TRIAL:'Trial',PURCHASE:'Purchase',ADMIN:'Admin'})[s.source]||s.source,badge(s.status),when(s.startsAt),s.status==='ACTIVE'?when(s.expiresAt):when(s.endedAt),s.price?money(s.price):'—']),'No subscriptions yet.');
}
async function load(){try{data=await api('/api/subscription');render()}catch(e){if(e.message!=='login')$('cur').textContent='Could not load your subscription. Please refresh.'}}
load();setInterval(()=>{if(data&&data.current){const r=$('rem');if(r)r.textContent=remaining(data.current.expiresAt);if(new Date(data.current.expiresAt)<=Date.now())load()}},30000);
