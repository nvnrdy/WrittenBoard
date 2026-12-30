# WrittenBoard release readiness

Release assessment for the integrated product tree at `29155392224c04c943f88a0e7831196b36c3823b` (Mission 008 implementation `c906145208ee48d63141ea1badaf1ebdad634fb1`). Documentation reconciliation is `1c4ce6758027da4eeaf1d50849326171a58fda38`, merged at `11582ced79a32b9dfde313c14f284bb90b75c37f`. Task 015 validated merged HEAD `fdd13fb2f3ac8a210151a38e915b59f9e9aa75de` (task 013 implementation `1e05d902c742654fe22a4d945615ef6670a29a8a`). This file is preparation only. It does not deploy, push, schedule a job, start OBS, or start a stream.

## Provisional recommendation

**NO-GO** for production deploy, public launch, and any livestream.

This is a provisional engineering assessment. This repository does not assign that review. The coordinator assigned the read-only pass over security, correctness, OBS/RTMP reliability, Firebase configuration, test coverage, regression risk, and these documents. Confirmed critical or high findings go back to Cursor. Task 009 reviewed `853518d3868513b964e6affeade0cf8e701db3cb`..`29155392224c04c943f88a0e7831196b36c3823b` and reported no confirmed critical or high code defect. Task 011 rechecked HEAD `11582ced79a32b9dfde313c14f284bb90b75c37f` and accepted that review: no open critical or high finding and no safety-critical defect. That acceptance is not a production release. Task 013 fixes the three confirmed medium findings from task 009: canonical copy is pinned to the validated Storage generation, a revocation watch error aborts playback, and a signing failure releases the upload prepare quota. Task 012 changed `tests/release-readiness.test.ts` after the task 011 recheck, and task 013 changed product code, so that tree needed another independent recheck. Task 014 performed that read-only recheck of HEAD `fdd13fb2f3ac8a210151a38e915b59f9e9aa75de` and accepted the code. Task 015 reran the local gates on that HEAD. This documentation update does not change product code or test assertions. A later product or test edit needs another independent recheck. Claude accepted `2bdaec3197fe804ad5e2d34940d97ce4b5efda5f`..`a419533a0047cc898475b6989961a668aa961305` with no Critical, High, Medium, or safety-critical defects. That acceptance supersedes earlier statements in this file that the round 2 diff lacked review. It is not a production release.

No safety-critical code defect was bypassed. The NO-GO stands because the release gates in [Release blockers](#release-blockers) are still open.

## Missions

Worker `report.json` files from Missions 005–007 are not stored in this worktree. Integration is the merge commits below. Mission 008 re-checked those results in the tree and re-ran validation on the final files.

| Mission | Status | Implementation | Merge |
| --- | --- | --- | --- |
| 001 Admin revocation | Integrated. Permanent approved, queued, and playing revocation, playback cancel, audit retention, media purge retries, authorization, and stale-claim fencing. Not reimplemented in this round. | `1070beed36bb39c7ae1ed50980cc1e9034be8b9c`, `bd1b8886611995ea794082de050651fa8b469190` | `b42e0a7dc0623ed2547e083a6bd450a38c73cfba`, `b45d8bf69efe9e223ddbd664b68d325523e25406` |
| 002 Public reporting | Integrated. Signed-in report UI, ID validation, transactional daily cap and deduplication, uniform confirmation, moderator resolve/dismiss, atomic audit. | `d7a48581936d5947ed3ec54cb64d718083552e59` | `bfc2b7cd756c51df21aa7d02f3107b3243b362dd` |
| 003 RTMP reliability | Integrated. `broadcast` requires every frame accepted by one healthy local ffmpeg generation. Outage, backpressure, and reconnect cannot succeed the item. | `659edddb966639528707abe9539a6e09e444aee4` | `3460de4d787cec3264991a046ad3b3b5f04d0126` |
| 004 OBS reliability | Integrated. Stage 2D retained. Startup and claims refuse active streaming or recording. `played_obs` requires Holding restoration. Shutdown restores Holding and releases the lease. | `54cc23c7a2f5c34f5b27ddc5c85736cefce844d1` | `8f7c80cd4f50675d4d35525d638e4f69d8488e03` |
| 005 Firebase security | Integrated. Client Firestore writes stay denied. Storage client access stays denied. Signed uploads pin content type and exact length. Finalization checks path, size, and signature. `storage.cors.json` added. App Check policy is `off` / `monitor` / `enforce`. Emulator rules harness added. | `4cb464d594839f6fcf729912c4a1bf6ff14d5721` | `b8954977fe1a206515d69b88ab79b8cac7bad741` |
| 006 Production safeguards | Integrated. `GET /api/health`, `npm run ops:preflight`, cleanup and worker confirm gates, paused dry-run scheduler example, `.firebaserc` default `demo-writtenboard`. No production call. | `02fe8b22c0f6bcab8146fe59f6c1c178b35b33ef` | `b18f5882a58a3b5670379e32bd4b8a75d4a5006b` |
| 007 End-to-end validation | Integrated. `scripts/emulator-e2e-lifecycle.ps1` covers visitor → submission → moderation → dry-run playback → report → revoke, plus in-memory RTMP and OBS failures, the lifecycle script, and the rules script. | `e14b14bd2ee6a8c90f1a7391ebd66919afa63af0` | `92274106ce6c0ba12683190fb78b24ee3fbf80c6` |
| 008 Release preparation | Integrated. Documentation, empty-secret example env, owner-script guards, and this assessment. | `c906145208ee48d63141ea1badaf1ebdad634fb1` | `29155392224c04c943f88a0e7831196b36c3823b` |

Task 012 validation is `0d383978dc447a83ffc57c559f486c6495041cdd`, merge `6132c5073bdfc334b965cd60f6b1db4309e2a50b`. Task 013 medium-fix implementation is `1e05d902c742654fe22a4d945615ef6670a29a8a`, merge `fdd13fb2f3ac8a210151a38e915b59f9e9aa75de`. Those two commits sit on top of the eight mission merges. They are not a new mission.

Task 010 reconciled this record after task 009. Implementation `1c4ce6758027da4eeaf1d50849326171a58fda38`, merge `11582ced79a32b9dfde313c14f284bb90b75c37f`. That commit changes only this file and `tests/release-readiness.test.ts`. Product code at `29155392224c04c943f88a0e7831196b36c3823b` is unchanged by it. Task 012 validation ran at that merge.

## Environment

- App: Next.js 15, TypeScript, Tailwind. Firebase Admin stays on the server.
- Copy `.env.example` to `.env.local` for local app development. Every secret in the example stays empty. This mission did not read `.env.local` (it is not in the task folder).
- The worker (`npm run worker:dev`) reads the process environment only. It does not load `.env.local`.
- CI installs Node 22 (`.github/workflows/ci.yml`). Mission 008 validation ran Node v24.22.1 and npm 11.19.0. Task 012 and task 015 invoked `npm.cmd`, which uses `C:\Program Files\nodejs\node.exe` Node v24.21.0 and npm 11.19.0. PATH also has Node v24.22.1, and that binary did not run these `npm.cmd` commands. `where.exe node` resolves only those two binaries. Node 22 is not installed, so the CI Node 22 gate stays unverified.
- `.firebaserc` default project is `demo-writtenboard`. The `production` alias is `writtenboard`. Any real deploy must pass `--project` explicitly. This mission does not deploy.
- `apphosting.yaml` sets `WRITTENBOARD_RUNTIME=app-hosting` and `CLEANUP_FORCE_DRY_RUN=1`. It must not contain a service-account key or `WRITTENBOARD_CONFIRM_PRODUCTION`.
- Confirm values, left empty in git: `cleanup`, `bootstrap`, `worker`, `worker-rtmp`, `rollout-poll`. See `.env.example`.

## Safe local validation

Run these from the repo root. On Windows, use `npm.cmd` when PowerShell's execution policy blocks `npm`.

```powershell
npm run type-check
npm run lint
npm test
npm run ops:preflight -- --ci
npm run build
powershell -ExecutionPolicy Bypass -File .\scripts\emulator-e2e-lifecycle.ps1
```

By default `scripts/emulator-e2e-lifecycle.ps1` deletes `.next` and runs `npm run build` itself, so an earlier `npm run build` is replaced. `WRITTENBOARD_REUSE_NEXT_BUILD=1` keeps an existing build only when `.next/BUILD_ID` exists and the built JavaScript contains the public markers `demo-api-key` and `1:000000000000:web:demo`. The check refuses private-key material. The flag is a process switch, not an `.env.local` value. The script forces `demo-writtenboard`, loopback Auth (`127.0.0.1:9099`), Firestore (`127.0.0.1:8080`), and Storage (`127.0.0.1:9199`), and `BROADCAST_MODE=dry-run`. It unsets credentials, stream keys, and OBS settings. It starts emulators with `firebase emulators:exec` and stops them when the command exits. `firebase emulators:exec` injects `FIREBASE_CONFIG`. The harness removes that variable from the `next start` process so the demo loopback gate can open. Allowlisted `http://127.0.0.1` and `http://localhost` session cookies are accepted only while that gate is open. Every other plain HTTP origin stays rejected. Bearer tokens still skip the origin check. That `next start` process is stopped before exit.

These commands do not load `.env.local`, deploy, push, start the broadcast worker, spawn ffmpeg, or open OBS or YouTube.

`npm run test:e2e` is the CI smoke path (`e2e/smoke.spec.ts`). It builds, then Playwright starts `next start` and stops it. It does not use the Firebase emulators. Signed-out `/report` and `/admin` redirect to `/auth`.

## Firebase prerequisites

Deploy rules, indexes, and Storage rules only as a later owner, and only with an explicit staging project:

```bash
firebase deploy --only firestore:rules,firestore:indexes,storage --project <staging>
```

Committed prerequisites:

- `firestore.rules`: client writes are denied. Profile and own-submission reads are owner-or-moderator. Reports, queue, and audit reads are moderator-only. `nicknames`, `rate_limits`, and `system` are server-only. The default match denies read and write.
- `storage.rules`: every client read and write is denied, including `pending-uploads/` and `submissions/`.
- `firestore.indexes.json` composites the app queries: submissions by `userId`+`createdAt`, `status`+`createdAt`, and `status`+`updatedAt` (both orders); `broadcast_queue` by `status`+`createdAt`; `reports` by `status`+`createdAt` and `reporterUid`+`submissionId`.
- `storage.cors.json` allows GET, HEAD, PUT, and OPTIONS from the production origins and loopback, including `Content-Type` and `x-goog-content-length-range`. `storage.cors.staging.json` is the staging file and allows loopback origins only. `firebase deploy` of Storage rules does not apply CORS. A later owner applies the staging file to the staging bucket:

```bash
gsutil cors set storage.cors.staging.json gs://writtenboard-staging.firebasestorage.app
```

Keep production CORS in `storage.cors.json`. Do not apply that production file to the staging bucket.

Keep `NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET` and `FIREBASE_STORAGE_BUCKET` identical, and prefer the `*.firebasestorage.app` name from the SDK config.

## Configuration checks

- `npm run ops:preflight` reads deployment files and the process environment. It does not load `.env.local` or contact Firebase. `--ci` fails when credentials, a stream key, an OBS password, a cleanup secret, or `WRITTENBOARD_CONFIRM_PRODUCTION` is set.
- `GET /api/health` reports `production`, `staging`, `emulator`, `unconfigured`, or `unsafe`. `unsafe` and `unconfigured` are HTTP 503. The route does not open Firebase.
- The worker's own `GET /` (when `PORT` is set) is a separate liveness payload: `ok`, `alert`, `phase`, `leaseHeld`, `encoderUp`, `obsConnected`, `holdingRestored`. HTTP 503 is reserved for `stopping`. `alert: encoder-down` stays HTTP 200 so a platform check does not kill RTMP reconnect.
- Worker startup calls `assertWorkerMayStart` before importing Firebase Admin. Production `rtmp` requires `WRITTENBOARD_CONFIRM_PRODUCTION=worker-rtmp`. The demo project with all three loopback emulator hosts may run `dry-run`, `record`, or `obs`, and refuses `rtmp`.

## Backup and recovery

Nothing in this mission created a backup or contacted production. Operator decisions are `lib/ops/recovery.ts` and [docs/broadcast-ops.md](broadcast-ops.md) (Backup and recovery):

- Submission status is the source of truth. Cleanup may delete only canonical `submissions/{id}/original` for rejected or revoked rows older than 30 days, and `pending-uploads/{uid}/{uuid}.{ext}` older than 24 hours. It deletes the object first, then clears `storagePath`. It does not delete the submission document or `audit_logs`.
- Do not restore a revoked submission to `approved` from a backup, and do not delete `audit_logs` to tidy a rollback.
- Stop every worker, wait for `BROADCAST_LEASE_TTL_MS`, then start one dry-run worker. Do not delete `system/broadcast_worker` to force a second encoder on air.
- Keep `workers/.work` files named `record-*`, and keep staged OBS files when Holding was not restored. The next worker start removes `item-`, `txt-`, and `obs-` scratch files only.

## Cleanup scheduling

The committed example `config/cleanup-scheduler.example.json` is paused, targets `<staging-project>`, and calls `?dryRun=1`. Do not apply it from a task workspace. The owner sequence is in [docs/cleanup-and-trust.md](cleanup-and-trust.md): dry-run until `wouldDelete` is understood, then a separate live configuration. Hosted cleanup stays a dry-run while `CLEANUP_FORCE_DRY_RUN=1`.

`scripts/schedule-cleanup.example.sh` exits unless `WRITTENBOARD_CONFIRM_PRODUCTION=cleanup`, and it posts `{"dryRun":true}`.

## Monitoring

- App process: poll `GET /api/health`. Treat `classification: unsafe` or HTTP 503 as not ready. The body lists configuration problems and does not include secret values.
- Worker process: poll the worker health port. `encoder-down` means RTMP is reconnecting and not claiming. `obs-disconnected` means OBS mode lost its socket. `stopping` is HTTP 503.
- One Firestore lease (`system/broadcast_worker`) is the concurrency control. A second worker waits in standby.
- This mission did not create monitors, alerts, or uptime checks in any cloud project.

## Staged rollout

Owner sequence for later. This mission executed none of it.

1. Use a Firebase project that is not production `writtenboard`. Set `WRITTENBOARD_ENV=staging` for worker and cleanup commands against that project.
2. Deploy rules, indexes, and Storage rules with an explicit `--project`. Apply `storage.cors.staging.json` to that staging bucket.
3. Deploy the app with the committed `CLEANUP_FORCE_DRY_RUN=1`. Confirm `GET /api/health` is `ok` and the classification is `staging`.
4. Run `npm run ops:preflight` on the operator machine and confirm CI `ops:preflight --ci` is green on Node 22.
5. Dry-run the worker against staging until claim, skip, pause, and revoke match [docs/broadcast-ops.md](broadcast-ops.md). Then record mode, and watch the `.flv`.
6. Exercise `/report`, moderator resolve/dismiss, and revoke of a queued item, a playing item, and an already aired item on staging.
7. Create an unlisted YouTube event. Run `rtmp` only with `WRITTENBOARD_CONFIRM_PRODUCTION=worker-rtmp`, and confirm the Studio preview. `broadcast` still means local ffmpeg acceptance, so the preview is the viewer check.
8. For OBS, keep streaming and recording off until a person starts them in OBS. The worker must not be the thing that starts the output.
9. Repeat the cleanup dry-run on staging before any live schedule. Production cleanup still requires `WRITTENBOARD_RUNTIME=app-hosting`.
10. `scripts/poll-rollout.ps1` can poll an existing production App Hosting rollout. It exits unless `WRITTENBOARD_CONFIRM_PRODUCTION=rollout-poll`. It is not a local validation command.

## Rollback

Roll the app and the worker back separately. Leave the deny-all client rules and the indexes in place.

- Do not deploy rules that allow client writes.
- Do not roll the worker back to a revision that can mark `broadcast` without local delivery, or that can write `played_obs` without Holding restoration.
- After either rollback, dry-run one approved text item and confirm a revoked item is not requeued.
- Preserve revoked rows, `audit_logs`, and queue rows already marked `revoked`.

## Evidence limits

- **Local ffmpeg delivery.** `status: broadcast` means one healthy ffmpeg process accepted every frame on stdin. It does not mean YouTube acknowledged the session or that a viewer watched it. The lifecycle harness and the RTMP unit tests use an in-memory sink. They do not spawn ffmpeg. ffmpeg 9.0.2 is on this machine's PATH and was not started. Task 015 did not start it.
- **OBS.** Tests use a fake WebSocket presenter. No OBS Studio session was opened. Task 015 did not open one. The worker is limited to `ws://127.0.0.1:4455` and refuses to start or claim while OBS streaming or recording is active.
- **RTMP.** No remote ingest and no YouTube Studio preview were exercised. Task 015 did not open a remote ingest.
- **Node.** Mission 008 commands below ran on Node v24.22.1. Task 012 and task 015 `npm.cmd` commands ran on Node v24.21.0. CI's Node 22 job was not run here. Node 22 is not installed. The Node 22 gate is unverified. Playwright browsers and the Node 22 image can still fail independently.
- **Browser.** The lifecycle UI suite opens the report form and the ops console with emulator session cookies. It does not complete browser Confirm, because the production bundle cannot mint a client ID token. The lifecycle browser path does not submit the report form. API mutations in that harness use bearer tokens. Mission 008 local `npx playwright test e2e/smoke.spec.ts` covered the signed-out smoke cases: 4 passed (14.8s). Task 012 ran that smoke path again and got 4 passed (12.9s). Task 015 lifecycle browser checks were 2 passed (6.6s) and still do not submit the report form. Task 015 smoke was 4 passed (12.8s). `npm run test:e2e` on Node 22 was not run. A signed browser PUT and a completed browser report remain unverified.
- **Signed upload URL.** In the Mission 008 emulator run, again in the Task 012 run, and again in the Task 015 run, `POST /api/uploads/prepare` for a valid JPEG returned HTTP 500 `Could not prepare upload`. Signing had no Admin credentials. The body was not a Google or YouTube URL, and the harness counted that as fail-closed. That HTTP 500 is a gap. It does not prove a signed upload. Image finalization was checked by writing the object with the Admin SDK. A browser PUT to a signed URL was not executed.
- **Emulators.** Auth, Firestore, and Storage emulators on `demo-writtenboard` are the Firebase evidence. They are not a staging project. Rules deployment and CORS on a real bucket were not run.
- **Other open product gates.** `APP_CHECK_MODE` remains `off`. Legal pages are drafts. Budget alerts and an owner-operated backup were not created.

## Mission 008 validation (prior evidence)

Local runtime: Node v24.22.1, npm 11.19.0. OpenJDK 21.0.13 is installed for the Firestore emulator. ffmpeg 9.0.2 is on PATH and was not started. No `.env.local` was present.

Command results for that earlier run, not the Task 012 run:

- `npm run type-check` — exit 0. `tsc --noEmit`.
- `npm run lint` — exit 0. No ESLint warnings or errors. `next lint` printed its Next.js 16 deprecation notice.
- `npm test` — exit 0. Vitest v2.1.9: 29 files, 301 tests, duration 22.16s, on the run that first included `tests/release-readiness.test.ts`. Confirmation after this log was inserted: exit 0, 29 files, 301 tests.
- `npm run ops:preflight -- --ci` — exit 0. JSON `ok` true, `classification` `unconfigured`, `credentialsConfigured` false, `deployment.ok` true, `ci.ok` true.
- `npm run build` — exit 0. Next.js 15.5.28 compiled successfully in 20.6s and generated 19 static pages.
- `powershell -ExecutionPolicy Bypass -File .\scripts\emulator-e2e-lifecycle.ps1` — exit 0 in about 82s. `e2e lifecycle checks: 141/141 passed`. That included `emulator lifecycle: 33/33 passed`, security-rules `failed` 0 with 10 named client checks, and Playwright `e2e/lifecycle-ui.spec.ts` 2 passed (4.7s). Emulators shut down with the script. `POST /api/uploads/prepare` for a valid JPEG returned HTTP 500 `Could not prepare upload`.
- `npx playwright test e2e/smoke.spec.ts --reporter=line` — exit 0. 4 passed (14.8s). Playwright started `next start` for that command and the process exited. This is not the CI `npm run test:e2e` script, which also rebuilds.

## Task 012 final validation

HEAD `11582ced79a32b9dfde313c14f284bb90b75c37f`. Runtime for `npm.cmd`: Node v24.21.0 at `C:\Program Files\nodejs\node.exe`, npm 11.19.0. OpenJDK 21.0.13. ffmpeg 9.0.2 is on PATH and was not started. No OBS Studio session was opened. No remote ingest. No `.env.local` was present or loaded. Node 22 was not available. During the build and the smoke command, `GOOGLE_APPLICATION_CREDENTIALS` pointed at a path that does not exist, so those processes could not read the machine ADC file. The lifecycle script unsets credential variables itself.

Synthetic build configuration, process-only and not written to disk: `NEXT_PUBLIC_FIREBASE_API_KEY=test-api-key`, empty auth domain, app id, and App Check site key, project `demo-writtenboard`, bucket `demo-writtenboard.appspot.com`, `APP_CHECK_MODE=off`. No private key, client email, stream key, OBS password, or production confirm flag. The empty auth domain and app id keep `firebaseClient()` incomplete, which is what the lifecycle browser check asserts. The CI workflow's full placeholder set also names project `writtenboard` and a web app id. That full set was not used for the served bundle. The Node 22 CI job was not run.

- `npm.cmd run type-check` — exit 0.
- `npm.cmd run lint` — exit 0. No ESLint warnings or errors. `next lint` printed its Next.js 16 deprecation notice.
- `npm.cmd test` — exit 0. Vitest v2.1.9: 29 files, 301 tests, duration 31.31s, before the Task 012 assertion edit. After that edit, `npm.cmd test -- tests/release-readiness.test.ts` exited 0: 1 file, 4 tests, duration 1.36s.
- `npm.cmd run ops:preflight -- --ci` — exit 0. JSON `ok` true, `classification` `unconfigured`, `credentialsConfigured` false, `deployment.ok` true, `ci.ok` true.
- `npm.cmd run build` — exit 0. Next.js 15.5.28 compiled successfully in 24.6s and generated 19 static pages.
- `powershell -ExecutionPolicy Bypass -File .\scripts\emulator-e2e-lifecycle.ps1` — exit 0 in about 89s. `e2e lifecycle checks: 141/141 passed`. Included `emulator lifecycle: 33/33 passed`, security-rules `failed` 0 with 10 named client checks, and Playwright `e2e/lifecycle-ui.spec.ts` 2 passed (4.3s). Emulators shut down with the script. `POST /api/uploads/prepare` for a valid JPEG returned HTTP 500 `Could not prepare upload`. The lifecycle browser path does not submit the report form.
- `npx.cmd playwright test e2e/smoke.spec.ts --reporter=line` — exit 0. 4 passed (12.9s). Playwright started `next start` on `127.0.0.1:3110` and that port was closed afterward. This is not `npm run test:e2e` on Node 22.

`scripts/emulator-lifecycle-test.ps1` and `scripts/emulator-security-rules.ps1` ran inside the lifecycle harness, on `demo-writtenboard` and loopback ports. These were not started: `scripts/emulator-run-broadcast.ps1`, `scripts/emulator-run-obs.ps1`, `scripts/poll-rollout.ps1`, `scripts/schedule-cleanup.example.sh`, and `scripts/bootstrap-admin.ts`. They start a worker, OBS, a recording, or a cloud call.

Not verified in either run: a browser PUT to a signed URL, a completed browser report submission, real OBS, real RTMP, and Node 22 CI.

## Task 013 medium findings

Base `6132c5073bdfc334b965cd60f6b1db4309e2a50b`. The three confirmed medium findings from task 009 are fixed in this tree. Implementation `1e05d902c742654fe22a4d945615ef6670a29a8a`, merge `fdd13fb2f3ac8a210151a38e915b59f9e9aa75de`.

- Canonical copy is pinned to the validated Storage generation. Metadata and bytes are read from that generation, the rewrite sends `sourceGeneration`, and the destination precondition is `ifGenerationMatch: 0`. A retry is accepted only when the destination already matches those bytes.
- A revocation watch error aborts playback as `interrupted`. The item does not complete. OBS restores Holding. The queue is requeued when this worker still owns the claim. Callbacks after the watch closes are ignored. A partial download is removed if the read is cancelled.
- A signing failure releases the upload prepare quota. The reservation stays inside the rate-limit transaction, so concurrent requests still cannot pass the cap together. The daily submission count is not reduced by a failed signature.

`npm.cmd` for this run is `C:\Program Files\nodejs\npm.cmd`, using `C:\Program Files\nodejs\node.exe` Node v24.21.0 and npm 11.19.0. PATH also has the cursor-agent Node v24.22.1, and that binary did not run these `npm.cmd` commands. No `.env.local` was read. No emulator, build, preflight, Playwright, OBS, worker, or stream was started. Node 22 was not run.

- `npm.cmd run type-check` — exit 0. `tsc --noEmit`.
- `npm.cmd run lint` — exit 0. No ESLint warnings or errors. `next lint` printed its Next.js 16 deprecation notice.
- `npm.cmd test` — exit 0. Vitest v2.1.9: 31 files, 321 tests, duration 32.23s. That count includes the rewrite-response destination generation pin. After this count was written, `npm.cmd test -- tests/release-readiness.test.ts` exited 0: 4 tests.

The lifecycle harness can still count HTTP 500 `Could not prepare upload` as fail-closed. That does not prove a signed upload. A browser report submission remains unverified. Production recommendation stays **NO-GO**.

## Task 014 review verdict

Read-only review of HEAD `fdd13fb2f3ac8a210151a38e915b59f9e9aa75de` (implementation `1e05d902c742654fe22a4d945615ef6670a29a8a` on base `6132c5073bdfc334b965cd60f6b1db4309e2a50b`), including the task 012 edit `0d383978dc447a83ffc57c559f486c6495041cdd`. Code review accepted. M1, M2, and M3 are confirmed resolved. No Critical, High, or safety-critical finding. That review edited no product files. Its local run was Node v24.21.0: type-check exit 0, lint exit 0, and Vitest 31 files, 321 tests, exit 0. It did not rerun build, preflight, emulators, or Playwright.

Low notes from that review stay open. They are not release blockers, and task 015 does not change the code for them:

- A repeating watch error requeues as `interrupted` without reducing attempts (`workers/broadcast/player.ts` with `workers/broadcast/transitions.ts`). It does not write `played` or `broadcast`.
- The post-playback yield is best-effort. Claim fencing and the still-approved gate remain the revocation guarantees.
- A replacement object on the same pending path is removed only for the validated generation. A later object stays in `pending-uploads/` until the 24-hour cleanup and is not canonicalized.
- Generation pinning was checked against `@google-cloud/storage` 7.22.0 and unit fakes, not against the Storage emulator or real GCS.

## Task 015 final validation

Tested HEAD `fdd13fb2f3ac8a210151a38e915b59f9e9aa75de` before this documentation edit. Runtime for `npm.cmd`: Node v24.21.0 at `C:\Program Files\nodejs\node.exe`, npm 11.19.0. PATH also has cursor-agent Node v24.22.1, and that binary did not run these `npm.cmd` commands. `where.exe node` finds only those two binaries. Node 22 is not installed, so that gate is unverified. OpenJDK 21.0.13. ffmpeg 9.0.2 is on PATH and was not started. No OBS Studio session was opened. No remote ingest. No `.env.local` was present or loaded. Credential, stream-key, OBS, and production-confirm variables were unset. Firebase CLI 15.35.0 ran only as `emulators:exec` for project `demo-writtenboard`. Loopback ports 8080, 9099, 9199, 4000, 4400, 3117, 3110, and 9150 were closed after the commands exited.

Synthetic build configuration, process-only and not written to disk: `NEXT_PUBLIC_FIREBASE_API_KEY=test-api-key`, empty auth domain, app id, and App Check site key, project `demo-writtenboard`, bucket `demo-writtenboard.appspot.com`, `APP_CHECK_MODE=off`. No private key, client email, stream key, OBS password, or production confirm flag. The empty auth domain and app id keep `firebaseClient()` incomplete, which is what the lifecycle browser check asserts. The CI workflow's full placeholder set was not used for the served bundle. The Node 22 CI job was not run.

- `npm.cmd run type-check` — exit 0. `tsc --noEmit`.
- `npm.cmd run lint` — exit 0. No ESLint warnings or errors. `next lint` printed its Next.js 16 deprecation notice.
- `npm.cmd test` — exit 0. Vitest v2.1.9: 31 files, 321 tests, duration 41.96s, before this documentation edit.
- `npm.cmd run ops:preflight -- --ci` — exit 0. JSON `ok` true, `classification` `unconfigured`, `credentialsConfigured` false, `deployment.ok` true, `ci.ok` true.
- `npm.cmd run build` — exit 0. Next.js 15.5.28 compiled successfully in 27.1s and generated 19 static pages.
- `powershell -ExecutionPolicy Bypass -File .\scripts\emulator-e2e-lifecycle.ps1` — exit 0 in about 95s. `e2e lifecycle checks: 141/141 passed`. Included `emulator lifecycle: 33/33 passed`, security-rules `failed` 0 with 10 named client checks, and Playwright `e2e/lifecycle-ui.spec.ts` 2 passed (6.6s). Emulators shut down with the script. `POST /api/uploads/prepare` for a valid JPEG returned HTTP 500 `Could not prepare upload`. The lifecycle browser path does not submit the report form.
- `npx.cmd playwright test e2e/smoke.spec.ts --reporter=line` — exit 0. 4 passed (12.8s). Playwright started `next start` on `127.0.0.1:3110` and that port was closed afterward. This is not `npm run test:e2e` on Node 22.

`scripts/emulator-lifecycle-test.ts` and `scripts/emulator-security-rules.ts` ran inside the lifecycle harness, on `demo-writtenboard` and loopback ports. These were not started: `scripts/emulator-run-broadcast.ps1`, `scripts/emulator-run-obs.ps1`, `scripts/poll-rollout.ps1`, `scripts/schedule-cleanup.example.sh`, and `scripts/bootstrap-admin.ts`. They start a worker, OBS, a recording, or a cloud call.

Not verified in this run: Node 22 CI, a browser PUT to a signed URL, a completed browser report submission, a generation-pinned rewrite against the Storage emulator or real GCS, real OBS, real RTMP, staging rules, indexes, Storage rules, and CORS, App Check `enforce`, an owner backup, monitoring, budgets, cleanup scheduling, and legal review. The signed-upload HTTP 500 and the absent browser report completion stay explicit gaps.

Production recommendation stays **NO-GO** for production deploy, public launch, and any livestream. The full unit suite is run again after this documentation edit. That second result is recorded in the task report, not by editing this sentence again.

## Round 2 local browser path

Integration base for this work is `2bdaec3197fe804ad5e2d34940d97ce4b5efda5f`. The 12 reconciled Stage 2D files were left as they are. Production V4 signing is unchanged. When the demo loopback gate is closed, `POST /api/uploads/prepare` still calls `getSignedUrl`. Without a private key that call still fails with HTTP 500 `Could not prepare upload`, and the quota reservation is released.

The gate opens only for project `demo-writtenboard`, loopback hosts `127.0.0.1:8080`, `127.0.0.1:9099`, and `127.0.0.1:9199`, the demo bucket, and no service-account material, ADC path, `FIREBASE_CONFIG`, production confirm flag, `WRITTENBOARD_ENV=production`, or `WRITTENBOARD_RUNTIME=app-hosting`. An allowlisted `http://127.0.0.1` or `http://localhost` origin can set a session cookie that is not `Secure` only while the gate is open. The emulator receiver is transport `emulator-loopback` at `PUT /api/uploads/emulator-put`. It checks the grant, owner, content type, exact byte length, and `ifGenerationMatch: 0`. It is not a GCS signed URL and it does not apply `storage.cors.json`. The browser attaches its bearer token only to that same-origin path and refuses redirects. Production CSP stays as it was. A demo-loopback build adds `http://127.0.0.1:9099` to `connect-src` and omits `upgrade-insecure-requests`.

Public synthetic build values, process-only and not written to disk: API key `demo-api-key`, auth domain `demo-writtenboard.firebaseapp.com`, app id `1:000000000000:web:demo`, project `demo-writtenboard`, bucket `demo-writtenboard.appspot.com`, auth emulator host `127.0.0.1:9099`, opt-in `demo-loopback`, `APP_CHECK_MODE=off`. No private key and no App Check site key.

Runtime for `npm.cmd`: Node v24.21.0 at `C:\Program Files\nodejs\node.exe`, npm 11.19.0. This shell's `node -v` is v24.22.1. `where.exe node` finds only those two binaries. Node 22 is not installed. ffmpeg 9.0.2 is on PATH and was not started. No OBS Studio session was opened. No remote ingest. No `.env.local` was present or loaded.

- `npm.cmd run type-check` — exit 0. `tsc --noEmit`.
- `npm.cmd run lint` — exit 0. No ESLint warnings or errors. `next lint` printed its Next.js 16 deprecation notice.
- `npm.cmd test` — exit 0. Vitest v2.1.9: 34 files, 339 tests, duration 38.32s.
- `npm.cmd run ops:preflight -- --ci` — exit 0. JSON `ok` true, `classification` `unconfigured`, `credentialsConfigured` false, `deployment.ok` true, `ci.ok` true.
- `powershell -ExecutionPolicy Bypass -File .\scripts\emulator-e2e-lifecycle.ps1` — exit 0. The wrapper's own `npm.cmd run build` exited 0 (Next.js 15.5.28). `e2e lifecycle checks: 160/160 passed`. Included `emulator lifecycle: 33/33 passed`, security-rules `failed` 0 with 10 named client checks, and Playwright `e2e/lifecycle-ui.spec.ts` 3 passed (10.5s). A valid JPEG prepare returned HTTP 200 with transport `emulator-loopback` and a `http://127.0.0.1:3117` receiver. The PUT stored the object. Finalization moved it to the canonical submission object on the Storage emulator. The browser signed in, submitted that image, submitted a report, and a moderator resolved it. Emulators shut down with the script. One earlier build in this same pass failed while downloading a Google font; the rerun is the build counted here.

`npm run test:e2e` on Node 22 was not run. Real GCS V4 signing, bucket CORS, real OBS, and real RTMP were not exercised. Production recommendation stays **NO-GO** for production deploy, public launch, and any livestream. These edits need another independent recheck.

## Round 2 consolidated validation

Tested commit `a87cee3c557c9fc4d5bbf7849b1f75c4ca66b554` (r2-001 implementation `94e7b639828ae1553c1bbf6b35a6f0d1204b559f`, base `2bdaec3197fe804ad5e2d34940d97ce4b5efda5f`). Harness and documentation edits from this pass sit on that commit until the conductor commits them. Claude has not reviewed this tree. No `.env.local` was present or loaded. Credential, stream-key, OBS, and production-confirm variables were unset. Commit `82ea5bd0cbb6558f3bdbdf6edf2c52a83b434d31` and `D:/PROJECTS/writtenboard-backups/pre-merge-20261108T034524Z/` (manifest, verification report, and files) were not modified.

Runtime for `npm.cmd`: Node v24.21.0 at `C:\Program Files\nodejs\node.exe`, npm 11.19.0 at `C:\Program Files\nodejs\npm.cmd`. The shell `node` is v24.22.1 at `C:\Users\Naveen_Chandu\AppData\Local\cursor-agent\versions\2026.11.05-86047df\node.exe` and did not run these `npm.cmd` commands. `where.exe node` finds only those two binaries. Node 22 is not installed, so that gate is unverified. Node v24.21.0 and Node v24.22.1 are not a stand-in for the CI Node 22 job. OpenJDK 21.0.13 at `C:\Program Files\Eclipse Adoptium\jdk-21.0.13.9-hotspot\bin\java.exe`. Firebase CLI 15.35.0 at `C:\Users\Naveen_Chandu\Documents\WrittenBoard-Conductor\data\guard-bin\firebase.cmd`, used only as `emulators:exec` for `demo-writtenboard`. ffmpeg 9.0.2 is on PATH at the WinGet Gyan build and was not started. No OBS Studio session was opened. No remote ingest. The broadcast worker and the OBS/record launcher scripts were not started.

### Stage 2D audit

The 12 reconciled files were compared with `git diff 82ea5bd0cbb6558f3bdbdf6edf2c52a83b434d31`. The stat is 12 files changed, 492 insertions, 46 deletions. No confirmed Stage 2D functional regression. The differences are later safeguards, not a reason to restore the originals wholesale.

| File | What changed relative to `82ea5bd` |
| --- | --- |
| `workers/broadcast/player.ts` | RTMP and record completion require every frame accepted by one encoder generation that is still healthy. A watch error aborts as `interrupted` and ignores late callbacks. A cancelled download removes the partial file. OBS still requires Holding restoration before `played_obs`. |
| `workers/broadcast-worker.ts` | Admin import stays behind `assertWorkerMayStart`. Claims wait while the RTMP encoder is down. |
| `tests/broadcast-obs.test.ts` | Adds Holding, watch-error, shutdown, and no-reconnect cases. |
| `tests/broadcast-worker.test.ts` | `broadcast` is asserted only when RTMP delivery is proven, and an unproven finish does not requeue a revoked row. |
| `scripts/emulator-lifecycle-test.ps1` | Pins Auth to `127.0.0.1:9099` so Admin Auth cannot fall through. |
| `scripts/emulator-seed-broadcast.ps1` | Same Auth pin. |
| `scripts/emulator-run-broadcast.ps1` | Same Auth pin, and clears `WRITTENBOARD_CONFIRM_PRODUCTION`. Still record-only. Not started. |
| `scripts/emulator-run-obs.ps1` | Same Auth pin and confirm clear. Still refuses a non-loopback OBS socket. Not started. |
| `scripts/emulator-run-broadcast-guard.ts` | Requires the worker to validate the environment before the Admin import. |
| `tests/emulator-lifecycle-guard.test.ts` | Covers the Auth pin. |
| `tests/emulator-run-broadcast-guard.test.ts` | Covers the Auth pin and the Admin-import order. |
| `tests/emulator-run-obs-guard.test.ts` | Covers the Auth pin. |

Preserved: startup and claims still refuse active OBS streaming or recording; `played_obs` still requires Holding restoration; dry-run still does not write `broadcast`; emulator scripts still force `demo-writtenboard` and do not open YouTube. Unverified on this run: a real OBS WebSocket session, a real ffmpeg process, and a real RTMP ingest. `tests/broadcast-rtmp-delivery.test.ts` states that its cases use fake processes and never open a socket, spawn ffmpeg, or start the worker. `EncoderSink` only reaches a real process for an RTMP URL or a file, which is streaming or recording. No existing bounded test covers process interruption, retry, and shutdown on a loopback endpoint without streaming or recording, so real RTMP stays unverified. Lifecycle shutdown, retry, and Holding checks in this run are in-memory fakes.

### Commands

One `npm.cmd run build` used the public synthetic demo config (API key `demo-api-key`, auth domain `demo-writtenboard.firebaseapp.com`, app id `1:000000000000:web:demo`, project `demo-writtenboard`, bucket `demo-writtenboard.appspot.com`, auth emulator `127.0.0.1:9099`, opt-in `demo-loopback`, `APP_CHECK_MODE=off`, no private key and no App Check site key). The lifecycle script and the smoke command reused that build. `npm run test:e2e` was not used because it builds again.

- `npm.cmd run type-check` — exit 0. `tsc --noEmit`.
- `npm.cmd run lint` — exit 0. No ESLint warnings or errors. `next lint` printed its Next.js 16 deprecation notice.
- `npm.cmd test` — exit 0. Vitest v2.1.9: 35 files, 344 tests, duration 27.92s. No skipped tests were reported.
- `npm.cmd run ops:preflight -- --ci` — exit 0. JSON `ok` true, `classification` `unconfigured`, `credentialsConfigured` false, `deployment.ok` true, `ci.ok` true.
- `npm.cmd run build` — exit 0. Next.js 15.5.28 compiled successfully in 31.3s and generated 20 static pages. The marker check then reported `synthetic demo build ok (126 js files)`.
- `WRITTENBOARD_REUSE_NEXT_BUILD=1` `powershell -ExecutionPolicy Bypass -File .\scripts\emulator-e2e-lifecycle.ps1` — exit 0 in about 96s. The script reused the build and did not run `npm run build`. `e2e lifecycle checks: 160/160 passed`. Included `emulator lifecycle: 33/33 passed`, security-rules `failed` 0 with `clientSdkChecks` 10, and Playwright `e2e/lifecycle-ui.spec.ts` 3 passed (8.5s). A valid JPEG prepare returned HTTP 200 with `transport` `emulator-loopback` and a `http://127.0.0.1:3117` receiver. The PUT stored the object. Finalization moved it to the canonical submission object on the Storage emulator. The browser signed in, submitted that image, submitted a report, and a moderator resolved it. Emulators shut down with the script. An HTTP 500 was not counted as an upload success.
- `npx.cmd playwright test e2e/smoke.spec.ts --reporter=line` — exit 0. 4 passed (12.3s). Playwright started `next start` on `127.0.0.1:3110` against the same build and that port was closed afterward. This is not `npm run test:e2e` on Node 22.

Loopback ports 8080, 9099, 9199, 4000, 4400, 3117, 3110, and 9150 were closed before smoke and after it. No `next start` or `emulators:exec` process remained.

Evidence classes, kept separate: unit fakes cover RTMP interruption, retry, shutdown, and OBS Holding. No process-level ffmpeg run. Emulator behavior covers Auth, Firestore, Storage rules, and the canonical JPEG move through the generation-pinned route. That move does not prove the Storage emulator enforced `sourceGeneration` or `ifGenerationMatch` the way real GCS would. The browser PUT is same-origin emulator-loopback, not a GCS V4 signed URL and not bucket CORS. Real GCS was not contacted. When the demo gate is closed, `POST /api/uploads/prepare` still calls `getSignedUrl` and, without a private key, still returns HTTP 500 `Could not prepare upload`.

Rollback is unchanged. Roll the app and the worker back separately. Leave deny-all client rules and the indexes in place. Do not deploy rules that allow client writes. Do not roll the worker back to a revision that can mark `broadcast` without local delivery or `played_obs` without Holding restoration. Do not restore a revoked submission to `approved`, and do not delete `audit_logs`. After either rollback, dry-run one approved text item and confirm a revoked item is not requeued.

Owner gates that stay open, and that this workspace did not perform: a staging deploy of rules, indexes, Storage rules, and CORS; a staging service-account private key for real V4 signing; App Check `enforce` after a real site-key submit, report, and sign-in; cleanup scheduling beyond the paused dry-run example; an owner backup; monitoring and budget alerts; and legal review. Production recommendation stays **NO-GO** for production deploy, public launch, and any livestream.

## Env-001 consolidated gate matrix

Checked at HEAD `a419533a0047cc898475b6989961a668aa961305` on 2026-11-08. No product code changed. No confirmed product defect. Prior Node v24.21.0 evidence is reused and was not rerun: type-check, lint, Vitest 35 files / 344 tests, `ops:preflight --ci`, one synthetic demo build, emulator lifecycle/security 160/160, Playwright lifecycle 3 passed, and signed-out smoke 4 passed. That evidence is not a Node 22 run, a real GCS signed PUT, a real OBS session, or a staging deploy.

Claude accepted `2bdaec3197fe804ad5e2d34940d97ce4b5efda5f`..`a419533a0047cc898475b6989961a668aa961305` with no Critical, High, Medium, or safety-critical defects. Statements earlier in this file that the round 2 diff lacked that review, including the sentence in the round 2 consolidated validation that Claude had not reviewed that tree, are superseded by this acceptance. The acceptance is not a production release. Overall recommendation remains **NO-GO** for production deploy, public launch, and any livestream.

`where.exe node` resolves, in order, `C:\Users\Naveen_Chandu\AppData\Local\cursor-agent\versions\2026.11.05-86047df\node.exe` (v24.22.1, no npm beside it) and `C:\Program Files\nodejs\node.exe` (v24.21.0). The shell `node` command is the v24.22.1 binary. `C:\Program Files\nodejs\npm.cmd` is npm 11.19.0. Its script sets `NODE_EXE` to the `node.exe` beside it, which is v24.21.0, and runs `npm-cli.js` with that binary. PowerShell `Get-Command npm` resolves `C:\Program Files\nodejs\npm.ps1` in the same directory. The uninstall registry entry is Node.js 24.21.0 only. Absent: nvm, fnm, nvs, volta, asdf, mise, nodenv, scoop, `NVM_HOME`, `FNM_DIR`, `VOLTA_HOME`, `NVS_HOME`, and any other `node.exe` under Program Files. Chocolatey is installed; `choco list nodejs --local-only --limit-output --exact` printed no package. Node 22 was not installed. No CI-equivalent batch was started. `.github/workflows/ci.yml` remains `ubuntu-latest`, Node 22, `npm ci`, public placeholders named `writtenboard`, then `npm run test:e2e`. That job was not reproduced. A local batch must keep the synthetic demo config (`demo-api-key`, project `demo-writtenboard`, app id `1:000000000000:web:demo`, opt-in `demo-loopback`) and must not copy those production-named placeholders.

| Gate | Status | Evidence | Limitation | Owner action |
| --- | --- | --- | --- | --- |
| Node 22 | **BLOCKED** | Inventory above. No binary reported v22. | Reused Node v24.21.0 results stay Node 24 evidence. Windows was not compared with `ubuntu-latest` by running the job. | Select Node 22, confirm npm and child processes use that `execPath`, then run type-check, lint, unit tests, `ops:preflight --ci`, one synthetic demo build, and smoke against that same build. |
| Real GCS signed PUT, CORS, finalization, generation | **BLOCKED** | No isolated project, bucket, test identity, origin, or authorized auth path was designated in the task, the repository, or `.conductor`. `.firebaserc` has no staging alias. The worktree root listing found `.env.example` and no `.env.local`. Credential files and ambient credentials were not opened. | Emulator-loopback `PUT /api/uploads/emulator-put` and unit fakes are not a V4 signed URL, bucket CORS, or real GCS `sourceGeneration` / `ifGenerationMatch`. With the demo gate closed, prepare still calls `getSignedUrl` and, without a private key, returns HTTP 500 `Could not prepare upload`. | Provide a non-production project other than `writtenboard`, its bucket, a test user, an origin already allowed by applied CORS, and a non-ambient auth path. Disposable objects only. Do not apply CORS or change cloud configuration here. No committed harness performs a real GCS browser PUT. |
| OBS playback, revocation, Holding, and real RTMP | **BLOCKED** | `ffmpeg -version` printed `ffmpeg version 9.0.2-full_build-www.gyan.dev` and exited. It did not encode, stream, or record. `obs64.exe` file version 33.0.1 is installed at `C:\Program Files\obs-studio\bin\64bit\obs64.exe`, and a process named `obs64` or `obs` was already running. No OBS Studio session was opened. This pass did not connect to `ws://127.0.0.1:4455` and did not start or stop streaming or recording. No remote ingest was opened. | `tests/broadcast-rtmp-delivery.test.ts` uses fake processes and never opens a socket, spawns ffmpeg, or starts the worker. `EncoderSink` writes FLV only to an `rtmp://` or `rtmps://` URL or to a file. No existing test runs process interruption, retry, and shutdown without streaming or recording. In-memory fakes are not process or cloud evidence. | Real OBS stays blocked until playback, revocation, and Holding restoration can be run without attaching to the current OBS process. Real RTMP still needs an owner-operated unlisted ingest. Do not add a harness that starts ffmpeg output to force this gate. |
| Staging deployed configuration | **BLOCKED** | Repository audit only. `.firebaserc` default is `demo-writtenboard`; aliases are `demo` and `production` = `writtenboard`; there is no staging alias. `firebase.json` maps Firestore rules, seven composite indexes, Storage rules, and emulators, and it has no hosting block. Client Firestore writes are denied. Client Storage access is denied, including `pending-uploads/` and `submissions/`. `storage.cors.json` is committed and is not applied by a rules deploy. `apphosting.yaml` names production `writtenboard` and `writtenboard.firebasestorage.app`, sets `APP_CHECK_MODE` to `off` and `CLEANUP_FORCE_DRY_RUN` to `1`, sets `WRITTENBOARD_RUNTIME` to `app-hosting`, and has no private key or confirm flag. Package scripts and CI do not deploy. Auth providers and authorized domains are not in the repo. | Deployed rules, indexes, CORS, Auth, and health were not queried. Emulator results are not that proof. No production URL was opened. No Firebase command ran. | An owner creates a project that is not `writtenboard`, deploys rules, indexes, and Storage rules with an explicit `--project`, applies CORS to that bucket, and checks Auth there. Do not deploy from a task workspace. |
| Production safeguards | **BLOCKED** | Repository controls were read and not activated. App Check is `off`, `monitor`, or `enforce`; any other value fails closed as `enforce`. Committed mode is `off`, and `apphosting.yaml` has no site key. `config/cleanup-scheduler.example.json` is paused, `dryRun` true, project `<staging-project>`, and the URI includes `dryRun=1`. Hosted cleanup stays dry-run while `CLEANUP_FORCE_DRY_RUN=1`. `scripts/schedule-cleanup.example.sh` exits unless `WRITTENBOARD_CONFIRM_PRODUCTION=cleanup`. Backup steps in `lib/ops/recovery.ts` and [docs/broadcast-ops.md](broadcast-ops.md) were not executed. `GET /api/health` and the worker liveness payload exist. The repo has no cloud monitor, alert, or budget. Terms, Privacy, and Copyright say they require counsel review (2026-11-01). Guidelines and Contact do not carry that banner. | A code path is not an active scheduler, backup, monitor, budget alert, App Check enforcement, or counsel approval. | Owner: add the site key, then set `enforce` only after a real submit, report, and sign-in; keep cleanup a paused staging dry-run until `wouldDelete` is understood; take an owner backup; create monitors and budget alerts; obtain counsel review before public launch. Do not activate them from this workspace. |

## Phase 2 staging verification (2026-12-30)

The Env-001 matrix above is historical evidence from 2026-11-08. It is left unchanged. Later Phase 2 work used isolated staging project `writtenboard-staging` at repository baseline `84acaaabc0f1dbb1fc96596f92c6d7570831ffac`. The consolidated record is [docs/phase-2-staging-verification.md](phase-2-staging-verification.md).

That later record supersedes the Env-001 statements that `.firebaserc` had no staging alias, that no staging project had been designated, and that staging rules, indexes, Storage rules, CORS, and signed GCS upload had not been attempted. Operator-reported Phase 2 results include deployed staging rules and seven READY composite indexes, a staging CORS policy that matched `storage.cors.staging.json`, Firestore live security tests 30/30 PASS, Storage live security tests 20/20 PASS, and disposable-account cleanup with independent absence verification PASS.

Those staging results do not close the production gates. App Check enforcement, IAM least-privilege review, Storage ACL/UBLA/PAP review, authentication and session hardening, monitoring, cost controls, cleanup scheduling, backup restoration, Node 22 CI in this workspace, and production infrastructure remain pending. Exact image upload object verification and certain live quota-counter checks were not completed. Staging approval-to-broadcast delivery was not retested in Phase 2.6B. Production recommendation stays **NO-GO** for production deploy, public launch, and any livestream.

## Release blockers

These block a production GO. They are not instructions to close them from this workspace. The [Env-001 consolidated gate matrix](#env-001-consolidated-gate-matrix) is historical gate evidence from 2026-11-08. Each Env-001 gate was **BLOCKED** at that inspection. Historical command logs above are unchanged. Later staging verification is recorded in [Phase 2 staging verification (2026-12-30)](#phase-2-staging-verification-2026-12-30). Production remains **NO-GO**.

1. Task 009 read `853518d3868513b964e6affeade0cf8e701db3cb`..`29155392224c04c943f88a0e7831196b36c3823b` and reported no confirmed critical or high code defect. Task 011 rechecked `11582ced79a32b9dfde313c14f284bb90b75c37f` and accepted that review: no open critical or high finding and no safety-critical defect. Task 013 resolves the three confirmed medium findings from task 009. Canonical copy is pinned to the validated Storage generation (`app/api/submissions/route.ts`). A revocation watch error aborts playback (`workers/broadcast/player.ts`). A signing failure releases the upload prepare quota (`app/api/uploads/prepare/route.ts`). Task 014 accepted HEAD `fdd13fb2f3ac8a210151a38e915b59f9e9aa75de`. Task 015 validated that HEAD locally. Round 2 changes after `2bdaec3197fe804ad5e2d34940d97ce4b5efda5f`, including `94e7b639828ae1553c1bbf6b35a6f0d1204b559f` and the consolidated validation, were accepted by Claude through `a419533a0047cc898475b6989961a668aa961305` with no Critical, High, Medium, or safety-critical defects. That acceptance supersedes the claim that this range lacked review. Production recommendation stays **NO-GO**.
2. Node 22 CI has not been run. The round 2 validation used Node v24.21.0 via `npm.cmd`. The env-001 inventory found those same Node 24 binaries and no Node 22, and it did not rerun that suite. The Node 22 gate is **BLOCKED**.
3. Env-001 recorded that no staging project received rules, indexes, Storage rules, or CORS, and that this gate was **BLOCKED** on 2026-11-08. The demo emulator-loopback receiver is not a GCS signed PUT and does not apply bucket CORS. The reused run's prepare returned HTTP 200 `emulator-loopback` and finalization moved the JPEG on the Storage emulator. That is not a signed browser PUT, not bucket CORS, and not real GCS generation enforcement. When the demo gate is closed, prepare still fails with HTTP 500 `Could not prepare upload` if signing has no private key. An HTTP 500 is not a successful upload. Later Phase 2 staging results are in [docs/phase-2-staging-verification.md](phase-2-staging-verification.md). Those staging results do not authorize production.
4. Real OBS and real RTMP were not validated. OBS playback, revocation, and Holding restoration are **BLOCKED**. Env-001 did not start OBS. `obs64.exe` 33.0.1 is installed and a process named `obs64` or `obs` was already running; this pass did not connect to it. No safe existing check runs ffmpeg interruption, retry, and shutdown without streaming or recording. Env-001 ran `ffmpeg -version` only (9.0.2) and did not encode, stream, or record. Local `broadcast` evidence is stdin acceptance or an in-memory sink. Real RTMP is **BLOCKED**.
5. App Check is `off`. Public launch wants `enforce` only after a real submit, report, and sign-in succeed with the site key. This workspace did not enable it. Enforcement activation is **BLOCKED** on missing external evidence.
6. Cleanup scheduling, backup, monitoring, budget alerts, and counsel review have not been executed. The committed cleanup path stays a dry-run. Those owner actions are **BLOCKED** on missing external evidence. Terms, Privacy, and Copyright still say they require counsel review.
7. CI `npm run test:e2e` on Node 22 was not run. The reused signed-out smoke against the synthetic build was 4 passed (12.3s). On the demo emulator, the lifecycle browser path signs in, uploads through emulator-loopback, submits a report, and a moderator resolves it. The Task 015 record remains: the lifecycle browser path does not submit the report form. Env-001 did not repeat those commands.

## Claude review handoff

Task 009 reviewed the integrated range `853518d3868513b964e6affeade0cf8e701db3cb`..`29155392224c04c943f88a0e7831196b36c3823b`. That range includes Mission 001 `1070beed36bb39c7ae1ed50980cc1e9034be8b9c` and `bd1b8886611995ea794082de050651fa8b469190`, and Mission 008 `c906145208ee48d63141ea1badaf1ebdad634fb1` (merge `29155392224c04c943f88a0e7831196b36c3823b`). The previous boundary `b45d8bf69efe9e223ddbd664b68d325523e25406`..`92274106ce6c0ba12683190fb78b24ee3fbf80c6` left out Mission 001's `1070bee`, Mission 001's second commit `bd1b888`, and the Mission 008 commit. Task 011 rechecked HEAD `11582ced79a32b9dfde313c14f284bb90b75c37f`. Its code-review verdict was accept, with no open critical or high finding. The production recommendation stays **NO-GO**. Task 014 accepted HEAD `fdd13fb2f3ac8a210151a38e915b59f9e9aa75de`, including the task 012 assertion edit and the task 013 fixes. No open critical or high finding came out of that pass. A later product or test edit needs another independent recheck. Read-only. Do not deploy, push, or start OBS, a worker, or a stream.

| Area | Where to look |
| --- | --- |
| Security | `firestore.rules`, `storage.rules`, `lib/media/upload-policy.ts`, `lib/media/finalize.ts`, `lib/firebase/app-check-policy.ts`, `lib/reports/origin.ts`, `tests/security.test.ts`, `tests/upload-policy.test.ts`, `SECURITY_AUDIT.md` |
| Revocation | `lib/moderation/`, `app/admin/`, `tests/moderation-revoke.test.ts`, `tests/admin-queue-revoke.test.ts` |
| Reporting | `app/report/`, `app/api/reports/`, `lib/reports/`, `tests/reports.test.ts` |
| RTMP | `workers/broadcast/output.ts`, `workers/broadcast/player.ts`, `tests/broadcast-rtmp-delivery.test.ts` |
| OBS / Stage 2D | `workers/broadcast/obs/`, `workers/broadcast-worker.ts`, `tests/broadcast-obs.test.ts` |
| Firebase emulators | `scripts/emulator-security-rules.ts`, `scripts/emulator-e2e-lifecycle.ts`, `storage.cors.json`, `firestore.indexes.json` |
| Safeguards | `lib/ops/safeguards.ts`, `lib/ops/recovery.ts`, `scripts/ops-preflight.ts`, `scripts/poll-rollout.ps1`, `scripts/schedule-cleanup.example.sh` |
| Documentation | this file, `README.md`, `docs/broadcast-ops.md`, `docs/cleanup-and-trust.md`, `.env.example` |

Known limits to weigh, not to re-test against production: in-memory encoder and OBS fakes, no Node 22 run in this workspace, App Check off, and no owner backup. The round 2 demo lifecycle path does sign in, upload through emulator-loopback, submit a report, and resolve it. Env-001 recorded that CORS was not applied to a bucket and that no GCS V4 signed PUT had been run; later staging results are in [docs/phase-2-staging-verification.md](phase-2-staging-verification.md). `scripts/poll-rollout.ps1` still contains a production URL; the new guard has to stay ahead of `gcloud auth`. Claude accepted `2bdaec3197fe804ad5e2d34940d97ce4b5efda5f`..`a419533a0047cc898475b6989961a668aa961305` with no Critical, High, Medium, or safety-critical defects. That acceptance supersedes the handoff that stopped at `a87cee3c557c9fc4d5bbf7849b1f75c4ca66b554`. The env-001 matrix is historical evidence from 2026-11-08. Production remains **NO-GO**. Read-only. Do not deploy, push, or start OBS, a worker, or a stream.
