// Pure helpers (no database, no network, no framework) so the risky logic can be unit-tested in isolation.
import crypto from 'node:crypto';

export const DAY=86400000;
export const EXPIRED_MSG='Your subscription has expired. Please renew your plan to continue.';
export class AppError extends Error{constructor(code,status=400,message){super(message||code);this.code=code;this.status=status}}

// ---------- money (integer paise, never floats) ----------
export const toPaise=s=>{if(!/^\d{1,7}(\.\d{1,2})?$/.test(String(s)))return null;const[a,b='']=String(s).split('.');return BigInt(a)*100n+BigInt(b.padEnd(2,'0'))};
export const fmt=p=>`${p/100n}.${String(p%100n).padStart(2,'0')}`;
// Gateway JSON numbers (e.g. 1.02) -> integer paise. Rejects NaN, negatives and more than 2 decimals.
export function numToPaise(v){
  if(typeof v==='string'&&/^\d{1,7}(\.\d{1,2})?$/.test(v))v=Number(v);
  if(typeof v!=='number'||!Number.isFinite(v)||v<0||v>1e7)return null;
  const p=Math.round(v*100);return Math.abs(v*100-p)<1e-6?p:null;
}
export const paiseStr=n=>fmt(BigInt(n));

// ---------- URLs ----------
// Only http(s) links to public hosts may be used as redirect targets (blocks javascript:, data:, file:, credentials, loopback/private IPs).
export function safeWebUrl(u){
  if(typeof u!=='string'||u.length<8||u.length>2048||/[\s\u0000-\u001f\u007f]/.test(u))return null;
  let x;try{x=new URL(u)}catch{return null}
  if(x.protocol!=='https:'&&x.protocol!=='http:')return null;
  if(x.username||x.password)return null;
  const h=x.hostname.toLowerCase();
  if(!h||h.includes('[')||h.includes(':'))return null; // IPv6 literals are not accepted
  if(h==='localhost'||/\.(localhost|local|internal|lan)$/.test(h)||!h.includes('.'))return null;
  if(/^\d+\.\d+\.\d+\.\d+$/.test(h)&&/^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(h))return null;
  return x.href;
}
// Opaque public identifier for a panel (HMAC, so the real panel UUID is never exposed on the landing page).
export const storeSlug=(subkey,panelId)=>crypto.createHmac('sha256',subkey).update('store:'+panelId).digest('hex').slice(0,20);

// ---------- membership gateway ----------
export const GATEWAY_BASE='https://mrkrishna-payment-api-jatd.onrender.com';
const GATEWAY_HOST_RX=/^mrkrishna-payment-api[a-z0-9-]*\.onrender\.com$/i;
export function gatewayLink(u){
  if(typeof u!=='string'||u.length>600)return null;
  let x;try{x=new URL(u)}catch{return null}
  if(x.protocol!=='https:'||x.username||x.password||!GATEWAY_HOST_RX.test(x.hostname))return null;
  return x.href;
}
const bad=(code,note)=>({ok:false,code,note:note||code});
// /link response. `amount` is the unique payable amount (requested + small paise offset, same scheme as the panel gateway);
// `requested_amount` must equal the plan price we asked for.
export function parseLinkResponse(j,pricePaise){
  if(!j||typeof j!=='object'||Array.isArray(j))return bad('invalid_response');
  if(j.success!==true)return bad('gateway_rejected');
  const txId=typeof j.transaction_id==='string'?j.transaction_id:'';
  if(!/^[A-Za-z0-9_-]{6,64}$/.test(txId))return bad('invalid_transaction_id');
  const req=numToPaise(j.requested_amount),amt=numToPaise(j.amount);
  if(req!==pricePaise)return bad('requested_amount_mismatch');
  if(amt===null||amt<pricePaise||amt>pricePaise+100)return bad('amount_out_of_range');
  if(j.currency!==undefined&&j.currency!=='INR')return bad('invalid_currency');
  const pay=gatewayLink(j.payment_link);if(!pay)return bad('invalid_payment_link');
  const qr=j.qr_link==null?null:gatewayLink(j.qr_link);if(j.qr_link!=null&&!qr)return bad('invalid_qr_link');
  return {ok:true,txId,payablePaise:amt,paymentLink:pay,qrLink:qr};
}
// /cheque response -> what we are allowed to conclude. Only state==='PAID' may ever activate a subscription.
export function parseChequeResponse(j,pay){
  if(!j||typeof j!=='object'||Array.isArray(j))return {state:'INVALID',note:'invalid_response'};
  if(j.success!==true)return {state:'INVALID',note:'gateway_reported_failure'};
  if(j.transaction_id!==pay.gateway_tx_id)return {state:'INVALID',note:'transaction_id_mismatch'};
  const st=String(j.status??'').toUpperCase();
  if(st==='PAID'||j.payment_confirmed===true){
    if(st!=='PAID'||j.payment_confirmed!==true)return {state:'PENDING',note:'inconsistent_gateway_state'};
    const amt=numToPaise(j.amount);
    if(amt===null||BigInt(amt)!==BigInt(pay.payable_paise))return {state:'MISMATCH',note:'amount_mismatch',confirmedPaise:amt};
    return {state:'PAID',note:null,confirmedPaise:amt};
  }
  if(['FAILED','CANCELLED','CANCELED','REJECTED'].includes(st))return {state:'FAILED',note:'gateway_'+st.toLowerCase()};
  if(['EXPIRED','TIMEOUT'].includes(st))return {state:'EXPIRED',note:'gateway_expired'};
  return {state:'PENDING',note:null};
}

// ---------- plans ----------
export function validatePlan(b,{partial=false,isTrial=false}={}){
  b=b&&typeof b==='object'?b:{};const out={},err=[];
  if(!partial||b.name!==undefined){const n=String(b.name??'').trim();n.length<1||n.length>80?err.push('invalid_name'):out.name=n}
  if(!partial||b.description!==undefined){const d=String(b.description??'').trim();d.length>500?err.push('invalid_description'):out.description=d}
  if(!isTrial&&(!partial||b.price!==undefined)){const p=toPaise(String(b.price??''));p===null||p<100n||p>10000000n?err.push('invalid_price'):out.price_paise=p}
  if(!isTrial&&(!partial||b.durationDays!==undefined)){const n=Number(b.durationDays);Number.isInteger(n)&&n>=1&&n<=3650?out.duration_days=n:err.push('invalid_duration')}
  if(b.isActive!==undefined){typeof b.isActive==='boolean'?out.is_active=b.isActive:err.push('invalid_is_active')}
  if(b.sortOrder!==undefined){const n=Number(b.sortOrder);Number.isInteger(n)&&Math.abs(n)<=1000?out.sort_order=n:err.push('invalid_sort_order')}
  return {out,err};
}

// ---------- subscription queue state machine ----------
// Input: the user's ACTIVE and QUEUED rows. Output: the final state of every row that changes.
// Rules: one ACTIVE at a time. When the active plan expires, the next queued plan (oldest first) starts at the
// moment the previous one ended and receives its full purchased duration. With nothing active, the first queued
// plan starts now. Any queued plan whose whole window has already passed is marked EXPIRED.
export function computeSync(rows,nowMs){
  const ms=d=>d==null?null:+new Date(d);
  const st=new Map(rows.map(r=>[r.id,{id:r.id,status:r.status,duration_days:r.duration_days,queued_at:ms(r.queued_at)??0,starts_at:ms(r.starts_at),expires_at:ms(r.expires_at),ended_at:null,end_reason:null}]));
  const orig=new Map(rows.map(r=>[r.id,r.status]));
  const queue=[...st.values()].filter(r=>r.status==='QUEUED').sort((a,b)=>a.queued_at-b.queued_at||a.id-b.id);
  let act=[...st.values()].filter(r=>r.status==='ACTIVE').sort((a,b)=>b.expires_at-a.expires_at)[0]||null;
  for(const dup of st.values())if(dup.status==='ACTIVE'&&dup!==act){dup.status='EXPIRED';dup.ended_at=Math.min(dup.expires_at,nowMs);dup.end_reason='duplicate_active'}
  let anchor=null;
  for(let i=0;i<1000;i++){
    if(act&&act.expires_at>nowMs)break;
    if(act){act.status='EXPIRED';act.ended_at=act.expires_at;act.end_reason='expired';anchor=act.expires_at;act=null}
    const nx=queue.shift();if(!nx)break;
    nx.status='ACTIVE';nx.starts_at=anchor??nowMs;nx.expires_at=nx.starts_at+nx.duration_days*DAY;act=nx;
  }
  const iso=v=>v==null?null:new Date(v).toISOString();
  const updates=[...st.values()].filter(r=>r.status!==orig.get(r.id)).map(r=>({id:r.id,status:r.status,starts_at:iso(r.starts_at),expires_at:iso(r.expires_at),ended_at:iso(r.ended_at),end_reason:r.end_reason}));
  updates.sort((a,b)=>(a.status==='ACTIVE')-(b.status==='ACTIVE')); // free the single ACTIVE slot before taking it
  return {updates,activeId:act&&act.expires_at>nowMs?act.id:null};
}
