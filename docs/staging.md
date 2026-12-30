# Staging Firebase project (`writtenboard-staging`)

Staging isolation and operator procedures. This document does not authorize production access, production deployment, or a public launch. Phase 2 staging verification is recorded in [phase-2-staging-verification.md](phase-2-staging-verification.md).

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
- `npm run admin:bootstrap` refuses every project except production `writtenboard`. Never use it for staging. The Firebase Console cannot edit custom claims. Use `npm run staging:manage-admin` for administrator claims (see [Staging administrator test account](#staging-administrator-test-account)) and `npm run staging:grant-moderator` for moderator claims (see [Staging moderator grant](#staging-moderator-grant)).
- `APP_CHECK_MODE` stays `off` in the staging templates until a site key is verified.
- `CLEANUP_FORCE_DRY_RUN=1` in the staging App Hosting example; no confirm flags or private keys in yaml.
- Production `apphosting.yaml` is unchanged.

## Owner procedure

Phase 2 recorded deployed staging rules, seven indexes, Storage rules, loopback CORS, signed upload, and moderator preview. Those historical results are in [phase-2-staging-verification.md](phase-2-staging-verification.md). App Check stays `off` until a site key is verified. This workspace still does not deploy, apply CORS, or access production.

1. Create `.env.staging` from `.env.staging.example` (not `.env.local`); paste the public Web API key.
2. Enable Auth providers: **Email/Password** and **Google**. Add Auth authorized domains for the staging host (and localhost if needed).
3. Create Firestore `(default)` if missing. Deploy rules/indexes/storage with an explicit project:
   `firebase deploy --only firestore:rules,firestore:indexes,storage --project writtenboard-staging`
4. Apply the staging CORS file to the staging bucket only. Do not apply `storage.cors.json` there:
   `gsutil cors set storage.cors.staging.json gs://writtenboard-staging.firebasestorage.app`
   The committed staging policy allows `http://localhost:3000` and `http://127.0.0.1:3000` only. Add a hosted staging origin only after that origin exists and the file is updated. Keep production CORS in `storage.cors.json`.
5. Set `ALLOWED_ORIGINS` in `.env.staging` to the staging browser origin.
6. Sign in a dedicated visitor test account, grant `admin` with `npm run staging:manage-admin` (see below), then sign in again.
7. Provide Admin access via ADC or a key kept outside git (do not create keys from a task workspace).
8. Only then: real signed upload / moderator preview tests. Leave App Check `off` until sign-in, submit, and report succeed with a site key.

## Staging administrator test account

`scripts/staging-manage-admin.ts` inspects, grants, and revokes the `admin` custom claim for one temporary test account on `writtenboard-staging`.

**Do not use `npm run admin:bootstrap` or `scripts/bootstrap-admin.ts` for staging.** That command is production-only, loads `.env.local`, and refuses every project except `writtenboard`.

This procedure was first validated locally with mocked Firebase adapters and dummy child processes. That local validation included no live Firebase, gcloud, or ADC calls. Later operator-reported staging tests successfully promoted and revoked administrator access. The existing permanent administrator remains preserved. See [phase-2-staging-verification.md](phase-2-staging-verification.md).

Authorization comes only from verified custom claims. `admin === true` also exempts the account from submission and upload-preparation quotas. `profiles.role` is a descriptive copy and grants nothing.

### Procedure

1. Register a dedicated test account on staging and sign in once so the app creates its visitor profile. Copy its UID from the Firebase Console Authentication user list. The utility never creates accounts or profiles.
2. Make sure Application Default Credentials (ADC) are available for an identity that can manage Auth and Firestore on `writtenboard-staging`.
3. Inspect the account, review a dry run, then apply the grant.
4. Sign in again as the test account and run the test.
5. When testing ends, review a revoke dry run, apply the revoke, and inspect the result.

```bash
npm run staging:manage-admin -- --action inspect --uid <UID>
npm run staging:manage-admin -- --action grant --uid <UID>
npm run staging:manage-admin -- --action revoke --uid <UID>
```

For live changes, use the direct Node form shown under [Confirmation](#confirmation).

### Isolation and credentials

The command runs through `scripts/with-staging-env.ts`. Before loading the Admin SDK it requires the exact staging project IDs, bucket, Auth domain, app ID, and `WRITTENBOARD_ENV=staging`. It rejects production and demo projects, emulator settings, conflicting project or credential settings, and production confirmation flags.

It removes inline `FIREBASE_CLIENT_EMAIL` and `FIREBASE_PRIVATE_KEY` from its own process and uses ADC on a separate Admin app. A staging inline key may stay in `.env.staging` for the website. If ADC is missing, rejected, or cannot authenticate, the command stops and tries no other credential.

ADC requirements:

- Use a local ADC file: a user login from `gcloud auth application-default login`, a `writtenboard-staging` service account, or impersonation of a `writtenboard-staging` service account. Compute metadata credentials, external accounts, and delegation chains are refused.
- The identity needs permission to read and update Firebase Auth users and to read and update Firestore documents on `writtenboard-staging`.
- Any `quota_project_id` in the ADC file must be `writtenboard-staging`. Otherwise the command refuses. The owner can fix that with `gcloud auth application-default set-quota-project writtenboard-staging`. The utility never changes Firebase CLI or gcloud settings.
- The loader drops an ambient `GOOGLE_APPLICATION_CREDENTIALS`. To use a specific file, set that variable in `.env.staging`.
- `CLOUDSDK_CONFIG` must be unset or empty. The Firestore client in the installed SDK ignores this variable and could load a different ADC file from the one the utility inspected. The utility therefore refuses any non-empty value, whether inherited from the shell or set in `.env.staging`, before it loads the Admin SDK or touches credentials. It does not change your environment or ADC configuration. Unset the variable yourself and use the default ADC location or `GOOGLE_APPLICATION_CREDENTIALS` in `.env.staging`.
- A user login is not tied to one project. Requests are pinned to `writtenboard-staging`, but prefer an identity with no production access.

### Confirmation

Inspect is read-only. Grant and revoke are dry runs by default. A live change needs all of `--apply`, `--confirm-uid` with the same UID, and `--yes`:

Run live changes from the repository root with Node and the local `tsx` CLI:

```bash
node node_modules/tsx/dist/cli.mjs scripts/with-staging-env.ts tsx scripts/staging-manage-admin.ts --action grant --uid <UID> --apply --confirm-uid <UID> --yes
node node_modules/tsx/dist/cli.mjs scripts/with-staging-env.ts tsx scripts/staging-manage-admin.ts --action revoke --uid <UID> --apply --confirm-uid <UID> --yes
```

In an interactive terminal you may omit `--yes` and type `YES` at the prompt. No environment variable can authorize a change. Each run takes one UID. Emails, lists, duplicate flags, and unknown flags are rejected. Output shows a masked UID and only the admin and moderator claim status.

The staging loader starts its child without a shell and forwards each argument unchanged. It accepts only `next`, `tsx`, and `node`, runs the first two from the local `node_modules`, and refuses anything else.

The outer `npm run` layer is separate. On Windows, `npm.cmd` is a batch file, and `cmd.exe` can expand `%VAR%` references in arguments before the loader receives them. `npm run` also starts package scripts through a shell. The direct Node form above avoids both layers, so prefer it for every `--apply` command. The shell you type into still parses the command line, so enter only the documented flags and a plain UID.

### What grant and revoke do

Grant requires an enabled account with no staff claims and an existing profile with `role: user`. It sets `admin=true`, keeps unrelated claims, verifies the result, sets `profiles.role` to `admin`, revokes sessions, and verifies the final state. It does not add `moderator`.

If the claim write cannot be verified, or the profile update fails, sessions are still revoked, because the account may already hold `admin`. The profile is not updated when the claims could not be verified. Each step is reported separately, the claims are never rolled back, and the command exits `2`. The same handling applies to grant recovery, promotion, and promotion recovery.

Revoke also works on disabled accounts. It removes only the `admin` claim, verifies that, immediately revokes sessions, then sets `profiles.role` from the remaining claims (`moderator` if `moderator === true`, otherwise `user`) and verifies the final state. A missing or failing profile cannot stop session revocation. If claim removal or verification fails, the utility still tries to revoke sessions. A malformed `moderator` value never blocks revoke. It is left exactly as it is, and the profile role becomes `user` because only `moderator === true` counts.

### Moderator account protection

Keep the existing moderator-only account separate. Grant refuses any account with a moderator claim or role, other staff-like claims, or an inconsistent profile. Revoke refuses accounts that have no `admin` claim. Revoke recovery refuses a moderator account unless its profile still has the leftover `admin` role from an interrupted revoke.

The only exception is the explicit moderator promotion below.

### Moderator promotion

A normal grant gives `admin` to a visitor account. Moderator promotion instead adds `admin` to an existing moderator and keeps `moderator=true`, so the account stays a moderator. Promotion happens only when the grant includes `--promote-moderator`. Without that flag, a normal grant still refuses moderator accounts. The flag is rejected for inspect and revoke.

Promotion requires an enabled account with `moderator === true`, no `admin` claim, no other staff-like claims, and an existing profile with `uid` matching and `role: moderator`. It sets `admin=true`, keeps `moderator=true` and every unrelated claim, verifies the claims, sets `profiles.role` to `admin`, revokes sessions, and verifies the final state.

Dry run:

```bash
node node_modules/tsx/dist/cli.mjs scripts/with-staging-env.ts tsx scripts/staging-manage-admin.ts --action grant --uid <UID> --promote-moderator
```

Confirmed promotion:

```bash
node node_modules/tsx/dist/cli.mjs scripts/with-staging-env.ts tsx scripts/staging-manage-admin.ts --action grant --uid <UID> --promote-moderator --apply --confirm-uid <UID> --yes
```

The same dry-run default, `--apply`, matching `--confirm-uid`, and `--yes` or interactive `YES` rules apply. No environment variable can authorize a promotion.

If a promotion is interrupted, inspect the account first:

| Interrupted promotion | `admin` claim now | Next step |
|---|---|---|
| claim write did not happen | absent | rerun the confirmed promotion |
| claim write happened | `true` | `grant --promote-moderator --recover` |
| undo | `true` | `revoke`, which returns the account to moderator |

```bash
node node_modules/tsx/dist/cli.mjs scripts/with-staging-env.ts tsx scripts/staging-manage-admin.ts --action grant --uid <UID> --promote-moderator --recover --apply --confirm-uid <UID> --yes
```

Promotion recovery requires `admin=true` and `moderator=true` together and a profile role of `moderator` or `admin`. It never writes claims. It revokes sessions again and sets the profile role to `admin`. Recovery without `--promote-moderator` refuses a dual-role account. Promotion recovery trusts the current claims and profile, because the utility keeps no record of earlier runs.

After promotion, the account must sign in again. The session revocation and stale-token limits below apply. Until it signs in again, older tokens carry `moderator` but not `admin`.

To remove administrator privileges later, run the normal revoke. It removes only `admin`, keeps `moderator=true`, revokes sessions, and returns `profiles.role` to `moderator`. Auth and Firestore still share no transaction, so the concurrency limits below apply to promotion as well.

### Recovering from a partial failure

Exit code `0` means success, `1` means refused before any change, and `2` means incomplete. An incomplete run lists each step as `ok`, `skipped`, `failed`, or `not attempted` and does not roll anything back. Run inspect first, then:

| Interrupted action | `admin` claim now | Next step |
|---|---|---|
| grant | `true` | `grant --recover`, or `revoke` to undo it |
| grant | absent | rerun `grant` |
| moderator promotion | `true` | `grant --promote-moderator --recover`, or `revoke` to undo it |
| moderator promotion | absent | rerun the confirmed promotion |
| revoke | absent | `revoke --recover` |
| revoke | present | rerun `revoke` |

```bash
node node_modules/tsx/dist/cli.mjs scripts/with-staging-env.ts tsx scripts/staging-manage-admin.ts --action grant --recover --uid <UID> --apply --confirm-uid <UID> --yes
node node_modules/tsx/dist/cli.mjs scripts/with-staging-env.ts tsx scripts/staging-manage-admin.ts --action revoke --recover --uid <UID> --apply --confirm-uid <UID> --yes
```

Recovery leaves claims alone, revokes sessions again, and finishes profile synchronization. It cannot add a privilege. If session revocation fails during a revoke, the profile is left unchanged so the leftover role marks the account for recovery.

Recovery risks:

- The utility keeps no record of earlier runs and infers recovery state from current claims and the profile. Grant recovery accepts any enabled account that has `admin=true`, no moderator claim, and a `user` or `admin` profile.
- Revoke recovery accepts any ordinary visitor, because a finished-looking profile does not prove sessions were revoked. A wrong UID signs that visitor out. Check the UID carefully.
- For a moderator account, revoke recovery trusts a leftover `admin` profile role. Clients cannot write that field, but another Admin SDK tool could have left it behind.
- If the profile no longer exists, revoke recovery keeps exiting `2` even though access and sessions are gone. Confirm that with inspect.
- Interrupting the process can leave a partial change with no report. Inspect before doing anything else.

### Sessions and fresh sign-in

After every grant or revoke the test account must sign in again. Existing tokens keep their old claims until they are replaced.

- The utility calls `revokeRefreshTokens`. WrittenBoard's server checks revocation on ID tokens and session cookies, so older sessions stop working there.
- If a revoke removes the claim but fails to revoke sessions, older tokens keep `admin` on the server too: up to about one hour for an ID token and up to five days for a session cookie. Run revoke recovery promptly.
- Client Firestore reads do not check revocation. Even after a successful revoke, an already issued ID token with `admin` can still read staff collections (profiles, submissions, the broadcast queue, reports, and audit logs) directly for up to about one hour. Disabling the account does not close that window either.
- Revocation uses one-second precision and the operator machine's clock. A sign-in in the same second survives, and a skewed clock shifts the cutoff. Keep the clock synchronized.
- A request already in progress can finish. Signed upload URLs issued earlier stay valid until they expire, up to 15 minutes.

### Concurrency limits

Auth and Firestore share no transaction, and `setCustomUserClaims` replaces the whole claim set. The utility re-reads state before writing, updates the profile in a transaction, and verifies the result, but another writer can still interleave. A claim written by another tool between the read and the write can be lost, and two overlapping runs can leave the profile out of step with the claims. Run one change at a time, do not run `staging:grant-moderator` on the same account concurrently, and inspect afterwards. A timed-out write may have been applied, so inspect before retrying.

## Staging moderator grant

`scripts/staging-grant-moderator.ts` grants the `moderator` custom claim and updates the profile role for one existing Auth user on `writtenboard-staging`. It does not grant `admin: true`. It preserves other existing custom claims. It never loads `.env.local`.

Default is dry-run. A dry run reads Auth and Firestore and prints the planned change. It does not write claims or the profile.

A live write needs `--apply` and either `--yes` or `WRITTENBOARD_CONFIRM_STAGING_MODERATOR=YES`. After reviewing the printed account, sign out and sign in again so the ID token picks up the new claim.

Dry run:

```bash
node node_modules/tsx/dist/cli.mjs scripts/with-staging-env.ts tsx scripts/staging-grant-moderator.ts --uid <UID>
```

Confirmed grant:

```bash
node node_modules/tsx/dist/cli.mjs scripts/with-staging-env.ts tsx scripts/staging-grant-moderator.ts --uid <UID> --apply --yes
```

`npm run staging:grant-moderator` is the package-script form. Prefer the direct Node form above for `--apply`, for the same Windows `npm.cmd` and shell argument reasons documented under administrator confirmation. Enter only the documented flags and a plain UID. The grant utility prints the account email to the operator terminal. Do not paste that output into git, tickets, or this repository.

Do not use `scripts/bootstrap-admin.ts` for staging.

## Staging worker launchers

Use the staging launchers in [broadcast-ops.md](broadcast-ops.md#staging-worker-launchers). `npm run staging:worker:record` writes a local `.flv`. `npm run staging:worker:obs` drives local OBS and does not authorize a livestream. `npm run staging:worker:rtmp` is a private or unlisted owner-operated path. Phase 2.6B did not retest approval-to-broadcast delivery.

## Local CLI reminder

```bash
firebase deploy --only firestore:rules --project writtenboard-staging
```

Prefer `--project` for every cloud command from a task workspace. `firebase use staging` only changes local CLI selection.
