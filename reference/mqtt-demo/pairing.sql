-- Run this in the Supabase SQL Editor for gamma-dev.
begin;

create schema if not exists gamma_private;
revoke all on schema gamma_private from public, anon, authenticated;
grant usage on schema gamma_private to authenticated;

-- Check the authentication method in the access token verified by Supabase.
create or replace function gamma_private.has_password_session()
returns boolean
language sql
stable
set search_path = ''
as $$
  select coalesce((auth.jwt() -> 'amr') @> '[{"method":"password"}]'::jsonb, false);
$$;

revoke all on function gamma_private.has_password_session() from public, anon, authenticated;
grant execute on function gamma_private.has_password_session() to authenticated;

create table if not exists public.gamma_boards (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  owner_id uuid references auth.users(id) on delete cascade,
  is_demo boolean not null default false,
  paired_at timestamptz
);

create index if not exists gamma_boards_owner_idx on public.gamma_boards (owner_id);
alter table public.gamma_boards enable row level security;
revoke all on public.gamma_boards from public, anon, authenticated;
grant select on public.gamma_boards to authenticated;

drop policy if exists "Read owned Gamma boards" on public.gamma_boards;
create policy "Read owned Gamma boards" on public.gamma_boards
  for select to authenticated
  using ((select auth.uid()) = owner_id);

drop policy if exists "Require password sign-in" on public.gamma_boards;
create policy "Require password sign-in" on public.gamma_boards
  as restrictive
  for select to authenticated
  using ((select gamma_private.has_password_session()));

create table if not exists gamma_private.board_pairings (
  board_id uuid primary key references public.gamma_boards(id) on delete cascade,
  code_hash bytea unique not null,
  expires_at timestamptz not null
);

alter table gamma_private.board_pairings enable row level security;
revoke all on gamma_private.board_pairings from public, anon, authenticated;

-- The owner comes from Supabase Auth. The client supplies only the pairing code.
create or replace function gamma_private.claim_board(p_code text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  claimant uuid := auth.uid();
  code text := pg_catalog.upper(pg_catalog.regexp_replace(p_code, '[-[:space:]]', '', 'g'));
  claimed_id uuid;
begin
  if claimant is null or not gamma_private.has_password_session() then
    raise exception 'Sign in with your Gamma password to pair a board.' using errcode = '42501';
  end if;
  if code is null or code !~ '^[0-9A-F]{16}$' then
    raise exception 'This pairing code is invalid, expired or already used.';
  end if;

  update public.gamma_boards as board
     set owner_id = claimant, paired_at = pg_catalog.clock_timestamp()
    from gamma_private.board_pairings as pairing
   where board.id = pairing.board_id
     and board.owner_id is null
     and pairing.code_hash = pg_catalog.sha256(pg_catalog.convert_to(code, 'UTF8'))
     and pairing.expires_at > pg_catalog.clock_timestamp()
   returning board.id into claimed_id;

  if not found then
    raise exception 'This pairing code is invalid, expired or already used.';
  end if;

  delete from gamma_private.board_pairings where board_id = claimed_id;
  return claimed_id;
end;
$$;

revoke all on function gamma_private.claim_board(text) from public, anon, authenticated;
grant execute on function gamma_private.claim_board(text) to authenticated;

-- The public RPC runs with the requesting role. The helper lives in a private schema.
create or replace function public.claim_gamma_board(p_code text)
returns uuid
language sql
security invoker
set search_path = ''
as $$
  select gamma_private.claim_board(p_code);
$$;

revoke all on function public.claim_gamma_board(text) from public, anon, authenticated;
grant execute on function public.claim_gamma_board(text) to authenticated;

-- Run this function from SQL Editor to simulate a board asking for a fresh code.
create or replace function gamma_private.new_demo_board()
returns text
language plpgsql
security invoker
set search_path = ''
as $$
declare
  new_board_id uuid;
  entropy text := pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', '');
  code text := pg_catalog.upper(pg_catalog.left(entropy, 12) || pg_catalog.right(entropy, 4));
begin
  insert into public.gamma_boards (name, is_demo)
    values ('Desk Demo', true) returning id into new_board_id;

  insert into gamma_private.board_pairings (board_id, code_hash, expires_at)
    values (new_board_id, pg_catalog.sha256(pg_catalog.convert_to(code, 'UTF8')),
            pg_catalog.clock_timestamp() + interval '10 minutes');

  return pg_catalog.regexp_replace(code, '(.{4})(.{4})(.{4})(.{4})', '\1-\2-\3-\4');
end;
$$;

revoke all on function gamma_private.new_demo_board() from public, anon, authenticated;

commit;

-- Copy the result into Gamma's Add board form within 10 minutes.
select gamma_private.new_demo_board() as pairing_code;