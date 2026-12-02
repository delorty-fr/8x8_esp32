# Deploying 8x8_web to Cloudflare

Step-by-step to put the app on Cloudflare Pages, backed by D1, behind Google login (Cloudflare
Access). Everything except the login gate is CLI (`wrangler`); the gate is dashboard-only.

Run all commands from `8x8_web/`.

## Prerequisites

- A Cloudflare account.
- From AWS: the **API Gateway invoke URL** for the 8x8 Lambda (no query string) and its **`x-api-key`**.
- The shared UI submodule checked out:
  ```bash
  git submodule update --init --recursive
  ```

## 0. One-time setup

```bash
cd 8x8_esp32/8x8_web
npm install            # installs wrangler locally
npx wrangler login     # opens a browser → authorize your Cloudflare account
```

## 1. D1 database (the icon catalog)

```bash
npx wrangler d1 create esp_8x8
```

Copy the printed `database_id` into **`wrangler.toml`** (replace `REPLACE_WITH_D1_DATABASE_ID`).

Create the table, then build and load the catalog (~47k icons):

```bash
npx wrangler d1 execute esp_8x8 --remote --file=db/schema.sql
npm run import                                      # writes db/seed.sql from the MM catalog
npx wrangler d1 import  esp_8x8 --remote --file=db/seed.sql
```

- `d1 import` is much faster than `d1 execute` for the full catalog.
- If `name_index.json` isn't at the default path, pass it:
  `npm run import -- --src /path/to/MMM-8x8/icons/categories`
- For a quick first test, seed a subset instead: `npm run import -- --per-category 50`

## 2. Deploy the Pages project

```bash
npm run deploy         # runs the build, then `wrangler pages deploy public`
```

The first deploy **creates** the Pages project (`esp-8x8-web`) and prints its URL
(`https://esp-8x8-web.pages.dev`).

## 3. Secrets — the Lambda credentials (server-side only)

```bash
npx wrangler pages secret put LAMBDA_URL      --project-name esp-8x8-web
npx wrangler pages secret put LAMBDA_API_KEY  --project-name esp-8x8-web
```

- **`LAMBDA_URL`** — API Gateway invoke URL for the 8x8 Lambda, **without** a query string.
- **`LAMBDA_API_KEY`** — the `x-api-key` for that API Gateway.

These never reach the browser — the Pages Functions inject them. Re-run `npm run deploy` after setting them.

> **Verify the D1 binding.** `wrangler.toml` declares a `[[d1_databases]]` binding named `DB`.
> If `/api/categories` errors after deploy, bind it in the dashboard:
> **Workers & Pages → esp-8x8-web → Settings → Functions → D1 database bindings** →
> variable `DB`, database `esp_8x8` → then redeploy.

## 4. Google login — Cloudflare Access (dashboard, one-time)

Dashboard → **Zero Trust** (the free plan is sufficient):

1. **Settings → Authentication → Login methods → Add → Google** — follow the Google OAuth client
   steps it shows (create an OAuth client ID/secret in Google Cloud, paste them back).
2. **Access → Applications → Add an application → Self-hosted**:
   - **Application domain**: `esp-8x8-web.pages.dev` (add your custom domain too, if any).
   - **Policy**: Action **Allow** · Include → **Emails** → `delorty@gmail.com` (add others as needed).
3. Save. Access now gates the whole site **and** its `/api/*` Functions — unauthenticated requests
   never reach the app or the Lambda.

## Done

Open the URL → Google prompt → only allow-listed accounts get in → the app loads, browses the D1
catalog, and controls the panel through the Lambda.

## Updating later

| Task | Command |
|------|---------|
| Ship code/UI changes | `npm run deploy` |
| Pull a new shared-UI version | `git submodule update --remote 8x8_web/vendor/8x8-ui` then `npm run deploy` |
| Refresh the icon catalog | `npm run import` then `npx wrangler d1 import esp_8x8 --remote --file=db/seed.sql` |
| Change who can log in | Edit the Access application policy (dashboard) |

## Local dev (no deploy)

```bash
npm run build
npx wrangler d1 execute esp_8x8 --local --file=db/schema.sql
npm run import -- --per-category 50
npx wrangler d1 execute esp_8x8 --local --file=db/seed.sql
printf 'LAMBDA_URL="…"\nLAMBDA_API_KEY="…"\n' > .dev.vars   # gitignored
npm run dev
```

`npm test` runs the Function + adapter suites headlessly (no Cloudflare needed).
