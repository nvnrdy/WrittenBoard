# WrittenBoard — Firebase platform

Firebase-native Next.js app for moderated community submissions and livestream queueing. **Not production-certified until the staging checklist below is green.**

## Stack
- Next.js 15 App Router + TypeScript + Tailwind
- Firebase Auth (Google + email/password), Firestore, Storage
- Firebase Admin SDK on the server only
- Broadcast worker (`workers/broadcast-worker.ts`) with `dry-run`, `record`, `rtmp` and `obs` modes

## Local setup
1. Create a **separate staging** Firebase project. Enable Auth, Firestore, Storage.
2. Copy `.env.example` → `.env.local` and fill web + admin values.
3. Prefer `gcloud auth application-default login` for Admin credentials.
4. Deploy rules/indexes: `firebase deploy --only firestore:rules,firestore:indexes,storage --project <staging>`
5. `npm install`
6. `npm run type-check && npm run lint && npm test && npm run build`
7. `npm run dev`
8. Create a user, then run the one-time bootstrap only as the owner: `WRITTENBOARD_CONFIRM_PRODUCTION=bootstrap FIREBASE_BOOTSTRAP_ADMIN_UID=<uid> npm run admin:bootstrap`. The command refuses to start unless that confirm flag is set, and it refuses emulator hosts. Do not run it against production from a task workspace.

## Security model
- Clients cannot write Firestore business data. Reads are limited to the owner (profile and that user's submissions) or a moderator/admin custom claim (review collections). `system`, `nicknames`, and `rate_limits` are server-only.
- Storage rules deny every client read and write. Admin-signed URLs bypass those rules, so the signer pins `Content-Type` and an exact `x-goog-content-length-range`. Finalization checks the owner path, byte length, and file signature before copying the object to `submissions/{id}/original`.
- Moderator previews sign only that canonical object, and the URL forces an image or video response type.
- Apply `storage.cors.staging.json` to the staging bucket before browser uploads. Keep `storage.cors.json` for production origins. `firebase deploy` of Storage rules does not set CORS. See [docs/cleanup-and-trust.md](docs/cleanup-and-trust.md).
- API routes verify Firebase ID tokens or the HttpOnly `__session` cookie. Cookie-authenticated calls must send an allowlisted `Origin`. Staff actions require custom claims.
- App Check is optional until `APP_CHECK_MODE=enforce`. The default is `off`. Public launch should turn enforcement on after the reCAPTCHA site key is set.
- Sign-out clears the cookie and revokes refresh tokens.
- Daily submission caps (3), upload-prepare caps (10), and report caps use Firestore transactions. A verified `admin === true` custom claim is exempt from the submission and upload-preparation caps. `profiles.role` does not grant that exemption. Report caps are unchanged.

## Revoking content (takedown)

Staff (admin or moderator claim) can permanently revoke approved or previously aired submissions from the Ops console (`/admin`): the **Approved & aired** list, the **Broadcast queue** list, or **Revoke by submission ID** for older items. Revoke asks for confirmation and an optional reason, then calls `POST /api/moderation/review` with `action: "revoke"`.

- Revocable submission statuses: `approved` (queued, playing, failed, or aired in `obs`/`record` mode), `broadcast`, `broadcast_dry_run` and `skipped`. Pending items use Reject.
- A `queued` or `playing` queue entry is cancelled (`result: revoked`), so the item goes off air immediately and is never claimed again. Played/skipped/failed queue history is kept.
- Media is deleted right away (best effort; the cleanup job removes leftovers). An audit log entry records the previous status.
- Repeating a revoke is safe: it returns `alreadyRevoked: true` and writes no new audit entry.
- The **Broadcast queue** list always shows what is on air (`playing`, listed first as *On air now*) separately from `queued` entries, each with Revoke. The on-air item is loaded by its own query, so it stays revocable however old its submission is and even when it is outside the 50-item Approved & aired list. If a queue query fails, the console shows an error and Revoke by submission ID still works.
- The Approved & aired list needs the `submissions (status ASC, updatedAt DESC)` index from `firestore.indexes.json`. Until it is deployed the list shows an error and Revoke by submission ID still works.

## Reporting

Signed-in viewers report a submission at `/report` (home page, guidelines, footer, and the signed-in nav). The form sends `POST /api/reports` with a submission ID, a reason (`sexual`, `violence`, `hate`, `harassment`, `spam`, `doxxing`, `copyright`, `illegal`, or `other`), and optional details up to 1000 characters.

- Callers authenticate with a Firebase ID token or the HttpOnly `__session` cookie. Cookie-authenticated calls use the same allowlisted Origin check as session create (`assertSameOrigin`). Bearer tokens skip that check because the browser does not attach them to cross-site requests.
- A Firestore transaction enforces 20 reports per rolling 24 hours and one report per reporter and submission (`{uid}_{submissionId}`).
- Repeating a report is safe: it does not create a second report and does not use another daily slot. The confirmation is always `Report received for review`.
- An unknown submission ID gets that same confirmation and still counts toward the daily cap, so the form cannot be used to discover whether an ID exists.
- Staff see open reports in the ops console with reason, details, and submission context (type, public username, status, and text when there is any). Storage paths are not shown. Resolve and Dismiss take optional notes up to 1000 characters.
- The status change and the audit log entry are written in one transaction. Repeating the same decision does not add another audit entry. A closed report cannot be switched to the other outcome.
- Resolving or dismissing a report does not take content off air. Use Revoke for that.
- The open-report list needs the `reports (status ASC, createdAt ASC)` index in `firestore.indexes.json`. If that query fails, the rest of the ops console still loads.
- IDs are checked before they are used as Firestore document paths.

## Broadcast worker
```bash
# Queue logic only (no ffmpeg): claim, skip, pause, revoke, crash recovery
BROADCAST_MODE=dry-run npm run worker:dev

# Render the real stream to a local .flv file to check what viewers will see
BROADCAST_MODE=record npm run worker:dev

# Continuous YouTube Live stream (ffmpeg >= 5.1 on PATH or FFMPEG_PATH)
BROADCAST_MODE=rtmp YOUTUBE_STREAM_KEY=... npm run worker:dev

# Drive a local OBS Studio over WebSocket (ws://127.0.0.1:4455); OBS owns the YouTube stream
BROADCAST_MODE=obs OBS_WEBSOCKET_PASSWORD=... npm run worker:dev
```

The default mode is `dry-run`. The worker reads the process environment only (not `.env.local`). It checks the project and emulator hosts before importing Firebase Admin. Production needs `WRITTENBOARD_CONFIRM_PRODUCTION=worker` (`worker-rtmp` for `rtmp`). A staging project needs `WRITTENBOARD_ENV=staging`. Staging launchers are `npm run staging:worker:record`, `npm run staging:worker:obs`, and `npm run staging:worker:rtmp`. Staging `obs` mode is not authorization to livestream. `demo-writtenboard` is allowed only with all three emulator hosts on loopback, and never with `rtmp`. `record`, `rtmp` and `obs` need ffmpeg with drawtext. See [docs/broadcast-ops.md](docs/broadcast-ops.md) and [docs/staging.md](docs/staging.md).

`obs` mode needs OBS Studio 28+ on the same machine, with the WebSocket server on port 4455 with authentication, and the `WB Holding` / `WB Content` scenes and `WB …` sources already created. Streaming and recording in OBS must be off: the worker refuses to start or claim while either is active, and it never starts a stream or a recording. `YOUTUBE_STREAM_KEY` and `BROADCAST_RTMP_URL` must be unset. Completed items are recorded as `played_obs` only after Holding is restored, never as `broadcast`. The worker stops (exit code 1) if OBS disconnects, if Holding cannot be confirmed, or if streaming or recording turns on. It does not reconnect. Staged media is kept when Holding cannot be restored and is removed on the next start. Shutdown restores Holding when OBS is still connected, then releases the lease.

One worker runs at a time (Firestore lease, others wait as standby). Revoke, Skip and Pause take effect on air immediately, and only `rtmp` mode marks items `broadcast`. That status means every frame was accepted by one local ffmpeg process. It does not by itself show that a viewer received the item. For 24/7 `rtmp` hosting use `workers/Dockerfile`. See [docs/broadcast-ops.md](docs/broadcast-ops.md) for the OBS scene contract, RTMP delivery rules, variables and troubleshooting.

## Media cleanup
- Admin button or `POST /api/cleanup/media` with staff auth or `x-cleanup-secret`
- The route returns 503 before opening Firebase when the project mix is unsafe, when the project is unset, or when production/staging is missing `WRITTENBOARD_RUNTIME=app-hosting`
- `CLEANUP_FORCE_DRY_RUN=1` (set in `apphosting.yaml`) plans deletes and writes nothing. A request with `{"dryRun":true}` or `?dryRun=1` does the same
- Local script: `npm run cleanup:media`. It does not load `.env.local`. Dry-run is the default. Production or staging also needs `WRITTENBOARD_CONFIRM_PRODUCTION=cleanup`, and a live delete needs `CLEANUP_DRY_RUN=0`
- Each run deletes at most 100 canonical rejected/revoked objects older than 30 days and 200 abandoned `pending-uploads/` older than 24h. Submission documents and `audit_logs` stay
- Scheduler example for a later owner: `config/cleanup-scheduler.example.json` and [docs/cleanup-and-trust.md](docs/cleanup-and-trust.md). Do not apply it from a task workspace

## Production safeguards
- `GET /api/health` reports whether the process environment is `production`, `staging`, `emulator`, `unconfigured`, or `unsafe`. It does not open Firebase. `unsafe` is HTTP 503
- `npm run ops:preflight` checks deployment files and the current environment. CI runs it with `--ci`, which fails if credentials or confirm flags are present
- `.firebaserc` defaults to `demo-writtenboard`. Pass `--project` for any real deploy. This workspace does not deploy
- Backup, lease, staged-media, and rollback steps: [docs/broadcast-ops.md](docs/broadcast-ops.md) (Backup and recovery). They are procedures only; no production backup is created here

## Docs
- [Release readiness](docs/release-readiness.md)
- [Broadcast / OBS ops](docs/broadcast-ops.md)
- [DNS & custom domain](docs/dns-and-domain.md)
- [Cleanup, App Check, storage trust](docs/cleanup-and-trust.md)
- [Auth domain branding](docs/auth-domain-branding.md)
- [Staging project](docs/staging.md)
- [Phase 2 staging verification](docs/phase-2-staging-verification.md)

## Release readiness

[docs/release-readiness.md](docs/release-readiness.md) records the eight mission statuses, commit IDs, the local command log, open blockers, the task 014 review verdict, and the round 2 consolidated validation. Provisional recommendation: **NO-GO** for production deploy, public launch, and any livestream. This repository does not assign that review. Claude accepted `2bdaec3197fe804ad5e2d34940d97ce4b5efda5f`..`a419533a0047cc898475b6989961a668aa961305` with no Critical, High, Medium, or safety-critical defects. That acceptance is not a production release. CI remains Node 22; this workspace still has no Node 22 binary. The env-001 matrix in the release record is historical gate evidence from 2026-11-08. Later staging verification is recorded in [docs/phase-2-staging-verification.md](docs/phase-2-staging-verification.md). Production remains **NO-GO**.

`scripts/poll-rollout.ps1` contacts production App Hosting and exits unless `WRITTENBOARD_CONFIRM_PRODUCTION=rollout-poll`. `scripts/schedule-cleanup.example.sh` sends `dryRun=1` and exits unless `WRITTENBOARD_CONFIRM_PRODUCTION=cleanup`. Leave that variable empty here.

## CI
GitHub Actions runs type-check, lint, unit tests, `ops:preflight --ci`, production build, and Playwright smoke e2e on push/PR.

```bash
npm run test:e2e
```

Signed-out `/report` and `/admin` redirect to `/auth` in that smoke run. The full local lifecycle rebuilds the app itself:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\emulator-e2e-lifecycle.ps1
```

That command uses the Auth, Firestore, and Storage emulators on `demo-writtenboard` only. It does not load `.env.local`, deploy, start the broadcast worker, or open OBS or YouTube. By default it rebuilds with a public synthetic web config. `WRITTENBOARD_REUSE_NEXT_BUILD=1` keeps a build that was just produced with that same public config. The browser connects to the Auth emulator at `127.0.0.1:9099`. Allowlisted loopback HTTP sessions work only while that demo gate is on. Upload bytes in that run go to the emulator-loopback receiver, which is not a GCS V4 signed URL and does not verify bucket CORS. The consolidated round 2 lifecycle reused one such build and exited 0 with 160/160 checks, including a browser sign-in, image upload, report, and moderator resolve (Playwright 3 passed, 8.5s). Signed-out smoke against that same build was 4 passed (12.3s). RTMP and OBS failures use in-memory fakes. ffmpeg was not started. The temporary `next start` process is stopped before the command exits. Deep encoder and OBS websocket cases stay in `tests/broadcast-rtmp-delivery.test.ts` and `tests/broadcast-obs.test.ts`.

## Staging checklist
- Project `writtenboard-staging` alias and templates: [docs/staging.md](docs/staging.md), `.env.staging.example`, `apphosting.staging.example.yaml`, `npm run dev:staging`. Use private `.env.staging` — never copy over `.env.local`. Default Firebase project stays `demo-writtenboard`; production `apphosting.yaml` is unchanged.
- [x] `package-lock.json` committed after `npm install`
- [ ] type-check, lint, unit tests, production build pass
- [ ] App Hosting has `NEXT_PUBLIC_FIREBASE_*` at **BUILD** time (`apphosting.yaml`)
- [x] Firestore `(default)` exists; rules/indexes/storage deployed on `writtenboard-staging` (Phase 2; see [docs/phase-2-staging-verification.md](docs/phase-2-staging-verification.md))
- [ ] Storage bucket env matches `*.firebasestorage.app` from SDK config
- [x] Staging CORS policy matched `storage.cors.staging.json` (`http://localhost:3000` and `http://127.0.0.1:3000` only). Future staging apply uses that file, not `storage.cors.json`
- [x] Signed upload + moderator preview verified with real Storage (Phase 2). Exact image upload object verification was not completed
- [ ] `APP_CHECK_MODE=enforce` after the App Check site key is live
- [ ] Revoke from `/admin` verified in staging for a queued, a playing and an already-aired item (off air, never re-queued, media purged)
- [ ] Report form at `/report` and moderator resolve/dismiss verified on staging
- [ ] Local `scripts/emulator-e2e-lifecycle.ps1` passed against demo emulators (no production project)
- [ ] Dry-run worker drains an approved text item
- [ ] Record-mode `.flv` shows text, image and video items correctly
- [ ] `obs` mode or RTMP path followed per `docs/broadcast-ops.md`. Earlier worker playback and private RTMP checks are distinct from Phase 2.6B. Approval-to-broadcast delivery was not retested in Phase 2.6B. Staging `obs` mode is not authorization to livestream
- [ ] `GET /api/health` is `ok` on the staging host and `npm run ops:preflight` passes
- [ ] Cleanup dry-run (`CLEANUP_FORCE_DRY_RUN=1`) checked before any live schedule (`docs/cleanup-and-trust.md`)
- [ ] Backup and recovery steps read (`docs/broadcast-ops.md`); production backup not taken from a task workspace
- [ ] Custom domain DNS no longer points to `127.0.0.1` locally; Auth authorized domains updated
- [ ] Budget alerts, App Check, an owner-operated backup, and legal counsel review before public launch
- [ ] `docs/release-readiness.md` matches the release commit, and the independent Claude review reports no open critical or high findings
- [ ] GitHub Actions on Node 22 is green for that commit
