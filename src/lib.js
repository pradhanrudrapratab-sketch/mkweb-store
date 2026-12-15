import crypto from 'node:crypto';
import net from 'node:net';
import dns from 'node:dns/promises';
import {PGlite} from '@electric-sql/pglite';
import {migrate} from './migrations.js';
import {toPaise,fmt} from './pure.js';
// Embedded Postgres (WASM) kept in a temp folder. Data may vanish on restart/redeploy - by design.
const pgl=new PGlite(process.env.DB_DIR||'/tmp/mk-db');
await pgl.waitReady;
await migrate(pgl); // schema.sql is migration 1; later migrations extend it without touching existing rows
let tail=Promise.resolve();
const lock=()=>{let rel;const p=new Promise(r=>rel=r),prev=tail;tail=prev.then(()=>p);return prev.then(()=>rel)};
const norm=a=>(a||[]).map(v=>typeof v==='bigint'?v.toString():(v&&typeof v==='object'&&!(v instanceof Date)?JSON.stringify(v):v));
const run=async(s,p)=>{if(!p&&/^\s*(begin|commit|rollback|savepoint|release)/i.test(s)){await pgl.exec(s);return{rows:[],rowCount:0}}
  const r=await pgl.query(s,norm(p));return{rows:r.rows,rowCount:r.affectedRows??r.rows.length}};
// One connection: every query (or whole transaction via db.connect) is serialized. Do not call q() while holding a client.
export const q=async(s,p)=>{const rel=await lock();try{return await run(s,p)}finally{rel()}};
export const db={connect:async()=>{const rel=await lock();return{query:(s,p)=>run(s,p),release:rel}}};
// Runs fn(client) in one transaction. Never call q() inside fn (single serialized connection).
export async function tx(fn){const cx=await db.connect();try{await cx.query('begin');const r=await fn(cx);await cx.query('commit');return r}catch(e){await cx.query('rollback').catch(()=>{});throw e}finally{cx.release()}}
const K=process.env.ENC_KEY||'';
if(!K)throw new Error('ENC_KEY is required');
const KEY=/^[0-9a-f]{64}$/i.test(K)?Buffer.from(K,'hex'):crypto.createHash('sha256').update(K).digest();
// Purpose-bound keys derived from ENC_KEY (backup integrity MAC, opaque public store ids). The raw key is never exported.
export const subkey=l=>crypto.createHmac('sha256',KEY).update('mk:'+l).digest();
export const KEY_FORMAT=/^[0-9a-f]{64}$/i.test(K)?'hex64':'passphrase-sha256';
export const sha=s=>crypto.createHash('sha256').update(s).digest('hex');
export const rand=n=>crypto.randomBytes(n).toString('base64url');
export function enc(t){const iv=crypto.randomBytes(12),c=crypto.createCipheriv('aes-256-gcm',KEY,iv);const ct=Buffer.concat([c.update(t,'utf8'),c.final()]);return Buffer.concat([iv,c.getAuthTag(),ct]).toString('base64')}
export function dec(b){const x=Buffer.from(b,'base64'),d=crypto.createDecipheriv('aes-256-gcm',KEY,x.subarray(0,12));d.setAuthTag(x.subarray(12,28));return Buffer.concat([d.update(x.subarray(28)),d.final()]).toString('utf8')}
export const audit=(actor,action,panel_id,detail={})=>q('insert into audit_logs(actor,action,panel_id,detail) values($1,$2,$3,$4)',[actor,action,panel_id,detail]);
export const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export const DEFAULTS={discord_invite:'',discord_guild_id:'',source_url:'',terms:'Terms and Conditions have not been published yet.',site_title:'MrKrishna Webstore',site_description:'Create your own digital webstore with a built-in payment gateway.',favicon_url:'',og_image_url:'',default_accent:'#ff3b3b',subscription_enforcement:'on'};
export async function settings(){const {rows}=await q('select * from settings');return {...DEFAULTS,...Object.fromEntries(rows.map(r=>[r.key,r.value]))}}
// Integer-paise helpers live in pure.js (unit-tested); re-exported so existing imports keep working.
export {toPaise,fmt};
export async function newTxId(client,panelId,base,expires){
  for(let i=0;i<20;i++){
    const d=new Date().toISOString().slice(0,10).replace(/-/g,'');
    const al='ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';let r='';for(let k=0;k<4;k++)r+=al[crypto.randomInt(36)];
    const id='MK'+d+r;
    for(let inc=0n;inc<100n;inc++){ // +0.01 steps, max 99 per panel+amount
      await client.query('savepoint a');
      try{await client.query('insert into transactions(id,panel_id,base_paise,payable_paise,expires_at) values($1,$2,$3,$4,$5)',[id,panelId,base,base+inc,expires]);await client.query('release a');return {id,payable:base+inc}}
      catch(e){await client.query('rollback to a');if(e.code!=='23505')throw e;
        if(String(e.constraint).includes('pkey'))break; // id collision -> new id
      }
    }
    if(i===19)break;
  }
  return null; // exhausted
}
// SSRF guard: only public IPs may be pinged.
export async function publicHost(h){
  if(!/^[a-z0-9.-]{1,253}$/i.test(h))return false;
  try{const a=await dns.lookup(h);const ip=a.address;
    return !(/^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)||ip==='::1'||/^f[cd]/i.test(ip)||/^fe80/i.test(ip))}catch{return false}
}
const vi=n=>{const b=[];do{let x=n&127;n>>>=7;if(n)x|=128;b.push(x)}while(n);return Buffer.from(b)};
const pk=b=>Buffer.concat([vi(b.length),b]);
const rv=(b,o)=>{let v=0,s=0,i=o;for(;;){if(i>=b.length)return null;const x=b[i++];v|=(x&127)<<s;if(!(x&128))return[v,i];s+=7}};
const flat=d=>typeof d==='string'?d:(d?.text||'')+(d?.extra||[]).map(flat).join('');
export function mcPing(host,port=25565,t=4000){return new Promise((ok,no)=>{
  const s=net.connect({host,port,timeout:t});let buf=Buffer.alloc(0);
  const h=Buffer.from(host),p=Buffer.alloc(2);p.writeUInt16BE(port);
  s.on('connect',()=>s.write(Buffer.concat([pk(Buffer.concat([vi(0),vi(765),vi(h.length),h,p,vi(1)])),pk(vi(0))])));
  s.on('data',d=>{buf=Buffer.concat([buf,d]);const L=rv(buf,0);if(!L)return;if(buf.length<L[1]+L[0])return;
    const id=rv(buf,L[1]),n=rv(buf,id[1]);if(!n||buf.length<n[1]+n[0])return;
    try{const j=JSON.parse(buf.subarray(n[1],n[1]+n[0]).toString());s.destroy();ok({online:j.players?.online??0,max:j.players?.max??0,motd:flat(j.description)})}catch(e){s.destroy();no(e)}});
  s.on('timeout',()=>{s.destroy();no(new Error('timeout'))});s.on('error',no);
})}
