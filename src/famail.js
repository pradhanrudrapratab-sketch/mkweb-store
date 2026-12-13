// Pure helpers for reading FamPay/FamApp payment emails (no dependencies, unit-testable).
export const SENDER_DOMAINS=['famapp.in','fampay.in'];
export const domainOk=d=>{d=String(d||'').toLowerCase();return SENDER_DOMAINS.some(x=>d===x||d.endsWith('.'+x))};
const FAM='(?:[\\w.-]*\\.)?(?:famapp|fampay)\\.in(?=[\\s;>)]|$)';
const RX=[
  new RegExp('dkim=pass[^;]*header\\.[di]=@?'+FAM,'i'),
  new RegExp('dmarc=pass[^;]*header\\.from='+FAM,'i'),
  new RegExp('spf=pass[^;]*smtp\\.mailfrom=[^;\\s]*@'+FAM,'i'),
];
// Anti-spoofing: only trust the Authentication-Results added by Gmail itself (mx.google.com),
// and require a pass that is tied to a famapp.in / fampay.in domain.
export function trustedAuth(raw){
  const head=String(raw).split(/\r?\n\r?\n/)[0].replace(/\r?\n[ \t]+/g,' ');
  const m=head.match(/^Authentication-Results:\s*mx\.google\.com[^\r\n]*/mi);
  return !!m&&RX.some(r=>r.test(m[0]));
}
// Finds every rupee amount in the mail: "₹100", "₹ 100.01", "Rs. 1,000.50", "INR 50".
export function extractAmounts(text,html){
  const body=String(text||'')+' '+String(html||'').replace(/&#8377;|&#x20B9;|&rupee;/gi,'₹').replace(/&nbsp;/gi,' ').replace(/<[^>]+>/g,' ');
  const out=new Set();
  for(const m of body.matchAll(/(?:₹|Rs\.?|INR)\s*([\d,]+(?:\.\d{1,2})?)/gi)){
    const s=m[1].replace(/,/g,'');
    if(/^\d{1,7}(\.\d{1,2})?$/.test(s))out.add(s);
  }
  return [...out];
}
