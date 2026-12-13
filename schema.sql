create table if not exists users(id bigserial primary key,discord_id text unique not null,username text,email text,email_verified bool,banned bool default false,created_at timestamptz default now());
create table if not exists sessions(token_hash text primary key,user_id bigint references users on delete cascade,expires_at timestamptz not null);
create table if not exists panels(id uuid primary key default gen_random_uuid(),user_id bigint unique references users,owner_email text not null,
 website_url text,status text not null default 'ACTIVE' check(status in('ACTIVE','REVOKED','SUSPENDED','BANNED')),
 secret_enc text,prev_secret_enc text,prev_expires timestamptz,created_at timestamptz default now(),last_seen timestamptz);
create table if not exists onboarding_codes(code_hash text primary key,user_id bigint references users,expires_at timestamptz not null,used_at timestamptz);
create table if not exists nonces(panel_id uuid,nonce text,seen_at timestamptz default now(),primary key(panel_id,nonce));
create table if not exists server_info(panel_id uuid primary key references panels on delete cascade,name text,host text,port int default 25565,description text,
 discord_invite text,website_url text,logo_url text,online bool default false,players_online int,players_max int,motd text,
 fail_count int default 0,last_ok timestamptz,last_checked timestamptz);
create table if not exists payment_configs(panel_id uuid primary key references panels on delete cascade,gmail text not null,app_password_enc text not null,upi_id text not null,
 gmail_state text default 'UNKNOWN',updated_at timestamptz default now());
create table if not exists transactions(id text primary key,panel_id uuid not null references panels,base_paise bigint not null check(base_paise>0),payable_paise bigint not null,
 status text not null default 'PENDING' check(status in('PENDING','SUCCESS','EXPIRED','FAILED')),created_at timestamptz default now(),listen_started_at timestamptz,expires_at timestamptz not null,paid_at timestamptz);
create unique index if not exists tx_unique_pending on transactions(panel_id,payable_paise) where status='PENDING';
create index if not exists tx_created on transactions(created_at);
create table if not exists processed_emails(panel_id uuid,message_id text,tx_id text,seen_at timestamptz default now(),primary key(panel_id,message_id));
create table if not exists settings(key text primary key,value text not null);
create table if not exists audit_logs(id bigserial primary key,at timestamptz default now(),actor text,action text,panel_id uuid,detail jsonb);
alter table payment_configs add column if not exists gmail_note text;
