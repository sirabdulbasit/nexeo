-- Link T64 personal wiki (founder 29 Nov 2026: "we will have 2 wiki: official wiki (current), personal wiki (new to
-- build)"; both AGREE 29 Nov). His own life (Me, Family, Home, Vehicles, Preferences, Aims, People), private to him.
--
-- A table of its own, not a column on wiki_pages / wiki_sources: about 119 files read the official wiki, and every one
-- of them would have had to filter a `space` column; one miss would put his personal life into Brain's jobs. Here no
-- existing reader can see a personal row. Read and written only by src/services/suzi/suziPersonal.ts
-- (tests/t64Personal.test.ts fails the build if any other source file reads or writes this table in SQL).
-- A user's rows go with the user (ON DELETE CASCADE). Idempotent.
CREATE TABLE IF NOT EXISTS wiki_personal_entries (
  id            text         PRIMARY KEY,                       -- pe_…, issued by Nexeo
  client_number varchar(20)  NOT NULL,
  user_id       integer      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind          varchar(10)  NOT NULL CHECK (kind IN ('person', 'place', 'thing', 'note')),
  folder        varchar(20)  NOT NULL CHECK (folder IN ('me', 'family', 'home', 'vehicles', 'preferences', 'aims', 'people')),
  title         varchar(120) NOT NULL,
  title_key     varchar(120) NOT NULL,                          -- lower(title): one entry per title per folder, like a file
  body_text     text         NOT NULL DEFAULT '',
  facts         jsonb        NOT NULL DEFAULT '{}'::jsonb,
  official      jsonb,                                          -- {page_id} | {person_id}: a reference, never a copy
  device_id     varchar(100),
  created_at    timestamptz  NOT NULL DEFAULT now(),
  updated_at    timestamptz  NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS wiki_personal_entries_title_idx ON wiki_personal_entries (client_number, user_id, folder, title_key);
CREATE INDEX IF NOT EXISTS wiki_personal_entries_user_time_idx ON wiki_personal_entries (client_number, user_id, updated_at DESC);
