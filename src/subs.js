// Subscription system (plans, trial, queue, admin assignment, server-side enforcement gate).
// All state changes run inside one transaction (tx) and rely on DB constraints as the last line of defence:
//  - sub_one_active       : at most one ACTIVE subscription per account
//  - sub_one_per_payment  : one membership payment can create at most one subscription
//  - trial_usage pkey/unique(discord_id): one trial per account, permanently
import {q,tx} from './lib.js';
import {AppError,computeSync,DAY,validatePlan} from './pure.js';

const N=v=>v==null?null:Number(v);
const sAudit=(cx,actor,action,userId,subId,detail={})=>cx.query('insert into subscription_audit(actor,action,user_id,subscription_id,detail) values($1,$2,$3,$4,$5)',[actor,action,userId,subId,detail]);

export const enforcementOn=async()=>{const {rows:[r]}=await q("select value from settings where key='subscription_enforcement'");return (r?.value??'on')!=='off'};

// ---------- queue / expiry engine ----------
// Applies expiry and promotes queued plans for ONE user. Call inside tx(). Idempotent.
export async function syncUser(cx,userId){
  await cx.query('select id from users where id=$1 for update',[userId]);
  const rows=(await cx.query("select id,status,duration_days,queued_at,starts_at,expires_at from subscriptions where user_id=$1 and status in('ACTIVE','QUEUED') order by id",[userId])).rows
    .map(r=>({...r,id:Number(r.id),duration_days:Number(r.duration_days)}));
  const {updates}=computeSync(rows,Date.now());
  for(const u of updates)await cx.query('update subscriptions set status=$2,starts_at=$3,expires_at=$4,ended_at=$5,end_reason=$6 where id=$1',[u.id,u.status,u.starts_at,u.expires_at,u.ended_at,u.end_reason]);
  return updates;
}
// Background tick + admin views: expire finished plans and activate queued ones for every affected account.
export async function syncDue(){
  const {rows}=await q(`select user_id from subscriptions where status='ACTIVE' and expires_at<=now()
    union select s.user_id from subscriptions s where s.status='QUEUED' and not exists(select 1 from subscriptions a where a.user_id=s.user_id and a.status='ACTIVE')`);
  for(const r of rows){try{await tx(cx=>syncUser(cx,r.user_id))}catch(e){console.error('[sub sync]',r.user_id,e.message)}}
  return rows.length;
}
// Server-side enforcement gate for child-panel payment-link creation.
export async function gate(userId){
  if(!(await enforcementOn()))return true;
  const act=async()=>(await q("select 1 from subscriptions where user_id=$1 and status='ACTIVE' and expires_at>now()",[userId])).rows.length>0;
  if(await act())return true;
  await tx(cx=>syncUser(cx,userId)); // a queued plan may be due right now
  return act();
}

// ---------- trial ----------
export async function trialInfo(userId,cx){
  const run=cx?(s,p)=>cx.query(s,p):q;
  const u=(await run('select id,discord_id,banned from users where id=$1',[userId])).rows[0];
  if(!u)return {eligible:false,reason:'user_not_found'};
  const used=(await run('select activated_at from trial_usage where user_id=$1 or discord_id=$2',[userId,u.discord_id])).rows[0];
  if(used)return {eligible:false,used:true,reason:'trial_already_used',activatedAt:used.activated_at};
  if(u.banned)return {eligible:false,used:false,reason:'banned'};
  const had=(await run('select 1 from subscriptions where user_id=$1 limit 1',[userId])).rows.length>0;
  if(had)return {eligible:false,used:false,reason:'not_a_new_account'};
  const plan=(await run('select id from subscription_plans where is_trial and is_active')).rows[0];
  if(!plan)return {eligible:false,used:false,reason:'trial_unavailable'};
  return {eligible:true,used:false,reason:null,planId:N(plan.id)};
}
export async function activateTrial(userId){
  return tx(async cx=>{
    await cx.query('select id from users where id=$1 for update',[userId]);
    const info=await trialInfo(userId,cx);
    if(!info.eligible)throw new AppError(info.reason,info.reason==='trial_unavailable'?503:409);
    const plan=(await cx.query('select * from subscription_plans where id=$1',[info.planId])).rows[0];
    const u=(await cx.query('select id,discord_id,email from users where id=$1',[userId])).rows[0];
    const panel=(await cx.query('select id from panels where user_id=$1',[userId])).rows[0];
    const s=(await cx.query(`insert into subscriptions(user_id,plan_id,plan_name,price_paise,duration_days,is_trial,source,status,assigned_by)
      values($1,$2,$3,0,$4,true,'TRIAL','QUEUED','user') returning id`,[userId,plan.id,plan.name,plan.duration_days])).rows[0];
    try{await cx.query('insert into trial_usage(user_id,discord_id,email,subscription_id,panel_id) values($1,$2,$3,$4,$5)',[userId,u.discord_id,u.email,s.id,panel?.id??null])}
    catch(e){if(e.code==='23505')throw new AppError('trial_already_used',409);throw e}
    await syncUser(cx,userId);
    await sAudit(cx,'user:'+u.discord_id,'trial_activated',userId,N(s.id),{days:Number(plan.duration_days)});
    return N(s.id);
  });
}

// ---------- membership purchase -> subscription ----------
// Called after a payment is verified PAID. Safe to call repeatedly (unique index + existing-row check).
export async function assignPaid(cx,paymentId){
  const p=(await cx.query('select * from membership_payments where id=$1 for update',[paymentId])).rows[0];
  if(!p)throw new AppError('payment_not_found',404);
  if(p.status!=='PAID')throw new AppError('payment_not_paid',409);
  await cx.query('select id from users where id=$1 for update',[p.user_id]);
  const ex=(await cx.query('select id from subscriptions where payment_id=$1',[p.id])).rows[0];
  let subId=ex?N(ex.id):null;
  if(!ex){
    const s=(await cx.query(`insert into subscriptions(user_id,plan_id,plan_name,price_paise,duration_days,is_trial,source,status,payment_id,assigned_by)
      values($1,$2,$3,$4,$5,false,'PURCHASE','QUEUED',$6,'payment') returning id`,[p.user_id,p.plan_id,p.plan_name,p.expected_paise,p.plan_duration_days,p.id])).rows[0];
    subId=N(s.id);
    await syncUser(cx,p.user_id); // activates now if nothing is active, otherwise stays queued behind the current plan
    await sAudit(cx,'payment','purchase_assigned',N(p.user_id),subId,{paymentId:N(p.id),gatewayTx:p.gateway_tx_id});
  }
  await cx.query("update membership_payments set assignment_status='ASSIGNED',assignment_note=null where id=$1",[p.id]);
  return subId;
}

// ---------- user dashboard ----------
export async function userOverview(userId){
  await tx(cx=>syncUser(cx,userId));
  const subs=(await q(`select id,plan_name,price_paise,duration_days,is_trial,source,status,queued_at,starts_at,expires_at,ended_at,end_reason,created_at
    from subscriptions where user_id=$1 order by id desc limit 100`,[userId])).rows;
  const pays=(await q(`select id,plan_name,expected_paise,payable_paise,gateway_tx_id,status,confirmed_paise,assignment_status,created_at,paid_at
    from membership_payments where user_id=$1 order by id desc limit 50`,[userId])).rows;
  const shape=s=>({id:N(s.id),planName:s.plan_name,price:N(s.price_paise)/100,durationDays:s.duration_days,isTrial:s.is_trial,source:s.source,status:s.status,queuedAt:s.queued_at,startsAt:s.starts_at,expiresAt:s.expires_at,endedAt:s.ended_at,endReason:s.end_reason,createdAt:s.created_at});
  const all=subs.map(shape);
  const current=all.find(s=>s.status==='ACTIVE')||null;
  const queued=all.filter(s=>s.status==='QUEUED').sort((a,b)=>a.id-b.id);
  const pending=pays.filter(p=>p.status==='PENDING'||p.status==='MISMATCH');
  const last=all.find(s=>s.status!=='ACTIVE'&&s.status!=='QUEUED')||null;
  const status=current?'ACTIVE':pending.length?'PENDING_PAYMENT':queued.length?'QUEUED':last?last.status:'NONE'; // NONE = never subscribed
  return {status,current,queued,history:all,
    payments:pays.map(p=>({id:N(p.id),planName:p.plan_name,amount:N(p.expected_paise)/100,payable:N(p.payable_paise)/100,confirmed:p.confirmed_paise==null?null:N(p.confirmed_paise)/100,transactionId:p.gateway_tx_id,status:p.status,assignment:p.assignment_status,createdAt:p.created_at,paidAt:p.paid_at})),
    trial:await trialInfo(userId),enforcement:await enforcementOn(),serverTime:new Date().toISOString()};
}

// ---------- plans ----------
export async function publicPlans(){
  const {rows}=await q('select id,name,description,price_paise,duration_days,is_trial from subscription_plans where is_active order by sort_order,price_paise,id');
  return rows.map(r=>({id:N(r.id),name:r.name,description:r.description,price:N(r.price_paise)/100,durationDays:r.duration_days,isTrial:r.is_trial}));
}
export async function adminPlans(){
  const {rows}=await q(`select p.*,
    (select count(*)::int from subscriptions s where s.plan_id=p.id and s.status='ACTIVE') active_count,
    (select count(*)::int from subscriptions s where s.plan_id=p.id and s.status='QUEUED') queued_count,
    (select count(distinct s.user_id)::int from subscriptions s where s.plan_id=p.id) ever_count,
    (select count(*)::int from membership_payments m where m.plan_id=p.id and m.status='PAID') paid_count
    from subscription_plans p order by p.sort_order,p.price_paise,p.id`);
  return rows.map(r=>({id:N(r.id),name:r.name,description:r.description,price:N(r.price_paise)/100,durationDays:r.duration_days,isActive:r.is_active,isTrial:r.is_trial,sortOrder:r.sort_order,
    activeSubscribers:r.active_count,queuedSubscribers:r.queued_count,totalSubscribers:r.ever_count,paidPurchases:r.paid_count,createdAt:r.created_at,updatedAt:r.updated_at}));
}
export async function createPlan(body){
  const {out,err}=validatePlan(body);if(err.length)throw new AppError(err[0],400);
  const {rows:[p]}=await q('insert into subscription_plans(name,description,price_paise,duration_days,is_active,sort_order) values($1,$2,$3,$4,$5,$6) returning id',
    [out.name,out.description??'',out.price_paise,out.duration_days,out.is_active??true,out.sort_order??0]);
  return N(p.id);
}
export async function updatePlan(id,body){
  return tx(async cx=>{
    const cur=(await cx.query('select * from subscription_plans where id=$1 for update',[id])).rows[0];if(!cur)throw new AppError('plan_not_found',404);
    const {out,err}=validatePlan(body,{partial:true,isTrial:cur.is_trial});if(err.length)throw new AppError(err[0],400);
    if(!Object.keys(out).length)throw new AppError('nothing_to_update',400);
    const cols=Object.keys(out);
    await cx.query(`update subscription_plans set ${cols.map((c,i)=>c+'=$'+(i+2)).join(',')},updated_at=now() where id=$1`,[id,...cols.map(c=>out[c])]); // column names come from validatePlan, never from the client
    return {before:{name:cur.name,price:N(cur.price_paise)/100,durationDays:cur.duration_days,isActive:cur.is_active},changed:cols};
  });
}
export async function deletePlan(id){
  return tx(async cx=>{
    const p=(await cx.query('select * from subscription_plans where id=$1 for update',[id])).rows[0];if(!p)throw new AppError('plan_not_found',404);
    if(p.is_trial)throw new AppError('cannot_delete_trial_plan',409,'The default trial plan cannot be deleted. Deactivate it instead.');
    const live=(await cx.query("select count(*)::int c from subscriptions where plan_id=$1 and status in('ACTIVE','QUEUED')",[id])).rows[0].c;
    const open=(await cx.query("select count(*)::int c from membership_payments where plan_id=$1 and (status in('PENDING','MISMATCH') or (status='PAID' and assignment_status<>'ASSIGNED'))",[id])).rows[0].c;
    if(live||open)throw new AppError('plan_in_use',409,`Plan still has ${live} active/queued subscription(s) and ${open} unfinished payment(s). Deactivate it instead.`);
    await cx.query('delete from subscription_plans where id=$1',[id]); // subscriptions & payments keep their own snapshots (plan_id becomes NULL)
    return {name:p.name};
  });
}

// ---------- admin: assignment ----------
export async function assignAdmin(userId,b,actor){
  b=b||{};
  return tx(async cx=>{
    const u=(await cx.query('select id,discord_id from users where id=$1 for update',[userId])).rows[0];if(!u)throw new AppError('user_not_found',404);
    let plan=null;
    if(b.planId!=null&&b.planId!==''){plan=(await cx.query('select * from subscription_plans where id=$1',[Number(b.planId)])).rows[0];if(!plan)throw new AppError('plan_not_found',404);if(plan.is_trial)throw new AppError('cannot_assign_trial_plan',400,'The trial can only be activated by the account itself.')}
    const mode=b.mode==='replace'?'replace':'queue';
    let days=b.durationDays!=null&&b.durationDays!==''?Number(b.durationDays):(plan?Number(plan.duration_days):NaN);
    let expMs=null;
    if(b.expiresAt){expMs=+new Date(b.expiresAt);if(!Number.isFinite(expMs)||expMs<=Date.now()||expMs>Date.now()+3650*DAY)throw new AppError('invalid_expiry',400);days=Math.max(1,Math.ceil((expMs-Date.now())/DAY))}
    if(!Number.isInteger(days)||days<1||days>3650)throw new AppError('invalid_duration',400);
    const name=plan?plan.name:String(b.label||'Custom plan').trim().slice(0,80)||'Custom plan';
    await syncUser(cx,userId);
    let act=(await cx.query("select id from subscriptions where user_id=$1 and status='ACTIVE' for update",[userId])).rows[0];
    let replaced=null;
    if(act&&mode==='replace'){await cx.query("update subscriptions set status='UNASSIGNED',ended_at=now(),end_reason='replaced_by_admin' where id=$1",[act.id]);replaced=N(act.id);act=null}
    if(act&&expMs)throw new AppError('expiry_needs_immediate_start',400,'An explicit expiry date needs an immediate start. Use "Replace current" or assign when nothing is active.');
    let id;
    if(act){ // queued behind the current plan; full duration starts when it activates
      id=N((await cx.query(`insert into subscriptions(user_id,plan_id,plan_name,price_paise,duration_days,source,status,assigned_by) values($1,$2,$3,0,$4,'ADMIN','QUEUED',$5) returning id`,[userId,plan?.id??null,name,days,actor])).rows[0].id);
      await syncUser(cx,userId);
    }else{
      const now=Date.now(),exp=expMs??now+days*DAY;
      id=N((await cx.query(`insert into subscriptions(user_id,plan_id,plan_name,price_paise,duration_days,source,status,assigned_by,starts_at,expires_at) values($1,$2,$3,0,$4,'ADMIN','ACTIVE',$5,$6,$7) returning id`,
        [userId,plan?.id??null,name,days,actor,new Date(now).toISOString(),new Date(exp).toISOString()])).rows[0].id);
    }
    await sAudit(cx,actor,'admin_assign',N(userId),id,{plan:name,days,mode,replaced,queued:!!act,expiresAt:expMs?new Date(expMs).toISOString():undefined});
    return {id,queued:!!act,replaced};
  });
}
// Policy: removing the CURRENT plan ends it now; the oldest queued plan then starts immediately (full duration from that moment).
// Pass clearQueue:true to also cancel every queued plan. Removing a QUEUED plan cancels just that entry.
export async function unassign(subId,{clearQueue=false}={},actor){
  return tx(async cx=>{
    const s0=(await cx.query('select user_id from subscriptions where id=$1',[subId])).rows[0];if(!s0)throw new AppError('subscription_not_found',404);
    const userId=N(s0.user_id);
    await syncUser(cx,userId);
    const s=(await cx.query('select * from subscriptions where id=$1 for update',[subId])).rows[0];
    let promoted=null,cancelled=0;
    if(s.status==='QUEUED'){await cx.query("update subscriptions set status='CANCELLED',ended_at=now(),end_reason='unassigned_by_admin' where id=$1",[subId]);cancelled=1}
    else if(s.status==='ACTIVE'){
      await cx.query("update subscriptions set status='UNASSIGNED',ended_at=now(),end_reason='unassigned_by_admin' where id=$1",[subId]);
      if(clearQueue)cancelled=(await cx.query("update subscriptions set status='CANCELLED',ended_at=now(),end_reason='queue_cleared_by_admin' where user_id=$1 and status='QUEUED'",[userId])).rowCount;
      const ups=await syncUser(cx,userId);promoted=ups.find(u=>u.status==='ACTIVE')?.id??null;
    }else throw new AppError('not_unassignable',409,'Only an active or queued subscription can be unassigned.');
    await sAudit(cx,actor,'admin_unassign',userId,subId,{was:s.status,plan:s.plan_name,clearQueue,cancelledQueued:cancelled,promoted});
    return {userId,was:s.status,promoted,cancelled};
  });
}

// ---------- admin: dashboard / lists ----------
export async function adminDashboard(){
  await syncDue();
  const g=async s=>(await q(s)).rows[0];
  const [u,a,e,t,pd,rev,pend]=await Promise.all([
    g('select count(*)::int c from users'),
    g("select count(*)::int c from subscriptions where status='ACTIVE' and expires_at>now()"),
    g("select count(*)::int c from subscriptions where status='EXPIRED'"),
    g('select count(*)::int c from trial_usage'),
    g("select count(*)::int c from subscriptions where source='PURCHASE'"),
    g("select coalesce(sum(confirmed_paise),0)::bigint s from membership_payments where status='PAID'"),
    g("select count(*)::int c from membership_payments where status in('PENDING','MISMATCH')")]);
  return {totalUsers:u.c,activeSubscriptions:a.c,expiredSubscriptions:e.c,trialUsers:t.c,paidSubscriptions:pd.c,membershipRevenue:Number(rev.s)/100,pendingPayments:pend.c,enforcement:await enforcementOn()};
}
export async function adminSubscribers(search){
  await syncDue();
  const s=String(search||'').trim().slice(0,100);
  const {rows}=await q(`select u.id,u.username,u.email,u.discord_id,u.banned,u.created_at,p.id panel_id,p.status panel_status,p.website_url,si.name server_name,
    a.id sub_id,a.plan_name,a.is_trial,a.source,a.starts_at,a.expires_at,
    (select count(*)::int from subscriptions z where z.user_id=u.id and z.status='QUEUED') queued,
    exists(select 1 from trial_usage t where t.user_id=u.id) trial_used
    from users u left join panels p on p.user_id=u.id left join server_info si on si.panel_id=p.id left join subscriptions a on a.user_id=u.id and a.status='ACTIVE'
    where ($1='' or u.username ilike '%'||$1||'%' or u.email ilike '%'||$1||'%' or u.discord_id ilike '%'||$1||'%' or p.id::text ilike '%'||$1||'%' or si.name ilike '%'||$1||'%' or p.website_url ilike '%'||$1||'%')
    order by u.created_at desc limit 300`,[s.replace(/[%_\\]/g,m=>'\\'+m)]);
  return rows.map(r=>({userId:N(r.id),username:r.username,email:r.email,discordId:r.discord_id,banned:r.banned,joined:r.created_at,panelId:r.panel_id,panelStatus:r.panel_status,websiteUrl:r.website_url,serverName:r.server_name,
    current:r.sub_id?{id:N(r.sub_id),planName:r.plan_name,isTrial:r.is_trial,source:r.source,startsAt:r.starts_at,expiresAt:r.expires_at}:null,queued:r.queued,trialUsed:r.trial_used}));
}
export async function adminSubscriber(userId){
  await tx(cx=>syncUser(cx,userId));
  const g=async(s,p)=>(await q(s,p)).rows;
  const [u]=await g('select id,username,email,discord_id,banned,created_at from users where id=$1',[userId]);if(!u)throw new AppError('user_not_found',404);
  const [panel]=await g(`select p.id,p.status,p.website_url,p.last_seen,p.created_at,si.name server_name,si.host,si.port from panels p left join server_info si on si.panel_id=p.id where p.user_id=$1`,[userId]);
  const subs=await g('select * from subscriptions where user_id=$1 order by id desc limit 200',[userId]);
  const pays=await g('select * from membership_payments where user_id=$1 order by id desc limit 100',[userId]);
  const [trial]=await g('select * from trial_usage where user_id=$1',[userId]);
  const audit=await g('select * from subscription_audit where user_id=$1 order by id desc limit 100',[userId]);
  return {user:{userId:N(u.id),username:u.username,email:u.email,discordId:u.discord_id,banned:u.banned,joined:u.created_at},
    panel:panel?{id:panel.id,status:panel.status,websiteUrl:panel.website_url,lastSeen:panel.last_seen,created:panel.created_at,serverName:panel.server_name,server:panel.host?(panel.port===25565?panel.host:panel.host+':'+panel.port):null}:null,
    subscriptions:subs.map(s=>({id:N(s.id),planName:s.plan_name,price:N(s.price_paise)/100,durationDays:s.duration_days,isTrial:s.is_trial,source:s.source,status:s.status,paymentId:N(s.payment_id),assignedBy:s.assigned_by,queuedAt:s.queued_at,startsAt:s.starts_at,expiresAt:s.expires_at,endedAt:s.ended_at,endReason:s.end_reason})),
    payments:pays.map(adminPaymentShape),
    trial:trial?{used:true,activatedAt:trial.activated_at,subscriptionId:N(trial.subscription_id),panelId:trial.panel_id}:{used:false},
    audit:audit.map(a=>({at:a.at,actor:a.actor,action:a.action,subscriptionId:N(a.subscription_id),detail:a.detail}))};
}
export const adminPaymentShape=p=>({id:N(p.id),userId:N(p.user_id),username:p.username,email:p.email,planId:N(p.plan_id),planName:p.plan_name,durationDays:p.plan_duration_days,expected:N(p.expected_paise)/100,payable:N(p.payable_paise)/100,
  confirmed:p.confirmed_paise==null?null:N(p.confirmed_paise)/100,transactionId:p.gateway_tx_id,status:p.status,assignment:p.assignment_status,assignmentNote:p.assignment_note,subscriptionId:N(p.subscription_id),subscriptionStatus:p.subscription_status,
  createdAt:p.created_at,paidAt:p.paid_at,lastCheckedAt:p.last_checked_at,checks:p.check_count,note:p.last_note});
export async function adminPayments({status,search}={}){
  const st=['PENDING','PAID','FAILED','EXPIRED','MISMATCH'].includes(status)?status:'';
  const s=String(search||'').trim().slice(0,100).replace(/[%_\\]/g,m=>'\\'+m);
  const {rows}=await q(`select m.*,u.username,u.email,s.id subscription_id,s.status subscription_status from membership_payments m join users u on u.id=m.user_id left join subscriptions s on s.payment_id=m.id
    where ($1='' or m.status=$1) and ($2='' or m.gateway_tx_id ilike '%'||$2||'%' or u.username ilike '%'||$2||'%' or u.email ilike '%'||$2||'%' or m.plan_name ilike '%'||$2||'%')
    order by m.id desc limit 300`,[st,s]);
  return rows.map(adminPaymentShape);
}
export async function adminTrials(){
  const {rows}=await q(`select t.*,u.username,u.email,s.status sub_status,s.expires_at from trial_usage t join users u on u.id=t.user_id left join subscriptions s on s.id=t.subscription_id order by t.activated_at desc limit 300`);
  return rows.map(r=>({userId:N(r.user_id),username:r.username,email:r.email,discordId:r.discord_id,activatedAt:r.activated_at,subscriptionStatus:r.sub_status,expiresAt:r.expires_at,panelId:r.panel_id}));
}
