// Logical backup / restore / delete for the embedded PGlite database.
//
// Why logical (JSON) and not a copy of the data directory: the data directory lives on Render's ephemeral disk and is bound to
// the exact PGlite/Postgres build; a logical export is version-independent, can be validated before touching anything, and is
// downloaded straight to the admin's device. Every table in the "public" schema is discovered from the catalog at runtime, so no
// table can be forgotten when the schema grows.
//
// Consistency + atomicity: the single PGlite connection is serialized by lib.js. Backup/restore/delete hold that connection for
// their whole duration (db.connect), so no other query can interleave. Restore runs inside ONE transaction (TRUNCATE is
// transactional in Postgres) and verifies the result BEFORE commit; any failure rolls everything back to the previous state.
import zlib from 'node:zlib';
import {promisify} from 'node:util';
import {db,q,enc,dec,subkey,KEY_FORMAT,rand,audit} from './lib.js';
import {SCHEMA_VERSION,SEED_SQL} from './migrations.js';
import {serialize,parseAndVerify,FORMAT,FORMAT_VERSION,LIMITS} from './backupfmt.js';
import {AppError} from './pure.js';

const gzip=promisify(zlib.gzip),gunzip=promisify(zlib.gunzip);
const APP_VERSION='0.3.0';
const CANARY='mk-backup-key-check-v1';
// Columns that hold AES-GCM ciphertext. They are exported and restored as-is (still encrypted) and must decrypt with the current ENC_KEY.
export const ENCRYPTED_COLUMNS={payment_configs:['app_password_enc'],panels:['secret_enc','prev_secret_enc']};
const qi=n=>'"'+String(n).replace(/"/g,'""')+'"';
const macKey=()=>subkey('backup-mac-v1');
const KEY_TABLES=['users','panels','payment_configs','transactions','subscription_plans','subscriptions','membership_payments','trial_usage','audit_logs'];

const TABLES_SQL="select table_name from information_schema.tables where table_schema='public' and table_type='BASE TABLE' and table_name<>'schema_migrations' order by table_name";
const ACTIVITY_SQL=`select greatest(
  (select max(at) from audit_logs where action not like 'db\\_%'),(select max(created_at) from users),(select max(created_at) from panels),(select max(created_at) from transactions),
  (select max(created_at) from membership_payments),(select max(created_at) from subscriptions),(select max(at) from subscription_audit)) m`;

async function catalog(run){
  const tables=(await run(TABLES_SQL)).rows.map(r=>r.table_name);
  const columns={};
  for(const t of tables)columns[t]=(await run("select column_name from information_schema.columns where table_schema='public' and table_name=$1 order by ordinal_position",[t])).rows.map(r=>r.column_name);
  return {tables,columns};
}
const counts=async(run,tables)=>{const o={};for(const t of tables)o[t]=Number((await run(`select count(*)::int c from ${qi(t)}`)).rows[0].c);return o};
const activity=async run=>{const m=(await run(ACTIVITY_SQL)).rows[0].m;return m?new Date(m).toISOString():null};

// ---------- backup ----------
async function dumpWith(cx,actor){
  const run=(s,p)=>cx.query(s,p);
  const {tables,columns}=await catalog(run);
  const data={};
  for(const t of tables){const d=(await run(`select coalesce(json_agg(row_to_json(x)),'[]'::json) as d from ${qi(t)} x`)).rows[0].d;data[t]=typeof d==='string'?JSON.parse(d):d}
  const c={};for(const t of tables)c[t]=data[t].length;
  const header={format:FORMAT,formatVersion:FORMAT_VERSION,schemaVersion:SCHEMA_VERSION,appVersion:APP_VERSION,createdAt:new Date().toISOString(),createdBy:actor,
    encryption:{algorithm:'aes-256-gcm',keyFormat:KEY_FORMAT,keyCheck:enc(CANARY),note:'The ENC_KEY is not stored in this file. Encrypted credentials can only be used with the same ENC_KEY.'},
    lastActivityAt:await activity(run),counts:c,columns,tableOrder:tables};
  const buf=await gzip(Buffer.from(serialize(header,data,macKey())),{level:6});
  return {buf,header};
}
let safety=null; // last pre-restore/pre-delete safety backup (memory only: Render's disk is ephemeral)
export const safetyInfo=()=>safety&&{createdAt:safety.createdAt,reason:safety.reason,sizeBytes:safety.buf.length};
export const safetyBuffer=()=>safety&&safety.buf;

export async function createBackup(actor){
  const cx=await db.connect(); // holds the lock: consistent snapshot, no concurrent writes
  try{
    await cx.query('begin');
    try{return await dumpWith(cx,actor)}finally{await cx.query('rollback').catch(()=>{})}
  }finally{cx.release()}
}

// ---------- inspect an upload (no changes are made) ----------
async function compat(run,parsed){
  const {header,tables}=parsed,errors=[],warnings=[];
  const cur=await catalog(run);
  if(header.schemaVersion>SCHEMA_VERSION)errors.push(`The backup comes from a newer version of this application (schema ${header.schemaVersion}, this server supports ${SCHEMA_VERSION}). Update the application first.`);
  for(const t of Object.keys(tables)){
    if(!cur.tables.includes(t)){errors.push(`The backup contains an unknown table "${t}".`);continue}
    for(const c of header.columns[t])if(!cur.columns[t].includes(c))errors.push(`Table "${t}" has a column "${c}" that does not exist in this database version.`);
  }
  for(const t of cur.tables)if(!(t in tables)){
    if(header.schemaVersion>=SCHEMA_VERSION)errors.push(`The backup is missing the table "${t}".`);
    else warnings.push(`The backup predates the table "${t}"; it will be empty after the restore.`);
  }
  // Encryption compatibility: the ENC_KEY of THIS server must be able to decrypt the backup's secrets.
  try{if(dec(header.encryption.keyCheck)!==CANARY)throw new Error('x')}catch{errors.push('ENC_KEY mismatch: this server\'s ENC_KEY cannot decrypt the backup\'s encryption check value. Set the original ENC_KEY before restoring.')}
  if(!errors.length)for(const [t,cols] of Object.entries(ENCRYPTED_COLUMNS))for(const r of tables[t]||[])for(const c of cols)if(r[c]!=null){
    try{dec(r[c])}catch{errors.push(`Encrypted value ${t}.${c} cannot be decrypted with the current ENC_KEY. Restoring would leave unusable credentials.`);break}
  }
  const curCounts=await counts(run,cur.tables),curAct=await activity(run);
  const older=!!header.lastActivityAt&&!!curAct&&+new Date(header.lastActivityAt)<+new Date(curAct);
  const rows=cur.tables.map(t=>({table:t,backup:tables[t]?.length??0,current:curCounts[t]})).sort((a,b)=>(KEY_TABLES.indexOf(b.table)>=0)-(KEY_TABLES.indexOf(a.table)>=0)||a.table.localeCompare(b.table));
  const losing=rows.filter(r=>KEY_TABLES.includes(r.table)&&r.backup<r.current).map(r=>`${r.table}: ${r.current} → ${r.backup}`);
  return {errors,warnings,older,losing,rows,backupActivity:header.lastActivityAt,currentActivity:curAct};
}

const OLDER_MSG='You are restoring an older database backup. Newer users, transactions, subscriptions, or settings may be lost. Are you sure you want to continue?';
let pending=null; // one validated upload waiting for explicit confirmation (memory only, 10 minutes)
const clearPending=()=>{pending=null};

export async function inspectUpload(buf,filename,actor){
  clearPending();
  if(!Buffer.isBuffer(buf)||!buf.length)throw new AppError('empty_upload',400,'No file was received.');
  if(buf.length>LIMITS.maxCompressed)throw new AppError('file_too_large',413,'The backup file is too large.');
  if(buf[0]!==0x1f||buf[1]!==0x8b)throw new AppError('not_a_backup_file',400,'This is not a backup file created by this application (.mkbackup.gz).');
  let raw;try{raw=await gunzip(buf,{maxOutputLength:LIMITS.maxRaw})}catch{throw new AppError('invalid_or_oversized_archive',400,'The backup could not be decompressed or is larger than allowed.')}
  const p=parseAndVerify(raw.toString('utf8'),macKey());
  if(!p.ok)throw new AppError(p.error,400,p.detail||p.error);
  const c=await compat(q,p);
  const summary={fileName:String(filename||'').slice(0,120),sizeBytes:buf.length,createdAt:p.header.createdAt,createdBy:p.header.createdBy,appVersion:p.header.appVersion,schemaVersion:p.header.schemaVersion,currentSchemaVersion:SCHEMA_VERSION,
    keyFormat:p.header.encryption.keyFormat,tables:c.rows,older:c.older,olderMessage:c.older?OLDER_MSG:null,dataLoss:c.losing,warnings:c.warnings,errors:c.errors,
    backupLastActivity:c.backupActivity,currentLastActivity:c.currentActivity,restorable:c.errors.length===0};
  if(!summary.restorable)return {token:null,summary};
  const token=rand(24);pending={token,parsed:p,at:Date.now(),actor,older:c.older};
  setTimeout(()=>{if(pending&&pending.token===token)clearPending()},10*60*1000).unref();
  return {token,summary};
}

// ---------- restore ----------
async function fkOrder(run,tables){
  const {rows}=await run("select c.conrelid::regclass::text child,c.confrelid::regclass::text parent from pg_constraint c join pg_namespace n on n.oid=c.connamespace where c.contype='f' and n.nspname='public'");
  const deps=new Map(tables.map(t=>[t,new Set()]));
  for(const r of rows){const ch=r.child.replace(/^"|"$/g,''),pa=r.parent.replace(/^"|"$/g,'');if(ch!==pa&&deps.has(ch)&&deps.has(pa))deps.get(ch).add(pa)}
  const out=[],done=new Set();
  while(out.length<tables.length){
    const next=tables.filter(t=>!done.has(t)&&[...deps.get(t)].every(d=>done.has(d)));
    if(!next.length)throw new Error('Foreign-key cycle detected; cannot order tables for restore.');
    for(const t of next){done.add(t);out.push(t)}
  }
  return out;
}
async function resetSequences(run,tables,columns){
  for(const t of tables)for(const c of columns[t]){
    const s=(await run('select pg_get_serial_sequence($1,$2) s',['public.'+qi(t),c])).rows[0].s;
    if(!s)continue;
    const m=(await run(`select coalesce(max(${qi(c)}),0)+1 m from ${qi(t)}`)).rows[0].m;
    await run('select setval($1::regclass,$2,false)',[s,String(m)]);
  }
}
async function truncateAll(run,tables){await run(`truncate table ${tables.map(qi).join(',')} restart identity cascade`)}

export async function confirmRestore({token,confirmText,acknowledgeOlder},actor){
  if(!pending||pending.token!==token||Date.now()-pending.at>10*60*1000){clearPending();throw new AppError('no_pending_upload',409,'The uploaded backup is no longer available. Upload it again.')}
  if(confirmText!=='RESTORE')throw new AppError('confirmation_required',400,'Type RESTORE to confirm.');
  const up=pending,{header,tables}=up.parsed,started=Date.now();
  const cx=await db.connect(); // from here on: nobody else can write
  let result;
  try{
    await cx.query('begin');
    const run=(s,p)=>cx.query(s,p);
    const c=await compat(run,up.parsed); // re-validate against the database as it is NOW
    if(c.errors.length)throw new AppError('backup_incompatible',409,c.errors[0]);
    if(c.older&&acknowledgeOlder!==true)throw new AppError('older_backup_not_acknowledged',409,OLDER_MSG);
    const sb=await dumpWith(cx,'safety:'+actor); // safety copy of the current state, downloadable until the process restarts
    safety={buf:sb.buf,createdAt:new Date().toISOString(),reason:'Automatic copy taken before restoring a backup'};
    const cur=await catalog(run),order=await fkOrder(run,cur.tables);
    await truncateAll(run,cur.tables);
    for(const t of order){
      const rows=tables[t]||[];if(!rows.length)continue;
      const cols=header.columns[t].filter(col=>cur.columns[t].includes(col));
      const cl=cols.map(qi).join(',');
      for(let i=0;i<rows.length;i+=2000){
        await run(`insert into ${qi(t)}(${cl}) select ${cl} from json_populate_recordset(null::${qi(t)},$1::json)`,[JSON.stringify(rows.slice(i,i+2000))]);
      }
    }
    // integrity verification BEFORE commit: every table must contain exactly the backup's rows (FKs/uniques/checks were enforced by the inserts)
    const after=await counts(run,cur.tables);
    for(const t of cur.tables)if(after[t]!==(tables[t]?.length??0))throw new Error(`Integrity check failed for table ${t}: expected ${tables[t]?.length??0} rows, found ${after[t]}.`);
    await resetSequences(run,cur.tables,cur.columns);
    await run(SEED_SQL);
    await run('select 1');
    await cx.query('commit');
    result={tables:after,restoredFrom:header.createdAt,durationMs:Date.now()-started};
  }catch(e){
    await cx.query('rollback').catch(()=>{}); // previous state is preserved
    throw e instanceof AppError?e:new AppError('restore_failed',500,'Restore failed and was rolled back; the previous database is unchanged. Reason: '+String(e.message).slice(0,300));
  }finally{cx.release()}
  clearPending();
  audit('admin:'+actor,'db_restored',null,{backupCreatedAt:result.restoredFrom,durationMs:result.durationMs}).catch(console.error);
  return {...result,safetyBackup:safetyInfo()};
}

// ---------- delete everything ----------
export async function deleteDatabase(actor){
  const cx=await db.connect();
  try{
    await cx.query('begin');
    const run=(s,p)=>cx.query(s,p);
    const sb=await dumpWith(cx,'safety:'+actor);
    safety={buf:sb.buf,createdAt:new Date().toISOString(),reason:'Automatic copy taken before deleting the database'};
    const cur=await catalog(run);
    await truncateAll(run,cur.tables);
    await resetSequences(run,cur.tables,cur.columns);
    await run(SEED_SQL); // the default trial plan is re-created; everything else is empty
    await cx.query('commit');
  }catch(e){await cx.query('rollback').catch(()=>{});throw new AppError('delete_failed',500,'Deleting failed and was rolled back. '+String(e.message).slice(0,200))}
  finally{cx.release()}
  clearPending();
  await audit('admin:'+actor,'db_deleted',null,{});
  return {safetyBackup:safetyInfo()};
}

export async function dbInfo(){
  const cur=await catalog(q);
  return {schemaVersion:SCHEMA_VERSION,formatVersion:FORMAT_VERSION,appVersion:APP_VERSION,keyFormat:KEY_FORMAT,lastActivityAt:await activity(q),tables:Object.entries(await counts(q,cur.tables)).map(([table,rows])=>({table,rows})),
    safetyBackup:safetyInfo(),limits:{maxUploadMB:LIMITS.maxCompressed/1048576},
    storage:'Embedded PGlite in '+(process.env.DB_DIR||'/tmp/mk-db')+' - temporary on Render free tier. Download backups to your own device.'};
}
