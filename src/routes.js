// HTTP routes for the subscription system, membership payments, admin subscription management and database tools.
// Registered from server.js, which passes in its existing auth helpers so session handling, CSRF header check
// (X-Requested-With: mk on non-GET) and admin authorization are exactly the ones the rest of the app already uses.
import express from 'express';
import rateLimit from 'express-rate-limit';
import {sha,q,audit} from './lib.js';
import {AppError} from './pure.js';
import * as S from './subs.js';
import * as M from './membership.js';
import * as B from './backup.js';
import {LIMITS} from './backupfmt.js';

const id=v=>{const n=Number(v);if(!Number.isSafeInteger(n)||n<1)throw new AppError('invalid_id',400);return n};
// Like the app's A() wrapper, but understands AppError (clean 4xx/5xx with a machine code and a human message).
const W=fn=>(req,res,next)=>fn(req,res,next).catch(e=>{
  if(e instanceof AppError)return res.status(e.status).json({error:e.code,message:e.message});
  console.error(e);res.status(500).json({error:'server_error'});
});
// Limits are per logged-in session (falls back to IP).
const per=(windowMs,limit)=>rateLimit({windowMs,limit,keyGenerator:r=>r.cookies?.mk_s?sha(r.cookies.mk_s):r.ip,handler:(req,res)=>res.status(429).json({error:'rate_limited',message:'Too many requests. Please wait a moment.'})});
const stamp=()=>new Date().toISOString().replace(/[-:]/g,'').replace(/\..+/,'').replace('T','-');

export function mountSubscriptionRoutes(app,{needUser,needAdmin,aud}){
  // ---------- public ----------
  app.get('/api/public/plans',W(async(req,res)=>res.set('Cache-Control','no-store').json({plans:await S.publicPlans()})));

  // ---------- logged-in user ----------
  app.get('/api/subscription',needUser,W(async(req,res)=>res.set('Cache-Control','no-store').json(await S.userOverview(req.user.id))));
  app.post('/api/subscription/trial',needUser,per(3600000,10),W(async(req,res)=>{const sid=await S.activateTrial(req.user.id);res.status(201).json({ok:true,subscriptionId:sid})}));
  app.post('/api/subscription/purchase',needUser,per(3600000,20),W(async(req,res)=>{
    const planId=id(req.body?.planId);
    const r=await M.createPayment(req.user.id,planId); // price comes from the database, never from the browser
    await audit('user:'+req.user.discord_id,'membership_payment_created',null,{paymentId:r.id,planId,reused:r.reused});
    res.status(201).json({paymentId:r.id,checkoutUrl:'/checkout/'+r.id,reused:r.reused});
  }));
  app.get('/api/subscription/payments/:id',needUser,W(async(req,res)=>{
    const v=await M.paymentView(id(req.params.id),req.user.id);if(!v)throw new AppError('payment_not_found',404);res.set('Cache-Control','no-store').json(v)}));
  app.post('/api/subscription/payments/:id/check',needUser,per(60000,20),W(async(req,res)=>{
    const r=await M.checkPayment(id(req.params.id),{userId:req.user.id});
    res.set('Cache-Control','no-store').json({...r.view,gatewayAvailable:r.gatewayAvailable,throttled:!!r.throttled});
  }));

  // ---------- admin: subscriptions ----------
  app.get('/api/admin/sub/dashboard',needAdmin,W(async(req,res)=>res.json(await S.adminDashboard())));
  app.get('/api/admin/plans',needAdmin,W(async(req,res)=>res.json(await S.adminPlans())));
  app.post('/api/admin/plans',needAdmin,W(async(req,res)=>{const pid=await S.createPlan(req.body);await aud(req,'plan_created',null,{planId:pid,name:String(req.body?.name||'').slice(0,80)});res.status(201).json({ok:true,id:pid})}));
  app.patch('/api/admin/plans/:id',needAdmin,W(async(req,res)=>{const pid=id(req.params.id),r=await S.updatePlan(pid,req.body);await aud(req,'plan_updated',null,{planId:pid,...r});res.json({ok:true})}));
  app.delete('/api/admin/plans/:id',needAdmin,W(async(req,res)=>{const pid=id(req.params.id),r=await S.deletePlan(pid);await aud(req,'plan_deleted',null,{planId:pid,name:r.name});res.json({ok:true})}));
  app.get('/api/admin/subscribers',needAdmin,W(async(req,res)=>res.json(await S.adminSubscribers(req.query.search))));
  app.get('/api/admin/subscribers/:userId',needAdmin,W(async(req,res)=>res.json(await S.adminSubscriber(id(req.params.userId)))));
  app.post('/api/admin/subscribers/:userId/assign',needAdmin,W(async(req,res)=>{
    const uid=id(req.params.userId),r=await S.assignAdmin(uid,req.body,'admin:'+req.user.discord_id);
    await aud(req,'subscription_assigned',null,{userId:uid,subscriptionId:r.id,queued:r.queued,replaced:r.replaced,plan:req.body?.planId??null,days:req.body?.durationDays??null,reason:String(req.body?.reason||'').slice(0,300)});
    res.status(201).json({ok:true,...r});
  }));
  app.post('/api/admin/subscriptions/:id/unassign',needAdmin,W(async(req,res)=>{
    const sid=id(req.params.id),r=await S.unassign(sid,{clearQueue:req.body?.clearQueue===true},'admin:'+req.user.discord_id);
    await aud(req,'subscription_unassigned',null,{subscriptionId:sid,...r,reason:String(req.body?.reason||'').slice(0,300)});
    res.json({ok:true,...r});
  }));
  app.get('/api/admin/membership-payments',needAdmin,W(async(req,res)=>res.json(await S.adminPayments({status:req.query.status,search:req.query.search}))));
  app.post('/api/admin/membership-payments/:id/recheck',needAdmin,per(60000,30),W(async(req,res)=>{
    const pid=id(req.params.id),r=await M.checkPayment(pid);await aud(req,'membership_payment_rechecked',null,{paymentId:pid,status:r.view.status});
    res.json({status:r.view.status,assignment:r.view.assignment,gatewayAvailable:r.gatewayAvailable});
  }));
  app.get('/api/admin/trials',needAdmin,W(async(req,res)=>res.json(await S.adminTrials())));

  // ---------- admin: database management ----------
  app.get('/api/admin/db/info',needAdmin,W(async(req,res)=>res.json(await B.dbInfo())));
  app.get('/api/admin/db/backup',needAdmin,per(3600000,15),W(async(req,res)=>{
    const {buf,header}=await B.createBackup('admin:'+req.user.discord_id);
    await aud(req,'db_backup_downloaded',null,{bytes:buf.length,tables:Object.keys(header.counts).length});
    res.set({'Content-Type':'application/gzip','Content-Disposition':`attachment; filename="mk-backup-${stamp()}.mkbackup.gz"`,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}).send(buf);
  }));
  // Step 1 of restore: upload + validate only. Nothing is changed. Returns a one-time token for the confirmation step.
  app.post('/api/admin/db/restore/inspect',needAdmin,per(3600000,20),express.raw({type:()=>true,limit:LIMITS.maxCompressed}),W(async(req,res)=>{
    const r=await B.inspectUpload(req.body,req.get('x-file-name'),req.user.discord_id);
    await aud(req,'db_restore_inspected',null,{restorable:r.summary.restorable,older:r.summary.older,bytes:r.summary.sizeBytes});
    res.json(r);
  }));
  // Step 2: explicit confirmation (typed text + token). Restore itself is atomic.
  app.post('/api/admin/db/restore/confirm',needAdmin,per(3600000,10),W(async(req,res)=>{
    const r=await B.confirmRestore({token:String(req.body?.token||''),confirmText:req.body?.confirmText,acknowledgeOlder:req.body?.acknowledgeOlder===true},req.user.discord_id);
    res.json({ok:true,...r});
  }));
  app.get('/api/admin/db/safety-backup',needAdmin,per(3600000,15),W(async(req,res)=>{
    const buf=B.safetyBuffer();if(!buf)throw new AppError('no_safety_backup',404,'No safety backup exists on this instance (they are kept in memory only).');
    await aud(req,'db_safety_backup_downloaded',null,{bytes:buf.length});
    res.set({'Content-Type':'application/gzip','Content-Disposition':`attachment; filename="mk-safety-backup-${stamp()}.mkbackup.gz"`,'Cache-Control':'no-store'}).send(buf);
  }));
  // Destructive and POST-only (never reachable through a plain link / GET).
  app.post('/api/admin/db/delete',needAdmin,per(3600000,5),W(async(req,res)=>{
    if(req.body?.confirmText!=='DELETE DATABASE')throw new AppError('confirmation_required',400,'Type DELETE DATABASE to confirm.');
    res.json({ok:true,...await B.deleteDatabase(req.user.discord_id)});
  }));
}
