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
8. Create a user, then `FIREBASE_BOOTSTRAP_ADMIN_UID=<uid> npm run admin:bootstrap`

## Security model
- Clients cannot write Firestore business data or read/write Storage objects through security rules.
- Media uploads use short-lived Admin-signed write URLs issued only after nickname + rate-limit checks.
- Moderator previews use short-lived signed read URLs.
- API routes verify Firebase ID tokens or the HttpOnly `__session` cookie; staff actions require custom claims.
- Sign-out clears the cookie and revokes refresh tokens.
- Daily submission caps and report caps use Firestore transactions.

## Revoking content (takedown)

Staff (admin or moderator claim) can permanently revoke approved or previously aired submissions from the Ops console (`/admin`): the **Approved & aired** list, the **Broadcast queue** list, or **Revoke by submission ID** for older items. Revoke asks for confirmation and an optional reason, then calls `POST /api/moderation/review` with `action: "revoke"`.

- Revocable submission statuses: `approved` (queued, playing, failed, or aired in `obs`/`record` mode), `broadcast`, `broadcast_dry_run` and `skipped`. Pending items use Reject.
- A `queued` or `playing` queue entry is cancelled (`result: revoked`), so the item goes off air immediately and is never claimed again. Played/skipped/failed queue history is kept.
- Media is deleted right away (best effort; the cleanup job removes leftovers). An audit log entry records the previous status.
- Repeating a revoke is safe: it returns `alreadyRevoked: true` and writes no new audit entry.
- The **Broadcast queue** list always shows what is on air (`playing`, listed first as *On air now*) separately from `queued` entries, each with Revoke. The on-air item is loaded by its own query, so it stays revocable however old its submission is and even when it is outside the 50-item Approved & aired list. If a queue query fails, the console shows an error and Revoke by submission ID still works.
- The Approved & aired list needs the `submissions (status ASC, updatedAt DESC)` index from `firestore.indexes.json`. Until it is deployed the list shows an error and Revoke by submission ID still works.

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

The default mode is `dry-run`. The worker reads the process environment only (not `.env.local`). `record`, `rtmp` and `obs` need ffmpeg with drawtext.

`obs` mode needs OBS Studio 28+ on the same machine, with the WebSocket server on port 4455 with authentication, and the `WB Holding` / `WB Content` scenes and `WB …` sources already created. `YOUTUBE_STREAM_KEY` and `BROADCAST_RTMP_URL` must be unset. Completed items are recorded as `played_obs`, not `broadcast`. The worker stops (exit code 1) if OBS disconnects or it cannot confirm the Holding scene.

One worker runs at a time (Firestore lease, others wait as standby). Revoke, Skip and Pause take effect on air immediately, and only `rtmp` mode marks items `broadcast`. For 24/7 `rtmp` hosting use `workers/Dockerfile`. See [docs/broadcast-ops.md](docs/broadcast-ops.md) for the OBS scene contract, variables, completion semantics and troubleshooting.

## Media cleanup
- Admin button or `POST /api/cleanup/media` with staff auth
- Cron: `CLEANUP_JOB_SECRET=...` header, or `npm run cleanup:media`
- Rejected/revoked media older than 30 days and abandoned `pending-uploads/` older than 24h are deleted

## Docs
- [Broadcast / OBS ops](docs/broadcast-ops.md)
- [DNS & custom domain](docs/dns-and-domain.md)
- [Cleanup, App Check, storage trust](docs/cleanup-and-trust.md)
- [Auth domain branding](docs/auth-domain-branding.md)

## CI
GitHub Actions runs type-check, lint, unit tests, production build, and Playwright smoke e2e on push/PR.

```bash
npm run test:e2e
```

## Staging checklist
- [ ] `package-lock.json` committed after `npm install`
- [ ] type-check, lint, unit tests, production build pass
- [ ] App Hosting has `NEXT_PUBLIC_FIREBASE_*` at **BUILD** time (`apphosting.yaml`)
- [ ] Firestore `(default)` exists; rules/indexes/storage deployed
- [ ] Storage bucket env matches `*.firebasestorage.app` from SDK config
- [ ] Signed upload + moderator preview verified with real Storage
- [ ] Revoke from `/admin` verified in staging for a queued, a playing and an already-aired item (off air, never re-queued, media purged)
- [ ] Dry-run worker drains an approved text item
- [ ] Record-mode `.flv` shows text, image and video items correctly
- [ ] `obs` mode or RTMP path followed per `docs/broadcast-ops.md`
- [ ] Cleanup cron scheduled and verified (`docs/cleanup-and-trust.md`)
- [ ] Custom domain DNS no longer points to `127.0.0.1` locally; Auth authorized domains updated
- [ ] Budget alerts, App Check, backups, and legal counsel review before public launch
