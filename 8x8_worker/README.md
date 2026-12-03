# 8x8-api — Cloudflare Worker backend

Replaces the AWS Lambda (`8x8_lambda/index.js`) + API Gateway + DynamoDB with a Cloudflare Worker
backed by **D1** (`esp_8x8`). Same HTTP contract and **`X-Api-Key`** auth, so the ESP32 device, the
MagicMirror `node_helper`, and the `8x8_web` app migrate with only a **URL + key change** (the
device: one reflash — no firmware logic change).

## Routes (path-agnostic; auth: `X-Api-Key: <API_KEY>` required, else 403)

| Request | Response |
|---|---|
| `GET` (no query) | the raw stored config string (the device's current-ref check) |
| `GET ?icon=<name>` | that icon's JSON (`404` if missing) |
| `GET ?current=esp` | compact device payload (text): `<mA>\n<n>\n<delaysCSV>\n<64 hex>…` (≤120 frames) |
| `GET ?current=<any>` | `{ ...icon, poweredOff, brightness }` JSON (mirror + web app) |
| `POST {brightness\|power\|iconRef}` | update live state (same precedence/validation as the Lambda) |

Data lives in the `esp_8x8` D1: `icons` (catalog, already seeded by `8x8_web`) + `config` (live state).

## Local test (no Cloudflare)

```bash
cd 8x8_worker
npm test        # node --test: device payload bytes (serpentine, mA, off-frame), JSON/config/POST, 403
```

## Deploy

```bash
cd 8x8_worker
npm install
npx wrangler login                                   # if not already

# config table in the SAME D1 the web app uses
npx wrangler d1 execute esp_8x8 --remote --file=db/config.sql
# paste esp_8x8's database_id into wrangler.toml (same id as 8x8_web/wrangler.toml)

# the rotated key (clients will all use this)
NEWKEY=$(openssl rand -hex 24); echo "NEW API KEY: $NEWKEY"
echo "$NEWKEY" | npx wrangler secret put API_KEY

npx wrangler deploy                                  # -> https://8x8-api.<account>.workers.dev
```

### Seed live state (one-time)
Copy the current value from the old Lambda, or set a default:
```bash
# from AWS (old key):  curl -s -H 'X-Api-Key: <OLD_KEY>' '<OLD_LAMBDA_URL>'
npx wrangler d1 execute esp_8x8 --remote \
  --command "INSERT OR REPLACE INTO config(prop,value) VALUES('iconRef','{\"power\":\"on\",\"iconRef\":\"<name>\",\"brightness\":3}');"
```

## Staged cutover (AWS stays up as fallback; verify each step)

1. **Byte-parity (before touching any client):**
   ```bash
   curl -s -H "X-Api-Key: $NEWKEY" 'https://8x8-api.<account>.workers.dev/?current=esp' > new.txt
   curl -s -H 'X-Api-Key: <OLD_KEY>' '<OLD_LAMBDA_URL>?current=esp'                     > old.txt
   diff old.txt new.txt && echo "IDENTICAL"      # must be empty
   ```
   (Repeat for `?current=1` and the base URL.) This is the gate before reflashing.
2. **Mirror:** in `MM-SmartScreen/config/config.js` (+ `config.env`) set `lambdaUrl` = the Worker URL and `lambdaApiKey` = `$NEWKEY`; restart MM; verify picker + set/power/brightness. *(Rollback: revert the two values.)*
3. **Web app:** `wrangler pages secret put LAMBDA_URL` (Worker URL) and `LAMBDA_API_KEY` ($NEWKEY) for `esp-8x8-web`; redeploy; verify. *(No code change.)*
4. **Device (last):** back up `8x8_esp32/8x8_esp32/secrets.h`, then set `GET_ICON_URL="https://8x8-api.<account>.workers.dev?current=esp"` and `LAMBDA_API_KEY="<NEWKEY>"`; `./scripts/flash.sh`; watch serial @9600 (`fetchIcon - frames=N … freeHeap`) + the panel. *(Rollback: reflash the backup.)*
5. **Retire AWS:** once the device is confirmed, delete the Lambda, API Gateway, and DynamoDB tables.
   Also scrub the old key from `MM-SmartScreen/config/config.js` + `config.env`.

## Notes
- The device uses `WiFiClientSecure` + `setInsecure()`, so the `*.workers.dev` cert is fine; the URL must stay **HTTPS**.
- `name` is not unique in the catalog — `getIcon` returns the first match (same behavior as the DynamoDB `name` key).
