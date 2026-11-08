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

```bash
gcloud scheduler jobs create http writtenboard-media-cleanup \
  --location=asia-southeast1 \
  --schedule="0 4 * * *" \
  --uri="https://<app-host>/api/cleanup/media" \
  --http-method=POST \
  --headers="Content-Type=application/json,x-cleanup-secret=<CLEANUP_JOB_SECRET>" \
  --project=writtenboard
```

Set `CLEANUP_JOB_SECRET` in App Hosting secrets/env (runtime only; not a NEXT_PUBLIC value). Verify once on live data with a dry count, then enable the schedule.

## Signed uploads

Storage rules deny every client read and write. A V4 signed URL is minted by the Admin SDK, so those rules never see the browser PUT. The prepare route therefore signs both the content type and an exact `x-goog-content-length-range` (`size,size`) after the nickname and daily caps pass. The browser must send that header back with the PUT (`prepared.headers`).

Finalization refuses the object unless the path is `pending-uploads/{that-uid}/{uuid}.{ext}`, the stored length matches, and the file signature matches the declared image or video type. Only then is it copied to `submissions/{submissionId}/original`. Moderator preview signs a read URL only for that canonical path and forces an image or video `responseType`.

Rejected or revoked deletes use the same canonical path. A stored `storagePath` that points anywhere else is not deleted and is not signed.

## Storage CORS

Browser uploads to the signed URL are cross-origin. CORS is a bucket setting, not part of `firebase deploy` for Storage rules. `storage.cors.json` allows PUT from the production origins and local loopback, including the header `x-goog-content-length-range`.

Apply it to a **staging** bucket before testing uploads there. Do not point this at production from a task workspace:

```bash
gsutil cors set storage.cors.json gs://<staging-bucket>
```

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
