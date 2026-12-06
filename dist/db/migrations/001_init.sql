-- =====================================================================
-- نسب (Nasab) — Family Tree & Heritage
-- Migration 001: core schema
--   accounts · trees (families) · roles · invitations
--   persons · multilingual names · unions (spouses) · parent/child links
--   places · media · events · change requests (approval) · audit log
--   subscriptions (free + premium, no person limit)
-- =====================================================================

-- Runs on PostgreSQL 10+ without extensions (shared hosting cannot install them).
-- gen_random_uuid() is built in from PostgreSQL 13; older servers get this version-4 equivalent.
DO $do$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'gen_random_uuid') THEN
    CREATE FUNCTION public.gen_random_uuid() RETURNS uuid LANGUAGE sql VOLATILE AS $f$
      SELECT (substr(h, 1, 8) || '-' || substr(h, 9, 4) || '-4' || substr(h, 14, 3) || '-'
              || substr('89ab', floor(random() * 4)::int + 1, 1) || substr(h, 18, 3) || '-' || substr(h, 21, 12))::uuid
        FROM (SELECT md5(random()::text || clock_timestamp()::text || random()::text) AS h) s
    $f$;
  END IF;
END
$do$;

-- ---------------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------------
CREATE TYPE app_locale      AS ENUM ('ar','tr','fa','ckb','kmr','hi','en','fr','de');
CREATE TYPE auth_provider   AS ENUM ('email','google','apple');
CREATE TYPE tree_role       AS ENUM ('owner','admin','editor','contributor','viewer');
CREATE TYPE tree_privacy    AS ENUM ('private','members_link','public');
CREATE TYPE sex_type        AS ENUM ('male','female','unknown');
CREATE TYPE date_precision  AS ENUM ('day','month','year','about','before','after');
CREATE TYPE union_type      AS ENUM ('marriage','engagement','partnership','unknown');
CREATE TYPE union_end       AS ENUM ('divorce','death','annulment','separation','other');
CREATE TYPE parent_rel      AS ENUM ('biological','adoptive','step','foster','guardian','unknown');
CREATE TYPE media_kind      AS ENUM ('photo','video','audio','document');
CREATE TYPE media_visibility AS ENUM ('members','editors','owner_only');
CREATE TYPE invite_channel  AS ENUM ('link','email','qr','whatsapp');
CREATE TYPE change_status   AS ENUM ('pending','approved','rejected','cancelled');
CREATE TYPE change_op       AS ENUM ('create','update','delete');
CREATE TYPE event_type      AS ENUM ('birth','death','marriage','divorce','migration','graduation',
                                     'military','religious','burial','residence','custom');
CREATE TYPE plan_code       AS ENUM ('free','premium');
CREATE TYPE sub_status      AS ENUM ('active','trialing','past_due','cancelled','expired');

-- Numeric rank of a role: higher = more power. Used for permission checks.
CREATE FUNCTION role_rank(r tree_role) RETURNS int
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE r WHEN 'owner' THEN 50 WHEN 'admin' THEN 40 WHEN 'editor' THEN 30
                WHEN 'contributor' THEN 20 ELSE 10 END
$$;

CREATE FUNCTION touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at := now(); RETURN NEW; END $$;

-- ---------------------------------------------------------------------
-- Accounts
-- ---------------------------------------------------------------------
CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text UNIQUE,              -- always stored lower-case
  email_verified boolean NOT NULL DEFAULT false,
  display_name  text NOT NULL,
  avatar_url    text,
  locale        app_locale NOT NULL DEFAULT 'ar',
  theme         text NOT NULL DEFAULT 'system',      -- light | dark | system
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  deleted_at    timestamptz                          -- soft delete, purged by job
);
CREATE TRIGGER users_touch BEFORE UPDATE ON users FOR EACH ROW EXECUTE PROCEDURE touch_updated_at();

-- One user can sign in with several providers (email + Google + Apple).
CREATE TABLE auth_identities (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider      auth_provider NOT NULL,
  provider_uid  text NOT NULL,          -- email for 'email', `sub` claim for google/apple
  password_hash text,                   -- only for provider = 'email'
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_uid),
  CHECK ((provider = 'email') = (password_hash IS NOT NULL))
);
CREATE INDEX ON auth_identities(user_id);

-- Refresh tokens (rotated). Losing the phone = log in again, data lives on the server.
CREATE TABLE sessions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  refresh_hash  text NOT NULL UNIQUE,
  device_name   text,
  push_token    text,                   -- Firebase Cloud Messaging token
  expires_at    timestamptz NOT NULL,
  revoked_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON sessions(user_id);

-- ---------------------------------------------------------------------
-- Subscriptions (free + premium). NOTE: no limit on persons/generations.
-- Premium unlocks large prints, AI tools, extra storage.
-- ---------------------------------------------------------------------
CREATE TABLE plans (
  code              plan_code PRIMARY KEY,
  storage_quota_mb  int NOT NULL,
  max_print_size    text NOT NULL,        -- 'A3' for free, 'custom' for premium
  ai_tools          boolean NOT NULL,
  max_trees_owned   int                   -- NULL = unlimited
);
INSERT INTO plans VALUES
  ('free',    1024,  'A3',     false, 3),
  ('premium', 51200, 'custom', true,  NULL);

CREATE TABLE subscriptions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan            plan_code NOT NULL,
  status          sub_status NOT NULL,
  store           text NOT NULL,          -- google_play | app_store | web
  store_ref       text,                   -- purchase token / original transaction id
  period          text,                   -- monthly | yearly
  current_period_end timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON subscriptions(user_id);
CREATE TRIGGER subs_touch BEFORE UPDATE ON subscriptions FOR EACH ROW EXECUTE PROCEDURE touch_updated_at();

-- ---------------------------------------------------------------------
-- Trees (one per family) and membership/roles
-- ---------------------------------------------------------------------
CREATE TABLE trees (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name             text NOT NULL,
  description      text,
  owner_id         uuid NOT NULL REFERENCES users(id),
  privacy          tree_privacy NOT NULL DEFAULT 'private',
  default_locale   app_locale NOT NULL DEFAULT 'ar',
  root_person_id   uuid,                  -- FK added after persons
  require_approval boolean NOT NULL DEFAULT true,  -- contributors' edits go to owner/admins
  theme            jsonb NOT NULL DEFAULT '{"template":"royal_gold"}',
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz
);
CREATE INDEX ON trees(owner_id);
CREATE TRIGGER trees_touch BEFORE UPDATE ON trees FOR EACH ROW EXECUTE PROCEDURE touch_updated_at();

CREATE TABLE tree_members (
  tree_id     uuid NOT NULL REFERENCES trees(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        tree_role NOT NULL,
  -- Optional: an admin/editor can be limited to one branch (descendants of this person).
  branch_root_id uuid,
  linked_person_id uuid,                 -- "this account is me" inside the tree
  invited_by  uuid REFERENCES users(id),
  joined_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tree_id, user_id)
);
CREATE INDEX ON tree_members(user_id);
-- Exactly one owner per tree.
CREATE UNIQUE INDEX one_owner_per_tree ON tree_members(tree_id) WHERE role = 'owner';

CREATE TABLE invitations (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tree_id      uuid NOT NULL REFERENCES trees(id) ON DELETE CASCADE,
  token_hash   text NOT NULL UNIQUE,      -- sha256 of the token in the link/QR; raw token never stored
  role         tree_role NOT NULL CHECK (role <> 'owner'),
  channel      invite_channel NOT NULL,
  email        text,                      -- lower-case                    -- for channel = 'email' (optional lock to this address)
  branch_root_id uuid,
  max_uses     int NOT NULL DEFAULT 1 CHECK (max_uses > 0),
  uses         int NOT NULL DEFAULT 0,
  expires_at   timestamptz NOT NULL,
  created_by   uuid NOT NULL REFERENCES users(id),
  revoked_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON invitations(tree_id);

-- ---------------------------------------------------------------------
-- Places (birth place, residence, migration map)
-- ---------------------------------------------------------------------
CREATE TABLE places (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tree_id      uuid NOT NULL REFERENCES trees(id) ON DELETE CASCADE,
  name         text NOT NULL,             -- as the family writes it
  country_code char(2),
  latitude     double precision,
  longitude    double precision,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON places(tree_id);

-- ---------------------------------------------------------------------
-- Persons. No limit on count or generations; the graph lives in
-- parent_child + unions, so depth is unbounded by design.
-- Dates use value + precision because old family records are often "about 1890".
-- ---------------------------------------------------------------------
CREATE TABLE persons (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tree_id          uuid NOT NULL REFERENCES trees(id) ON DELETE CASCADE,
  sex              sex_type NOT NULL DEFAULT 'unknown',
  birth_date       date,
  birth_precision  date_precision,
  birth_place_id   uuid REFERENCES places(id) ON DELETE SET NULL,
  death_date       date,
  death_precision  date_precision,
  death_place_id   uuid REFERENCES places(id) ON DELETE SET NULL,
  is_living        boolean NOT NULL DEFAULT true,
  residence_place_id uuid REFERENCES places(id) ON DELETE SET NULL,
  occupation       text,
  bio              text,
  photo_media_id   uuid,                  -- FK added after media
  is_memorial      boolean NOT NULL DEFAULT false, -- has a memorial page (الراحلون)
  created_by       uuid REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  CHECK ((birth_date IS NULL) = (birth_precision IS NULL)),
  CHECK ((death_date IS NULL) = (death_precision IS NULL)),
  CHECK (death_date IS NULL OR NOT is_living),
  CHECK (death_date IS NULL OR birth_date IS NULL OR death_date >= birth_date)
);
CREATE INDEX ON persons(tree_id) WHERE deleted_at IS NULL;
CREATE TRIGGER persons_touch BEFORE UPDATE ON persons FOR EACH ROW EXECUTE PROCEDURE touch_updated_at();

ALTER TABLE trees ADD CONSTRAINT trees_root_fk
  FOREIGN KEY (root_person_id) REFERENCES persons(id) ON DELETE SET NULL;
ALTER TABLE tree_members ADD CONSTRAINT tm_branch_fk
  FOREIGN KEY (branch_root_id) REFERENCES persons(id) ON DELETE SET NULL;
ALTER TABLE tree_members ADD CONSTRAINT tm_linked_fk
  FOREIGN KEY (linked_person_id) REFERENCES persons(id) ON DELETE SET NULL;
ALTER TABLE invitations ADD CONSTRAINT inv_branch_fk
  FOREIGN KEY (branch_root_id) REFERENCES persons(id) ON DELETE SET NULL;

-- Names in several languages/scripts. Exactly one row per person is the ORIGINAL;
-- translations/transliterations never overwrite it.
CREATE TABLE person_names (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  person_id    uuid NOT NULL REFERENCES persons(id) ON DELETE CASCADE,
  lang         text NOT NULL,             -- BCP-47: ar, ckb, kmr, fa, tr, hi, en, fr, de, ...
  given_name   text NOT NULL,
  family_name  text,
  nickname     text,                      -- اللقب / الكنية
  full_name    text NOT NULL DEFAULT '',  -- kept by person_names_full_name()
  is_original  boolean NOT NULL DEFAULT false,
  UNIQUE (person_id, lang)
);
CREATE UNIQUE INDEX one_original_name ON person_names(person_id) WHERE is_original;
CREATE FUNCTION person_names_full_name() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.full_name := trim(NEW.given_name || ' ' || coalesce(NEW.family_name, '')); RETURN NEW; END $$;
CREATE TRIGGER person_names_full BEFORE INSERT OR UPDATE ON person_names
  FOR EACH ROW EXECUTE PROCEDURE person_names_full_name();
CREATE INDEX person_names_lower ON person_names (lower(full_name));

-- Spouses. Several unions per person are allowed (multiple marriages, remarriage).
CREATE TABLE unions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tree_id      uuid NOT NULL REFERENCES trees(id) ON DELETE CASCADE,
  partner_a    uuid NOT NULL REFERENCES persons(id) ON DELETE CASCADE,
  partner_b    uuid NOT NULL REFERENCES persons(id) ON DELETE CASCADE,
  type         union_type NOT NULL DEFAULT 'marriage',
  start_date   date,
  start_precision date_precision,
  end_date     date,
  end_precision date_precision,
  end_reason   union_end,
  sort_order   smallint NOT NULL DEFAULT 0, -- 1st wife, 2nd wife… for layout order
  created_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (partner_a <> partner_b),
  -- store pair in canonical order so the same couple can't be entered twice
  CHECK (partner_a < partner_b),
  UNIQUE (partner_a, partner_b, start_date)
);
CREATE INDEX ON unions(partner_a);
CREATE INDEX ON unions(partner_b);
CREATE INDEX ON unions(tree_id);

-- Parent → child edges. union_id says which marriage the child came from
-- (so the tree draws the line from the right couple).
CREATE TABLE parent_child (
  tree_id      uuid NOT NULL REFERENCES trees(id) ON DELETE CASCADE,
  parent_id    uuid NOT NULL REFERENCES persons(id) ON DELETE CASCADE,
  child_id     uuid NOT NULL REFERENCES persons(id) ON DELETE CASCADE,
  relation     parent_rel NOT NULL DEFAULT 'biological',
  union_id     uuid REFERENCES unions(id) ON DELETE SET NULL,
  birth_order  smallint,                  -- order among siblings for layout
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (parent_id, child_id),
  CHECK (parent_id <> child_id)
);
CREATE INDEX ON parent_child(child_id);
CREATE INDEX ON parent_child(tree_id);

-- Integrity: all linked persons belong to the same tree; no one is their own ancestor;
-- a child has at most 2 biological parents.
CREATE FUNCTION check_parent_child() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE n int;
BEGIN
  IF (SELECT count(*) FROM persons WHERE id IN (NEW.parent_id, NEW.child_id) AND tree_id = NEW.tree_id) <> 2 THEN
    RAISE EXCEPTION 'parent and child must belong to tree %', NEW.tree_id USING ERRCODE = '23514';
  END IF;

  -- cycle check: is the new parent already a descendant of the child?
  IF EXISTS (
    WITH RECURSIVE d(id) AS (
      SELECT child_id FROM parent_child WHERE parent_id = NEW.child_id
      UNION
      SELECT pc.child_id FROM parent_child pc JOIN d ON pc.parent_id = d.id
    ) SELECT 1 FROM d WHERE id = NEW.parent_id
  ) THEN
    RAISE EXCEPTION 'link would make a person their own ancestor' USING ERRCODE = '23514';
  END IF;

  IF NEW.relation = 'biological' THEN
    SELECT count(*) INTO n FROM parent_child
     WHERE child_id = NEW.child_id AND relation = 'biological' AND parent_id <> NEW.parent_id;
    IF n >= 2 THEN
      RAISE EXCEPTION 'a person can have at most two biological parents' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER parent_child_check BEFORE INSERT OR UPDATE ON parent_child
  FOR EACH ROW EXECUTE PROCEDURE check_parent_child();

CREATE FUNCTION check_union() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT count(*) FROM persons WHERE id IN (NEW.partner_a, NEW.partner_b) AND tree_id = NEW.tree_id) <> 2 THEN
    RAISE EXCEPTION 'partners must belong to tree %', NEW.tree_id USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER union_check BEFORE INSERT OR UPDATE ON unions
  FOR EACH ROW EXECUTE PROCEDURE check_union();

-- ---------------------------------------------------------------------
-- Media: photos, videos, voice recordings, documents (stored in object storage)
-- ---------------------------------------------------------------------
CREATE TABLE media (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tree_id      uuid NOT NULL REFERENCES trees(id) ON DELETE CASCADE,
  kind         media_kind NOT NULL,
  storage_key  text NOT NULL UNIQUE,      -- path in the bucket; served via signed URLs only
  mime_type    text NOT NULL,
  size_bytes   bigint NOT NULL CHECK (size_bytes >= 0),
  width        int, height int, duration_s int,
  title        text,
  description  text,
  taken_date   date,
  taken_precision date_precision,
  visibility   media_visibility NOT NULL DEFAULT 'members',
  ocr_text     text,                      -- filled by AI document reader (phase 7)
  restored_from uuid REFERENCES media(id) ON DELETE SET NULL, -- AI-restored copy of an old photo
  uploaded_by  uuid REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz
);
CREATE INDEX ON media(tree_id) WHERE deleted_at IS NULL;

ALTER TABLE persons ADD CONSTRAINT persons_photo_fk
  FOREIGN KEY (photo_media_id) REFERENCES media(id) ON DELETE SET NULL;

-- Many-to-many: one family photo can tag several persons.
CREATE TABLE person_media (
  person_id  uuid NOT NULL REFERENCES persons(id) ON DELETE CASCADE,
  media_id   uuid NOT NULL REFERENCES media(id) ON DELETE CASCADE,
  caption    text,
  PRIMARY KEY (person_id, media_id)
);
CREATE INDEX ON person_media(media_id);

-- ---------------------------------------------------------------------
-- Events: timeline, family calendar, migration map
-- ---------------------------------------------------------------------
CREATE TABLE events (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tree_id      uuid NOT NULL REFERENCES trees(id) ON DELETE CASCADE,
  person_id    uuid REFERENCES persons(id) ON DELETE CASCADE,
  union_id     uuid REFERENCES unions(id) ON DELETE CASCADE,
  type         event_type NOT NULL,
  title        text,
  description  text,
  event_date   date,
  date_precision date_precision,
  place_id     uuid REFERENCES places(id) ON DELETE SET NULL,
  remind_yearly boolean NOT NULL DEFAULT false,  -- family calendar reminder
  created_by   uuid REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (person_id IS NOT NULL OR union_id IS NOT NULL OR type = 'custom')
);
CREATE INDEX ON events(tree_id, event_date);
CREATE INDEX ON events(person_id);

-- ---------------------------------------------------------------------
-- Change requests: contributor proposals (and editor changes when the tree
-- requires approval) wait here until the owner/admin approves.
-- ---------------------------------------------------------------------
CREATE TABLE change_requests (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tree_id      uuid NOT NULL REFERENCES trees(id) ON DELETE CASCADE,
  proposed_by  uuid NOT NULL REFERENCES users(id),
  entity_type  text NOT NULL,             -- person | person_name | union | parent_child | media
  entity_id    uuid,                      -- NULL for create
  operation    change_op NOT NULL,
  payload      jsonb NOT NULL,
  note         text,                      -- "source: grandmother's birth certificate"
  status       change_status NOT NULL DEFAULT 'pending',
  reviewed_by  uuid REFERENCES users(id),
  reviewed_at  timestamptz,
  review_note  text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON change_requests(tree_id, status);

-- ---------------------------------------------------------------------
-- Audit log: who added / changed / deleted what, with before/after snapshots.
-- Append-only.
-- ---------------------------------------------------------------------
CREATE TABLE audit_log (
  id           bigserial PRIMARY KEY,
  tree_id      uuid NOT NULL REFERENCES trees(id) ON DELETE CASCADE,
  actor_id     uuid REFERENCES users(id),
  action       text NOT NULL,             -- person.create, union.delete, member.role_change, ...
  entity_type  text NOT NULL,
  entity_id    uuid,
  before       jsonb,
  after        jsonb,
  change_request_id uuid REFERENCES change_requests(id),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON audit_log(tree_id, created_at DESC);
CREATE INDEX ON audit_log(entity_id);

CREATE FUNCTION audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$;
CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW WHEN (current_setting('nasab.allow_audit_purge', true) IS DISTINCT FROM 'on')
  EXECUTE PROCEDURE audit_log_immutable();

-- ---------------------------------------------------------------------
-- Branch loading (lazy): descendants of a person down to N generations,
-- including spouses of each descendant. The app asks for one branch at a
-- time, so thousands of people never load at once.
-- ---------------------------------------------------------------------
CREATE FUNCTION branch_person_ids(p_root uuid, p_generations int)
RETURNS TABLE(person_id uuid, generation int)
LANGUAGE sql STABLE AS $$
  WITH RECURSIVE d(id, gen) AS (
    SELECT p_root, 0
    UNION
    SELECT pc.child_id, d.gen + 1
      FROM parent_child pc JOIN d ON pc.parent_id = d.id
     WHERE d.gen < p_generations
  ),
  best AS (SELECT id, min(gen) AS gen FROM d GROUP BY id),
  spouses AS (
    SELECT CASE WHEN u.partner_a = b.id THEN u.partner_b ELSE u.partner_a END AS id, b.gen
      FROM best b JOIN unions u ON b.id IN (u.partner_a, u.partner_b)
  )
  SELECT id, min(gen) FROM (SELECT * FROM best UNION ALL SELECT * FROM spouses) x
   GROUP BY id
$$;

-- Ancestors up to N generations (for "go to father/mother" and pedigree view).
CREATE FUNCTION ancestor_ids(p_person uuid, p_generations int)
RETURNS TABLE(person_id uuid, generation int)
LANGUAGE sql STABLE AS $$
  WITH RECURSIVE a(id, gen) AS (
    SELECT p_person, 0
    UNION
    SELECT pc.parent_id, a.gen + 1
      FROM parent_child pc JOIN a ON pc.child_id = a.id
     WHERE a.gen < p_generations
  )
  SELECT id, min(gen) FROM a GROUP BY id
$$;
