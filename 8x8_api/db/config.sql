-- Live-state config for the 8x8 panel (replaces DynamoDB 8x8_config), in the esp_8x8 D1 database.
-- One row, prop='iconRef', value = JSON {"iconRef":"<name>","brightness":0|1|2|3} (brightness 0 = off;
-- the old "power":"on|off" prop is retired but still read as off when present — see worker.js).
-- (A bare name string is also accepted, for backward compatibility.)
CREATE TABLE IF NOT EXISTS config (
  prop  TEXT PRIMARY KEY,
  value TEXT
);
