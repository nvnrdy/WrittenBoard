# Retention, cleanup, App Check, storage

## Storage bucket

Use the SDK bucket name from Firebase Console / `apps:sdkconfig`:

- Prefer `writtenboard.firebasestorage.app`
- Avoid assuming `writtenboard.appspot.com` unless that is the bucket the SDK reports

Keep `NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET` and `FIREBASE_STORAGE_BUCKET` identical.

## Media moderation stance

`MODERATION_PROVIDER=manual` (default): text/image automated checks **fail closed** — items stay pending for humans.

OpenAI text moderation is optional. Image/video have no automated pass path; the admin “Mark reviewed” + Approve flow is required.

## Cleanup schedule

Cleanup deletes:

- Rejected/revoked submission media older than **30 days**
- Abandoned `pending-uploads/` objects older than **24 hours**

### Options

1. **Admin button** in `/admin` → Cleanup (staff session).
2. **HTTP cron** against the deployed app:

```bash
curl -X POST "https://<app-host>/api/cleanup/media" \
  -H "x-cleanup-secret: $CLEANUP_JOB_SECRET" \
  -H "Content-Type: application/json"
```

3. **Local / Cloud Run job:** `npm run cleanup:media` with Admin credentials.

### Cloud Scheduler example

Do not apply this from a task workspace. The committed example is `config/cleanup-scheduler.example.json`: it is paused, targets `<staging-project>`, and calls `?dryRun=1`. `.firebaserc` defaults to `demo-writtenboard`, so a bare `firebase deploy` does not select production `writtenboard`.

Owner sequence, later, against staging first:

1. Deploy the app with `WRITTENBOARD_RUNTIME=app-hosting` and `CLEANUP_FORCE_DRY_RUN=1` (already in `apphosting.yaml`). Confirm `GET /api/health` is `ok` and does not show `unsafe`.
2. Create a **paused** scheduler job on the staging project. Read `CLEANUP_JOB_SECRET` from Secret Manager into the request header at create time. Do not commit the secret or paste it into the repo. The URI keeps `dryRun=1`.
3. Run the job once. `deletedObjects` must be `0`. Compare `wouldDelete` and `retainedNonCanonical` with what you expect.
4. Only then set `CLEANUP_FORCE_DRY_RUN` to `0` on that environment and drop `dryRun=1` from the URI. Each run still deletes at most 100 submission objects and 200 pending objects. Run it again until `wouldDelete` is `0`.
5. Repeat the dry-run on production `writtenboard` before enabling a production job. Production HTTP cleanup refuses to run unless `WRITTENBOARD_RUNTIME=app-hosting`.

The local script is a separate gate. It does not load `.env.local`. It refuses to import Firebase Admin unless the project is the isolated demo emulator, or the owner sets `WRITTENBOARD_CONFIRM_PRODUCTION=cleanup` (and `WRITTENBOARD_ENV=staging` when the project is not production). `CLEANUP_DRY_RUN` defaults to dry-run; live deletes also need `CLEANUP_DRY_RUN=0`.

```bash
# Owner-only illustration. Do not run from a task workspace.
# Secret comes from the environment at create time, not from this file.
gcloud scheduler jobs create http writtenboard-media-cleanup \
  --project=<staging-project> \
  --location=asia-southeast1 \
  --schedule="0 4 * * *" \
  --uri="https://<staging-app-host>/api/cleanup/media?dryRun=1" \
  --http-method=POST \
  --headers="Content-Type=application/json,x-cleanup-secret=$CLEANUP_JOB_SECRET" \
  --message-body="{\"dryRun\":true}" \
  --paused
```

Set `CLEANUP_JOB_SECRET` in App Hosting secrets/env (runtime only; not a NEXT_PUBLIC value).

`scripts/schedule-cleanup.example.sh` is the same owner-only idea. It exits unless `WRITTENBOARD_CONFIRM_PRODUCTION=cleanup`, and the request includes `dryRun=1`. Do not run it from a task workspace.

## Signed uploads

Storage rules deny every client read and write. A V4 signed URL is minted by the Admin SDK, so those rules never see the browser PUT. The prepare route therefore signs both the content type and an exact `x-goog-content-length-range` (`size,size`) after the nickname check and, for non-admin accounts, after the daily caps pass. The browser must send that header back with the PUT (`prepared.headers`).

Visitors and moderator-only accounts keep a rolling 24-hour quota: **3** successful submissions and **10** upload preparations. Those counters live in `rate_limits/{uid}` and are reserved in one transaction before the URL is signed. Concurrent requests see that reservation. If signing fails, the attempt is released, so a request that never receives a URL does not consume the successful-upload quota. The daily submission count is left as it was.

Accounts whose verified Firebase custom claim is exactly `admin === true` are exempt from both submission and upload-preparation quotas. The exemption is decided from the verified ID token or session cookie, not from `profiles.role`, request bodies, or headers. Administrators do not increment or decrement those quota counters. Nickname, App Check, authentication, `ugcPaused`, MIME type, file size (5 MB images / 25 MB video), signature, duration (15 seconds), signed-URL, and finalization checks still apply to every account. Report quotas are unchanged.

Finalization refuses the object unless the path is `pending-uploads/{that-uid}/{uuid}.{ext}`, the stored length matches, and the file signature matches the declared image or video type. The metadata, the downloaded bytes, and the rewrite all use that Storage generation. `File` is opened with `{ generation }`, which sets `sourceGeneration` on the copy, and the destination precondition is `ifGenerationMatch: 0`. A replacement uploaded after those checks is not what lands in `submissions/{submissionId}/original`, and an existing canonical object is not overwritten. A retry whose destination already contains that generation's bytes is accepted. Moderator preview signs a read URL only for that canonical path and forces an image or video `responseType`.

Rejected or revoked deletes use the same canonical path. A stored `storagePath` that points anywhere else is not deleted and is not signed.

## Storage CORS

Browser uploads to the signed URL are cross-origin. CORS is a bucket setting, not part of `firebase deploy` for Storage rules.

`storage.cors.staging.json` is the staging file. It allows PUT from `http://localhost:3000` and `http://127.0.0.1:3000` only, including the header `x-goog-content-length-range`. Apply that file to the staging bucket before testing uploads there. Do not apply `storage.cors.json` to the staging bucket.

```bash
gsutil cors set storage.cors.staging.json gs://writtenboard-staging.firebasestorage.app
```

Phase 2 recorded that the deployed staging CORS policy matched `storage.cors.staging.json`. The exact historical apply command is not independently established. See [phase-2-staging-verification.md](phase-2-staging-verification.md).

`storage.cors.json` is the separate production-oriented file. It allows the production origins and local loopback. Keep production CORS configuration separate. Do not point a production CORS apply at staging, and do not apply either file from a task workspace.

Loopback origins are for local development. Remove them on a public bucket if that bucket should not accept browser uploads from localhost.

## App Check

`APP_CHECK_MODE` controls server routes:

| Mode | Behavior |
|------|----------|
| `off` (default) | No token required. Local and current deploys keep working. |
| `monitor` | Missing or invalid tokens are logged and the request continues. |
| `enforce` | Missing or invalid tokens receive HTTP 401. |
| anything else | Treated as `enforce`. |

1. Enable App Check in Firebase Console for the web app (reCAPTCHA v3).
2. Set `NEXT_PUBLIC_FIREBASE_APPCHECK_SITE_KEY` in `.env.local` and App Hosting `apphosting.yaml` (BUILD + RUNTIME).
3. Client pages call `initAppCheck()` and send `X-Firebase-AppCheck` when a token exists. Without the site key the helper is a no-op.
4. Set `APP_CHECK_MODE=enforce` (RUNTIME) only after a real submit, report, and sign-in succeed with the site key. Until then leave it `off`.

## Owner gates still open

[docs/release-readiness.md](release-readiness.md) keeps the recommendation at **NO-GO** until an owner closes these outside a task workspace. The local lifecycle run does not do them.

- Staging: Phase 2 recorded deployed rules, indexes, Storage rules, loopback CORS, and signed-upload checks in [phase-2-staging-verification.md](phase-2-staging-verification.md). Future staging CORS apply uses `gsutil cors set storage.cors.staging.json gs://writtenboard-staging.firebasestorage.app`. The demo emulator-loopback receiver is not that proof. Exact image upload object verification was not completed. App Check, IAM least-privilege, Storage ACL/UBLA/PAP, and session hardening remain open.
- App Check: leave `APP_CHECK_MODE=off` until a real submit, report, and sign-in succeed with the site key, then set `enforce`. Enforcement remains pending.
- Cleanup: keep `config/cleanup-scheduler.example.json` paused, on `<staging-project>`, with `dryRun=1`. Do not apply it from a task workspace.
- Backups, monitoring, and budget alerts are owner operations. This repository does not create them.
- Legal pages stay drafts until counsel review.
