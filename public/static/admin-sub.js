/* Admin: subscription management + database tools. Uses helpers ($, el, api, toast) defined by admin.html. */
(function(){
const money=n=>'₹'+Number(n||0).toFixed(2).replace(/\.00$/,'');
const dt=d=>d?new Date(d).toLocaleString():'—';
const day=d=>d?new Date(d).toLocaleDateString():'—';
const left=d=>{const ms=new Date(d)-Date.now();if(ms<=0)return 'expired';const dd=Math.floor(ms/864e5),h=Math.floor(ms%864e5/36e5);return dd+'d '+h+'h left'};
const cls=s=>({ACTIVE:'ok-t',PAID:'ok-t',ASSIGNED:'ok-t',QUEUED:'warn-t',PENDING:'warn-t',FAILED:'bad-t',MISMATCH:'bad-t'})[s]||'mut-t';
const bd=s=>{const b=el('span','badge '+cls(s),s);return b};
function table(heads,rows,empty){const w=el('div','tw');if(!rows.length){w.append(el('div','empty',empty));return w}
  const t=el('table','t'),th=el('thead'),hr=el('tr');heads.forEach(h=>hr.append(el('th','',h)));th.append(hr);t.append(th);const b=el('tbody');
  rows.forEach(r=>{const tr=el('tr');r.forEach(c=>{const td=el('td');c instanceof Node?td.append(c):td.textContent=c==null?'—':c;tr.append(td)});b.append(tr)});t.append(b);w.append(t);return w}
const btn=(t,c,f)=>{const b=el('button','btn '+(c||''),t);b.type='button';if(f)b.onclick=f;return b};
async function safe(fn){try{return await fn()}catch(e){if(e.message!=='auth')toast(e.message.replace(/_/g,' '),1)}}
async function call(path,method,body){const r=await fetch(path,{method,headers:{'X-Requested-With':'mk','Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});
  if(r.status===401){location.href='/admin';throw new Error('auth')}const d=await r.json().catch(()=>({}));if(!r.ok){const e=new Error(d.message||d.error||'request_failed');e.data=d;throw e}return d}
function modal(title,body,actions){
  const old=$('md');if(old)old.remove();const d=el('dialog','big');d.id='md';d.append(el('h3','',title) ,body);
  const a=el('div','acts');a.style.marginTop='14px';actions.forEach(x=>{const b=btn(x.label,x.cls,async()=>{if(x.close){d.close();return}b.disabled=true;try{const keep=await x.fn();if(!keep)d.close()}catch(e){if(e.message!=='auth')toast(e.message.replace(/_/g,' '),1)}finally{b.disabled=false}});a.append(b)});
  d.append(a);d.onclose=()=>d.remove();document.body.append(d);d.showModal();return d}
const F=(label,input,hint)=>{const w=el('div');const l=el('label','',label);w.append(l,input);if(hint)w.append(el('small','',hint));return w};
const inp=(type,val,ph)=>{const i=el('input');i.type=type;if(val!=null)i.value=val;if(ph)i.placeholder=ph;return i};

/* ---------- dashboard ---------- */
async function loadDash(){const H=$('sdash');H.textContent='';const d=await call('/api/admin/sub/dashboard');
  const st=el('div','stats2');[['Registered users',d.totalUsers],['Active subscriptions',d.activeSubscriptions],['Expired subscriptions',d.expiredSubscriptions],['Trial users',d.trialUsers],['Paid subscriptions',d.paidSubscriptions],['Membership revenue (verified)',money(d.membershipRevenue)],['Unpaid orders',d.pendingPayments]].forEach(([k,v])=>{const s=el('div','stat');s.append(el('b','',v),el('span','',k));st.append(s)});H.append(st);
  const e=el('div','card');e.append(el('h2','','Subscription enforcement'));
  e.append(el('p','motd','ON: child panels without an active plan cannot create customer payment links (server-side). OFF: checks are paused, e.g. while you roll the system out. Default is ON.'));
  const sw=btn(d.enforcement?'Turn enforcement OFF':'Turn enforcement ON',d.enforcement?'w':'ok',()=>safe(async()=>{await call('/api/admin/settings','PUT',{subscription_enforcement:d.enforcement?'off':'on'});toast('Enforcement '+(d.enforcement?'OFF':'ON'));loadDash()}));sw.style.marginTop='10px';e.append(sw);H.append(e);
  const t=await call('/api/admin/trials');const c=el('div','card');c.append(el('h2','','Trial usage history (permanent)'));
  c.append(table(['User','Email','Trial activated','Trial subscription','Panel'],t.map(x=>[x.username,x.email,dt(x.activatedAt),x.subscriptionStatus?x.subscriptionStatus+(x.expiresAt?' · until '+day(x.expiresAt):''):'—',x.panelId?String(x.panelId).slice(0,8):'none at the time']),'No trials used yet.'));H.append(c)}

/* ---------- plans ---------- */
const PRESETS=[7,14,30,90,180,365];
function planForm(p){
  const f=el('div','fg'),trial=p&&p.isTrial;
  const name=inp('text',p?.name||'');name.maxLength=80;const desc=el('textarea');desc.style.minHeight='70px';desc.maxLength=500;desc.value=p?.description||'';
  const price=inp('number',p?p.price:'');price.min='1';price.step='0.01';const days=inp('number',p?p.durationDays:30);days.min='1';days.max='3650';days.step='1';
  const pre=el('select');pre.append(new Option('Custom','')),PRESETS.forEach(n=>pre.append(new Option(n+' days',n)));pre.value=p&&PRESETS.includes(p.durationDays)?p.durationDays:(p?'':'30');pre.onchange=()=>{if(pre.value)days.value=pre.value};
  const act=inp('checkbox');act.checked=p?p.isActive:true;const so=inp('number',p?p.sortOrder:0);
  f.append(F('Plan name',name),F('Description',desc,'Shown on the pricing card.'));
  if(trial)f.append(el('p','motd','Trial plan: price is always free and duration is fixed at 14 days. You can rename it, change the text, reorder it or switch it off.'));
  else{const two=el('div','two');two.append(F('Price (₹)',price,'Charged through the membership gateway. Minimum ₹1.'),F('Duration',pre));f.append(two,F('Duration in days',days,'Any whole number from 1 to 3650 - independent of the price.'))}
  const two2=el('div','two');const al=el('label','','Active (visible and purchasable)');al.style.cssText='display:flex;gap:8px;align-items:center';al.prepend(act);two2.append(al,F('Sort order',so,'Lower numbers first.'));f.append(two2);
  f.get=()=>({name:name.value,description:desc.value,price:price.value,durationDays:Number(days.value),isActive:act.checked,sortOrder:Number(so.value||0)});return f}
function editPlan(p){const f=planForm(p);modal(p?'Edit plan':'New plan',f,[{label:'Cancel',cls:'g',close:1},{label:p?'Save changes':'Create plan',fn:async()=>{const b=f.get();if(p&&p.isTrial){delete b.price;delete b.durationDays}
  await call(p?'/api/admin/plans/'+p.id:'/api/admin/plans',p?'PATCH':'POST',b);toast(p?'Plan saved':'Plan created');loadPlans()}}])}
async function loadPlans(){const H=$('splans');H.textContent='';const b=el('div','bar');b.append(btn('New plan','',()=>editPlan(null)),btn('Refresh','g',loadPlans));H.append(b);
  const ps=await call('/api/admin/plans');H.append(el('p','motd','Existing subscriptions and payments keep the price and duration they were bought with, even if you change or delete a plan here.'));
  if(!ps.length){H.append(el('div','empty','No plans yet.'));return}
  ps.forEach(p=>{const c=el('article','card'),top=el('div','top');top.append(el('h2','',p.name+(p.isTrial?' (trial)':'')),el('span','badge '+(p.isActive?'ACTIVE':'NONE'),p.isActive?'Active':'Inactive'));
    const dl=el('dl');[['Price',p.isTrial?'Free':money(p.price)],['Duration',p.durationDays+' days'],['Active subscribers',p.activeSubscribers],['Queued',p.queuedSubscribers],['Users ever subscribed',p.totalSubscribers],['Paid purchases',p.paidPurchases]].forEach(([k,v])=>{const w=el('div');w.append(el('dt','',k),el('dd','',v));dl.append(w)});
    c.append(top,el('p','motd',p.description||'No description.'),dl);
    const a=el('div','acts');a.append(btn('Edit','g',()=>editPlan(p)),btn(p.isActive?'Deactivate':'Activate',p.isActive?'w':'ok',()=>safe(async()=>{await call('/api/admin/plans/'+p.id,'PATCH',{isActive:!p.isActive});loadPlans()})));
    if(!p.isTrial)a.append(btn('Delete','r',()=>{const d=el('p','','Delete "'+p.name+'"? This cannot be undone. Subscriptions and payments that used it keep their own copy of the name, price and duration. Plans with active/queued subscribers or unfinished payments cannot be deleted.');
      modal('Delete plan',d,[{label:'Cancel',cls:'g',close:1},{label:'Delete plan',cls:'r',fn:async()=>{await call('/api/admin/plans/'+p.id,'DELETE');toast('Plan deleted');loadPlans()}}])}));
    c.append(a);H.append(c)})}

/* ---------- subscribers ---------- */
let subQ='';
async function loadSubs(){const H=$('ssubs');H.textContent='';const b=el('div','bar'),s=inp('text',subQ,'Search name, email, Discord ID, panel or server');s.setAttribute('aria-label','Search subscribers');
  const go=()=>{subQ=s.value.trim();loadSubs()};s.onkeydown=e=>{if(e.key==='Enter')go()};b.append(s,btn('Search','',go));H.append(b);
  const rows=await call('/api/admin/subscribers?search='+encodeURIComponent(subQ));
  if(!rows.length){H.append(el('div','empty','No users found.'));return}
  rows.forEach(r=>{const c=el('article','card'),top=el('div','top');top.append(el('h2','',r.username||'(no name)'));
    top.append(r.current?bd('ACTIVE'):el('span','badge NONE','No active plan'));if(r.trialUsed)top.append(el('span','badge mut-t','Trial used'));if(r.banned)top.append(el('span','badge BANNED','Banned'));
    const dl=el('dl');[['Email',r.email],['Panel / server',r.panelId?(r.serverName||'Unnamed')+' · '+r.panelStatus:'No panel'],['Current plan',r.current?r.current.planName+(r.current.isTrial?' (trial)':''):'—'],['Started',r.current?dt(r.current.startsAt):'—'],['Expires',r.current?dt(r.current.expiresAt)+' ('+left(r.current.expiresAt)+')':'—'],['Queued plans',r.queued]].forEach(([k,v])=>{const w=el('div');w.append(el('dt','',k),el('dd','',v));dl.append(w)});
    const a=el('div','acts');a.append(btn('Details','g',()=>detail(r.userId)),btn('Assign plan','',()=>assign(r)));c.append(top,dl,a);H.append(c)})}
async function detail(uid){const d=await call('/api/admin/subscribers/'+uid);const w=el('div');
  const u=el('div','sec');u.append(el('h3','',d.user.username+' · '+d.user.email));
  u.append(el('p','motd','Discord ID '+d.user.discordId+' · joined '+dt(d.user.joined)+(d.panel?' · panel '+d.panel.id+' ('+d.panel.status+') · '+(d.panel.serverName||'unnamed')+' · '+(d.panel.websiteUrl||'no website'):' · no panel yet')));
  u.append(el('p','motd','Trial: '+(d.trial.used?'used on '+dt(d.trial.activatedAt):'not used')));w.append(u);
  const s=el('div','sec');s.append(el('h3','','Subscriptions'));
  s.append(table(['Plan','Source','Status','Starts','Ends / expires','Days',''],d.subscriptions.map(x=>[x.planName+(x.isTrial?' (trial)':''),x.source+(x.assignedBy&&x.source==='ADMIN'?' · '+x.assignedBy:''),bd(x.status),dt(x.startsAt),x.status==='ACTIVE'?dt(x.expiresAt):dt(x.endedAt)+(x.endReason?' · '+x.endReason:''),x.durationDays,
    (x.status==='ACTIVE'||x.status==='QUEUED')?btn(x.status==='ACTIVE'?'Unassign':'Remove from queue','r',()=>unassign(x,uid)):'']),'No subscriptions.'));w.append(s);
  const p=el('div','sec');p.append(el('h3','','Membership payments'));
  p.append(table(['Created','Plan','Expected','Payable','Confirmed','Transaction','Status','Plan applied'],d.payments.map(x=>[dt(x.createdAt),x.planName,money(x.expected),money(x.payable),x.confirmed==null?'—':money(x.confirmed),x.transactionId,bd(x.status),x.status==='PAID'?bd(x.assignment):'—']),'No payments.'));w.append(p);
  const a=el('div','sec');a.append(el('h3','','Subscription audit'));a.append(table(['When','Actor','Action','Details'],d.audit.map(x=>[dt(x.at),x.actor,x.action.replace(/_/g,' '),x.detail?JSON.stringify(x.detail):'']),'No events.'));w.append(a);
  modal('Subscriber details',w,[{label:'Assign plan',fn:async()=>{assign({userId:uid,username:d.user.username,current:d.subscriptions.find(x=>x.status==='ACTIVE')});return true}},{label:'Close',cls:'g',close:1}])}
function unassign(x,uid){const q=el('input');q.type='checkbox';const l=el('label','','Also cancel every queued plan');l.style.cssText='display:flex;gap:8px;align-items:center;margin:10px 0';l.prepend(q);
  const reason=el('textarea');reason.style.minHeight='60px';reason.placeholder='Reason (saved in the audit log)';const w=el('div');
  w.append(el('p','',x.status==='ACTIVE'?'End "'+x.planName+'" now. Policy: the oldest queued plan then starts immediately and receives its full duration from that moment.':'Remove "'+x.planName+'" from the queue.'));if(x.status==='ACTIVE')w.append(l);w.append(reason);
  modal('Unassign subscription',w,[{label:'Cancel',cls:'g',close:1},{label:'Unassign',cls:'r',fn:async()=>{const r=await call('/api/admin/subscriptions/'+x.id+'/unassign','POST',{clearQueue:q.checked,reason:reason.value});toast(r.promoted?'Unassigned - queued plan started':'Unassigned');loadSubs();return false}}])}
async function assign(r){
  const plans=(await call('/api/admin/plans')).filter(p=>!p.isTrial);const f=el('div','fg');
  const pl=el('select');pl.append(new Option('Custom (no plan)',''));plans.forEach(p=>pl.append(new Option(p.name+' · '+money(p.price)+' · '+p.durationDays+'d'+(p.isActive?'':' (inactive)'),p.id)));
  const label=inp('text','','Label for a custom plan');const days=inp('number',30);days.min='1';days.max='3650';
  pl.onchange=()=>{const p=plans.find(x=>String(x.id)===pl.value);if(p)days.value=p.durationDays};
  const mode=el('select');mode.append(new Option('Queue after the current plan (if any)','queue'),new Option('Replace the current plan now','replace'));
  const exp=inp('datetime-local');const reason=el('textarea');reason.style.minHeight='60px';reason.placeholder='Reason (saved in the audit log)';
  f.append(el('p','motd','Assigning to '+r.username+(r.current?' · currently on '+r.current.planName+' until '+dt(r.current.expiresAt):' · no active plan')),F('Plan',pl),F('Label (custom plans)',label),F('Duration in days',days,'Queued plans receive the full duration when they activate.'),F('When',mode,'Queue is the default. Replace ends the current plan immediately; queued plans stay queued.'),F('Fixed expiry (optional)',exp,'Only for plans that start immediately (nothing active, or Replace). Overrides the duration.'),F('Reason',reason));
  modal('Assign subscription',f,[{label:'Cancel',cls:'g',close:1},{label:'Assign',fn:async()=>{const b={planId:pl.value||null,label:label.value,durationDays:Number(days.value),mode:mode.value,reason:reason.value};if(exp.value)b.expiresAt=new Date(exp.value).toISOString();
    const x=await call('/api/admin/subscribers/'+r.userId+'/assign','POST',b);toast(x.queued?'Assigned - queued':'Assigned');loadSubs();return false}}])}

/* ---------- payments ---------- */
let pStatus='',pQ='';
async function loadPays(){const H=$('spays');H.textContent='';const b=el('div','bar'),sel=el('select');sel.style.maxWidth='180px';sel.append(new Option('All statuses',''));['PENDING','PAID','FAILED','EXPIRED','MISMATCH'].forEach(s=>sel.append(new Option(s,s)));sel.value=pStatus;
  const s=inp('text',pQ,'Search transaction ID, user, email or plan');const go=()=>{pStatus=sel.value;pQ=s.value.trim();loadPays()};s.onkeydown=e=>{if(e.key==='Enter')go()};sel.onchange=go;b.append(sel,s,btn('Search','',go));H.append(b);
  const rows=await call('/api/admin/membership-payments?status='+encodeURIComponent(pStatus)+'&search='+encodeURIComponent(pQ));
  H.append(table(['Created','User','Plan','Expected','Payable','Confirmed','Gateway transaction','Status','Plan applied','Subscription','Paid at',''],rows.map(x=>[dt(x.createdAt),(x.username||'')+' · '+(x.email||''),x.planName,money(x.expected),money(x.payable),x.confirmed==null?'—':money(x.confirmed),x.transactionId,bd(x.status),
    x.status==='PAID'?bd(x.assignment):'—',x.subscriptionId?'#'+x.subscriptionId+' '+x.subscriptionStatus:'—',dt(x.paidAt),x.status!=='PAID'&&x.status!=='FAILED'?btn('Re-check','g',()=>safe(async()=>{const r=await call('/api/admin/membership-payments/'+x.id+'/recheck','POST');toast(r.gatewayAvailable?'Status: '+r.status:'Gateway unreachable');loadPays()})):'']),'No membership payments yet.'))}

/* ---------- database ---------- */
async function download(path,fallback){const r=await fetch(path,{headers:{'X-Requested-With':'mk'}});if(r.status===401||r.status===403){location.href='/admin';return}
  if(!r.ok){const d=await r.json().catch(()=>({}));throw new Error(d.message||d.error||'download_failed')}
  const m=/filename="([^"]+)"/.exec(r.headers.get('content-disposition')||''),blob=await r.blob(),a=el('a');a.href=URL.createObjectURL(blob);a.download=m?m[1]:fallback;document.body.append(a);a.click();setTimeout(()=>{URL.revokeObjectURL(a.href);a.remove()},2000)}
async function loadDb(){const H=$('sdb');H.textContent='';const i=await call('/api/admin/db/info');
  const info=el('div','card');info.append(el('h2','','Database'));info.append(el('p','motd',i.storage));
  const dl=el('dl');[['Schema version',i.schemaVersion],['Backup format',i.formatVersion],['Last activity',dt(i.lastActivityAt)],['Encryption key type',i.keyFormat==='hex64'?'64-hex key':'passphrase'],['Tables',i.tables.length],['Rows',i.tables.reduce((a,t)=>a+t.rows,0)]].forEach(([k,v])=>{const w=el('div');w.append(el('dt','',k),el('dd','',v));dl.append(w)});info.append(dl);
  info.append(el('p','motd','Backups contain every table. Gmail app passwords and panel secrets stay encrypted inside the file; the ENC_KEY is NOT included. Keep the same ENC_KEY (Render environment variable) to use a restored backup - if it is lost, encrypted credentials cannot be recovered.'));H.append(info);
  const d1=el('div','card');d1.append(el('h2','','Download Database Backup'));d1.append(el('p','motd','Saves a complete, consistent backup to this device. Do this regularly - Render\'s free disk is wiped on restarts and redeploys.'));
  d1.append(btn('Download Database Backup','',async function(){this.disabled=true;try{await download('/api/admin/db/backup','mk-backup.mkbackup.gz');toast('Backup downloaded')}catch(e){toast(e.message.replace(/_/g,' '),1)}finally{this.disabled=false}}));H.append(d1);
  const d2=el('div','card');d2.append(el('h2','','Restore Database'));d2.append(el('p','motd','Upload a backup file. Nothing changes until you review the checks and confirm.'));
  const fi=el('input');fi.type='file';fi.accept='.gz,.mkbackup.gz,application/gzip';const out=el('div');
  fi.onchange=async()=>{out.replaceChildren();const f=fi.files[0];if(!f)return;
    try{const r=await fetch('/api/admin/db/restore/inspect',{method:'POST',headers:{'X-Requested-With':'mk','Content-Type':'application/octet-stream','X-File-Name':encodeURIComponent(f.name)},body:f});
      if(r.status===401||r.status===403){location.href='/admin';return}const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.message||d.error||'upload_failed');showInspect(out,d)}catch(e){out.append(el('div','warnbox bad','Rejected: '+e.message))}};
  d2.append(fi,out);H.append(d2);
  const d3=el('div','card');d3.append(el('h2','','Delete Database'));d3.append(el('p','motd','Permanently erases every user, panel registration, subscription, payment record, trial history, setting and audit log on this instance. A safety copy is kept in memory until the server restarts - download it right after if you may need it.'));
  d3.append(btn('Delete Database…','r',()=>{const t=inp('text','','');t.placeholder='DELETE DATABASE';const w=el('div');w.append(el('div','warnbox bad','This cannot be undone. You will be signed out. Child panels will need to authorize again.'),F('Type DELETE DATABASE to confirm',t));
    modal('Delete the entire database?',w,[{label:'Cancel',cls:'g',close:1},{label:'Delete everything',cls:'r',fn:async()=>{await call('/api/admin/db/delete','POST',{confirmText:t.value});toast('Database deleted');setTimeout(()=>location.href='/',1500);return true}}])}));H.append(d3);
  if(i.safetyBackup){const d4=el('div','card');d4.append(el('h2','','Safety backup'));d4.append(el('p','motd',i.safetyBackup.reason+' · '+dt(i.safetyBackup.createdAt)+' · '+Math.round(i.safetyBackup.sizeBytes/1024)+' KB. Kept in memory only.'));
    d4.append(btn('Download safety backup','g',async()=>{try{await download('/api/admin/db/safety-backup','mk-safety.mkbackup.gz')}catch(e){toast(e.message.replace(/_/g,' '),1)}}));H.append(d4)}}
function showInspect(out,d){const s=d.summary;out.replaceChildren();
  const k=el('div','sec');k.append(el('p','motd',`File ${decodeURIComponent(s.fileName||'')} · ${Math.round(s.sizeBytes/1024)} KB · created ${dt(s.createdAt)} by ${s.createdBy||'?'} · app ${s.appVersion||'?'} · schema ${s.schemaVersion} (server ${s.currentSchemaVersion})`));out.append(k);
  s.errors.forEach(e=>out.append(el('div','warnbox bad',e)));s.warnings.forEach(e=>out.append(el('div','warnbox',e)));
  if(!s.restorable){out.append(el('div','warnbox bad','This backup cannot be restored.'));return}
  out.append(el('div','warnbox ok','Checks passed: file format, integrity signature, schema compatibility, encryption key and encrypted credentials.'));
  out.append(table(['Table','In backup','Currently'],s.tables.map(t=>{const r=[t.table,t.backup,t.current];return r}),'—'));
  out.append(el('div','warnbox','Restoring REPLACES the current database state with this backup. A safety copy of the current state is taken first, and the restore is all-or-nothing.'));
  if(s.older){out.append(el('div','warnbox bad',s.olderMessage));if(s.dataLoss.length)out.append(el('p','chg','Rows that would be lost: '+s.dataLoss.join(' · ')))}
  const ack=el('input');ack.type='checkbox';const al=el('label','','I understand newer data may be lost');al.style.cssText='display:flex;gap:8px;align-items:center;margin:8px 0';al.prepend(ack);if(s.older)out.append(al);
  const t=inp('text','');t.placeholder='RESTORE';out.append(F('Type RESTORE to confirm',t));
  const b=btn('Restore this backup',s.older?'r':'w',async()=>{b.disabled=true;try{const r=await call('/api/admin/db/restore/confirm','POST',{token:d.token,confirmText:t.value,acknowledgeOlder:ack.checked});
    out.replaceChildren(el('div','warnbox ok','Restore completed in '+r.durationMs+' ms. Integrity verified before commit. You may be signed out - log in again.'));setTimeout(()=>location.href='/admin',3000)}catch(e){toast(e.message.replace(/_/g,' '),1);b.disabled=false}});
  b.style.marginTop='10px';out.append(b)}

const LOAD={sdash:loadDash,splans:loadPlans,ssubs:loadSubs,spays:loadPays,sdb:loadDb};
window.onTab=t=>{if(LOAD[t])safe(LOAD[t])};
})();
