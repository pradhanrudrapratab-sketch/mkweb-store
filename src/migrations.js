// Lightweight, repeatable migrations. Every migration is idempotent AND recorded in schema_migrations, so running
// on startup is safe on a fresh database, on an existing database, and after a restart.
// Migration 1 is the original schema.sql (unchanged); existing rows are never touched.
import fs from 'node:fs';
const baseline=fs.readFileSync(new URL('../schema.sql',import.meta.url),'utf8');

const subscriptions=`
create table if not exists subscription_plans(
  id bigserial primary key,
  name text not null check(length(name) between 1 and 80),
  description text not null default '',
  price_paise bigint not null check(price_paise>=0),
  duration_days int not null check(duration_days between 1 and 3650),
  is_active bool not null default true,
  is_trial bool not null default false,
  sort_order int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now());
create unique index if not exists plans_one_trial on subscription_plans(is_trial) where is_trial;

-- Membership payments (MrKrishna Payment API). Deliberately separate from the child-panel "transactions" table.
create table if not exists membership_payments(
  id bigserial primary key,
  user_id bigint not null references users(id),
  plan_id bigint references subscription_plans(id) on delete set null,
  plan_name text not null,
  plan_duration_days int not null check(plan_duration_days>0),
  expected_paise bigint not null check(expected_paise>0),
  payable_paise bigint not null check(payable_paise>0),
  gateway_tx_id text not null unique,
  payment_link text not null,
  qr_link text,
  status text not null default 'PENDING' check(status in('PENDING','PAID','FAILED','EXPIRED','MISMATCH')),
  confirmed_paise bigint,
  assignment_status text not null default 'NONE' check(assignment_status in('NONE','ASSIGNED','FAILED')),
  assignment_note text,
  created_at timestamptz not null default now(),
  paid_at timestamptz,
  last_checked_at timestamptz,
  check_count int not null default 0,
  last_note text);
create index if not exists mp_user on membership_payments(user_id,created_at);
create index if not exists mp_open on membership_payments(status) where status in('PENDING','MISMATCH','EXPIRED');

-- Every subscription row keeps its own snapshot of plan name / price / duration, so later plan edits or deletion never change it.
create table if not exists subscriptions(
  id bigserial primary key,
  user_id bigint not null references users(id),
  plan_id bigint references subscription_plans(id) on delete set null,
  plan_name text not null,
  price_paise bigint not null default 0,
  duration_days int not null check(duration_days>0),
  is_trial bool not null default false,
  source text not null check(source in('TRIAL','PURCHASE','ADMIN')),
  status text not null check(status in('QUEUED','ACTIVE','EXPIRED','CANCELLED','UNASSIGNED')),
  payment_id bigint references membership_payments(id),
  assigned_by text,
  queued_at timestamptz not null default now(),
  starts_at timestamptz,
  expires_at timestamptz,
  ended_at timestamptz,
  end_reason text,
  created_at timestamptz not null default now(),
  check(status<>'ACTIVE' or (starts_at is not null and expires_at is not null)));
-- DB-level guarantees: one ACTIVE subscription per account; one payment can create at most one subscription.
create unique index if not exists sub_one_active on subscriptions(user_id) where status='ACTIVE';
create unique index if not exists sub_one_per_payment on subscriptions(payment_id) where payment_id is not null;
create index if not exists sub_user on subscriptions(user_id,status);

-- Permanent trial history: never deleted by logout, panel re-creation or subscription changes.
create table if not exists trial_usage(
  user_id bigint primary key references users(id),
  discord_id text not null unique,
  email text,
  subscription_id bigint,
  panel_id uuid,
  activated_at timestamptz not null default now());

create table if not exists subscription_audit(
  id bigserial primary key,
  at timestamptz not null default now(),
  actor text,
  action text not null,
  user_id bigint,
  subscription_id bigint,
  detail jsonb);
create index if not exists sa_user on subscription_audit(user_id,id);
`;

export const MIGRATIONS=[{v:1,name:'baseline',sql:baseline},{v:2,name:'subscriptions',sql:subscriptions}];
export const SCHEMA_VERSION=MIGRATIONS[MIGRATIONS.length-1].v;

// Default data that must always exist (the one default trial plan). Safe to call repeatedly; used after migrate, restore and delete.
export const SEED_SQL=`insert into subscription_plans(name,description,price_paise,duration_days,is_trial,sort_order)
  select 'Free Trial','14 days free. Available once per account.',0,14,true,-100 where not exists(select 1 from subscription_plans where is_trial)`;

export async function migrate(pgl){
  await pgl.exec('create table if not exists schema_migrations(version int primary key,name text not null,applied_at timestamptz not null default now())');
  const done=new Set((await pgl.query('select version from schema_migrations')).rows.map(r=>Number(r.version)));
  for(const m of MIGRATIONS){
    if(done.has(m.v))continue;
    await pgl.exec('begin');
    try{await pgl.exec(m.sql);await pgl.query('insert into schema_migrations(version,name) values($1,$2)',[m.v,m.name]);await pgl.exec('commit')}
    catch(e){await pgl.exec('rollback').catch(()=>{});throw new Error('Migration '+m.v+' ('+m.name+') failed: '+e.message)}
    console.log('[migrate] applied',m.v,m.name);
  }
  await pgl.exec(SEED_SQL);
}
