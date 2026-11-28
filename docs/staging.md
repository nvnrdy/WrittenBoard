# Staging Firebase project (`writtenboard-staging`)

Local preparation only. This document does not authorize deploy, CORS apply, uploads, or production access.

## Project identity

| Item | Value |
|------|--------|
| Firebase project | `writtenboard-staging` |
| `.firebaserc` alias | `staging` (default remains `demo-writtenboard`; `production` remains `writtenboard`) |
| Auth domain | `writtenboard-staging.firebaseapp.com` |
| Storage bucket | `writtenboard-staging.firebasestorage.app` |
| Web app ID | `1:676552544584:web:1921658e639d260efca37d` |
| Committed template | `.env.staging.example` |
| Private local file | `.env.staging` (gitignored; never commit) |
| App Hosting example | `apphosting.staging.example.yaml` (does not replace `apphosting.yaml`) |
| Loader | `scripts/with-staging-env.ts` via `npm run dev:staging` / `build:staging` |

Keep `authDomain` on `*.firebaseapp.com` until a custom `/__/auth` handler exists ([auth-domain-branding.md](auth-domain-branding.md)).

## Configure without touching `.env.local`

Next.js auto-loads `.env.local` but **not** `.env.staging`. Do not copy staging values into `.env.local`.

1. Copy the template to a separate private file:
   ```bash
   cp .env.staging.example .env.staging
   ```
2. Edit **only** `.env.staging` (paste the public Web API key; add Admin credentials if needed).
3. Start or build through the staging loader:
   ```bash
   npm run dev:staging
   npm run build:staging
   npx tsx scripts/with-staging-env.ts next start
   ```
4. Leave `.env.local` untouched. The loader never reads, writes, prints, or deletes it.

Isolation: the loader clears known Firebase/credential keys from the parent environment, applies **only** `.env.staging`, fails closed if required values are missing, rejects production project/bucket/auth/credential identifiers, and sets `__NEXT_PROCESSED_ENV=1` so Next.js does not merge `.env.local` into `process.env`.

## Isolation rules (enforced in repo)

- Default Firebase CLI project is **demo**, not staging or production.
- Any real deploy must pass `--project writtenboard-staging` or `--project staging` explicitly.
- Runtime classification: non-`writtenboard` + no emulator hosts → `staging`; worker/cleanup also require `WRITTENBOARD_ENV=staging`.
- `npm run admin:bootstrap` refuses every project except production `writtenboard`. Set staging staff claims in Console / Admin SDK for this project only.
- `APP_CHECK_MODE` stays `off` in the staging templates until a site key is verified.
- `CLEANUP_FORCE_DRY_RUN=1` in the staging App Hosting example; no confirm flags or private keys in yaml.
- Production `apphosting.yaml` is unchanged.

## Owner actions (not done in this workspace)

1. Create `.env.staging` from `.env.staging.example` (not `.env.local`); paste the public Web API key.
2. Enable Auth providers: **Email/Password** and **Google**. Add Auth authorized domains for the staging host (and localhost if needed).
3. Create Firestore `(default)` if missing. Deploy rules/indexes/storage with an explicit project:
   `firebase deploy --only firestore:rules,firestore:indexes,storage --project writtenboard-staging`
4. Extend CORS for the staging browser origin, then apply to the staging bucket only:
   `gsutil cors set storage.cors.json gs://writtenboard-staging.firebasestorage.app`
5. Set `ALLOWED_ORIGINS` in `.env.staging` to the staging https origin.
6. Sign in a visitor account; set `admin` + `moderator` custom claims on the staff UID; sign out/in.
7. Provide Admin access via ADC or a key kept outside git (do not create keys from a task workspace).
8. Only then: real signed upload / moderator preview tests. Leave App Check `off` until sign-in, submit, and report succeed with a site key.

## Local CLI reminder

```bash
firebase deploy --only firestore:rules --project writtenboard-staging
```

Prefer `--project` for every cloud command from a task workspace. `firebase use staging` only changes local CLI selection.
