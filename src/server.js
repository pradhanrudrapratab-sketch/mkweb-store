import express from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import cookieParser from 'cookie-parser';
import crypto from 'node:crypto';
import fs from 'node:fs';
import {db,q,sha,rand,enc,dec,audit,esc,settings,DEFAULTS,toPaise,fmt,newTxId,publicHost,mcPing,subkey} from './lib.js';
import {pollPanel,paymentTick} from './payments.js';
import {gate,syncDue} from './subs.js';
import {membershipTick} from './membership.js';
import {mountSubscriptionRoutes} from './routes.js';
import {EXPIRED_MSG,safeWebUrl,storeSlug} from './pure.js';

const BASE=process.env.BASE_URL||process.env.RENDER_EXTERNAL_URL,PROD=BASE?.startsWith('https');
const ADMINS=(process.env.ADMIN_DISCORD_IDS||'').split(',').map(s=>s.trim()).filter(Boolean);
const SUPER_EMAIL='mrkanha8868@gmail.com'; // hardcoded superadmin: needs a Discord-VERIFIED email
const isSuper=u=>!!u&&u.email_verified===true&&String(u.email||'').toLowerCase()===SUPER_EMAIL;
const isAdmin=u=>isSuper(u)||ADMINS.includes(u?.discord_id);
const app=express();app.set('trust proxy',1);
app.get('/health',(q,r)=>r.set('Cache-Control','no-store').type('json').send('{"uptime":'+Math.floor(process.uptime())+'}')); // before all middleware: tiny and fast
app.use(helmet({contentSecurityPolicy:{directives:{defaultSrc:["'self'"],scriptSrc:["'self'","'unsafe-inline'"],styleSrc:["'self'","'unsafe-inline'","https://fonts.googleapis.com"],fontSrc:["https://fonts.gstatic.com"],imgSrc:["'self'","https:","data:"],connectSrc:["'self'"]}}}));
app.use(rateLimit({windowMs:60000,limit:120}));
app.use(cookieParser());
app.use(express.json({limit:'20kb',verify:(r,_,b)=>{r.raw=b}}));
const A=fn=>(req,res,next)=>fn(req,res,next).catch(e=>{console.error(e);res.status(500).json({error:'server_error'})});

// ---------- user sessions (Discord) ----------
const cookieOpts={httpOnly:true,secure:PROD,sameSite:'lax',path:'/'};
const NEXT={plans:'/#plans',account:'/account'}; // fixed whitelist of post-login destinations (no open redirect)
async function sessionUser(req){const t=req.cookies.mk_s;if(!t)return null;
  const {rows:[u]}=await q('select u.* from sessions s join users u on u.id=s.user_id where s.token_hash=$1 and s.expires_at>now()',[sha(t)]);return u||null}
const needUser=A(async(req,res,next)=>{const u=await sessionUser(req);if(!u)return res.status(401).json({error:'login_required'});
  if(u.banned)return res.status(403).json({error:'banned'});
  if(req.method!=='GET'&&req.get('x-requested-with')!=='mk')return res.status(403).json({error:'csrf'}); // custom header + SameSite=Lax
  req.user=u;next()});
const needAdmin=(req,res,next)=>needUser(req,res,()=>isAdmin(req.user)?next():res.status(403).json({error:'forbidden'}));

app.get('/auth/discord',A(async(req,res)=>{
  const cu=await sessionUser(req); // already logged in: skip Discord (add ?force=1 to switch account)
  if(cu&&!cu.banned&&!req.query.force)return res.redirect(NEXT[req.query.next]||'/#panel');
  const state=rand(24),ver=rand(32);
  res.cookie('mk_o',JSON.stringify({state,ver,next:NEXT[req.query.next]?req.query.next:undefined}),{...cookieOpts,maxAge:600000});
  const p=new URLSearchParams({client_id:process.env.DISCORD_CLIENT_ID,redirect_uri:BASE+'/auth/callback',response_type:'code',scope:'identify email guilds.join',state,
    code_challenge:crypto.createHash('sha256').update(ver).digest('base64url'),code_challenge_method:'S256'});
  res.redirect('https://discord.com/oauth2/authorize?'+p);
}));
async function tryDiscordGuildJoin(userId,accessToken){
  try{
    const {rows:[tokenRow]}=await q("select value from settings where key='discord_bot_token_enc'");
    const cfg=await settings(),guildId=String(cfg.discord_guild_id||'');
    if(!tokenRow||!guildId)return false;
    const botToken=dec(tokenRow.value);
    const r=await fetch(`https://discord.com/api/v10/guilds/${guildId}/members/${userId}`,{
      method:'PUT',
      headers:{authorization:'Bot '+botToken,'content-type':'application/json'},
      body:JSON.stringify({access_token:accessToken})
    });
    if(r.status===201||r.status===204)return true; // 204 means the user was already a member.
    const detail=(await r.text()).slice(0,500);
    console.warn('[discord-auto-join] Discord returned',r.status,detail);
    return false;
  }catch(e){console.error('[discord-auto-join] failed:',e.message);return false}
}
app.get('/auth/callback',A(async(req,res)=>{
  let o;try{o=JSON.parse(req.cookies.mk_o)}catch{return res.status(400).send('Invalid login state')}
  res.clearCookie('mk_o');
  if(!req.query.code||req.query.state!==o.state)return res.status(400).send('Invalid login state');
  const tr=await fetch('https://discord.com/api/oauth2/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({client_id:process.env.DISCORD_CLIENT_ID,client_secret:process.env.DISCORD_CLIENT_SECRET,grant_type:'authorization_code',code:req.query.code,redirect_uri:BASE+'/auth/callback',code_verifier:o.ver})});
  if(!tr.ok)return res.status(400).send('Discord login failed');
  const {access_token}=await tr.json();
  const d=await (await fetch('https://discord.com/api/users/@me',{headers:{authorization:'Bearer '+access_token}})).json();
  if(!d.id||!d.email||!d.verified)return res.status(400).send('Your Discord account needs a verified email address.');
  const {rows:[u]}=await q(`insert into users(discord_id,username,email,email_verified) values($1,$2,$3,true)
    on conflict(discord_id) do update set username=$2,email=$3,email_verified=true,banned=case when lower($3)=$4 then false else users.banned end returning *`,[d.id,d.username,d.email,SUPER_EMAIL]);
  if(u.banned)return res.status(403).send('This account is banned.');
  await tryDiscordGuildJoin(d.id,access_token); // Join failure must never prevent account login.
  const t=rand(32);await q("insert into sessions values($1,$2,now()+interval '7 days')",[sha(t),u.id]);
  res.cookie('mk_s',t,{...cookieOpts,maxAge:7*864e5});res.redirect(NEXT[o.next]||'/#panel');
}));
app.post('/api/logout',needUser,A(async(req,res)=>{await q('delete from sessions where token_hash=$1',[sha(req.cookies.mk_s)]);res.clearCookie('mk_s');res.json({ok:true})}));
app.get('/api/me',A(async(req,res)=>{const u=await sessionUser(req);res.json(u&&!u.banned?{username:u.username,isAdmin:isAdmin(u)}:null)}));

// Single-use, 10-minute setup code. The panel redeems it server-to-server; the browser never supplies identity.
app.post('/api/me/onboarding-code',needUser,A(async(req,res)=>{
  const {rows:[p]}=await q('select status from panels where user_id=$1',[req.user.id]);
  if(p&&p.status==='BANNED')return res.status(403).json({error:'banned'});
  const code=rand(18);
  await q("insert into onboarding_codes values($1,$2,now()+interval '10 minutes')",[sha(code),req.user.id]);
  await audit('user:'+req.user.discord_id,'onboarding_code_issued',null);
  res.json({code,expiresInSeconds:600});
}));
app.post('/api/panel/redeem',rateLimit({windowMs:60000,limit:10}),A(async(req,res)=>{
  const {code,websiteUrl}=req.body||{};if(typeof code!=='string')return res.status(400).json({error:'bad_request'});
  const cx=await db.connect();
  try{
    await cx.query('begin');
    const c=(await cx.query('update onboarding_codes set used_at=now() where code_hash=$1 and used_at is null and expires_at>now() returning user_id',[sha(code)])).rows[0];
    if(!c){await cx.query('rollback');return res.status(400).json({error:'invalid_or_used_code'})}
    const u=(await cx.query('select * from users where id=$1',[c.user_id])).rows[0];
    if(u.banned){await cx.query('rollback');return res.status(403).json({error:'banned'})}
    const secret=rand(32);
    const p=(await cx.query(`insert into panels(user_id,owner_email,website_url,secret_enc) values($1,$2,$3,$4)
      on conflict(user_id) do update set secret_enc=$4,prev_secret_enc=null,website_url=coalesce($3,panels.website_url)
      where panels.status in('ACTIVE','REVOKED') returning id,status`,[u.id,u.email,/^https:\/\//.test(websiteUrl||'')?websiteUrl:null,enc(secret)])).rows[0];
    if(!p){await cx.query('rollback');return res.status(403).json({error:'panel_not_allowed'})}
    await cx.query("update panels set status='ACTIVE' where id=$1 and status='REVOKED'",[p.id]);
    await cx.query('commit');
    setImmediate(()=>audit('panel:'+p.id,'panel_authorized',p.id).catch(console.error)); // not awaited: DB client is held
    res.json({panelId:p.id,secret,ownerEmail:u.email}); // secret shown exactly once
  }catch(e){await cx.query('rollback');throw e}finally{cx.release()}
}));

// ---------- panel API (HMAC-signed, replay-protected) ----------
// signature = HMAC_SHA256(secret, `${ts}.${nonce}.${METHOD}.${originalUrl}.${sha256(body)}`) hex
const panelLimit=rateLimit({windowMs:60000,limit:120,keyGenerator:r=>r.get('x-panel-id')||r.ip});
const panelAuth=A(async(req,res,next)=>{
  const id=req.get('x-panel-id'),ts=+req.get('x-timestamp'),nonce=req.get('x-nonce'),sig=req.get('x-signature');
  if(!/^[0-9a-f-]{36}$/.test(id||'')||!nonce||nonce.length>64||!sig||!(Math.abs(Date.now()/1000-ts)<=60))return res.status(401).json({error:'bad_auth'});
  const {rows:[p]}=await q('select * from panels where id=$1',[id]);
  if(!p)return res.status(401).json({error:'bad_auth'});
  const msg=`${ts}.${nonce}.${req.method}.${req.originalUrl}.${sha(req.raw||'')}`;
  const keys=[dec(p.secret_enc)];if(p.prev_secret_enc&&p.prev_expires>new Date())keys.push(dec(p.prev_secret_enc));
  const ok=keys.some(k=>{const a=Buffer.from(crypto.createHmac('sha256',k).update(msg).digest('hex')),b=Buffer.from(sig);return a.length===b.length&&crypto.timingSafeEqual(a,b)});
  if(!ok)return res.status(401).json({error:'bad_auth'});
  if(p.status!=='ACTIVE')return res.status(403).json({error:'panel_'+p.status.toLowerCase()});
  const n=await q('insert into nonces(panel_id,nonce) values($1,$2) on conflict do nothing',[id,nonce]);
  if(!n.rowCount)return res.status(401).json({error:'replay'});
  q('update panels set last_seen=now() where id=$1',[id]);req.panel=p;next()});
const P=[panelLimit,panelAuth];

app.post('/api/panel/rotate-secret',P,A(async(req,res)=>{
  const s=rand(32);await q("update panels set prev_secret_enc=secret_enc,prev_expires=now()+interval '10 minutes',secret_enc=$2 where id=$1",[req.panel.id,enc(s)]);
  await audit('panel:'+req.panel.id,'secret_rotated',req.panel.id);res.json({secret:s});
}));
app.put('/api/panel/payment-config',P,A(async(req,res)=>{
  const {gmail,appPassword,upiId}=req.body||{};
  if(!/^[^@\s]+@gmail\.com$/i.test(gmail||'')||typeof appPassword!=='string'||appPassword.replace(/\s/g,'').length!==16||!/^[\w.\-]{2,}@[a-z]{2,}$/i.test(upiId||''))return res.status(400).json({error:'invalid_fields'});
  await q(`insert into payment_configs(panel_id,gmail,app_password_enc,upi_id,gmail_state) values($1,$2,$3,$4,'UNKNOWN')
    on conflict(panel_id) do update set gmail=$2,app_password_enc=$3,upi_id=$4,gmail_state='UNKNOWN',updated_at=now()`,[req.panel.id,gmail.toLowerCase(),enc(appPassword.replace(/\s/g,'')),upiId]);
  await audit('panel:'+req.panel.id,'payment_config_updated',req.panel.id);res.json({ok:true}); // never echoes the password
}));
app.get('/api/panel/payment-status',P,A(async(req,res)=>{
  const {rows:[c]}=await q('select gmail_state,gmail_note from payment_configs where panel_id=$1',[req.panel.id]);res.json({gmailState:c?.gmail_state||'NOT_CONFIGURED',gmailNote:c?.gmail_note||null})}));
app.put('/api/panel/server-info',P,A(async(req,res)=>{
  const b=req.body||{},port=Number(b.port||25565);
  if(typeof b.host!=='string'||!(port>0&&port<65536)||!(await publicHost(b.host)))return res.status(400).json({error:'invalid_server_address'});
  const url=v=>/^https:\/\/\S{3,300}$/.test(v||'')?v:null;
  await q(`insert into server_info(panel_id,name,host,port,description,discord_invite,website_url,logo_url) values($1,$2,$3,$4,$5,$6,$7,$8)
   on conflict(panel_id) do update set name=$2,host=$3,port=$4,description=$5,discord_invite=$6,website_url=$7,logo_url=$8,fail_count=0`,
   [req.panel.id,String(b.name||'').slice(0,60),b.host,port,String(b.description||'').slice(0,200),url(b.discordInvite),url(b.websiteUrl),url(b.logoUrl)]);
  pingOne(req.panel.id,b.host,port); // fire-and-forget: first status shows on the landing page within seconds
  res.json({ok:true}); // player counts are measured by Main, never accepted from the panel
}));
app.post('/api/panel/payments',P,A(async(req,res)=>{
  // Subscription enforcement (server-side): no active plan -> no new customer payment links. Existing transactions, /cheque and /start are unaffected.
  if(!(await gate(req.panel.user_id)))return res.status(403).json({error:EXPIRED_MSG,code:'subscription_expired',message:EXPIRED_MSG});
  const base=toPaise(req.body?.amount);
  if(base===null||base<100n||base>10000000n)return res.status(400).json({error:'invalid_amount',hint:'1.00 to 100000.00'});
  const {rows:[c]}=await q('select upi_id from payment_configs where panel_id=$1',[req.panel.id]);
  if(!c)return res.status(409).json({error:'payment_not_configured'});
  const cx=await db.connect();let r;
  try{await cx.query('begin');
    await cx.query("delete from transactions where created_at<now()-interval '30 days'"); // only old transaction rows
    r=await newTxId(cx,req.panel.id,base,new Date(Date.now()+10*60000));
    await cx.query('commit')}catch(e){await cx.query('rollback');throw e}finally{cx.release()}
  if(!r)return res.status(503).json({error:'amount_slots_exhausted'});
  const amt=fmt(r.payable),upi=`upi://pay?pa=${encodeURIComponent(c.upi_id)}&am=${amt}&cu=INR&tn=${r.id}`;
  await audit('panel:'+req.panel.id,'payment_created',req.panel.id,{id:r.id});
  res.status(201).json({transactionId:r.id,status:'PENDING',amount:amt,upiId:c.upi_id,paymentLink:upi,
    qrData:upi, // QR image is rendered by the panel from this UPI string; no external QR service is assumed
    expiresAt:new Date(Date.now()+10*60000).toISOString()});
}));
// Customer opened the payment page: start the 10-minute listening window (once).
app.post('/api/panel/payments/:id/start',P,A(async(req,res)=>{
  const r=await q("update transactions set listen_started_at=now(),expires_at=now()+interval '10 minutes' where id=$1 and panel_id=$2 and status='PENDING' and listen_started_at is null and expires_at>now() returning expires_at",[req.params.id,req.panel.id]);
  res.json({ok:true,expiresAt:r.rows[0]?.expires_at||null})}));
// Main-owned /cheque. Panel may only see its own transactions.
app.get('/cheque',P,A(async(req,res)=>{
  const id=String(req.query.value||'');if(!/^MK\d{8}[A-Z0-9]{4}$/.test(id))return res.status(400).json({error:'invalid_transaction_id'});
  const get=async()=>(await q('select id,status,payable_paise,expires_at,paid_at from transactions where id=$1 and panel_id=$2',[id,req.panel.id])).rows[0];
  let t=await get();if(!t)return res.status(404).json({error:'not_found'});
  if(t.status==='PENDING'){
    if(t.expires_at<=new Date()){await q("update transactions set status='EXPIRED' where id=$1 and status='PENDING'",[id])}
    else{await pollPanel(req.panel.id)}
    t=await get();
  }
  res.json({transactionId:t.id,status:t.status,amount:fmt(BigInt(t.payable_paise)),expiresAt:t.expires_at,paidAt:t.paid_at});
}));

// ---------- public ----------
app.get('/api/public/settings',A(async(req,res)=>{const s=await settings();res.json({discordInvite:s.discord_invite,sourceUrl:s.source_url,defaultAccent:s.default_accent})}));
// Webstore = the child panel's registered website_url (set when the panel was authorized). Visitors never get the raw panel id:
// they are sent through /go/<opaque slug>, which re-validates the URL and the panel status at click time.
const SLUGKEY=subkey('store-slug');
const webstoreOf=r=>{const u=safeWebUrl(r.store_url);return u?{available:true,host:new URL(u).host,url:'/go/'+storeSlug(SLUGKEY,r.panel_id)}:{available:false,host:null,url:null,reason:r.store_url?'invalid_url':'not_configured'}};
const gone=(res,code,msg)=>res.status(code).set('Cache-Control','no-store').type('html').send(`<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Webstore unavailable</title><body style="font:16px system-ui;background:#0a0a0c;color:#f4f4f6;display:grid;place-items:center;min-height:100vh;margin:0;text-align:center"><main><h1 style="font-size:1.4rem">${esc(msg)}</h1><p style="color:#9a9aa5">You can browse other servers on our website.</p><a style="color:#ff7a45" href="/#servers">Back to servers</a></main></body>`);
app.get('/go/:slug',A(async(req,res)=>{
  const slug=String(req.params.slug||'');
  if(!/^[0-9a-f]{20}$/.test(slug))return gone(res,404,'This webstore link is not valid.');
  const {rows}=await q('select id,status,website_url,last_seen from panels where website_url is not null');
  const p=rows.find(r=>storeSlug(SLUGKEY,r.id)===slug);
  if(!p)return gone(res,404,'This webstore link is not valid.');
  if(p.status!=='ACTIVE')return gone(res,503,'This webstore is currently unavailable.'); // suspended / banned / revoked: no reason is disclosed publicly
  if(!p.last_seen||Date.now()-new Date(p.last_seen)>3*864e5)return gone(res,503,'This webstore is currently offline.');
  const url=safeWebUrl(p.website_url);
  if(!url)return gone(res,503,'This webstore is currently unavailable.');
  res.set('Cache-Control','no-store').redirect(302,url);
}));
app.get('/api/servers',A(async(req,res)=>{
  // Every ACTIVE child panel that has pushed its server info is listed (status: online / offline / connecting).
  // Panels not heard from for 3 days are hidden so dead servers do not stay forever.
  const {rows}=await q(`select p.id panel_id,p.website_url store_url,s.name,s.host,s.port,s.description,s.discord_invite,s.website_url,s.logo_url,s.online,s.players_online,s.players_max,s.last_ok,s.last_checked,s.fail_count
    from server_info s join panels p on p.id=s.panel_id where p.status='ACTIVE' and s.host is not null and s.host<>'' and p.last_seen>now()-interval '3 days'
    order by s.online desc,s.players_online desc nulls last,s.name`);
  res.json({count:rows.length,servers:rows.map(r=>({name:r.name,ip:r.port===25565?r.host:`${r.host}:${r.port}`,description:r.description,discordInvite:r.discord_invite,websiteUrl:r.website_url,logoUrl:r.logo_url,webstore:webstoreOf(r),
    status:!r.last_checked?'connecting':(r.fail_count===0&&r.online?'online':'offline'),playersOnline:r.players_online,playersMax:r.players_max,lastSeen:r.last_ok}))});
}));
const page=(file,s,extra={})=>{let h=fs.readFileSync(new URL('../public/'+file,import.meta.url),'utf8');
  const m={TITLE:s.site_title,DESC:s.site_description,FAVICON:s.favicon_url||'data:,',OG_IMAGE:s.og_image_url,ACCENT:s.default_accent,BASE:BASE,...extra};
  return h.replace(/\{\{(\w+)\}\}/g,(_,k)=>k.endsWith('_RAW')?(m[k]??''):esc(m[k]))};
app.get('/',A(async(req,res)=>res.type('html').send(page('index.html',await settings()))));
app.get('/account',A(async(req,res)=>{const u=await sessionUser(req);if(!u)return res.redirect('/auth/discord?next=account');res.set('Cache-Control','no-store').type('html').send(page('account.html',await settings()))}));
app.get('/checkout/:id',A(async(req,res)=>{const u=await sessionUser(req);if(!u)return res.redirect('/auth/discord?next=account');res.set('Cache-Control','no-store').type('html').send(page('checkout.html',await settings(),{PAYMENT_ID:/^\d{1,12}$/.test(req.params.id)?req.params.id:'0'}))}));
app.get('/terms',A(async(req,res)=>res.type('html').send(page('terms.html',await settings(),{TERMS:(await settings()).terms}))));
app.use('/static',express.static(new URL('../public/static',import.meta.url).pathname,{maxAge:'1h'}));

// ---------- admin API ----------
const aud=(req,action,pid,d)=>audit('admin:'+req.user.discord_id,action,pid,d);
mountSubscriptionRoutes(app,{needUser,needAdmin,aud}); // subscriptions, membership payments, admin subscription + database tools
app.get('/api/admin/panels',needAdmin,A(async(req,res)=>{
  const {rows}=await q(`select u.id user_id,u.discord_id,u.username,u.email,u.banned,u.created_at joined,p.id panel_id,p.status,p.owner_email,p.website_url,p.last_seen,
    s.name,s.host,s.port,s.online,s.players_online,s.players_max,s.motd,s.fail_count,s.last_ok,s.website_url server_site,s.discord_invite,c.gmail_state,c.gmail_note
    from users u left join panels p on p.user_id=u.id left join server_info s on s.panel_id=p.id left join payment_configs c on c.panel_id=p.id
    order by coalesce(p.created_at,u.created_at) desc`);res.json(rows)}));
app.get('/admin',A(async(req,res)=>{
  const u=await sessionUser(req);if(!u)return res.redirect('/auth/discord');
  if(u.banned||!isAdmin(u))return res.status(403).send('Forbidden');
  res.set('Cache-Control','no-store').type('html').send(fs.readFileSync(new URL('../public/admin.html',import.meta.url),'utf8'))}));
const STATES={revoke:'REVOKED',suspend:'SUSPENDED',ban:'BANNED',restore:'ACTIVE'};
app.post('/api/admin/panels/:id/:action',needAdmin,A(async(req,res)=>{
  const st=STATES[req.params.action];if(!st)return res.status(404).json({error:'unknown_action'});
  const own=(await q('select u.email,u.email_verified from panels p join users u on u.id=p.user_id where p.id=$1',[req.params.id])).rows[0];
  if(own&&isSuper(own)&&st!=='ACTIVE')return res.status(400).json({error:'cannot_restrict_superadmin'});
  const {rows:[p]}=await q('update panels set status=$2 where id=$1 returning user_id',[req.params.id,st]);if(!p)return res.status(404).json({error:'not_found'});
  if(st==='BANNED')await q('update users set banned=true where id=$1',[p.user_id]);
  if(st==='ACTIVE')await q('update users set banned=false where id=$1',[p.user_id]);
  await aud(req,'panel_'+req.params.action,req.params.id,{reason:String(req.body?.reason||'').slice(0,300)});res.json({ok:true,status:st}); // no data is deleted
}));
app.get('/api/admin/settings',needAdmin,A(async(req,res)=>{
  const s=await settings();
  const {discord_bot_token_enc,...safeSettings}=s;
  const {rows:[tokenRow]}=await q("select value from settings where key='discord_bot_token_enc'");
  res.json({...safeSettings,discord_bot_token_configured:!!tokenRow});
}));
app.put('/api/admin/settings',needAdmin,A(async(req,res)=>{
  for(const k of Object.keys(DEFAULTS)){if(typeof req.body?.[k]!=='string')continue;const v=req.body[k].slice(0,20000);
    if(['discord_invite','source_url','favicon_url','og_image_url'].includes(k)&&v&&!/^https:\/\//.test(v))return res.status(400).json({error:'invalid_'+k});
    if(k==='discord_guild_id'&&v&&!/^\d{17,20}$/.test(v))return res.status(400).json({error:'invalid_discord_guild_id'});
    if(k==='default_accent'&&!/^#[0-9a-f]{6}$/i.test(v))return res.status(400).json({error:'invalid_color'});
    if(k==='subscription_enforcement'&&!['on','off'].includes(v))return res.status(400).json({error:'invalid_value'});
    await q('insert into settings values($1,$2) on conflict(key) do update set value=$2',[k,v])}
  const botToken=req.body?.discord_bot_token;
  if(typeof botToken==='string'&&botToken.trim()){
    if(botToken.trim().length>300)return res.status(400).json({error:'invalid_discord_bot_token'});
    await q('insert into settings(key,value) values($1,$2) on conflict(key) do update set value=$2',['discord_bot_token_enc',enc(botToken.trim())]);
  }
  await aud(req,'settings_updated',null);res.json({ok:true})}));
app.get('/api/admin/audit',needAdmin,A(async(req,res)=>res.json((await q('select * from audit_logs order by id desc limit 200')).rows)));

// ---------- background jobs ----------
async function pingOne(panelId,host,port){
  try{const r=await mcPing(host,port);
    await q('update server_info set online=true,players_online=$2,players_max=$3,motd=$4,fail_count=0,last_ok=now(),last_checked=now() where panel_id=$1',[panelId,r.online,r.max,r.motd.slice(0,200)])}
  catch{await q('update server_info set fail_count=fail_count+1,last_checked=now(),online=false where panel_id=$1',[panelId]).catch(console.error)}
}
async function healthTick(){
  const {rows}=await q("select s.* from server_info s join panels p on p.id=s.panel_id where p.status='ACTIVE'");
  await Promise.all(rows.map(s=>pingOne(s.panel_id,s.host,s.port)));
}
setInterval(()=>paymentTick().catch(console.error),15000);
setInterval(()=>healthTick().catch(console.error),60000);
setInterval(()=>syncDue().catch(console.error),30000); // expire finished plans, activate queued ones
setInterval(()=>membershipTick().catch(console.error),20000); // verify open membership orders, finish any interrupted activation
setTimeout(()=>{syncDue().catch(console.error);membershipTick().catch(console.error)},3000);
app.use((err,req,res,next)=>{ // body-parser errors (oversized upload, bad JSON) as clean JSON
  if(err?.type==='entity.too.large')return res.status(413).json({error:'file_too_large',message:'The upload is larger than allowed.'});
  if(err?.type==='entity.parse.failed')return res.status(400).json({error:'bad_request'});
  console.error(err);res.status(500).json({error:'server_error'})});
app.listen(process.env.PORT||3000,()=>console.log('Main Panel up'));
