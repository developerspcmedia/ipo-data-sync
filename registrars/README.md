# Registrar Overrides

Use `registrars/overrides.json` to manually pin the official allotment registrar for an IPO when automatic text detection does not find one (or needs correction). Entries in this file always take precedence over text detection.

## Valid Registrar Keys

Every `"registrar"` value **must** exactly match one of the keys in `REGISTRAR_MAP` (`src/registrars.ts`):

- `Link Intime (MUFG)`
- `KFin Technologies`
- `Bigshare Services`
- `Skyline Financial`
- `Maashitla Securities`
- `Cameo Corporate`
- `Purva Sharegistry`

## How to Add an Entry (3 Steps)

1. Open `registrars/overrides.json` and add a key using the company's human name (legal suffixes like `Limited`, `Ltd`, `(India)`, `IPO`, `SME`, and punctuation are normalized automatically on load):
   ```json
   {
     "Foodlink F&B Holdings": { "registrar": "Link Intime (MUFG)" }
   }
   ```
2. Set `"registrar"` to one of the exact valid registrar keys listed above (never paste a raw URL — the official portal URL is filled automatically from `src/registrars.ts`).
3. Validate locally with `npm test` and commit the updated `registrars/overrides.json` so the next sync run applies it.
