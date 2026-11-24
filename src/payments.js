import {ImapFlow} from 'imapflow';
import {simpleParser} from 'mailparser';
import {db,q,dec,toPaise} from './lib.js';
export const SENDER='no-reply@famapp.in'; // fixed, not user-editable
const AMOUNT_RE=new RegExp(process.env.FAMPAY_AMOUNT_REGEX||'₹\\s?([\\d,]+\\.\\d{2})');
const busy=new Set();
const setState=(id,s)=>q('update payment_configs set gmail_state=$2 where panel_id=$1',[id,s]);

// One mailbox session per owner; matches ALL of that owner's pending orders in a single pass.
export async function pollPanel(panelId){
  if(busy.has(panelId))return;busy.add(panelId);
  try{
    const {rows:[c]}=await q('select * from payment_configs where panel_id=$1',[panelId]);if(!c)return;
    const {rows:pend}=await q("select created_at from transactions where panel_id=$1 and status='PENDING' and expires_at>now()",[panelId]);
    if(!pend.length)return;
    const cli=new ImapFlow({host:'imap.gmail.com',port:993,secure:true,auth:{user:c.gmail,pass:dec(c.app_password_enc)},logger:false});
    try{await cli.connect()}catch{await setState(panelId,'AUTH_FAILED');return}
    try{
      const lock=await cli.getMailboxLock('INBOX');
      try{
        if(c.gmail_state==='AUTH_FAILED'||c.gmail_state==='UNKNOWN')await setState(panelId,'AWAITING');
        const since=new Date(Math.min(...pend.map(t=>+new Date(t.created_at)))-60000);
        const uids=(await cli.search({from:SENDER,since},{uid:true})||[]).slice(-50);
        for(const uid of uids){
          const m=await cli.fetchOne(uid,{source:true},{uid:true});
          const raw=m.source.toString('utf8'),head=raw.split(/\r?\n\r?\n/)[0];
          const ar=(head.match(/^Authentication-Results:[\s\S]*?(?=^\S)/mi)||[''])[0];
          // anti-spoofing: DKIM must pass for the famapp.in domain
          if(!/dkim=pass/i.test(ar)||!/header\.[di]=\S*famapp\.in/i.test(ar))continue;
          const mail=await simpleParser(m.source);
          if(mail.from?.value?.[0]?.address?.toLowerCase()!==SENDER||!mail.messageId||!mail.date)continue;
          await setState(panelId,'CONNECTED');
          const mt=(mail.text||'').match(AMOUNT_RE);if(!mt)continue;
          const paise=toPaise(mt[1].replace(/,/g,''));if(paise===null)continue;
          const cx=await db.connect();
          try{
            await cx.query('begin');
            const t=(await cx.query("select id from transactions where panel_id=$1 and payable_paise=$2 and status='PENDING' and $3>=created_at and $3<=expires_at for update",[panelId,paise,mail.date])).rows[0];
            if(t){
              const ins=await cx.query('insert into processed_emails(panel_id,message_id,tx_id) values($1,$2,$3) on conflict do nothing returning 1',[panelId,mail.messageId,t.id]);
              if(ins.rowCount)await cx.query("update transactions set status='SUCCESS',paid_at=now() where id=$1",[t.id]);
            }
            await cx.query('commit');
          }catch(e){await cx.query('rollback');throw e}finally{cx.release()}
        }
      }finally{lock.release()}
    }finally{await cli.logout().catch(()=>{})}
  }catch(e){console.error('poll',panelId,e.message)}finally{busy.delete(panelId)}
}
export async function paymentTick(){
  await q("update transactions set status='EXPIRED' where status='PENDING' and expires_at<=now()");
  const {rows}=await q("select distinct t.panel_id from transactions t join panels p on p.id=t.panel_id where t.status='PENDING' and p.status='ACTIVE'");
  for(const r of rows)pollPanel(r.panel_id);
  await q("delete from nonces where seen_at<now()-interval '10 minutes'");
}
