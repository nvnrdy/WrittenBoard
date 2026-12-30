# WrittenBoard security status

**Status: staging-ready engineering build; not publicly launched.** Validate against a dedicated Firebase staging project before accepting public uploads.

## Fixed in this revision
- Removed Supabase packages, clients, SQL migrations, and worker dependency.
- Storage rules deny all client access. Admin-signed upload URLs bypass those rules, so they now pin Content-Type and an exact content-length range. Finalization checks path ownership, size, and file signature. Preview and delete only use `submissions/{id}/original`.
- Cookie-authenticated mutations use the allowlisted Origin check. App Check has an explicit `off` / `monitor` / `enforce` server policy (default `off`).
- Firestore rules deny client writes to submissions, nicknames, rate limits, reports, audit logs, system, and broadcast_queue.
- Session cookie creation requires a matching Origin; logout revokes refresh tokens.
- Nickname changes read the previous claim inside a transaction; admin bootstrap no longer clears displayName.
- Submission rate limit is reserved before OpenAI moderation; failed submissions roll the counter back and delete staged uploads.
- Finalization copies only the Storage generation whose metadata and bytes were validated. A revocation watch error aborts playback instead of completing it. A failed upload signature releases the prepare quota.
- Moderator media preview via signed URLs; `mark_media_reviewed` + MP4 duration parsing; WebM requires moderator-confirmed duration.
- Reports are rate-limited, de-duplicated transactionally, and reviewable in admin.
- Media cleanup API/script for 30-day rejected media and 24-hour abandoned pending uploads.
- Broadcast worker rewritten for Firebase with dry-run (default) and rtmp modes; dry-run never claims YouTube playback.
- Profile/admin pages serialize Firestore Timestamps for client components.
- Fonts, headers, CSP connect-src, legal copy, and security tests updated.

## Still required before public launch
- Read `docs/release-readiness.md`. The current recommendation is a provisional NO-GO for production deploy, public launch, and any livestream. Task 014 accepted the independent review of HEAD `fdd13fb2f3ac8a210151a38e915b59f9e9aa75de`. Production stays NO-GO until the gates in that file are closed.
- Install dependencies and commit the lockfile in CI.
- Phase 2 recorded staging rules, indexes, Storage rules, loopback CORS, signed upload, moderator preview, and live security matrices in `docs/phase-2-staging-verification.md`. Remaining staging and launch gates stay open.
- Install ffmpeg and verify RTMP mode against an unlisted stream (see `docs/broadcast-ops.md`).
- Schedule and verify media cleanup on live data (`docs/cleanup-and-trust.md`).
- Enable App Check, set `NEXT_PUBLIC_FIREBASE_APPCHECK_SITE_KEY`, then set `APP_CHECK_MODE=enforce`.
- Apply `storage.cors.staging.json` to the staging bucket before browser signed uploads (rules deploy does not set CORS). Keep `storage.cors.json` for production origins.
- Confirm Storage bucket env matches `*.firebasestorage.app` from SDK config.
- Legal pages remain drafts until counsel review.
- Configure App Check, budget alerts, and incident response. Backup and recovery steps are documented in `docs/broadcast-ops.md` and have not been executed against production. Committed App Hosting config forces cleanup dry-run (`CLEANUP_FORCE_DRY_RUN=1`).
- Legal counsel review of Terms/Privacy.
- Consider App Check + malware scanning for production media pipelines.
