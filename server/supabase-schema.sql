-- Mingleo Persistent Database Schema for Supabase (Postgres)
-- Run this once in your Supabase Dashboard -> SQL Editor

create table if not exists public.mingleo_users (
  id text primary key,
  name text not null,
  email text unique not null,
  avatar text,
  provider text not null default 'email',
  password_hash text,
  created_at bigint not null,
  last_login_at bigint not null
);

create index if not exists idx_mingleo_users_created_at
  on public.mingleo_users (created_at desc);

alter table public.mingleo_users enable row level security;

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
