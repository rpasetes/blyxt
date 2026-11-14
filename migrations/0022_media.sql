-- images posted to Pub (§5.4), stored by the SHA-256 of their bytes so a media URL only ever serves the bytes it
-- names. Never deleted: a published version references its images forever. tg_unique_id lets an edited caption
-- reuse the stored photo instead of fetching it again
CREATE TABLE media (
  sha256 TEXT PRIMARY KEY,
  mime TEXT NOT NULL,
  bytes BLOB NOT NULL,
  tg_unique_id TEXT,
  created TEXT NOT NULL
);
CREATE INDEX media_tg ON media(tg_unique_id);
