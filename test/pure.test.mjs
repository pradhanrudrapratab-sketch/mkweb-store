import test from 'node:test';
import assert from 'node:assert/strict';
import {computeSync,safeWebUrl,parseLinkResponse,parseChequeResponse,validatePlan,numToPaise,toPaise,fmt,storeSlug,DAY} from '../src/pure.js';

const D=(s)=>+new Date(s);
const row=(id,status,days,q,s,e)=>({id,status,duration_days:days,queued_at:q,starts_at:s,expires_at:e});

test('queue: new plan waits for the active one and gets its FULL duration from the old expiry',()=>{
  const now=D('2027-01-10T00:00:00Z');
  const rows=[row(1,'ACTIVE',30,D('2026-12-21T00:00:00Z'),D('2026-12-21T00:00:00Z'),D('2027-01-20T00:00:00Z')),row(2,'QUEUED',30,D('2027-01-05T00:00:00Z'),null,null)];
  const r=computeSync(rows,now);
  assert.deepEqual(r.updates,[]);assert.equal(r.activeId,1);
});
test('queue: queued plan activates at the instant the previous one expired (not when the tick ran)',()=>{
  const rows=[row(1,'ACTIVE',30,0,D('2026-12-21T00:00:00Z'),D('2027-01-20T00:00:00Z')),row(2,'QUEUED',30,1,null,null)];
  const r=computeSync(rows,D('2027-01-20T06:00:00Z'));
  assert.equal(r.activeId,2);
  const a=r.updates.find(u=>u.id===2);
  assert.equal(a.status,'ACTIVE');assert.equal(a.starts_at,'2027-01-20T00:00:00.000Z');assert.equal(a.expires_at,'2027-02-19T00:00:00.000Z');
  assert.equal(r.updates.find(u=>u.id===1).status,'EXPIRED');
  assert.equal(r.updates[r.updates.length-1].status,'ACTIVE','ACTIVE update must be applied last (unique active index)');
});
test('queue: chain with downtime - fully elapsed queued plans become EXPIRED, current one is active',()=>{
  const rows=[row(1,'ACTIVE',7,0,D('2027-01-01T00:00:00Z'),D('2027-01-08T00:00:00Z')),row(2,'QUEUED',7,1,null,null),row(3,'QUEUED',30,2,null,null)];
  const r=computeSync(rows,D('2027-01-20T00:00:00Z')); // 1 ended Jan 8, 2 ended Jan 15, 3 runs Jan 15 -> Feb 14
  assert.equal(r.activeId,3);
  const m=Object.fromEntries(r.updates.map(u=>[u.id,u]));
  assert.equal(m[2].status,'EXPIRED');assert.equal(m[2].expires_at,'2027-01-15T00:00:00.000Z');
  assert.equal(m[3].starts_at,'2027-01-15T00:00:00.000Z');assert.equal(m[3].expires_at,'2027-02-14T00:00:00.000Z');
});
test('queue: nothing active -> first queued (oldest) starts NOW; others stay queued',()=>{
  const now=D('2027-03-01T10:00:00Z');
  const r=computeSync([row(5,'QUEUED',14,20,null,null),row(4,'QUEUED',30,10,null,null)],now);
  assert.equal(r.activeId,4);const u=r.updates.find(x=>x.id===4);
  assert.equal(u.starts_at,new Date(now).toISOString());assert.equal(u.expires_at,new Date(now+30*DAY).toISOString());
  assert.equal(r.updates.find(x=>x.id===5),undefined);
});
test('queue: expired with empty queue -> just expires',()=>{
  const r=computeSync([row(1,'ACTIVE',30,0,D('2026-01-01T00:00:00Z'),D('2026-01-31T00:00:00Z'))],D('2026-06-01T00:00:00Z'));
  assert.equal(r.activeId,null);assert.equal(r.updates[0].status,'EXPIRED');assert.equal(r.updates[0].ended_at,'2026-01-31T00:00:00.000Z');
});
test('queue: never produces two ACTIVE rows',()=>{
  for(let n=0;n<200;n++){
    const now=D('2027-01-01T00:00:00Z')+n*3*DAY;
    const rows=[row(1,'ACTIVE',10,0,D('2027-01-01T00:00:00Z')-5*DAY,D('2027-01-01T00:00:00Z')+5*DAY),row(2,'QUEUED',7,1,null,null),row(3,'QUEUED',90,2,null,null),row(4,'QUEUED',1,3,null,null)];
    const r=computeSync(rows,now);const fin=new Map(rows.map(x=>[x.id,x.status]));r.updates.forEach(u=>fin.set(u.id,u.status));
    assert.ok([...fin.values()].filter(s=>s==='ACTIVE').length<=1);
  }
});

test('safeWebUrl blocks dangerous schemes and private hosts',()=>{
  for(const u of ['javascript:alert(1)','JaVaScRiPt:alert(1)','data:text/html,x','file:///etc/passwd','ftp://example.com/x','//evil.com','https://user:pw@example.com/','http://localhost:3000','http://127.0.0.1/','http://192.168.1.5/','http://10.0.0.1','http://169.254.169.254/latest','https://[::1]/','https://intranet/','https://a.local/','https://exa mple.com','',null,undefined,'https://x.com/\nSet-Cookie:a=b'])assert.equal(safeWebUrl(u),null,String(u));
  assert.equal(safeWebUrl('https://shop.example.com/store?a=1'),'https://shop.example.com/store?a=1');
  assert.equal(safeWebUrl('http://shop.example.com'),'http://shop.example.com/');
});
test('storeSlug is stable, opaque and panel-specific',()=>{
  const k=Buffer.from('k');const a=storeSlug(k,'11111111-1111-1111-1111-111111111111');
  assert.equal(a,storeSlug(k,'11111111-1111-1111-1111-111111111111'));assert.notEqual(a,storeSlug(k,'22222222-2222-2222-2222-222222222222'));assert.match(a,/^[0-9a-f]{20}$/);
});

test('numToPaise / money',()=>{
  assert.equal(numToPaise(1.02),102);assert.equal(numToPaise(2),200);assert.equal(numToPaise('199.5'),19950);
  assert.equal(numToPaise(1.005),null);assert.equal(numToPaise(-1),null);assert.equal(numToPaise(NaN),null);assert.equal(numToPaise(null),null);assert.equal(numToPaise('abc'),null);
  assert.equal(toPaise('199.5'),19950n);assert.equal(fmt(19950n),'199.50');assert.equal(toPaise('1e3'),null);
});

const LINK={amount:1.02,currency:'INR',payment_link:'https://mrkrishna-payment-api.onrender.com/pay/MK202612120791',qr_link:'https://mrkrishna-payment-api.onrender.com/qr/MK202612120791',requested_amount:1,success:true,transaction_id:'MK202612120791'};
test('parseLinkResponse: official example accepted; payable amount (1.02) is what is stored, not the requested one',()=>{
  const r=parseLinkResponse(LINK,100);assert.ok(r.ok);assert.equal(r.payablePaise,102);assert.equal(r.txId,'MK202612120791');
});
test('parseLinkResponse: rejects malformed / tampered responses',()=>{
  const bads=[null,[],{},{...LINK,success:false},{...LINK,success:'true'},{...LINK,transaction_id:''},{...LINK,transaction_id:'a b'},{...LINK,requested_amount:5},{...LINK,amount:0.5},{...LINK,amount:50},{...LINK,currency:'USD'},
    {...LINK,payment_link:'javascript:alert(1)'},{...LINK,payment_link:'http://mrkrishna-payment-api.onrender.com/pay/x'},{...LINK,payment_link:'https://evil.example/pay/x'},{...LINK,payment_link:'https://mrkrishna-payment-api.onrender.com.evil.com/x'},{...LINK,qr_link:'https://evil.example/qr'},{...LINK,amount:'abc'}];
  for(const b of bads)assert.equal(parseLinkResponse(b,100).ok,false,JSON.stringify(b));
  assert.ok(parseLinkResponse({...LINK,qr_link:undefined},100).ok);
});
const PAY={gateway_tx_id:'MK202612128609',payable_paise:200n};
test('parseChequeResponse: PAID only when every check passes',()=>{
  const ok={amount:2,payment_confirmed:true,status:'PAID',success:true,transaction_id:'MK202612128609'};
  assert.equal(parseChequeResponse(ok,PAY).state,'PAID');
  assert.equal(parseChequeResponse({...ok,success:false},PAY).state,'INVALID');
  assert.equal(parseChequeResponse({...ok,transaction_id:'MK999'},PAY).state,'INVALID');
  assert.equal(parseChequeResponse({...ok,payment_confirmed:false},PAY).state,'PENDING');
  assert.equal(parseChequeResponse({...ok,payment_confirmed:'true'},PAY).state,'PENDING');
  assert.equal(parseChequeResponse({...ok,status:'paid '},PAY).state,'PENDING');
  assert.equal(parseChequeResponse({...ok,amount:1},PAY).state,'MISMATCH');
  assert.equal(parseChequeResponse({...ok,amount:'2'},PAY).state,'PAID');
  assert.equal(parseChequeResponse({...ok,amount:undefined},PAY).state,'MISMATCH');
  assert.equal(parseChequeResponse({success:true,status:'PENDING',payment_confirmed:false,transaction_id:'MK202612128609',amount:2},PAY).state,'PENDING');
  assert.equal(parseChequeResponse({success:true,status:'FAILED',payment_confirmed:false,transaction_id:'MK202612128609'},PAY).state,'FAILED');
  assert.equal(parseChequeResponse({success:true,status:'EXPIRED',payment_confirmed:false,transaction_id:'MK202612128609'},PAY).state,'EXPIRED');
  assert.equal(parseChequeResponse(null,PAY).state,'INVALID');assert.equal(parseChequeResponse('PAID',PAY).state,'INVALID');
});
test('validatePlan',()=>{
  let r=validatePlan({name:' Pro ',description:'x',price:'199',durationDays:30});assert.deepEqual(r.err,[]);assert.equal(r.out.price_paise,19900n);assert.equal(r.out.name,'Pro');
  for(const b of [{name:'',price:'10',durationDays:1},{name:'a',price:'0.5',durationDays:1},{name:'a',price:'10',durationDays:0},{name:'a',price:'10',durationDays:3651},{name:'a',price:'10',durationDays:1.5},{name:'a',price:'abc',durationDays:5},{name:'a',price:'10000000.01',durationDays:5}])assert.ok(validatePlan(b).err.length>0,JSON.stringify(b));
  assert.deepEqual(validatePlan({isActive:false},{partial:true}).err,[]);
  assert.deepEqual(validatePlan({name:'Free trial'},{partial:true,isTrial:true}).err,[]);
});

import crypto from 'node:crypto';
import {serialize,parseAndVerify,FORMAT} from '../src/backupfmt.js';
const KEY=crypto.randomBytes(32);
const mk=()=>({header:{format:FORMAT,formatVersion:1,schemaVersion:2,createdAt:new Date().toISOString(),counts:{users:2,t:0},columns:{users:['id','email','meta'],t:['a']},encryption:{keyCheck:'x'}},
  tables:{users:[{id:1,email:'ü@x.in',meta:{a:[1,2,{b:'日本語'}],c:null}},{id:2,email:'b',meta:null}],t:[]}});
test('backup format: round trip verifies',()=>{const {header,tables}=mk();const r=parseAndVerify(serialize(header,tables,KEY),KEY);assert.ok(r.ok);assert.deepEqual(r.tables,tables)});
test('backup format: tampering, wrong key and garbage are rejected',()=>{
  const {header,tables}=mk();const s=serialize(header,tables,KEY);
  assert.equal(parseAndVerify(s.replace('"id":2','"id":3'),KEY).error,'integrity_check_failed');
  assert.equal(parseAndVerify(s,crypto.randomBytes(32)).error,'integrity_check_failed');
  assert.equal(parseAndVerify('{"nope":1}',KEY).error,'invalid_structure');assert.equal(parseAndVerify('not json',KEY).error,'not_a_backup_file');
  const evil=mk();evil.tables['users; drop table users']=[];evil.header.counts['users; drop table users']=0;evil.header.columns['users; drop table users']=[];
  assert.equal(parseAndVerify(serialize(evil.header,evil.tables,KEY),KEY).error,'invalid_table_name');
  const e2=mk();e2.tables.users[0]['x"y']=1;assert.equal(parseAndVerify(serialize(e2.header,e2.tables,KEY),KEY).error,'unknown_column_in_row');
  const e3=mk();e3.header.counts.users=5;assert.equal(parseAndVerify(serialize(e3.header,e3.tables,KEY),KEY).error,'row_count_mismatch');
  const e4=mk();e4.header.format='other';assert.equal(parseAndVerify(serialize(e4.header,e4.tables,KEY),KEY).error,'wrong_format');
  const e5=mk();e5.header.formatVersion=99;assert.equal(parseAndVerify(serialize(e5.header,e5.tables,KEY),KEY).error,'unsupported_format_version');
  const e6=mk();e6.tables.users[0]='x';assert.equal(parseAndVerify(serialize(e6.header,e6.tables,KEY),KEY).error,'invalid_row');
});
