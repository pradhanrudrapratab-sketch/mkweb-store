// Backup file format (dependency-free, unit-tested). A backup is gzip(JSON):
//   {"header":{...},"tables":{"users":[{...}],...},"mac":"<hex>"}
// mac = HMAC-SHA256(key derived from ENC_KEY, header + "\n" + tables). It detects corruption/tampering and also proves the file
// was produced under the same ENC_KEY, so a forged or foreign backup cannot be restored. The ENC_KEY itself is NEVER written to the file.
import crypto from 'node:crypto';
export const FORMAT='mk-backup',FORMAT_VERSION=1;
export const LIMITS={maxCompressed:30*1024*1024,maxRaw:150*1024*1024,maxTables:100,maxRows:2000000};
export const TABLE_NAME=/^[a-z_][a-z0-9_]{0,62}$/;
const mac=(key,h,t)=>crypto.createHmac('sha256',key).update(h).update('\n').update(t).digest('hex');
const isObj=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);

export function serialize(header,tables,macKey){
  const h=JSON.stringify(header),t=JSON.stringify(tables);
  return `{"header":${h},"tables":${t},"mac":"${mac(macKey,h,t)}"}`;
}
// Returns {ok:true,header,tables} or {ok:false,error,detail}. Never throws on hostile input.
export function parseAndVerify(text,macKey){
  let o;try{o=JSON.parse(text)}catch{return {ok:false,error:'not_a_backup_file',detail:'The file is not valid backup data.'}}
  if(!isObj(o)||!isObj(o.header)||!isObj(o.tables)||typeof o.mac!=='string')return {ok:false,error:'invalid_structure',detail:'Missing header, tables or integrity value.'};
  const h=o.header;
  if(h.format!==FORMAT)return {ok:false,error:'wrong_format',detail:'This is not a MrKrishna Webstore backup.'};
  if(!Number.isInteger(h.formatVersion)||h.formatVersion<1||h.formatVersion>FORMAT_VERSION)return {ok:false,error:'unsupported_format_version',detail:'Backup format version '+h.formatVersion+' is not supported by this server.'};
  if(!Number.isInteger(h.schemaVersion)||h.schemaVersion<1)return {ok:false,error:'invalid_schema_version'};
  if(!(+new Date(h.createdAt)>0))return {ok:false,error:'invalid_created_at'};
  if(!isObj(h.counts)||!isObj(h.columns)||!isObj(h.encryption)||typeof h.encryption.keyCheck!=='string')return {ok:false,error:'invalid_header'};
  const names=Object.keys(o.tables);
  if(names.length>LIMITS.maxTables)return {ok:false,error:'too_many_tables'};
  let total=0;
  for(const n of names){
    if(!TABLE_NAME.test(n))return {ok:false,error:'invalid_table_name'};
    const rows=o.tables[n];
    if(!Array.isArray(rows)||h.counts[n]!==rows.length)return {ok:false,error:'row_count_mismatch',detail:'Table '+n+' does not match its recorded row count.'};
    if(!Array.isArray(h.columns[n])||!h.columns[n].every(c=>typeof c==='string'&&TABLE_NAME.test(c)))return {ok:false,error:'invalid_columns',detail:n};
    total+=rows.length;if(total>LIMITS.maxRows)return {ok:false,error:'too_many_rows'};
    const cols=new Set(h.columns[n]);
    for(const r of rows){if(!isObj(r))return {ok:false,error:'invalid_row',detail:n};for(const k in r)if(!cols.has(k))return {ok:false,error:'unknown_column_in_row',detail:n+'.'+k}}
  }
  const m=mac(macKey,JSON.stringify(h),JSON.stringify(o.tables));
  const a=Buffer.from(m),b=Buffer.from(o.mac);
  if(a.length!==b.length||!crypto.timingSafeEqual(a,b))return {ok:false,error:'integrity_check_failed',detail:'The backup is corrupted or modified, or it was created with a different ENC_KEY.'};
  return {ok:true,header:h,tables:o.tables};
}
