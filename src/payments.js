import {ImapFlow} from 'imapflow';
import {simpleParser} from 'mailparser';
import {db,q,dec,toPaise} from './lib.js';
import {domainOk,trustedAuth,extractAmounts} from './famail.js';
const busy=new Set();
const setState=(id,s,note=null)=>q('update payment_configs set gmail_state=$2,gmail_note=$3 where panel_id=$1',[id,s,note&&String(note).slice(0,300)]);

// One mailbox session per owner; matches ALL of that owner's pending orders in a single pass.
export async function pollPanel(panelId){
  if(busy.has(panelId))return;busy.add(panelId);
  const tag='[pay '+String(panelId).slice(0,8)+']';
  try{
    const {rows:[c]}=await q('select * from payment_configs where panel_id=$1',[panelId]);if(!c)return;
    const {rows:pend}=await q("select created_at from transactions where panel_id=$1 and status='PENDING' and expires_at>now()",[panelId]);
    if(!pend.length)return;
    const cli=new ImapFlow({host:'imap.gmail.com',port:993,secure:true,auth:{user:c.gmail,pass:dec(c.app_password_enc)},logger:false});
    cli.on('error',()=>{});
    try{await cli.connect()}catch(e){
      console.error(tag,'gmail login failed:',e.responseText||e.message);
      await setState(panelId,e.authenticationFailed?'AUTH_FAILED':c.gmail_state,'Gmail login failed: '+(e.responseText||e.message));return}
    try{
      const lock=await cli.getMailboxLock('INBOX');
      try{
        const since=new Date(Math.min(...pend.map(t=>+new Date(t.created_at)))-60000);
        const uids=(await cli.search({or:[{from:'famapp'},{from:'fampay'}],since},{uid:true})||[]).slice(-50);
        let seen=0,badAuth=0,badFrom=0,noAmt=0,noMatch=0,paid=0;
        for(const uid of uids){
          const m=await cli.fetchOne(uid,{source:true},{uid:true});if(!m||!m.source)continue;seen++;
          if(!trustedAuth(m.source.toString('utf8'))){badAuth++;continue}
          const mail=await simpleParser(m.source);
          const from=(mail.from?.value?.[0]?.address||'').toLowerCase();
          if(!domainOk(from.split('@')[1])||!mail.messageId||!mail.date){badFrom++;continue}
          const amts=extractAmounts(mail.text,mail.html).map(a=>toPaise(a)).filter(p=>p!==null);
          if(!amts.length){noAmt++;continue}
          const cx=await db.connect();let hit=false;
          try{
            await cx.query('begin');
            for(const paise of amts){
              // 1 min / 2 min tolerance for clock differences between FamPay's mail server and ours
              const t=(await cx.query("select id from transactions where panel_id=$1 and payable_paise=$2 and status='PENDING' and $3>=created_at-interval '1 minute' and $3<=expires_at+interval '2 minutes' for update",[panelId,paise,mail.date])).rows[0];
              if(!t)continue;
              const ins=await cx.query('insert into processed_emails(panel_id,message_id,tx_id) values($1,$2,$3) on conflict do nothing returning 1',[panelId,mail.messageId,t.id]);
              if(ins.rowCount){await cx.query("update transactions set status='SUCCESS',paid_at=now() where id=$1",[t.id]);hit=true;console.log(tag,'payment matched',t.id)}
              break;
            }
            await cx.query('commit');
          }catch(e){await cx.query('rollback');throw e}finally{cx.release()}
          if(hit)paid++;else noMatch++;
        }
        const note=`Last check: ${seen} FamPay mail(s) found; ${paid} matched, ${noMatch} had no pending order for that amount/time, ${badAuth} failed sender verification, ${badFrom} wrong sender, ${noAmt} had no readable amount.`;
        console.log(tag,note);
        await setState(panelId,'CONNECTED',note);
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
