// End-to-end tests: real PGlite database + real Express server + MOCKED payment gateway (global fetch is intercepted for the gateway host only).
// Run with: npm install && npm test
import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const PORT=34000+Math.floor(Math.random()*2000),BASE='http://127.0.0.1:'+PORT;
process.env.ENC_KEY=crypto.randomBytes(32).toString('hex');
process.env.DB_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'mk-test-'));
process.env.PORT=String(PORT);process.env.BASE_URL='http://localhost:'+PORT;
process.env.DISCORD_CLIENT_ID='x';process.env.DISCORD_CLIENT_SECRET='y';

// ---- mocked membership gateway ----
const GW='https://mrkrishna-payment-api-jatd.onrender.com';
const gw={down:false,links:[],tx:new Map(),n:0,linkResponse:null,calls:[]};
const realFetch=globalThis.fetch;
globalThis.fetch=async(url,opts)=>{
  const u=new URL(String(url));
  if(u.origin!==GW)return realFetch(url,opts);
  gw.calls.push(u.pathname+u.search);
  if(gw.down)throw new TypeError('fetch failed');
  const json=o=>new Response(JSON.stringify(o),{status:200,headers:{'content-type':'application/json'}});
  if(u.pathname==='/link'){
    if(gw.linkResponse)return json(gw.linkResponse);
    const req=Number(u.searchParams.get('value')),id='MK2026'+String(++gw.n).padStart(8,'0'),payable=Math.round(req*100+2)/100;
    gw.tx.set(id,{amount:payable,status:'PENDING',confirmed:false});
    return json({amount:payable,currency:'INR',payment_link:'https://mrkrishna-payment-api.onrender.com/pay/'+id,qr_link:'https://mrkrishna-payment-api.onrender.com/qr/'+id,requested_amount:req,success:true,transaction_id:id});
  }
  if(u.pathname==='/cheque'){
    const t=gw.tx.get(u.searchParams.get('value'));if(!t)return json({success:false});
    return json({amount:t.override??t.amount,payment_confirmed:t.confirmed,status:t.status,success:true,transaction_id:u.searchParams.get('value')});
  }
  return new Response('nope',{status:404});
};

let L,Sx,ADMIN,U1,U2;const sessions={};
const api=async(who,method,p,body,extra={})=>{
  const h={'x-requested-with':'mk',...(extra.headers||{})};if(who)h.cookie='mk_s='+sessions[who];
  let b;if(extra.raw!==undefined){b=extra.raw;h['content-type']='application/octet-stream'}else if(body!==undefined){b=JSON.stringify(body);h['content-type']='application/json'}
  const r=await realFetch(BASE+p,{method,headers:h,body:b,redirect:'manual'});
  const buf=Buffer.from(await r.arrayBuffer());let json=null;try{json=JSON.parse(buf.toString())}catch{}
  return {status:r.status,json,buf,headers:r.headers};
};
async function mkUser(name,email,discord){
  const {rows:[u]}=await L.q('insert into users(discord_id,username,email,email_verified) values($1,$2,$3,true) returning id',[discord,name,email]);
  const t='tok-'+name+crypto.randomBytes(8).toString('hex');sessions[name]=t;
  await L.q("insert into sessions values($1,$2,now()+interval '1 day')",[L.sha(t),u.id]);return Number(u.id);
}
async function mkPanel(userId,{url='https://shop.example.com/',status='ACTIVE',seen=true,name='Srv',host='mc.example.com'}={}){
  const secret=crypto.randomBytes(16).toString('hex');
  const {rows:[p]}=await L.q(`insert into panels(user_id,owner_email,website_url,status,secret_enc,last_seen) values($1,'o@x.in',$2,$3,$4,${seen?'now()':'null'}) returning id`,[userId,url,status,L.enc(secret)]);
  await L.q("insert into server_info(panel_id,name,host,port,last_checked,online) values($1,$2,$3,25565,now(),true)",[p.id,name,host]);
  await L.q("insert into payment_configs(panel_id,gmail,app_password_enc,upi_id) values($1,'a@gmail.com',$2,'shop@upi')",[p.id,L.enc('abcdefghijklmnop')]);
  return {id:p.id,secret};
}
const panelCall=(panel,method,p,body)=>{
  const b=body?JSON.stringify(body):'',ts=Math.floor(Date.now()/1000),nonce=crypto.randomBytes(8).toString('hex');
  const sig=crypto.createHmac('sha256',panel.secret).update(`${ts}.${nonce}.${method}.${p}.${L.sha(b)}`).digest('hex');
  return realFetch(BASE+p,{method,headers:{'x-panel-id':panel.id,'x-timestamp':String(ts),'x-nonce':nonce,'x-signature':sig,'content-type':'application/json'},body:b||undefined}).then(async r=>({status:r.status,json:await r.json().catch(()=>null)}));
};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const planBody=(o={})=>({name:'Pro',description:'d',price:'199',durationDays:30,...o});

before(async()=>{
  Sx=await import('../src/subs.js');L=await import('../src/lib.js');
  await import('../src/server.js');
  for(let i=0;i<50;i++){try{if((await realFetch(BASE+'/health')).ok)break}catch{}await sleep(200)}
  ADMIN=await mkUser('admin','mrkanha8868@gmail.com','d-admin');U1=await mkUser('u1','u1@x.in','d-u1');U2=await mkUser('u2','u2@x.in','d-u2');
});
after(()=>setTimeout(()=>process.exit(0),100));

test('migrations are recorded and the default trial plan exists exactly once',async()=>{
  const m=(await L.q('select version from schema_migrations order by version')).rows.map(r=>Number(r.version));assert.deepEqual(m,[1,2]);
  const p=await api(null,'GET','/api/public/plans');const trial=p.json.plans.filter(x=>x.isTrial);assert.equal(trial.length,1);assert.equal(trial[0].durationDays,14);
});

test('landing page: webstore redirects use the registered child-panel URL and unsafe/unavailable ones are refused',async()=>{
  const p1=await mkPanel(U1,{url:'https://shop.example.com/store',name:'Alpha'});
  const list=await api(null,'GET','/api/servers');const s=list.json.servers.find(x=>x.name==='Alpha');
  assert.ok(s.webstore.available);assert.equal(s.webstore.host,'shop.example.com');assert.match(s.webstore.url,/^\/go\/[0-9a-f]{20}$/);assert.ok(!JSON.stringify(list.json).includes(p1.id));
  const go=await api(null,'GET',s.webstore.url);assert.equal(go.status,302);assert.equal(go.headers.get('location'),'https://shop.example.com/store');
  // dangerous URL stored in DB -> never redirected
  await L.q("update panels set website_url='javascript:alert(1)' where id=$1",[p1.id]);
  assert.equal((await api(null,'GET','/api/servers')).json.servers.find(x=>x.name==='Alpha').webstore.available,false);
  assert.equal((await api(null,'GET',s.webstore.url)).status,503);
  await L.q("update panels set website_url='https://shop.example.com/store' where id=$1",[p1.id]);
  assert.equal((await api(null,'GET',s.webstore.url)).status,302);
  await L.q("update panels set status='SUSPENDED' where id=$1",[p1.id]);
  assert.equal((await api(null,'GET',s.webstore.url)).status,503);
  assert.equal((await api(null,'GET','/api/servers')).json.servers.some(x=>x.name==='Alpha'),false);
  assert.equal((await api(null,'GET','/go/zzzz')).status,404);
  await L.q("update panels set status='ACTIVE' where id=$1",[p1.id]);
});

test('trial: once per account, cannot be reset by panel re-creation or time',async()=>{
  const a=await api('u1','POST','/api/subscription/trial',{});assert.equal(a.status,201);
  const b=await api('u1','POST','/api/subscription/trial',{});assert.equal(b.status,409);assert.equal(b.json.error,'trial_already_used');
  const o=(await api('u1','GET','/api/subscription')).json;assert.equal(o.status,'ACTIVE');assert.equal(o.current.durationDays,14);
  const days=(new Date(o.current.expiresAt)-new Date(o.current.startsAt))/864e5;assert.equal(days,14);
  // expire it, delete + recreate the panel: still not eligible
  await L.q("update subscriptions set starts_at=now()-interval '20 days',expires_at=now()-interval '6 days' where user_id=$1",[U1]);
  await L.q('delete from payment_configs');await L.q('delete from server_info');await L.q('delete from panels where user_id=$1',[U1]);
  await mkPanel(U1,{name:'Alpha2'});
  const o2=(await api('u1','GET','/api/subscription')).json;assert.equal(o2.status,'EXPIRED');assert.equal(o2.trial.eligible,false);assert.equal(o2.trial.used,true);
  assert.equal((await api('u1','POST','/api/subscription/trial',{})).status,409);
  assert.equal((await L.q('select count(*)::int c from trial_usage where user_id=$1',[U1])).rows[0].c,1);
});

test('admin plans: create, edit, deactivate, delete protections',async()=>{
  assert.equal((await api('u2','GET','/api/admin/plans')).status,403);
  const c=await api('admin','POST','/api/admin/plans',planBody({name:'Basic',price:'99',durationDays:7}));assert.equal(c.status,201);
  const bad=await api('admin','POST','/api/admin/plans',planBody({price:'0'}));assert.equal(bad.status,400);
  const e=await api('admin','PATCH','/api/admin/plans/'+c.json.id,{price:'149.50',durationDays:45});assert.equal(e.status,200);
  const list=(await api('admin','GET','/api/admin/plans')).json;const p=list.find(x=>x.id===c.json.id);assert.equal(p.price,149.5);assert.equal(p.durationDays,45);
  assert.equal((await api('admin','DELETE','/api/admin/plans/'+list.find(x=>x.isTrial).id)).status,409);
  await api('admin','PATCH','/api/admin/plans/'+c.json.id,{isActive:false});
  assert.ok(!(await api(null,'GET','/api/public/plans')).json.plans.some(x=>x.id===c.json.id));
  assert.equal((await api('admin','DELETE','/api/admin/plans/'+c.json.id)).status,200);
});

test('queue: assigned/purchased plans never overlap; queued plan starts after expiry with full duration; unassign policy',async()=>{
  const A=(await api('admin','POST','/api/admin/plans',planBody({name:'Basic',price:'50',durationDays:30}))).json.id;
  const P=(await api('admin','POST','/api/admin/plans',planBody({name:'Premium',price:'100',durationDays:30}))).json.id;
  const a1=await api('admin','POST','/api/admin/subscribers/'+U2+'/assign',{planId:A,mode:'queue'});assert.equal(a1.json.queued,false);
  const a2=await api('admin','POST','/api/admin/subscribers/'+U2+'/assign',{planId:P,mode:'queue'});assert.equal(a2.json.queued,true);
  assert.equal((await L.q("select count(*)::int c from subscriptions where user_id=$1 and status='ACTIVE'",[U2])).rows[0].c,1);
  // force the Basic plan to end 1 hour ago -> Premium must start exactly then
  await L.q("update subscriptions set expires_at=now()-interval '1 hour',starts_at=now()-interval '30 days' where user_id=$1 and status='ACTIVE'",[U2]);
  const o=(await api('u2','GET','/api/subscription')).json;assert.equal(o.current.planName,'Premium');
  const dur=(new Date(o.current.expiresAt)-new Date(o.current.startsAt))/864e5;assert.equal(dur,30);
  assert.ok(Math.abs(new Date(o.current.startsAt)-(Date.now()-3600e3))<60e3);
  // queue another, unassign the current: queued one starts immediately
  await api('admin','POST','/api/admin/subscribers/'+U2+'/assign',{planId:A,mode:'queue'});
  const d=(await api('admin','GET','/api/admin/subscribers/'+U2)).json;
  const cur=d.subscriptions.find(x=>x.status==='ACTIVE'),q1=d.subscriptions.find(x=>x.status==='QUEUED');
  const un=await api('admin','POST','/api/admin/subscriptions/'+cur.id+'/unassign',{});assert.equal(un.status,200);assert.equal(un.json.promoted,q1.id);
  const o2=(await api('u2','GET','/api/subscription')).json;assert.equal(o2.current.id,q1.id);
  // replace
  await api('admin','POST','/api/admin/subscribers/'+U2+'/assign',{planId:P,mode:'replace'});
  const o3=(await api('u2','GET','/api/subscription')).json;assert.equal(o3.current.planName,'Premium');
  assert.ok((await L.q("select action from subscription_audit where user_id=$1",[U2])).rows.length>=4);
});

test('enforcement: child-panel payment links need an active plan (server-side); other endpoints keep working',async()=>{
  const U3=await mkUser('u3','u3@x.in','d-u3');const panel=await mkPanel(U3,{name:'Gamma'});
  const MSG='Your subscription has expired. Please renew your plan to continue.';
  let r=await panelCall(panel,'POST','/api/panel/payments',{amount:'10.00'});assert.equal(r.status,403);assert.equal(r.json.error,MSG);assert.equal(r.json.code,'subscription_expired');
  await api('admin','POST','/api/admin/subscribers/'+U3+'/assign',{durationDays:5});
  r=await panelCall(panel,'POST','/api/panel/payments',{amount:'10.00'});assert.equal(r.status,201);const txId=r.json.transactionId;
  await L.q("update subscriptions set expires_at=now()-interval '1 second',starts_at=now()-interval '6 days' where user_id=$1",[U3]);
  r=await panelCall(panel,'POST','/api/panel/payments',{amount:'11.00'});assert.equal(r.status,403);
  // existing transaction stays visible, and the panel API otherwise still works
  assert.equal((await panelCall(panel,'GET','/cheque?value='+txId)).status,200);
  assert.equal((await panelCall(panel,'GET','/api/panel/payment-status')).status,200);
  // renewal resumes automatically
  await api('admin','POST','/api/admin/subscribers/'+U3+'/assign',{durationDays:10});
  assert.equal((await panelCall(panel,'POST','/api/panel/payments',{amount:'12.00'})).status,201);
  // enforcement switch
  await L.q("update subscriptions set status='EXPIRED' where user_id=$1",[U3]);
  assert.equal((await panelCall(panel,'POST','/api/panel/payments',{amount:'13.00'})).status,403);
});

test('membership payments: pending/failed/mismatch never activate; verified payment activates once; gateway outage is safe',async()=>{
  const U4=await mkUser('u4','u4@x.in','d-u4');
  const plan=(await api('admin','POST','/api/admin/plans',planBody({name:'Gold',price:'200',durationDays:90}))).json.id;
  assert.equal((await api('u4','POST','/api/subscription/purchase',{planId:999999})).status,404);
  const pu=await api('u4','POST','/api/subscription/purchase',{planId:plan,price:1});assert.equal(pu.status,201);
  assert.ok(gw.calls.some(c=>c.startsWith('/link?value=200.00')),'price must come from the database, not the browser');
  const pid=pu.json.paymentId,v=(await api('u4','GET','/api/subscription/payments/'+pid)).json;
  assert.match(v.transactionId,/^MK2026/);assert.equal(v.amount,200);assert.equal(v.payable,200.02);assert.match(v.qrLink,/\/qr\//);
  assert.equal((await api('u2','GET','/api/subscription/payments/'+pid)).status,404,'other users cannot see it');
  // pending
  let c=await api('u4','POST',`/api/subscription/payments/${pid}/check`,{});assert.equal(c.json.status,'PENDING');
  assert.equal((await L.q('select count(*)::int c from subscriptions where user_id=$1',[U4])).rows[0].c,0);
  // gateway down
  gw.down=true;await sleep(3200);c=await api('u4','POST',`/api/subscription/payments/${pid}/check`,{});gw.down=false;assert.equal(c.json.gatewayAvailable,false);assert.equal(c.json.status,'PENDING');
  // wrong amount
  const t=gw.tx.get(v.transactionId);t.status='PAID';t.confirmed=true;t.override=1;await sleep(3200);
  c=await api('u4','POST',`/api/subscription/payments/${pid}/check`,{});assert.equal(c.json.status,'MISMATCH');
  assert.equal((await L.q('select count(*)::int c from subscriptions where user_id=$1',[U4])).rows[0].c,0);
  // correct payment
  delete t.override;await sleep(3200);
  c=await api('u4','POST',`/api/subscription/payments/${pid}/check`,{});assert.equal(c.json.status,'PAID');assert.equal(c.json.assignment,'ASSIGNED');assert.equal(c.json.subscription.status,'ACTIVE');
  // repeated verification = no duplicate
  await sleep(3200);await api('u4','POST',`/api/subscription/payments/${pid}/check`,{});
  assert.equal((await L.q('select count(*)::int c from subscriptions where user_id=$1',[U4])).rows[0].c,1);
  // second purchase is queued behind the active one
  const pu2=await api('u4','POST','/api/subscription/purchase',{planId:plan});const v2=(await api('u4','GET','/api/subscription/payments/'+pu2.json.paymentId)).json;
  const t2=gw.tx.get(v2.transactionId);t2.status='PAID';t2.confirmed=true;
  const c2=await api('u4','POST',`/api/subscription/payments/${pu2.json.paymentId}/check`,{});assert.equal(c2.json.subscription.status,'QUEUED');
  const o=(await api('u4','GET','/api/subscription')).json;assert.equal(o.queued.length,1);assert.equal(o.current.planName,'Gold');
  // failed payment never activates
  const pu3=await api('u4','POST','/api/subscription/purchase',{planId:plan});const v3=(await api('u4','GET','/api/subscription/payments/'+pu3.json.paymentId)).json;
  gw.tx.get(v3.transactionId).status='FAILED';await sleep(3200);
  assert.equal((await api('u4','POST',`/api/subscription/payments/${pu3.json.paymentId}/check`,{})).json.status,'FAILED');
  // hostile gateway answer is rejected, nothing stored
  const before=(await L.q('select count(*)::int c from membership_payments')).rows[0].c;
  gw.linkResponse={amount:200.02,currency:'INR',payment_link:'javascript:alert(1)',requested_amount:200,success:true,transaction_id:'MK1234567890'};
  const bad=await api('u4','POST','/api/subscription/purchase',{planId:plan});gw.linkResponse=null;assert.equal(bad.status,502);
  assert.equal((await L.q('select count(*)::int c from membership_payments')).rows[0].c,before);
  // revenue counts verified payments only
  const dash=(await api('admin','GET','/api/admin/sub/dashboard')).json;assert.equal(dash.membershipRevenue,400.04);
});

let backup;
test('backup: complete, signed, secrets stay encrypted, key not included',async()=>{
  const r=await api('admin','GET','/api/admin/db/backup');assert.equal(r.status,200);backup=r.buf;
  const raw=JSON.parse(zlib.gunzipSync(backup).toString());
  for(const t of ['users','panels','payment_configs','transactions','processed_emails','subscription_plans','subscriptions','membership_payments','trial_usage','subscription_audit','settings','audit_logs','server_info','sessions'])assert.ok(t in raw.tables,'missing '+t);
  const txt=zlib.gunzipSync(backup).toString();assert.ok(!txt.includes(process.env.ENC_KEY),'ENC_KEY must not be in the backup');assert.ok(!txt.includes('abcdefghijklmnop'),'plaintext app password leaked');
  assert.ok(raw.tables.payment_configs.length>0&&raw.tables.payment_configs.every(x=>x.app_password_enc&&!x.app_password_enc.includes('abcdefghij')));
});
test('restore: invalid / tampered / foreign files are rejected; nothing changes',async()=>{
  const users0=(await L.q('select count(*)::int c from users')).rows[0].c;
  for(const bad of [Buffer.from('hello'),zlib.gzipSync('not json'),zlib.gzipSync(JSON.stringify({header:{},tables:{},mac:'x'}))]){
    const r=await api('admin','POST','/api/admin/db/restore/inspect',undefined,{raw:bad});assert.equal(r.status,400);}
  const tampered=zlib.gzipSync(zlib.gunzipSync(backup).toString().replace('"username":"u1"','"username":"hacked"'));
  assert.equal((await api('admin','POST','/api/admin/db/restore/inspect',undefined,{raw:tampered})).json.error,'integrity_check_failed');
  assert.equal((await api('u2','POST','/api/admin/db/restore/inspect',undefined,{raw:backup})).status,403);
  assert.equal((await L.q('select count(*)::int c from users')).rows[0].c,users0);
});
test('restore: needs token + typed confirmation; older backups need an extra acknowledgement; result matches the backup exactly',async()=>{
  const I=await api('admin','POST','/api/admin/db/restore/inspect',undefined,{raw:backup});assert.equal(I.status,200);assert.ok(I.json.summary.restorable);const token=I.json.token;
  assert.equal((await api('admin','POST','/api/admin/db/restore/confirm',{token,confirmText:'yes'})).status,400);
  assert.equal((await api('admin','POST','/api/admin/db/restore/confirm',{token:'bogus',confirmText:'RESTORE'})).status,409);
  // make the live database newer than the backup
  const U5=await mkUser('u5','u5@x.in','d-u5');await L.q("insert into audit_logs(actor,action) values('x','later_event')");await sleep(20);
  const I2=await api('admin','POST','/api/admin/db/restore/inspect',undefined,{raw:backup});assert.equal(I2.json.summary.older,true);assert.match(I2.json.summary.olderMessage,/You are restoring an older database backup/);
  assert.equal((await api('admin','POST','/api/admin/db/restore/confirm',{token:I2.json.token,confirmText:'RESTORE'})).status,409,'older backup must be acknowledged');
  const R=await api('admin','POST','/api/admin/db/restore/confirm',{token:I2.json.token,confirmText:'RESTORE',acknowledgeOlder:true});assert.equal(R.status,200,JSON.stringify(R.json));
  assert.equal((await L.q("select count(*)::int c from users where username='u5'")).rows[0].c,0,'newer user is gone after restoring an older backup');
  // credentials still decrypt, sequences work, trial history + subscriptions intact
  const pc=(await L.q('select app_password_enc from payment_configs limit 1')).rows[0];assert.equal(L.dec(pc.app_password_enc),'abcdefghijklmnop');
  assert.equal((await L.q('select count(*)::int c from trial_usage')).rows[0].c,1);
  assert.equal((await L.q("select count(*)::int c from subscriptions where status='ACTIVE'")).rows[0].c>=2,true);
  await L.q("insert into audit_logs(actor,action) values('x','after_restore')"); // identity sequence continues past restored ids
  assert.ok((await api('admin','GET','/api/admin/db/safety-backup')).status!==500);
});
test('restore: a failing restore rolls back completely',async()=>{
  const {serialize}=await import('../src/backupfmt.js');
  const raw=JSON.parse(zlib.gunzipSync(backup).toString());
  raw.tables.subscriptions.push({...raw.tables.subscriptions[0],id:987654,user_id:424242,status:'EXPIRED',payment_id:null}); // orphan -> FK violation
  raw.header.counts.subscriptions++;
  const bad=zlib.gzipSync(serialize(raw.header,raw.tables,L.subkey('backup-mac-v1')));
  const before=(await L.q('select count(*)::int c from users')).rows[0].c,subs=(await L.q('select count(*)::int c from subscriptions')).rows[0].c;
  const I=await api('admin','POST','/api/admin/db/restore/inspect',undefined,{raw:bad});assert.equal(I.status,200);
  const R=await api('admin','POST','/api/admin/db/restore/confirm',{token:I.json.token,confirmText:'RESTORE',acknowledgeOlder:true});assert.ok(R.status>=400);
  assert.equal((await L.q('select count(*)::int c from users')).rows[0].c,before);assert.equal((await L.q('select count(*)::int c from subscriptions')).rows[0].c,subs);
  assert.equal((await api('admin','GET','/api/admin/plans')).status,200,'database still usable');
});
test('backup from a different ENC_KEY is rejected',async()=>{
  const {serialize}=await import('../src/backupfmt.js');
  const raw=JSON.parse(zlib.gunzipSync(backup).toString());
  const foreign=zlib.gzipSync(serialize(raw.header,raw.tables,crypto.randomBytes(32)));
  assert.equal((await api('admin','POST','/api/admin/db/restore/inspect',undefined,{raw:foreign})).json.error,'integrity_check_failed');
});
test('delete database: needs POST + typed confirmation, logs the action, re-creates the trial plan',async()=>{
  assert.equal((await api('admin','GET','/api/admin/db/delete')).status,404);
  assert.equal((await api('admin','POST','/api/admin/db/delete',{})).status,400);
  assert.equal((await api('u2','POST','/api/admin/db/delete',{confirmText:'DELETE DATABASE'})).status,403);
  const r=await api('admin','POST','/api/admin/db/delete',{confirmText:'DELETE DATABASE'});assert.equal(r.status,200);
  assert.equal((await L.q('select count(*)::int c from users')).rows[0].c,0);
  assert.equal((await L.q('select count(*)::int c from subscription_plans where is_trial')).rows[0].c,1);
  assert.equal((await L.q("select count(*)::int c from audit_logs where action='db_deleted'")).rows[0].c,1);
});
