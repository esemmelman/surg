create schema surg_private;
revoke all on schema surg_private from public;
grant usage on schema surg_private to anon;

create table surg_private.plan (
  id integer primary key check (id = 1),
  content jsonb not null
);
create table surg_private.progress (
  item_id text primary key,
  completed boolean not null
);
create table surg_private.access (
  id integer primary key check (id = 1),
  password_hash text not null,
  window_start timestamptz not null default now(),
  attempts integer not null default 0
);
create table surg_private.sessions (
  token_hash bytea primary key
);

alter table surg_private.plan enable row level security;
alter table surg_private.progress enable row level security;
alter table surg_private.access enable row level security;
alter table surg_private.sessions enable row level security;

create function surg_private.unlock(passcode text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  verifier text;
  token text;
begin
  if passcode is null or octet_length(passcode) not between 1 and 72 then
    return '{"status":"denied"}'::jsonb;
  end if;
  update surg_private.access
  set attempts = case when window_start < now() - interval '1 minute' then 1 else attempts + 1 end,
      window_start = case when window_start < now() - interval '1 minute' then now() else window_start end
  where id = 1 and (attempts < 8 or window_start < now() - interval '1 minute')
  returning password_hash into verifier;
  if not found then
    return '{"status":"limited"}'::jsonb;
  end if;
  if extensions.crypt(passcode, verifier) is distinct from verifier then
    return '{"status":"denied"}'::jsonb;
  end if;
  update surg_private.access set attempts = 0 where id = 1;
  token := encode(extensions.gen_random_bytes(32), 'hex');
  insert into surg_private.sessions values (extensions.digest(token, 'sha256'));
  return jsonb_build_object('status', 'ok', 'token', token);
end;
$$;

create function surg_private.checklist(token text, action text, task text, checked boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  fingerprint bytea;
  care_plan jsonb;
begin
  if token is null or token !~ '^[a-f0-9]{64}$' then
    return '{"status":"denied"}'::jsonb;
  end if;
  fingerprint := extensions.digest(token, 'sha256');
  if action = 'logout' then
    delete from surg_private.sessions where token_hash = fingerprint;
    return '{"status":"ok"}'::jsonb;
  end if;
  if not exists (select 1 from surg_private.sessions where token_hash = fingerprint for share) then
    return '{"status":"denied"}'::jsonb;
  end if;
  select content into care_plan from surg_private.plan where id = 1;
  if action = 'write' then
    if checked is null or not exists (
      select 1 from jsonb_array_elements(care_plan -> 'items') item where item ->> 'id' = task
    ) then
      return '{"status":"invalid"}'::jsonb;
    end if;
    insert into surg_private.progress (item_id, completed) values (task, checked)
    on conflict (item_id) do update set completed = excluded.completed;
    return '{"status":"ok"}'::jsonb;
  end if;
  if action is distinct from 'read' then
    return '{"status":"invalid"}'::jsonb;
  end if;
  return jsonb_build_object('status', 'ok', 'plan', care_plan, 'progress', (
    select coalesce(jsonb_object_agg(item_id, completed order by item_id), '{}'::jsonb)
    from surg_private.progress
  ));
end;
$$;

create function public.surg_unlock(passcode text)
returns jsonb language sql security invoker set search_path = '' as $$
  select surg_private.unlock(passcode);
$$;

create function public.surg_checklist(token text, action text, task text default null, checked boolean default null)
returns jsonb language sql security invoker set search_path = '' as $$
  select surg_private.checklist(token, action, task, checked);
$$;

revoke all on all tables in schema surg_private from public, anon, authenticated;
revoke execute on function surg_private.unlock(text), surg_private.checklist(text,text,text,boolean),
  public.surg_unlock(text), public.surg_checklist(text,text,text,boolean) from public, anon, authenticated;
grant execute on function surg_private.unlock(text), surg_private.checklist(text,text,text,boolean),
  public.surg_unlock(text), public.surg_checklist(text,text,text,boolean) to anon;
