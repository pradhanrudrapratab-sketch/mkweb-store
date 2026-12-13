// Membership payments via the MrKrishna Payment API. Completely separate from the child-panel customer
// payment system (src/payments.js, table "transactions", Gmail/IMAP/FamPay): own table, own verification, own states.
// Browser input is never trusted: the gateway is only ever called server-side and activation only happens
// after /cheque confirms success + payment_confirmed + status PAID + matching transaction id + matching amount.
import {q,tx} from './lib.js';
import {AppError,GATEWAY_BASE,parseLinkResponse,parseChequeResponse,fmt} from './pure.js';
import {assignPaid} from './subs.js';

const N=v=>v==null?null:Number(v);
const LINK_TIMEOUT=45000,CHEQUE_TIMEOUT=25000; // Render free instances cold-start slowly; keep timeouts finite but generous

async function gw(path,params,timeoutMs){
  let res,text;
  try{
    res=await fetch(GATEWAY_BASE+path+'?'+new URLSearchParams(params),{method:'GET',headers:{accept:'application/json'},signal:AbortSignal.timeout(timeoutMs),redirect:'error'});
    text=await res.text();
  }catch(e){throw new AppError('gateway_unavailable',502,'The payment gateway is not reachable right now. Please try again in a moment.')}
  if(text.length>200000)throw new AppError('gateway_invalid_response',502);
  let json=null;try{json=JSON.parse(text)}catch{}
  if(res.status>=500)throw new AppError('gateway_unavailable',502,'The payment gateway is not reachable right now. Please try again in a moment.');
  return {status:res.status,json};
}

const MSG={
  PENDING:'Waiting for your payment. Pay using the link or QR code, then press "Check payment status".',
  PAID_ASSIGNED:'Payment confirmed. Your plan has been applied.',
  PAID_WAITING:'Payment confirmed. Your plan is being applied - you do not need to pay again.',
  FAILED:'The gateway reports this payment as failed. No plan was activated.',
  EXPIRED:'This payment link has expired. If you already paid, press "Check payment status"; otherwise start a new purchase.',
  MISMATCH:'A payment was reported but the amount does not match this order, so no plan was activated. Contact support with your transaction ID.'};

export async function paymentView(id,userId=null){
  const {rows:[p]}=await q(`select m.*,s.id sub_id,s.status sub_status,s.expires_at sub_expires,s.starts_at sub_starts from membership_payments m left join subscriptions s on s.payment_id=m.id where m.id=$1${userId?' and m.user_id=$2':''}`,userId?[id,userId]:[id]);
  if(!p)return null;
  const key=p.status==='PAID'?(p.assignment_status==='ASSIGNED'?'PAID_ASSIGNED':'PAID_WAITING'):p.status;
  return {id:N(p.id),planName:p.plan_name,durationDays:p.plan_duration_days,amount:N(p.expected_paise)/100,payable:N(p.payable_paise)/100,transactionId:p.gateway_tx_id,
    paymentLink:p.payment_link,qrLink:p.qr_link,status:p.status,assignment:p.assignment_status,createdAt:p.created_at,paidAt:p.paid_at,lastCheckedAt:p.last_checked_at,
    subscription:p.sub_id?{id:N(p.sub_id),status:p.sub_status,startsAt:p.sub_starts,expiresAt:p.sub_expires}:null,message:MSG[key]};
}

export async function createPayment(userId,planId){
  const plan=(await q('select * from subscription_plans where id=$1',[planId])).rows[0];
  if(!plan||!plan.is_active)throw new AppError('plan_not_available',404);
  if(plan.is_trial)throw new AppError('use_trial_endpoint',400);
  const price=BigInt(plan.price_paise);
  if(price<100n)throw new AppError('plan_not_purchasable',400);
  const reuse=(await q("select id from membership_payments where user_id=$1 and plan_id=$2 and expected_paise=$3 and status='PENDING' and created_at>now()-interval '5 minutes' order by id desc limit 1",[userId,plan.id,price])).rows[0];
  if(reuse)return {id:N(reuse.id),reused:true};
  const open=(await q("select count(*)::int c from membership_payments where user_id=$1 and status='PENDING' and created_at>now()-interval '24 hours'",[userId])).rows[0].c;
  if(open>=5)throw new AppError('too_many_pending_payments',429,'You have several unpaid orders. Finish or wait for them to expire before starting another.');
  const {json}=await gw('/link',{value:fmt(price)},LINK_TIMEOUT);
  const r=parseLinkResponse(json,Number(price));
  if(!r.ok){console.error('[membership] bad /link response:',r.code);throw new AppError('gateway_invalid_response',502,'The payment gateway returned an unexpected answer. Please try again later.')}
  try{
    const {rows:[m]}=await q(`insert into membership_payments(user_id,plan_id,plan_name,plan_duration_days,expected_paise,payable_paise,gateway_tx_id,payment_link,qr_link)
      values($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id`,[userId,plan.id,plan.name,plan.duration_days,price,r.payablePaise,r.txId,r.paymentLink,r.qrLink]);
    return {id:N(m.id),reused:false};
  }catch(e){
    if(e.code==='23505')throw new AppError('gateway_duplicate_transaction',502,'The gateway returned a transaction ID that was already used. Please try again.');
    throw e;
  }
}

// Payment is already verified PAID: (re)try applying it to the account. Never needs another payment.
export async function recoverAssignment(paymentId){
  try{await tx(cx=>assignPaid(cx,paymentId));return true}
  catch(e){
    console.error('[membership] assignment failed for payment',paymentId,e.message);
    await q("update membership_payments set assignment_status='FAILED',assignment_note=$2 where id=$1 and assignment_status<>'ASSIGNED'",[paymentId,String(e.message).slice(0,200)]).catch(()=>{});
    return false;
  }
}

const note=(id,n)=>q('update membership_payments set last_note=$2 where id=$1',[id,n]);
export async function checkPayment(id,{userId=null}={}){
  const {rows:[p]}=await q(`select * from membership_payments where id=$1${userId?' and user_id=$2':''}`,userId?[id,userId]:[id]);
  if(!p)throw new AppError('payment_not_found',404);
  if(p.status==='PAID'){if(p.assignment_status!=='ASSIGNED')await recoverAssignment(p.id);return {view:await paymentView(id,userId),gatewayAvailable:true}}
  if(p.status==='FAILED')return {view:await paymentView(id,userId),gatewayAvailable:true};
  // throttle (also makes concurrent clicks safe): only one gateway call per payment per 3 seconds
  const claim=await q("update membership_payments set last_checked_at=now(),check_count=check_count+1 where id=$1 and status<>'PAID' and (last_checked_at is null or last_checked_at<now()-interval '3 seconds') returning id",[p.id]);
  if(!claim.rowCount)return {view:await paymentView(id,userId),gatewayAvailable:true,throttled:true};
  let g;
  try{g=await gw('/cheque',{value:p.gateway_tx_id},CHEQUE_TIMEOUT)}
  catch(e){await note(p.id,e.code||'gateway_unavailable');return {view:await paymentView(id,userId),gatewayAvailable:false}} // stays PENDING, can retry
  const v=parseChequeResponse(g.json,p);
  if(v.state==='PAID'){
    // Stage 1: record the verified payment (idempotent, row-locked). Stage 2: apply it to the account.
    await tx(async cx=>{
      const cur=(await cx.query('select status from membership_payments where id=$1 for update',[p.id])).rows[0];
      if(cur.status==='PAID'||cur.status==='FAILED')return;
      await cx.query("update membership_payments set status='PAID',confirmed_paise=$2,paid_at=now(),last_note=null where id=$1",[p.id,v.confirmedPaise]);
    });
    await recoverAssignment(p.id);
  }else if(v.state==='MISMATCH'){
    await q("update membership_payments set status='MISMATCH',confirmed_paise=$2,last_note=$3 where id=$1 and status<>'PAID'",[p.id,v.confirmedPaise??null,v.note]);
  }else if(v.state==='FAILED'){
    await q("update membership_payments set status='FAILED',last_note=$2 where id=$1 and status<>'PAID'",[p.id,v.note]);
  }else if(v.state==='EXPIRED'){
    await q("update membership_payments set status='EXPIRED',last_note=$2 where id=$1 and status<>'PAID'",[p.id,v.note]);
  }else{ // PENDING or INVALID: never activate, keep the order open for another attempt
    if(v.note)await note(p.id,v.note);
  }
  return {view:await paymentView(id,userId),gatewayAvailable:true};
}

// Background reconciliation: finishes assignments that failed after a verified payment and verifies open orders,
// so a plan is applied even if the customer closes the browser.
let busy=false;
export async function membershipTick(){
  if(busy)return;busy=true;
  try{
    await q("update membership_payments set status='EXPIRED' where status='PENDING' and created_at<now()-interval '24 hours'"); // EXPIRED orders can still be re-verified by the customer
    for(const r of (await q("select id from membership_payments where status='PAID' and assignment_status<>'ASSIGNED' order by id limit 20")).rows)await recoverAssignment(r.id);
    const open=(await q("select id from membership_payments where status='PENDING' and (last_checked_at is null or last_checked_at<now()-interval '30 seconds') order by id limit 10")).rows;
    for(const r of open){
      const res=await checkPayment(r.id).catch(e=>({err:e}));
      if(res.err||res.gatewayAvailable===false)break; // gateway down: stop this round instead of waiting on every order
    }
  }catch(e){console.error('[membership tick]',e.message)}finally{busy=false}
}
