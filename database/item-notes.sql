-- Give reference-only items a stable key while retaining all existing checkbox IDs.
update surg_private.plan p
set content = jsonb_set(p.content, '{items}', (
  select coalesce(jsonb_agg(item || jsonb_build_object('key', coalesce(item->>'id', gen_random_uuid()::text))
                            order by position), '[]'::jsonb)
  from jsonb_array_elements(p.content->'items') with ordinality as entry(item, position)
))
where p.id = 1;

create function surg_private.manage(token text, action text, item_key text, payload jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  care_plan jsonb;
  items jsonb;
  item jsonb;
  item_index integer;
  notes jsonb;
  note jsonb;
  note_index integer;
  note_key text := payload->>'note_key';
  item_title text := btrim(payload->>'title');
  item_group text := payload->>'group';
  note_body text := nullif(btrim(payload->>'body'), '');
  item_fields jsonb;
begin
  if token is null or token !~ '^[a-f0-9]{64}$' or not exists (
    select 1 from surg_private.sessions
    where token_hash = extensions.digest(token, 'sha256') for share
  ) then
    return '{"status":"denied"}'::jsonb;
  end if;

  select content into care_plan from surg_private.plan where id = 1 for update;
  items := care_plan->'items';
  select entry.item, (entry.position - 1)::integer into item, item_index
  from jsonb_array_elements(items) with ordinality as entry(item, position)
  where entry.item->>'key' = item_key;

  if action in ('add_item', 'edit_item') then
    if item_title is null or char_length(item_title) not between 1 and 200
      or item_group is null or item_group not in (
        'Questions for the care team', 'Before surgery', 'Surgery day', 'Recovery', 'Medications', 'Follow-up'
      ) or char_length(coalesce(payload->>'when', '')) > 200
        or char_length(coalesce(payload->>'detail', '')) > 4000
        or char_length(coalesce(payload->>'phone', '')) > 40 then
      return '{"status":"invalid"}'::jsonb;
    end if;
    item_fields := jsonb_build_object('title', item_title, 'group', item_group,
      'when', btrim(payload->>'when'), 'detail', btrim(payload->>'detail'), 'phone', btrim(payload->>'phone'));
  end if;

  if action = 'add_item' then
    if item_key is null or item_key !~ '^[0-9a-f-]{36}$' then
      return '{"status":"invalid"}'::jsonb;
    end if;
    if item is null then
      items := items || (item_fields || jsonb_build_object('id', item_key, 'key', item_key, 'revision', 1));
    end if;
  elsif item is null then
    return '{"status":"conflict"}'::jsonb;
  elsif action in ('edit_item', 'delete_item') then
    if coalesce(item->>'revision', '0') is distinct from payload->>'revision' then
      return '{"status":"conflict"}'::jsonb;
    end if;
    if action = 'delete_item' then
      delete from surg_private.progress where item_id = item->>'id';
      items := items - item_index;
    else
      item := item || item_fields || jsonb_build_object('revision', coalesce((item->>'revision')::integer, 0) + 1);
      items := jsonb_set(items, array[item_index::text], item);
    end if;
  elsif action in ('add_note', 'edit_note', 'delete_note') then
    if note_key is null or note_key !~ '^[0-9a-f-]{36}$'
      or (action <> 'delete_note' and (note_body is null or char_length(note_body) > 6000)) then
      return '{"status":"invalid"}'::jsonb;
    end if;
    notes := coalesce(item->'notes', '[]'::jsonb);
    select entry.note, (entry.position - 1)::integer into note, note_index
    from jsonb_array_elements(notes) with ordinality as entry(note, position)
    where entry.note->>'key' = note_key;
    if action = 'add_note' then
      if note is null then
        notes := notes || jsonb_build_object('key', note_key, 'body', note_body,
          'created_at', clock_timestamp(), 'revision', 1);
      end if;
    elsif note is null or note->>'revision' is distinct from payload->>'revision' then
      return '{"status":"conflict"}'::jsonb;
    elsif action = 'delete_note' then
      notes := notes - note_index;
    else
      notes := jsonb_set(notes, array[note_index::text],
        note || jsonb_build_object('body', note_body, 'revision', (note->>'revision')::integer + 1));
    end if;
    items := jsonb_set(items, array[item_index::text, 'notes'], notes);
  else
    return '{"status":"invalid"}'::jsonb;
  end if;

  update surg_private.plan set content = jsonb_set(care_plan, '{items}', items) where id = 1;
  return '{"status":"ok"}'::jsonb;
end;
$$;

create function public.surg_manage(token text, action text, item_key text, payload jsonb)
returns jsonb language sql security invoker set search_path = '' as $$
  select surg_private.manage(token, action, item_key, payload);
$$;

revoke execute on function surg_private.manage(text,text,text,jsonb), public.surg_manage(text,text,text,jsonb)
from public, anon, authenticated;
grant execute on function surg_private.manage(text,text,text,jsonb), public.surg_manage(text,text,text,jsonb) to anon;

-- Keep completion writes and item deletion in the same lock order.
create or replace function surg_private.checklist(token text, action text, task text, checked boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  fingerprint bytea;
  care_plan jsonb;
  completed_items jsonb;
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
  if action = 'write' then
    select content into care_plan from surg_private.plan where id = 1 for share;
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
  select content, (
    select coalesce(jsonb_object_agg(item_id, completed order by item_id), '{}'::jsonb)
    from surg_private.progress
  ) into care_plan, completed_items from surg_private.plan where id = 1;
  return jsonb_build_object('status', 'ok', 'plan', care_plan, 'progress', completed_items);
end;
$$;
