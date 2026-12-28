-- Phase 7: email becomes the credential; phone becomes ordinary information.
--
-- Why. SMS to +91 never arrives - Twilio accepts the message and the carrier
-- filters it, because A2P SMS to India needs TRAI/DLT registration. Email
-- costs nothing and works today. See version_nov26.md.
--
-- Two things have to change in the database before the app can sign anyone up
-- by email, and both would otherwise fail server-side rather than in the app:
--
--   1. `profiles.phone` is NOT NULL. An email signup carries no phone, so the
--      handle_new_user trigger below would violate it and the whole signup
--      would fail with a 500 - after the auth user had already been created,
--      leaving exactly the unconfirmed-orphan state this change is meant to
--      get away from.
--
--   2. handle_new_user() never stored the email. `profiles.email_id` existed
--      but nothing filled it, because email used to be optional profile text.
--      It is the credential now, so the row must carry it from the start.
--
-- Phone is deliberately NOT dropped anywhere: it is still collected, stored,
-- synced and shown. It is only no longer an identity.
--
-- Safe to re-run.

begin;

-- ----------------------------------------------------------- 1. phone null
-- Idempotent by nature: dropping a NOT NULL that is already dropped is a no-op.
alter table public.profiles alter column phone drop not null;

-- An empty-string phone is a leftover from the old trigger's coalesce(...,'').
-- Normalise it to NULL so "no number given" has exactly one representation and
-- the app does not have to test for both.
update public.profiles set phone = null where phone = '';

-- ------------------------------------------------- 2. the signup trigger
-- Replaces the version in 0001. Changes, all additive:
--   * email_id is populated from auth.users.email
--   * phone falls back to NULL instead of '' when nothing was supplied
--   * phone is still read from metadata, so a number typed on the signup form
--     as information still lands on the profile row
--
-- Still SECURITY DEFINER with a pinned search_path: it writes to a table whose
-- RLS would otherwise block it, and runs as the definer rather than the
-- signing-up user.
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, name, phone, email_id)
  values (
    new.id,
    coalesce(nullif(trim(new.raw_user_meta_data->>'name'), ''), 'Saathi user'),
    -- nullif so '' never reaches the column; coalesce order prefers the
    -- verified auth column over whatever the client put in metadata.
    coalesce(
      nullif(new.phone, ''),
      nullif(trim(new.raw_user_meta_data->>'phone'), '')
    ),
    coalesce(
      nullif(new.email, ''),
      nullif(trim(new.raw_user_meta_data->>'email'), '')
    )
  )
  on conflict (id) do nothing;
  return new;
end $$;

-- The trigger itself is unchanged, but re-attaching it costs nothing and keeps
-- this file self-sufficient if 0001 was never run in this order.
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

commit;

-- Verification: expect phone nullable, email_id present, and no '' phones.
select column_name, is_nullable, data_type
from information_schema.columns
where table_schema = 'public' and table_name = 'profiles'
  and column_name in ('phone', 'email_id')
order by column_name;

select count(*) as empty_string_phones
from public.profiles where phone = '';
