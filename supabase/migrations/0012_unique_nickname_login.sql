-- ══════════════════════════════════════════════════════════════════════════
-- ARAM — one nickname, one account, so signing in works from any device.
--
-- Before this, nicknames were not unique and login narrowed the search by the EMIS
-- code the DEVICE happened to remember. That gave three ways for a correct nickname
-- and PIN to be refused on a new device:
--   • the device remembered another student's school code, so the search looked in
--     the wrong school;
--   • two students shared a nickname and PIN, which returned 'ambiguous' and told the
--     child to find a teacher;
--   • the same name typed on two keyboards produced different Unicode (common for
--     Indian scripts) or different spacing, so the comparison missed.
--
-- Now:
--   • nickname_clean() is the one canonical spelling (NFC, single spaces, trimmed)
--     and is what gets stored;
--   • nickname_key() is that spelling lower-cased, and a unique index on it means a
--     nickname can belong to only one account;
--   • login looks the child up by nickname_key alone and ignores the EMIS code.
--
-- The index cannot be created while duplicates exist. Run this against an empty
-- (freshly wiped) database, or rename the duplicates first; the guard below stops
-- with a clear message rather than a half-applied migration.
-- ══════════════════════════════════════════════════════════════════════════

create or replace function nickname_clean(p text) returns text
language sql immutable parallel safe
as $$
  select btrim(regexp_replace(normalize(coalesce(p, ''), NFC), '\s+', ' ', 'g'))
$$;

-- Self-contained on purpose (same expression as nickname_clean, lower-cased) rather than
-- calling nickname_clean(): it backs a unique index, and PostgreSQL 17 builds indexes
-- with search_path = pg_catalog, where a call to another public function is not found.
-- Only built-ins appear here, so it resolves under any search_path.
create or replace function nickname_key(p text) returns text
language sql immutable parallel safe
as $$
  select lower(btrim(regexp_replace(normalize(coalesce(p, ''), NFC), '\s+', ' ', 'g')))
$$;

do $$
begin
  if exists (select 1 from child group by nickname_key(nickname) having count(*) > 1) then
    raise exception 'Duplicate nicknames exist in child. Wipe the student data (scripts/db_admin.py wipe-users) or rename the duplicates, then re-run this migration.';
  end if;
end;
$$;

update child set nickname = nickname_clean(nickname) where nickname <> nickname_clean(nickname);
create unique index if not exists idx_child_nickname_unique on child (nickname_key(nickname));

-- ─────────────────────────── Signup ───────────────────────────
-- Same signature as 0009, so the grant to anon carries over. Nickname is checked
-- before email: it is the field the child is most likely to need to change.
create or replace function create_child(
  p_emis text,
  p_language text,
  p_nickname text,
  p_age_group text,
  p_pin text,
  p_email text
) returns uuid
language plpgsql security definer set search_path = public, extensions
as $$
declare
  v_child_id uuid;
  v_user_id uuid;
  v_email text := lower(trim(coalesce(p_email, '')));
  v_nick text := nickname_clean(p_nickname);
begin
  if p_pin !~ '^[0-9]{4}$' then raise exception 'PIN must be exactly 4 digits'; end if;
  if length(v_nick) = 0 or length(v_nick) > 80 then raise exception 'Nickname is required'; end if;
  if p_language not in ('en', 'hi', 'ta', 'te', 'ml') then raise exception 'Unsupported language'; end if;
  if v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'A valid email is required'; end if;

  -- Checked up front so the common case never creates an app_user row it then has to
  -- roll back. The unique indexes still decide a genuine race.
  if exists (select 1 from child where nickname_key(nickname) = nickname_key(v_nick)) then
    raise exception 'That nickname is already taken'
      using errcode = '23505', constraint = 'idx_child_nickname_unique';
  end if;
  if exists (select 1 from child where email = v_email) then
    raise exception 'That email is already used by another account'
      using errcode = '23505', constraint = 'idx_child_email_unique';
  end if;

  insert into school (emis) values (coalesce(p_emis, '')) on conflict (emis) do nothing;
  insert into app_user (role, display_name, preferred_language)
  values ('student', v_nick, p_language)
  returning id into v_user_id;

  insert into child (user_id, school_id, language, nickname, age_group, pin_hash, email)
  values (v_user_id, coalesce(p_emis, ''), p_language, v_nick, p_age_group, crypt(p_pin, gen_salt('bf', 10)), v_email)
  returning id into v_child_id;

  insert into student_profile (child_id, preferred_language, age_group)
  values (v_child_id, p_language, p_age_group);
  insert into student_consent (child_id) values (v_child_id);
  insert into student_preference (child_id, preferred_language) values (v_child_id, p_language);
  return v_child_id;
end;
$$;

grant execute on function create_child(text, text, text, text, text, text) to anon, authenticated;

-- ─────────────────────────── Login ───────────────────────────
-- p_emis is kept in the signature so existing callers keep working, but it is no
-- longer used: the nickname alone identifies the account.
create or replace function login_child_by_pin(p_nickname text, p_pin text, p_emis text default null)
returns json
language plpgsql security definer set search_path = public, extensions
as $$
declare
  v child%rowtype;
begin
  if p_pin !~ '^[0-9]{4}$' then
    return json_build_object('ok', false, 'reason', 'invalid');
  end if;

  select * into v from child where nickname_key(nickname) = nickname_key(p_nickname);
  if not found then
    return json_build_object('ok', false, 'reason', 'invalid');
  end if;
  if v.locked then
    return json_build_object('ok', false, 'reason', 'locked');
  end if;

  if v.pin_hash <> crypt(p_pin, v.pin_hash) then
    update child
      set failed_pin_attempts = failed_pin_attempts + 1,
          locked = (failed_pin_attempts + 1 >= 3)
      where id = v.id
      returning * into v;
    return json_build_object('ok', false, 'reason', case when v.locked then 'locked' else 'invalid' end);
  end if;

  update child set failed_pin_attempts = 0 where id = v.id;
  return json_build_object(
    'ok', true,
    'child_id', v.id,
    'nickname', v.nickname,
    'language', v.language,
    'age_group', v.age_group,
    'school_id', v.school_id,
    'face_registered', (select u.face_template is not null from app_user u where u.id = v.user_id)
  );
end;
$$;

grant execute on function login_child_by_pin(text, text, text) to anon, authenticated;

-- ─────────────────────────── Rename ───────────────────────────
create or replace function update_child_nickname(p_child_id uuid, p_nickname text)
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid;
  v_clean text := nickname_clean(p_nickname);
begin
  if length(v_clean) = 0 or length(v_clean) > 80 then
    return json_build_object('ok', false, 'reason', 'invalid');
  end if;

  select user_id into v_user_id from child where id = p_child_id;
  if not found then
    raise exception 'Student not found';
  end if;

  if exists (select 1 from child where id <> p_child_id and nickname_key(nickname) = nickname_key(v_clean)) then
    return json_build_object('ok', false, 'reason', 'taken');
  end if;

  update child set nickname = v_clean where id = p_child_id;
  if v_user_id is not null then
    update app_user set display_name = v_clean, updated_at = now() where id = v_user_id;
  end if;

  insert into audit_log (child_id, event_type, payload)
  values (p_child_id, 'nickname_changed', '{}'::jsonb);

  return json_build_object('ok', true, 'nickname', v_clean);
end;
$$;

grant execute on function update_child_nickname(uuid, text) to anon, authenticated;

-- ─────────────────────────── PIN change ───────────────────────────
-- Only the nickname comparison changes: it now uses the same canonical key as login,
-- so a nickname that signs in can never fail the PIN-change check.
create or replace function change_child_pin(
  p_child_id uuid,
  p_nickname text,
  p_age_group text,
  p_current_pin text,
  p_new_pin text
) returns json
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v child%rowtype;
begin
  if p_new_pin !~ '^[0-9]{4}$' then
    return json_build_object('ok', false, 'reason', 'invalid_new_pin');
  end if;

  select * into v from child where id = p_child_id;
  if not found then
    raise exception 'Student not found';
  end if;
  if v.locked then
    return json_build_object('ok', false, 'reason', 'locked');
  end if;

  if nickname_key(p_nickname) <> nickname_key(v.nickname) then
    return json_build_object('ok', false, 'reason', 'details_mismatch');
  end if;
  if coalesce(p_age_group, '') <> coalesce(v.age_group, '') then
    return json_build_object('ok', false, 'reason', 'details_mismatch');
  end if;

  if v.pin_hash <> crypt(p_current_pin, v.pin_hash) then
    update child
      set failed_pin_attempts = failed_pin_attempts + 1,
          locked = (failed_pin_attempts + 1 >= 3)
      where id = p_child_id
      returning * into v;
    return json_build_object(
      'ok', false,
      'reason', case when v.locked then 'locked' else 'wrong_pin' end,
      'remaining_attempts', greatest(0, 3 - v.failed_pin_attempts)
    );
  end if;

  if crypt(p_new_pin, v.pin_hash) = v.pin_hash then
    return json_build_object('ok', false, 'reason', 'same_pin');
  end if;

  update child
    set pin_hash = crypt(p_new_pin, gen_salt('bf', 10)),
        failed_pin_attempts = 0
    where id = p_child_id;

  insert into audit_log (child_id, event_type, payload)
  values (p_child_id, 'pin_changed', '{}'::jsonb);

  return json_build_object('ok', true);
end;
$$;
