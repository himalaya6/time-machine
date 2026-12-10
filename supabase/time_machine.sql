-- Supabase Time Machine: run once in the SQL Editor (Cmd+Enter).
create extension if not exists pg_cron;
-- Shared to-do board + a history table filled by a trigger, protected by RLS,
-- streamed with Realtime, and an undo function that rewinds rows.

create table if not exists public.todos (
  id uuid primary key default gen_random_uuid(),
  title text not null check (char_length(title) between 1 and 200),
  done boolean not null default false,
  photo_path text,
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.profiles (
  id uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 40)
);

create table if not exists public.history (
  id bigint generated always as identity primary key,
  table_name text not null,
  row_id uuid not null,
  op text not null check (op in ('INSERT','UPDATE','DELETE')),
  old_row jsonb,
  new_row jsonb,
  changed text[],
  actor_id uuid,
  actor_name text,
  at timestamptz not null default now()
);
create index if not exists history_row_idx on public.history (row_id, id desc);

alter table public.todos enable row level security;
alter table public.profiles enable row level security;
alter table public.history enable row level security;

-- Shared board: any signed-in user (anonymous included) can read and change to-dos.
drop policy if exists todos_all on public.todos;
create policy todos_all on public.todos for all to authenticated using (true) with check (true);

drop policy if exists profiles_read on public.profiles;
create policy profiles_read on public.profiles for select to authenticated using (true);
drop policy if exists profiles_write on public.profiles;
create policy profiles_write on public.profiles for insert to authenticated with check (id = auth.uid());
drop policy if exists profiles_update on public.profiles;
create policy profiles_update on public.profiles for update to authenticated using (id = auth.uid());

-- History is read-only for clients: only the trigger (security definer) writes it.
drop policy if exists history_read on public.history;
create policy history_read on public.history for select to authenticated using (true);
revoke insert, update, delete on public.history from anon, authenticated;

create or replace function public.record_history() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  o jsonb := case when tg_op <> 'INSERT' then to_jsonb(old) - 'updated_at' end;
  n jsonb := case when tg_op <> 'DELETE' then to_jsonb(new) - 'updated_at' end;
  diff text[];
  who uuid := auth.uid();
  owner uuid := coalesce((n->>'owner_id')::uuid, (o->>'owner_id')::uuid);
begin
  -- Erasure: the owner is being deleted (cascade); don't record or the delete fails.
  if tg_op = 'DELETE' and not exists (select 1 from auth.users where id = owner) then
    return old;
  end if;
  if tg_op = 'UPDATE' then
    select array_agg(k) into diff from jsonb_object_keys(n) k
      where n->k is distinct from o->k;
    if diff is null then return new; end if;  -- no-op update: no history row
  end if;
  insert into public.history (table_name, row_id, op, old_row, new_row, changed, actor_id, actor_name)
  values (tg_table_name, coalesce((n->>'id')::uuid, (o->>'id')::uuid), tg_op, o, n, diff, who,
          coalesce((select name from public.profiles where id = who), 'system'));
  return coalesce(new, old);
end $$;

create or replace function public.touch_updated_at() returns trigger language plpgsql as $$
begin new.updated_at := now(); return new; end $$;

drop trigger if exists todos_touch on public.todos;
create trigger todos_touch before update on public.todos
  for each row execute function public.touch_updated_at();
drop trigger if exists todos_history on public.todos;
create trigger todos_history after insert or update or delete on public.todos
  for each row execute function public.record_history();

-- Undo: put every row changed after history id `cutoff` back the way it was then.
-- Uses history ids, not client clocks. Returns the number of rows restored.
create or replace function public.undo_after(cutoff bigint) returns int
language plpgsql security definer set search_path = public as $$
declare
  r record;
  n int := 0;
begin
  for r in
    select distinct on (h.row_id) h.row_id, h.old_row, h.op
    from public.history h
    where h.id > cutoff and h.table_name = 'todos'
    order by h.row_id, h.id asc   -- first change after the cutoff holds the "before" state
  loop
    if r.op = 'INSERT' then
      delete from public.todos where id = r.row_id;
    else
      insert into public.todos (id, title, done, photo_path, owner_id, created_at)
      select (r.old_row->>'id')::uuid, r.old_row->>'title', (r.old_row->>'done')::boolean,
             r.old_row->>'photo_path', (r.old_row->>'owner_id')::uuid,
             (r.old_row->>'created_at')::timestamptz
      where exists (select 1 from auth.users where id = (r.old_row->>'owner_id')::uuid)
      on conflict (id) do update set title = excluded.title, done = excluded.done,
        photo_path = excluded.photo_path;
    end if;
    n := n + 1;
  end loop;
  return n;
end $$;
grant execute on function public.undo_after(bigint) to authenticated;

-- Realtime: every table we listen to must be in the publication.
do $$ begin
  begin alter publication supabase_realtime add table public.todos; exception when duplicate_object then null; end;
  begin alter publication supabase_realtime add table public.history; exception when duplicate_object then null; end;
end $$;

-- Retention: history older than 30 days expires (needs pg_cron enabled first).
do $$ begin
  perform cron.schedule('expire-history', '15 3 * * *',
    $c$delete from public.history where at < now() - interval '30 days'$c$);
exception when others then raise notice 'pg_cron not enabled; skipped retention job';
end $$;

-- Storage: photos bucket rules (bucket "notes-files" made in the dashboard, versioning on).
drop policy if exists "photos read" on storage.objects;
create policy "photos read" on storage.objects for select to authenticated
  using (bucket_id = 'notes-files');
drop policy if exists "photos write" on storage.objects;
create policy "photos write" on storage.objects for insert to authenticated
  with check (bucket_id = 'notes-files');
drop policy if exists "photos delete" on storage.objects;
create policy "photos delete" on storage.objects for delete to authenticated
  using (bucket_id = 'notes-files');
revoke execute on function public.undo_after(bigint) from public, anon;
