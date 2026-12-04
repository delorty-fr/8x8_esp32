-- Live-state config for the 8x8 panel (replaces DynamoDB 8x8_config), in the esp_8x8 D1 database.
-- One row, prop='iconRef', value = JSON {"power":"on|off","iconRef":"<name>","brightness":1|2|3}
-- (or a bare name string, for backward compatibility).
CREATE TABLE IF NOT EXISTS config (
  prop  TEXT PRIMARY KEY,
  value TEXT
);
