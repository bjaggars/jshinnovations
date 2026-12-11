-- 017_fax — JSH Fax (jshinnovations.com/fax)
-- Additive only. Platform-admin-only surface: send/receive faxes through Telnyx.
-- Files live encrypted (AES-256-GCM, app level) in a private bucket that has NO storage
-- policies: only the `fax` edge function (service role) can read or write them.

-- ---------- settings (single row) ----------
create table if not exists public.fax_settings (
  id              boolean primary key default true check (id),
  fax_number      text,                                   -- E.164, the JSH fax line at Telnyx
  connection_id   text,                                   -- Telnyx Fax Application ID
  jsh_name        text not null default 'Jaggars Software Holdings LLC',
  personal_name   text not null default 'Brice Jaggars',
  notify_email    text,
  notify_from     text not null default 'JSH Fax <fax@jshinnovations.com>',
  notify_outbound boolean not null default true,          -- email a delivery receipt
  attach_pdf      boolean not null default false,         -- attach received faxes to the notice (email is not encrypted)
  retention_days  int not null default 30 check (retention_days between 0 and 3650),  -- 0 = keep files
  hook_token      text not null default encode(extensions.gen_random_bytes(24), 'hex'),
  updated_at      timestamptz not null default now()
);
insert into public.fax_settings (id, notify_email)
select true, (select u.email from public.platform_admins pa join auth.users u on u.id = pa.user_id order by pa.user_id limit 1)
on conflict (id) do nothing;

-- ---------- address book ----------
create table if not exists public.fax_contacts (
  id              uuid primary key default gen_random_uuid(),
  name            text not null,
  fax_number      text not null unique,                   -- E.164
  default_branded boolean not null default true,          -- remembers the JSH-brand tick per recipient
  last_used_at    timestamptz,
  created_at      timestamptz not null default now()
);

-- ---------- fax log ----------
create table if not exists public.fax_messages (
  id              uuid primary key default gen_random_uuid(),
  direction       text not null check (direction in ('out','in')),
  branded         boolean not null default false,          -- true = sent as JSH, false = personal
  status          text not null default 'queued'
                  check (status in ('queued','sending','delivered','failed','receiving','received')),
  failure_reason  text,
  to_number       text,
  from_number     text,
  party_name      text,                                    -- recipient (out) / sender as read from the fax (in)
  subject         text,
  summary         text,                                    -- one line; written by the agent for inbound
  cover           boolean not null default false,
  pages           int,
  telnyx_fax_id   text unique,
  storage_path    text,                                    -- null once the file is purged
  bytes           int,
  carrier_deleted boolean not null default false,          -- carrier's copy removed after we stored ours
  seen_at         timestamptz,
  delivered_at    timestamptz,
  purged_at       timestamptz,
  created_by      uuid,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index if not exists fax_messages_dir_created on public.fax_messages (direction, created_at desc);

create trigger fax_settings_touch before update on public.fax_settings for each row execute function public.touch_updated_at();
create trigger fax_messages_touch before update on public.fax_messages for each row execute function public.touch_updated_at();

-- ---------- RLS at birth: platform admins only ----------
alter table public.fax_settings enable row level security;
alter table public.fax_contacts enable row level security;
alter table public.fax_messages enable row level security;

create policy "fax settings: admins read" on public.fax_settings for select to authenticated using (public.is_platform_admin());
create policy "fax settings: admins update" on public.fax_settings for update to authenticated using (public.is_platform_admin()) with check (public.is_platform_admin());

create policy "fax contacts: admins all" on public.fax_contacts for all to authenticated using (public.is_platform_admin()) with check (public.is_platform_admin());

-- the log is written only by the edge function (service role); admins read it and may mark it seen
create policy "fax messages: admins read" on public.fax_messages for select to authenticated using (public.is_platform_admin());
create policy "fax messages: admins mark seen" on public.fax_messages for update to authenticated using (public.is_platform_admin()) with check (public.is_platform_admin());

-- explicit Data API grants (Supabase no longer auto-grants on new tables); anon gets nothing
grant select on public.fax_settings to authenticated;
grant update (fax_number, connection_id, jsh_name, personal_name, notify_email, notify_from, notify_outbound, attach_pdf, retention_days)
  on public.fax_settings to authenticated;   -- not hook_token
grant select, insert, update, delete on public.fax_contacts to authenticated;
grant select on public.fax_messages to authenticated;
grant update (seen_at) on public.fax_messages to authenticated;
grant all on public.fax_settings, public.fax_contacts, public.fax_messages to service_role;

-- ---------- private bucket, no policies ----------
insert into storage.buckets (id, name, public, file_size_limit)
values ('fax', 'fax', false, 26214400)
on conflict (id) do nothing;

-- ---------- secrets ----------
-- file-encryption key: generated here, never leaves the vault except inside the edge function
do $$
begin
  if not exists (select 1 from vault.secrets where name = 'fax_file_key') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(32), 'base64'), 'fax_file_key');
  end if;
end $$;

-- carrier keys are write-only from the page (platform admin), read only by the edge function via get_secret
create or replace function public.fax_set_secret(p_name text, p_value text)
 returns void
 language plpgsql
 security definer
 set search_path to 'public', 'vault'
as $function$
declare v_id uuid;
begin
  if not public.is_platform_admin() then raise exception 'platform admin only'; end if;
  if p_name not in ('telnyx_api_key','telnyx_public_key') then raise exception 'unknown secret'; end if;
  if coalesce(length(trim(p_value)), 0) < 8 then raise exception 'that key looks too short'; end if;
  select id into v_id from vault.secrets where name = p_name;
  if v_id is null then perform vault.create_secret(trim(p_value), p_name); else perform vault.update_secret(v_id, trim(p_value), p_name); end if;
end $function$;
revoke all on function public.fax_set_secret(text, text) from public, anon;
grant execute on function public.fax_set_secret(text, text) to authenticated, service_role;

-- ---------- daily auto-delete of old fax files (the edge function does the work) ----------
create extension if not exists pg_cron;

select cron.schedule('fax-purge', '17 8 * * *', $job$
  select net.http_post(
    url := 'https://cfhualtyvccfjxenvkud.supabase.co/functions/v1/fax/purge?k=' || (select hook_token from public.fax_settings),
    headers := '{"Content-Type":"application/json"}'::jsonb,
    body := '{}'::jsonb);
$job$);
