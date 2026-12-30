# Broadcast operator workflow

WrittenBoard airs moderated queue items with the broadcast worker (`workers/broadcast-worker.ts`). The worker can encode the stream itself (`record` / `rtmp`), or drive scenes in a local OBS Studio over OBS WebSocket (`obs`). You can also run OBS fully by hand with the worker stopped (manual OBS, below).

## Modes

| Mode | Command | What it does |
|------|---------|--------------|
| `dry-run` (default) | `BROADCAST_MODE=dry-run npm run worker:dev` | Full queue logic, no ffmpeg. Marks items `played_dry_run` / `broadcast_dry_run`. Never claims YouTube playback. |
| `record` | `BROADCAST_MODE=record npm run worker:dev` | Renders the real stream into `workers/.work/record-*.flv` (or `BROADCAST_RECORD_FILE`). Use it to check what viewers will see. Submissions are not marked broadcast. `played_record` requires the same local frame acceptance as RTMP. |
| `rtmp` | `BROADCAST_MODE=rtmp YOUTUBE_STREAM_KEY=… npm run worker:dev` | Streams continuously to YouTube Live. Marks items `broadcast` only after local encoder delivery is proven (see [RTMP delivery](#rtmp-delivery-and-completion)). |
| `obs` | `BROADCAST_MODE=obs OBS_WEBSOCKET_PASSWORD=… npm run worker:dev` | Switches scenes and sources in OBS Studio on the same machine. OBS owns the YouTube connection. Completed items get the queue result `played_obs`. They are **never** marked `broadcast`. See [OBS mode](#obs-mode-broadcast_modeobs). |
| Manual OBS (not a worker mode) | YouTube Studio + OBS | A person runs OBS by hand. Keep the worker stopped or in `dry-run`. See the [manual OBS checklist](#manual-obs-checklist-worker-not-driving-obs). |

`BROADCAST_MODE` defaults to `dry-run`. Any value other than `dry-run`, `record`, `rtmp` or `obs` stops the worker at startup.

## Staging worker launchers

Staging uses dedicated launchers. They load private `.env.staging`, refuse every project except `writtenboard-staging`, and never read `.env.local`. They do not change production safeguards. `npm run worker:dev` remains the emulator or generic staging entrypoint and still refuses production.

| Mode | Staging command | What it does |
|------|-----------------|--------------|
| `record` | `npm run staging:worker:record` | Forces record mode and writes a local `.flv`. Refuses YouTube, RTMP, and OBS settings. |
| `obs` | Set `OBS_WEBSOCKET_PASSWORD` in the operator shell, then `npm run staging:worker:obs` | Forces OBS mode against `ws://127.0.0.1:4455`. Clears stream key and RTMP URL. The worker still refuses to start or claim while OBS streaming or recording is active, and it never starts either output. Staging `obs` mode is not authorization to livestream. |
| `rtmp` | Set `YOUTUBE_STREAM_KEY` in the operator shell, then `npm run staging:worker:rtmp` | Forces RTMP mode with `WRITTENBOARD_CONFIRM_PRODUCTION=worker-rtmp`. Confirm YouTube Studio privacy is private or unlisted before launching. This is an owner-operated private path, not a public launch. |

Earlier worker playback and private RTMP verification are distinct from Phase 2.6B. Phase 2.6B did not retest staging approval-to-broadcast delivery. See [phase-2-staging-verification.md](phase-2-staging-verification.md).

`record`, `rtmp` and `obs` need **ffmpeg 5.1 or newer, built with the drawtext filter** (standard Windows/macOS/Linux builds include it), plus a readable font (`BROADCAST_FONT_FILE`). The worker checks both at startup. Set `FFMPEG_PATH` if ffmpeg is not on `PATH`. In `obs` mode, ffmpeg prepares local files for OBS. It does not stream.

The worker reads its settings from the process environment only. It does **not** load `.env.local`, so export variables in the shell or container that runs it. It also needs Firebase Admin access to Firestore and Storage (Application Default Credentials or the `FIREBASE_*` variables in `.env.example`). Client Storage rules deny all access; the worker does not use those rules. Browser uploads are a separate signed-URL path described in [docs/cleanup-and-trust.md](cleanup-and-trust.md).

On Windows PowerShell, set variables before the command instead of inline:

```powershell
$env:BROADCAST_MODE = 'obs'; $env:OBS_WEBSOCKET_PASSWORD = '<password>'; npm run worker:dev
```

## How the worker behaves

- **One encoder session.** One ffmpeg process feeds YouTube for the session. Items are written into it frame by frame, and an idle slate shows between items. If that process dies, RTMP mode starts a new one with backoff (1 s, doubling, capped at 30 s) and does not claim items until the new process is accepting frames. Output is 1280×720 at 30 fps (`BROADCAST_FPS`), H.264 at 2.5 Mbps (`BROADCAST_VIDEO_KBPS`), 2-second keyframes, and a silent AAC audio track.
- **What airs:**
  - Text appears on a WrittenBoard card with `@nickname`, auto-sized to fit and wrapped.
  - Images are letterboxed.
  - Videos are capped at 15 s and play without their own audio.
  - Text and images stay on screen for `BROADCAST_HOLD_MS` (default 8000).
- **Admin controls act immediately:**
  - **Revoke / Reject** takes the item off air within about a second, and it stays revoked. It is never marked broadcast. Revoke cancels a `queued` or `playing` queue entry (`result: revoked`); the worker's later finish write is fenced by the claim and changes nothing, and a claim always re-checks that the submission is still `approved`.
  - **Reports** do not change the queue. Resolving or dismissing a report in the ops console records an audit entry only. To take content off air, use Revoke.
  - **Skip** cuts to the slate right away. The queue entry and (if still approved) the submission are marked `skipped`.
  - **Pause UGC** takes the current item off air. It is requeued and plays again after you resume.
- **Only one worker streams at a time.** The worker takes a lease in Firestore (`system/broadcast_worker`). A second copy waits in standby and takes over within about `BROADCAST_LEASE_TTL_MS` (30 s) if the first one dies. A worker that loses its lease stops and exits.
- **Crash recovery.** When a worker takes over, any item left `playing` is requeued (`recovered_after_worker_crash`), or marked `failed` (`failed_after_worker_crash`) if it has already used `BROADCAST_MAX_ATTEMPTS`. Failed items retry with backoff (30 s, doubling, max 10 min) and are marked `failed` after `BROADCAST_MAX_ATTEMPTS` (3), or immediately if the submission is no longer approved.
- **Health.** If `PORT` is set, `GET /` returns JSON with `ok`, `alert`, `mode`, `phase` (`starting`, `standby`, `idle`, `paused`, `playing`, `encoder-down`, `stopping`), `leaseHeld`, `onAir`, and `encoderUp` (`true`/`false` while the encoder loop is running, `null` in `obs` and before that loop), plus `obsConnected` and `holdingRestored`. The body does not include `stopReason`. HTTP 200 means the process should stay up. `alert: encoder-down` means RTMP is waiting to reconnect and is not claiming; that is still HTTP 200 so a platform health check does not kill the reconnect. HTTP 503 is reserved for `stopping`. The app's `GET /api/health` is a separate config probe and does not open Firebase.

The encoder settings above apply to `record` and `rtmp`. `obs` mode has no encoder. Record mode does not reconnect: a file-encoder failure stops the worker. See the next section for what `broadcast` means.

## RTMP delivery and completion

`status: broadcast` on a submission means the worker proved **local encoder delivery** for that item. It does not mean YouTube acknowledged the RTMP session, and it does not mean a viewer received or watched the item. The worker cannot see the far side of the connection.

### Local delivery evidence

An item is proven only when all of these are true at the moment the result is saved:

- The frame source ran to its end. Skip, revoke, reject, pause, shutdown and lease loss abort the item first.
- Every frame that source produced was queued on ffmpeg's stdin. `write` accepted the bytes. Frames dropped because the process was down, still spawning, stopping, or over the stdin backpressure limit are not accepted.
- Those frames all belong to one encoder **generation** (one ffmpeg process). A reconnect starts a new generation. Frames split across two processes are not a complete delivery, including when the process dies between frames or on the last frame.
- That generation was still healthy: process alive, stdin writable, no stdin error, and not the target of a stale exit from an older process.
- This worker still owned the claim (`playing` with the same claim id), and the submission was still `approved`.

The queue row is then `status: played`, `result: broadcast`. The submission, only if it is still `approved`, becomes `status: broadcast`.

`record` uses the same frame rule for `played_record`. It still does not change the submission status to `broadcast`. A failed file encoder does not restart against the same FLV. `dry-run` has no encoder and still writes `played_dry_run` / `broadcast_dry_run`. `obs` still writes `played_obs` and never writes `broadcast`.

### When delivery is not proven

| Situation | Item | Encoder |
|-----------|--------|---------|
| Spawn failure, unexpected exit, stdin error, or the process is down for the whole item | `failed`. Requeued with backoff (30 s, doubling, max 10 min). After `BROADCAST_MAX_ATTEMPTS` (3), queue `failed`. Submission stays `approved` unless it was revoked. | RTMP reconnects with backoff from 1 s, doubling, capped at 30 s, for the life of the worker. A process that stayed up longer than 60 s resets the next delay to 1 s. |
| Frames accepted, then the process dies or reconnects mid-item, or the last frame is refused (backpressure or stdin error) | Same `failed` retry. Already-queued bytes on the dead process are not treated as a finished item. | New generation after backoff. The next attempt can complete only on that generation. |
| Encoder down while idle | No claim, so attempts are not burned. Health phase `encoder-down`. | Reconnect continues. Claims resume when stdin is accepting frames. |
| Revoke or reject while a retry is waiting | Not claimed. Queue `cancelled`. Submission stays revoked or rejected and is never set back to `approved` or `broadcast`. | Unaffected. |
| Skip, pause, Ctrl+C / SIGTERM, lease loss | Same as the other modes: `skipped` or `interrupted`. Not `broadcast`. | Shutdown cancels a pending reconnect. A late exit from an old process cannot spawn another encoder or finish the item. |
| Stale claim (recovered, re-claimed, or already cancelled) | The finish write is ignored, even if this attempt's frames were accepted. | Unaffected. |

A revoked submission is not replayed. Claim checks `approved` again, and a failed retry whose submission is no longer approved is marked `failed` instead of being queued.

Operator check: `broadcast` means this worker's ffmpeg accepted every frame of the item on one process. Confirm the YouTube Studio preview separately before treating the event as on air for viewers.

## OBS mode (`BROADCAST_MODE=obs`)

In `obs` mode the worker does not stream. OBS Studio, running on the same machine, owns the YouTube connection, and you set the stream key in OBS itself. The worker connects to OBS over **OBS WebSocket v5** (built into OBS Studio 28 and newer). For each approved queue item it shows the item on a Content scene, then returns to a Holding scene.

Queue behaviour matches the other modes: Firestore lease, crash recovery, fairness rotation, claim fencing, and immediate Revoke / Reject, Skip and Pause UGC.

### Environment variables

| Variable | Default | Notes |
|----------|---------|-------|
| `BROADCAST_MODE` | `dry-run` | Set to `obs`. |
| `OBS_WEBSOCKET_PASSWORD` | none (**required**) | The worker refuses to start if it is unset or empty. It is redacted from the worker's OBS and ffmpeg log messages. Never commit it. |
| `OBS_WEBSOCKET_URL` | `ws://127.0.0.1:4455` | Must be a `ws://` or `wss://` URL for host `127.0.0.1` or `localhost` on port `4455` (an omitted port counts as 4455). Any other scheme, host or port stops the worker at startup. Accepted values are normalized, so the worker always connects to plain `ws://127.0.0.1:4455`, even if you wrote `wss://` or `localhost`. |
| `OBS_SCENE_HOLDING` | `WB Holding` | Scene shown between items, while UGC is paused, and on shutdown. |
| `OBS_SCENE_CONTENT` | `WB Content` | Scene that shows the current item. |
| `OBS_SOURCE_HOLDING_BG` | `WB Holding BG` | Must be in the Holding scene. |
| `OBS_SOURCE_CONTENT_BG` | `WB Content BG` | Must be in the Content scene. |
| `OBS_SOURCE_TEXT` | `WB Text` | Must be in the Content scene. |
| `OBS_SOURCE_IMAGE` | `WB Image` | Must be in the Content scene. |
| `OBS_SOURCE_VIDEO` | `WB Video` | Must be in the Content scene. |
| `YOUTUBE_STREAM_KEY`, `BROADCAST_RTMP_URL` | none | Must be **unset or empty**. If either is set, the worker refuses to start, because OBS owns the YouTube connection. |

These shared settings also apply: `BROADCAST_HOLD_MS` (8000), `BROADCAST_POLL_MS` (3000), `BROADCAST_MAX_ATTEMPTS` (3), `BROADCAST_LEASE_TTL_MS` (30000), `BROADCAST_WORK_DIR` (`workers/.work`), `FFMPEG_PATH` (`ffmpeg`), `BROADCAST_FONT_FILE` and `PORT`. `obs` mode does not use `BROADCAST_FPS`, `BROADCAST_VIDEO_KBPS` or `BROADCAST_RECORD_FILE`. Empty `OBS_SCENE_*` / `OBS_SOURCE_*` values fall back to the defaults.

### OBS prerequisites

The worker does **not** create scenes or sources. Create them in OBS before starting, using the names above or your overrides. Names are case-sensitive. Put each source directly in its scene, not inside a group or nested scene, because the worker looks sources up in the scene's own item list.

| Scene | Source | Source type | What the worker does with it |
|-------|--------|-------------|------------------------------|
| `WB Holding` | `WB Holding BG` | Any, for example an image with a "submissions open" slate | Makes it visible, then switches the program scene to Holding. |
| `WB Content` | `WB Content BG` | Any (backdrop) | Keeps it visible behind the item. |
| `WB Content` | `WB Text` | **Image** source | Points it at a 1280×720 PNG text card that the worker renders (WrittenBoard header, text, `@nickname`). It must be an Image source, not a Text source. |
| `WB Content` | `WB Image` | **Image** source | Points it at a 1280×720 letterboxed PNG of the submission. |
| `WB Content` | `WB Video` | **Media Source** (local file) | Points it at a local H.264 MP4 cut to 15 s with no audio, mutes the input, and plays it once without looping. |

In OBS, open **Tools → WebSocket Server Settings**. Enable the WebSocket server on port **4455**, enable authentication, and copy the password into `OBS_WEBSOCKET_PASSWORD`.

The worker writes media files into `BROADCAST_WORK_DIR` and gives OBS local file paths, never Storage URLs. OBS and the worker must therefore run on the same machine, and OBS must be able to read that directory. Start the worker with `npm run worker:dev` on that machine. The Docker and 24/7 hosting instructions below are written for `rtmp` mode.

### Starting

```bash
# bash / macOS / Linux
BROADCAST_MODE=obs OBS_WEBSOCKET_PASSWORD='<password>' npm run worker:dev
```

```powershell
# Windows PowerShell
$env:BROADCAST_MODE = 'obs'; $env:OBS_WEBSOCKET_PASSWORD = '<password>'; npm run worker:dev
```

Startup order:

1. Load and check config: password present, loopback URL on port 4455, no stream key or RTMP URL.
2. Create `BROADCAST_WORK_DIR`, delete temp files left by an earlier run, and check ffmpeg (with drawtext) and the font.
3. Take the Firestore lease (`system/broadcast_worker`). If another worker in **any** mode holds it, wait in standby.
4. Requeue items left `playing` by a crashed worker.
5. Connect and authenticate to OBS WebSocket.
6. Check that both scenes exist and that every required source is in its scene.
7. Mute `WB Video` and confirm OBS reports it muted.
8. Refuse to continue if OBS streaming or recording is already active.
9. Clear the content sources, switch to Holding, and confirm that OBS reports Holding as the program scene. Content text, image and video sources must be hidden and their file paths blank.

If any of steps 5–9 fails, the worker logs `OBS startup failed (fail closed): …`, releases the lease and exits with code 1. It claims no items.

The worker never starts or stops the OBS stream or a recording. It also refuses to start, and checks again before every claim, while OBS reports streaming or recording as active. Turn both off before starting the worker. If either is turned on later, the worker stops with exit code 1 before the next claim.

### How an item airs

1. The worker claims the next approved item. As in the other modes, it watches the queue entry, the submission and `system/settings` while the item is on air. If one of those listeners errors, the worker aborts the item as `interrupted` and does not record a successful play. OBS mode still restores Holding, and staged files are deleted only after that restore. A callback that arrives after the watch is removed is ignored. The queue row is requeued when this worker still owns the claim, so a row that revocation already took out of `playing` is left untouched.
2. It prepares a local file. Text is rendered to a PNG card. Images are downloaded from Storage, then scaled and letterboxed to a PNG. Videos are downloaded, then transcoded to H.264 MP4, capped at 15 s, with audio removed.
3. It hides the text, image and video sources, loads the file into the matching source and shows it. For video, it restarts playback and waits up to 10 s for OBS to report `OBS_MEDIA_STATE_PLAYING`.
4. It switches the program scene to Content and confirms that OBS reports Content as the program scene.
5. It holds the item on screen:
   - text and image: for `BROADCAST_HOLD_MS`
   - video: until OBS reports that the media ended (the `MediaInputPlaybackEnded` event, or a polled media state of ended or stopped), or until the item's duration capped at 15 s, whichever comes first.
6. It stops the video, waits briefly so OBS can release the file, hides and blanks the content sources so stale or revoked media cannot reappear, switches back to Holding, and confirms it. Temp files are deleted only after that confirmation. If Holding cannot be confirmed, the files stay on disk until the next worker start cleans `BROADCAST_WORK_DIR`, and the item is not `played_obs`.

**Revoke / Reject, Skip, Pause UGC, shutdown and lease loss** abort the item immediately and run step 6. While UGC is paused, the worker re-applies Holding on every poll. Each presentation has its own generation token, so a late "media ended" event from an earlier item cannot complete a later one. Shutdown invalidates the in-flight generation, restores Holding, disconnects, and releases the lease.

### `played_obs` completion semantics

An item counts as completed only when **all** of these are true:

- OBS confirmed the Content program scene, and the hold or video playback finished without an abort or error.
- The OBS connection is still up and startup verification is still valid.
- Holding was restored afterwards: OBS confirmed the Holding program scene and the content paths were cleared.
- This worker still owns the claim: the queue entry is `playing` with the same claim id. A moderation revoke that already cancelled the row, or any other stale claim, writes nothing.

The worker then writes:

- Queue entry: `status: played`, `result: played_obs`.
- Submission, only if it is still `approved`: `lastBroadcastResult: played_obs`. Its `status` is **not** changed, so it stays `approved`.

`played_obs` means OBS accepted and showed the item locally and Holding was restored afterwards. It does not prove that YouTube viewers saw it. The worker refuses to claim while OBS streaming or recording is active, and it never starts either output. `obs` mode never writes `status: broadcast` or `result: broadcast`. Only `rtmp` mode does.

If Holding cannot be confirmed after the item, on failure, on disconnect, or on abort, the worker does not write `played_obs`. The item is `failed` (or the abort outcome, such as `cancelled` / `interrupted`). Staged files are kept when Holding was not restored. The worker then stops if Holding is still unconfirmed. A stale claim writes nothing.

### Failures and retries

| Situation | Item result | Worker |
|-----------|-------------|--------|
| Download or ffmpeg preparation fails, an OBS request errors, the Content scene is not confirmed, a video does not reach PLAYING within 10 s, or a video enters `OBS_MEDIA_STATE_ERROR` | `failed`: requeued with backoff (30 s, doubling, max 10 min), then marked `failed` after `BROADCAST_MAX_ATTEMPTS` | Restores Holding. Continues if Holding is confirmed. |
| Revoke / Reject while on air | `cancelled` (`revoked` when cancelled by the Revoke API, otherwise `aborted_not_approved`), never retried | Restores Holding, continues |
| Skip | `skipped` (submission also marked `skipped` if still approved) | Restores Holding, continues |
| Pause UGC, Ctrl+C / SIGTERM, lease lost | `interrupted`: requeued without using up an attempt | Restores Holding. Pause continues on Holding; Ctrl+C / SIGTERM stop with exit code 0; lease lost stops with exit code 1. |
| OBS WebSocket disconnects mid-item | `failed` when a request or the video wait was in flight (retried with backoff). Staged files are kept because Holding cannot be confirmed while disconnected. | Does not reconnect. Stops with exit code 1 |
| OBS WebSocket disconnects while idle or paused | No item affected | Stops with exit code 1 on the next poll (`OBS presenter unhealthy: …` or a Holding error). No reconnect. |
| Holding not confirmed after a presentation | `failed`, not `played_obs`: requeued with backoff, then `failed` after `BROADCAST_MAX_ATTEMPTS`. Staged files are kept. | Stops with exit code 1. It never keeps claiming while Holding is unconfirmed. |
| Holding not confirmed while paused or after a loop error | As above for any item that was in flight | Stops with exit code 1. |
| OBS streaming or recording is already on at startup, or is turned on before the next claim | No item claimed | Startup exits 1, or the loop stops with exit code 1 before `claimNext`. The worker does not start or stop the output. |

There is **no automatic reconnect** to OBS. After a stop, fix OBS and start the worker again. Anything left `playing` is recovered on the next start (requeued until `BROADCAST_MAX_ATTEMPTS`, then `failed`). Use a process supervisor if you want automatic restarts.

On a normal stop (Ctrl+C or SIGTERM), the worker aborts the current item, switches OBS to Holding, disconnects and releases the lease. If OBS is already gone, it logs `shutdown: Holding not confirmed (…)`. A second Ctrl+C exits immediately with code 130, without that cleanup.

### Troubleshooting

| Log message or symptom | Fix |
|------------------------|-----|
| `OBS_WEBSOCKET_PASSWORD is required for obs mode` | Export the password in the same shell. The worker does not read `.env.local`. |
| `OBS mode must not use YOUTUBE_STREAM_KEY` or `… BROADCAST_RTMP_URL` | Unset those variables. In `obs` mode the stream key belongs in OBS. |
| `OBS_WEBSOCKET_URL must target 127.0.0.1 or localhost`, `… must use port 4455`, `… must use ws:// or wss://` or `… is not a valid URL` | Use `ws://127.0.0.1:4455` and set the OBS WebSocket server to port 4455. Remote OBS is not supported. |
| `OBS WebSocket connect/auth failed: …` | Check that OBS is running, the WebSocket server is enabled, and the password is correct. |
| `OBS scene "…" is missing` | Create the scene, or set `OBS_SCENE_HOLDING` / `OBS_SCENE_CONTENT` to your scene names. |
| `OBS source "…" missing from scene "…"` | Add the source directly to that scene (not inside a group), or fix the `OBS_SOURCE_*` override. |
| `Holding scene not confirmed` or `Content scene not confirmed` | Something else changed the program scene. Make sure no plugin, hotkey or person is switching scenes while the worker runs. |
| `OBS media input did not reach OBS_MEDIA_STATE_PLAYING in time`, or a media `STATE_ERROR` | Make sure `WB Video` is a Media Source using a local file and that OBS can read `BROADCAST_WORK_DIR`. |
| `OBS streaming is ON` or `OBS recording is ON` | Turn streaming and recording off in OBS, then start the worker again. The worker will not claim while either output is active, and it will not start them. |
| `Holding was not restored; refusing played_obs` | Holding did not confirm after presentation. The item is not `played_obs`. Staged files may still be in the work directory until the next start. |
| Text or image items show nothing | `WB Text` and `WB Image` must be Image sources. A Text source will not display the PNG. |
| `standby: another worker (…) is active` | Another worker, possibly in a different mode, holds the lease. Stop it, or wait about `BROADCAST_LEASE_TTL_MS` after it dies. |
| `ffmpeg not found …`, `… lacks the drawtext filter …` or `Font not found …` | `obs` mode needs ffmpeg and a font too. Set `FFMPEG_PATH` or `BROADCAST_FONT_FILE`. |

### Fonts and languages

Text uses `BROADCAST_FONT_FILE`. The default is Arial on Windows, Arial on macOS, and DejaVu Sans on Linux and in the Docker image.

- For Hindi or other non-Latin scripts, point it at a font that covers them (e.g. Noto Sans Devanagari; the Docker image ships `fonts-noto-core`). ffmpeg's drawtext does not do complex shaping, so conjuncts may render imperfectly.
- Emoji are removed from on-air text, because broadcast fonts show them as empty boxes.

## Running it 24/7

The worker is a long-running process, not part of App Hosting. Run exactly one active copy (a standby is optional) on infrastructure that restarts it.

**Recommended: a small Compute Engine VM (e2-medium) running the container**

Do not run these commands from a task workspace. They are the later owner steps.

```bash
# Build and push (from the repo root)
gcloud artifacts repositories create writtenboard --repository-format=docker --location=asia-southeast1
docker build -f workers/Dockerfile -t asia-southeast1-docker.pkg.dev/writtenboard/writtenboard/worker:latest .
docker push asia-southeast1-docker.pkg.dev/writtenboard/writtenboard/worker:latest

# Store the stream key in Secret Manager, never in the image or repo
printf '%s' "<stream key>" | gcloud secrets create youtube-stream-key --data-file=-
```

Run the container with `--restart=always`. Pass `BROADCAST_MODE`, the Firebase project id, and the storage bucket in the container environment. Do not bake `WRITTENBOARD_CONFIRM_PRODUCTION` or the stream key into the image. The worker checks that flag before it imports Firebase Admin:

- `demo-writtenboard` with all three emulator hosts on `127.0.0.1` may run `dry-run`, `record`, or `obs`. It refuses `rtmp`.
- A staging project needs `WRITTENBOARD_ENV=staging`. `dry-run` is allowed. `record` and `obs` also need `WRITTENBOARD_CONFIRM_PRODUCTION=worker`.
- Production `writtenboard` needs `WRITTENBOARD_CONFIRM_PRODUCTION=worker` before dry-run, record, or obs. `rtmp` needs `WRITTENBOARD_CONFIRM_PRODUCTION=worker-rtmp` and is an owner-operated livestream, not a task-workspace command.
- A partial emulator host list, a demo project without emulator hosts, or production credentials next to emulator hosts is refused before any client is created.

Until the confirm flag is present, a production container exits and a restart policy will keep restarting it. That is the fail-closed behavior. Pass `YOUTUBE_STREAM_KEY` from Secret Manager only for an owner-operated `rtmp` start. Use a service account that has:

- `roles/datastore.user`
- `roles/storage.objectViewer` on the media bucket
- `roles/secretmanager.secretAccessor`

**Cloud Run alternative:** deploy the same image as a service with `--no-cpu-throttling --min-instances=1 --max-instances=1 --cpu=2 --memory=1Gi`. The health endpoint satisfies Cloud Run's port check. Cloud Run may replace the instance at any time; the lease and crash recovery make that safe, but expect a short slate gap when it happens.

libx264 at 720p30 `veryfast` needs about 1 to 1.5 vCPU.

## Recommended launch path

1. **Approve content** in `/admin`: preview the media, mark it reviewed, then approve.
2. **Dry-run** against the staging Firestore until claim, skip, pause and revoke behave as described above.
3. **Record mode:** let a few items play, stop with Ctrl+C, and watch the `.flv` file.
4. Create an **unlisted** YouTube Live event. Put the stream key in Secret Manager or a local env file, never in the repo.
5. Run **`rtmp` mode** and confirm in the YouTube Studio preview that the slate and items appear. Then make the event public.
6. Set `NEXT_PUBLIC_YOUTUBE_LIVE_ID` (and optionally the channel URL) so the landing page embeds the stream.

## OBS mode checklist

- [ ] OBS Studio 28+ on the worker machine, with streaming and recording **off** before the worker starts (the worker never starts either output)
- [ ] WebSocket server enabled on port 4455 with authentication, and the password exported as `OBS_WEBSOCKET_PASSWORD`
- [ ] `YOUTUBE_STREAM_KEY` and `BROADCAST_RTMP_URL` unset in the worker's environment
- [ ] Scenes `WB Holding` and `WB Content` and the five `WB …` sources created (Image sources for text and image, a Media Source for video)
- [ ] Worker starts, logs `OBS presenter ready`, and OBS shows Holding with content paths blank
- [ ] Text, image and video items air on Content, return to Holding, and the queue shows `played_obs` only after Holding is restored
- [ ] Revoke, Skip, Pause UGC and shutdown return OBS to Holding immediately; a revoke that already cancelled the queue row is not overwritten
- [ ] No `rtmp` worker is pushing to the same stream key

## Manual OBS checklist (worker not driving OBS)

- [ ] OBS installed and linked to the WrittenBoard YouTube channel
- [ ] Scene: slate / "submissions open" while UGC is paused
- [ ] Scene: fullscreen text/image/video for the current approved item
- [ ] Operator watches the `/admin` broadcast queue (the on-air item is listed first as *On air now* with Revoke) and emergency controls
- [ ] Worker stopped or in `dry-run`, so it cannot push to the same stream key

## Local end-to-end validation

`scripts/emulator-e2e-lifecycle.ps1` checks the visitor → submission → approval → dry-run playback → report → revoke path on local emulators. By default the wrapper rebuilds Next with a public synthetic demo web config. `WRITTENBOARD_REUSE_NEXT_BUILD=1` keeps a build made with that same public config after the marker check. The wrapper forces `demo-writtenboard`, loopback Auth/Firestore/Storage, and `BROADCAST_MODE=dry-run`. It does not load `.env.local`, deploy, start the worker, spawn ffmpeg, or connect to OBS or YouTube. Allowlisted loopback HTTP session cookies are accepted only while that demo emulator gate is on. A browser image upload uses the emulator-loopback receiver. That receiver is not a GCS V4 signed PUT and does not apply `storage.cors.json`.

RTMP outage, backpressure, reconnect, stale claims, and shutdown use an in-memory frame sink. A failed sink cannot be stored as `broadcast`. OBS Holding failure uses an in-memory presenter and cannot be stored as `played_obs`. The same command also runs `scripts/emulator-lifecycle-test.ts` and `scripts/emulator-security-rules.ts`. It then signs in through the auth form, submits a report, and resolves that report in the ops console. `broadcast` in this harness means local frame acceptance by the fake sink, not a viewer receipt. The process-level encoder and OBS websocket cases remain in `tests/broadcast-rtmp-delivery.test.ts` and `tests/broadcast-obs.test.ts`.

## Release validation limits

The release assessment lives in [docs/release-readiness.md](release-readiness.md). The round 2 lifecycle command exited 0 with `e2e lifecycle checks: 160/160 passed`, including Playwright `e2e/lifecycle-ui.spec.ts` 3 passed (10.5s): sign-in, a JPEG through emulator-loopback, a report submission, and moderator resolve. The consolidated rerun reused one synthetic build, exited 0 with the same 160/160, and its browser checks were 3 passed (8.5s). Signed-out smoke on that build was 4 passed (12.3s). Local proof of `broadcast` is ffmpeg stdin acceptance on one process. Unit tests and the lifecycle harness use an in-memory sink; that harness does not spawn ffmpeg. There is no loopback ffmpeg check that covers interruption, retry, and shutdown without streaming or recording, so real RTMP stays unverified. OBS was not started. A real OBS WebSocket session and a real YouTube RTMP ingest are outside this local evidence. CI targets Node 22, so a pass on another Node version does not replace the GitHub Actions job. The lifecycle browser path can submit a report only against the demo Auth emulator. A GCS V4 signed PUT still needs a staging private key; the local emulator-loopback receiver is not that proof. Earlier harness runs returned HTTP 500 `Could not prepare upload` when that receiver was absent. Signed-out coverage is `e2e/smoke.spec.ts`, which is the CI Playwright job. `scripts/poll-rollout.ps1` and `scripts/schedule-cleanup.example.sh` are owner commands: each exits until `WRITTENBOARD_CONFIRM_PRODUCTION` is set to the value named in `.env.example`.

## Fail-closed notes

- Image and video automated moderation returns fail/hold when no provider is configured, so a human must review.
- The worker re-checks that a submission is still `approved` when it claims the item, and watches it the whole time it is on air.
- RTMP mode refuses to start without `YOUTUBE_STREAM_KEY`, a working ffmpeg with drawtext, and a readable font. It will not mark an item `broadcast` unless local encoder delivery is proven. That proof is ffmpeg stdin acceptance on one process, not a viewer receipt.
- Record mode will not write `played_record` unless the file encoder accepted every frame. It does not reconnect, and it does not mark the submission `broadcast`.
- OBS mode refuses to start without `OBS_WEBSOCKET_PASSWORD`, with an `OBS_WEBSOCKET_URL` that is not `ws://`/`wss://` on loopback port 4455, with `YOUTUBE_STREAM_KEY` or `BROADCAST_RTMP_URL` set, when scenes or sources are missing, when `WB Video` is not muted, when content paths are not blank, when Holding cannot be confirmed, or when OBS streaming or recording is already active. It checks streaming and recording again before every claim. `played_obs` requires Holding to be restored; otherwise the item fails and staged files are kept until the next start. Shutdown restores Holding when OBS is still connected, then releases the lease. There is no automatic OBS reconnect.
- The stream key is removed from logged ffmpeg output, and the OBS WebSocket password from logged OBS and ffmpeg messages.
- Dry-run, record and obs modes never write a `broadcast` result. Dry-run writes `played_dry_run` (submission status `broadcast_dry_run`). Record mode writes `played_record` and obs mode writes `played_obs`, and neither changes the submission status (only `lastBroadcastResult`).

## Backup and recovery

These steps are for a later owner. Nothing in this repository creates a production backup, contacts production, or deploys. `npm run ops:preflight` only reads local files and the process environment.

`GET /api/health` reports `classification` (`production`, `staging`, `emulator`, `unconfigured`, or `unsafe`) and returns 503 when the process would be unsafe to use. It does not open Firebase. The worker health endpoint is separate and is described above.

### Database and media consistency

Submission status is the source of truth. Cleanup may delete only `submissions/{id}/original` for a `rejected` or `revoked` row older than 30 days, and only a `pending-uploads/{uid}/{uuid}.{ext}` object older than 24 hours. Non-canonical `storagePath` values are retained for review (`retainedNonCanonical`). Cleanup does not delete the submission document. It deletes the object first and only then sets `storagePath` to null with `mediaPurgedAt`. A later live run repairs a delete that succeeded but did not clear the path, because a missing object is ignored. Run a dry-run and compare `wouldDelete` with `retainedNonCanonical` before any live delete.

### Revocation and audit preservation

Preserve revoked submission status, `audit_logs` entries, and queue rows already marked `revoked`. Do not restore a revoked submission to `approved` from a backup, and do not delete `audit_logs` to make a rollback look clean. If media is already gone and status is not revoked, leave it off air and have staff review it. If status is revoked and the canonical object remains, purge only that object and keep the audit entry.

### Leases

Preserve `system/broadcast_worker` lease fencing and `playing` rows until `recoverOrphans` requeues them. Do not delete the lease document to force a second worker on air, and do not mark a recovered row `broadcast`. Stop every worker, wait for `BROADCAST_LEASE_TTL_MS`, then start one dry-run worker. Crash recovery requeues a playing item or fails it after `BROADCAST_MAX_ATTEMPTS`. A revoked row stays revoked.

### Retained staged media

Preserve `pending-uploads` younger than 24 hours, `workers/.work` recordings whose names start with `record-`, and staged obs files when Holding was not restored. Do not mark `played_obs` when Holding was not restored. Do not delete pending objects that fail the object-name check. The next worker start removes `item-`, `txt-`, and `obs-` scratch files only.

### Rollback compatibility

Preserve Firestore rules that deny client writes, revocation fencing in the worker, and the `played_obs` versus `broadcast` distinction. Do not deploy rules that allow client writes. Do not roll a worker back onto a revision that can mark `broadcast` without local delivery. Roll the app and the worker back separately. Leave indexes and deny-all client rules in place. After either rollback, dry-run one approved text item and confirm a revoked item is not requeued.

### Deployment safeguards

- `.firebaserc` defaults to `demo-writtenboard`. Production is an alias named `production`, not the default. Pass `--project` explicitly. Do not deploy from a task workspace.
- `apphosting.yaml` sets `WRITTENBOARD_RUNTIME=app-hosting` and `CLEANUP_FORCE_DRY_RUN=1`. It must not contain a service account key or `WRITTENBOARD_CONFIRM_PRODUCTION`.
- CI runs `npm run ops:preflight -- --ci` and must not hold Admin credentials, a cleanup secret, a stream key, or a confirm flag.
- Cleanup scheduling for later owner execution is `config/cleanup-scheduler.example.json` and the procedure in `docs/cleanup-and-trust.md`. The example stays paused, on `<staging-project>`, with `dryRun=1`.
- `scripts/poll-rollout.ps1` contacts production App Hosting. It exits unless `WRITTENBOARD_CONFIRM_PRODUCTION=rollout-poll`.
- `scripts/schedule-cleanup.example.sh` posts `dryRun=1` and exits unless `WRITTENBOARD_CONFIRM_PRODUCTION=cleanup`.
