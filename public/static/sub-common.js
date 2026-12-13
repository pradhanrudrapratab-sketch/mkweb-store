/* Shared helpers for /account and /checkout (no inline script needed for these). */
const $=id=>document.getElementById(id),H={'X-Requested-With':'mk','Content-Type':'application/json'};
const el=(t,c,x)=>{const e=document.createElement(t);if(c)e.className=c;if(x!=null)e.textContent=x;return e};
const toast=m=>{const t=$('toast');t.textContent=m;t.classList.add('show');clearTimeout(toast.i);toast.i=setTimeout(()=>t.classList.remove('show'),2200)};
const money=n=>'₹'+(n==null?'—':Number(n).toFixed(2).replace(/\.00$/,''));
const when=d=>d?new Date(d).toLocaleString(undefined,{day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'}):'—';
const day=d=>d?new Date(d).toLocaleDateString(undefined,{day:'numeric',month:'short',year:'numeric'}):'—';
const LABEL={ACTIVE:'Active',EXPIRED:'Expired',PENDING_PAYMENT:'Pending payment',PENDING:'Pending payment',QUEUED:'Queued',CANCELLED:'Cancelled',UNASSIGNED:'Unassigned',NONE:'No subscription',PAID:'Paid',FAILED:'Failed',MISMATCH:'Amount mismatch',ASSIGNED:'Applied'};
const badge=s=>el('span','badge '+s,LABEL[s]||s);
function remaining(d){let ms=new Date(d)-Date.now();if(ms<=0)return 'Expired';const m=Math.floor(ms/6e4),dd=Math.floor(m/1440),h=Math.floor(m%1440/60),mm=m%60;return (dd?dd+'d ':'')+(h||dd?h+'h ':'')+mm+'m'}
async function api(path,method='GET',body){
  const r=await fetch(path,{method,headers:H,body:body?JSON.stringify(body):undefined});
  if(r.status===401){location.href='/auth/discord?next=account';throw new Error('login')}
  const d=await r.json().catch(()=>({}));if(!r.ok){const e=new Error(d.message||d.error||'request_failed');e.data=d;throw e}return d}
/* apply the visitor's own theme colour only if they consented to storing it on the landing page */
try{if(localStorage.getItem('mk_consent')==='all'){const c=localStorage.getItem('mk_theme');if(/^#[0-9a-f]{6}$/i.test(c||'')){const n=parseInt(c.slice(1),16),l=.299*(n>>16)+.587*((n>>8)&255)+.114*(n&255),s=document.documentElement.style;s.setProperty('--accent',c);s.setProperty('--accent2',c);s.setProperty('--on-accent',l>150?'#0a0a0c':'#fff')}}}catch{}
