-- Cloudflare D1 (SQLite) schema for the 8x8_web icon catalog.
-- One row per icon file from the MM catalog. `body` holds the icon's { icons, delays } JSON as
-- text (parsed back to an object by the API). Browse/search/pagination run entirely off this table;
-- live panel control still goes to the AWS Lambda.

CREATE TABLE IF NOT EXISTS icons (
  file         TEXT PRIMARY KEY,   -- unique catalog key, e.g. "10050.json"
  id           INTEGER,            -- original numeric id (not unique across catalog)
  name         TEXT NOT NULL,      -- display name (also the DynamoDB key used when setting)
  name_lower   TEXT NOT NULL,      -- lowercased name for case-insensitive search
  category     TEXT NOT NULL,      -- lowercased category (matches MM folder names)
  is_animation INTEGER NOT NULL DEFAULT 0,
  body         TEXT NOT NULL       -- JSON: { icons: [8x8 frames], delays: [] }
);

CREATE INDEX IF NOT EXISTS idx_icons_category   ON icons(category);
CREATE INDEX IF NOT EXISTS idx_icons_name_lower ON icons(name_lower);
