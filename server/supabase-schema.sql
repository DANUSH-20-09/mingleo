-- RandomVibz Persistent Database Schema for Supabase (Postgres)
-- Run this once in your Supabase Dashboard -> SQL Editor

create table if not exists public.randomvibz_users (
  id text primary key,
  name text not null,
  email text unique not null,
  avatar text,
  provider text not null default 'email',
  password_hash text,
  email_verified boolean not null default false,
  verification_token_hash text,
  verification_expires_at bigint,
  verification_sent_at bigint,
  otp_attempts integer not null default 0,
  pending_password_hash text,
  created_at bigint not null,
  last_login_at bigint not null
);

alter table public.randomvibz_users
  add column if not exists email_verified boolean not null default false,
  add column if not exists verification_token_hash text,
  add column if not exists verification_expires_at bigint,
  add column if not exists verification_sent_at bigint,
  add column if not exists otp_attempts integer not null default 0,
  add column if not exists pending_password_hash text;

create index if not exists idx_randomvibz_users_created_at
  on public.randomvibz_users (created_at desc);

alter table public.randomvibz_users enable row level security;

create table if not exists public.reports (
  id text primary key,
  "reporterSocketId" text,
  "reporterGuestId" text,
  "reportedSocketId" text,
  "reportedGuestId" text,
  category text not null,
  details text,
  language text,
  timestamp bigint not null
);

alter table public.reports enable row level security;
