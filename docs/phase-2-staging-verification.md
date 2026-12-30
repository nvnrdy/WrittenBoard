# Phase 2 staging verification record

Record date: 2026-12-30. Repository baseline: branch `broadcast-worker-rebuild`, HEAD `84acaaabc0f1dbb1fc96596f92c6d7570831ffac`.

This file records Phase 2 staging verification for project `writtenboard-staging`. It does not authorize production access, production deployment, public launch, or a livestream. Production recommendation remains **NO-GO** for production deploy, public launch, and any livestream. See [release-readiness.md](release-readiness.md).

Temporary harness scripts, journals, enrollment files, and recovery evidence stay outside this repository. This record uses sanitized run identifiers, dates, verdicts, and integrity hashes only.

## Evidence classes

Two kinds of fact are kept separate.

**Repository-inspectable implementation facts** can be checked from committed source and configuration at the baseline above. They do not prove that a live cloud action happened.

**Operator-reported historical live results** are accepted for this record. They were not re-executed while writing this documentation. Cloud state can change after the reported inspection.

Temporary harness offline checks are local checks of scripts that live outside the repository. They are **not** part of the repository CI suite in `.github/workflows/ci.yml`.

## Staging project isolation

Repository-inspectable:

| Item | Value |
| --- | --- |
| Staging project | `writtenboard-staging` |
| Project number | `676552544584` |
| Storage bucket | `writtenboard-staging.firebasestorage.app` |
| Auth domain | `writtenboard-staging.firebaseapp.com` |
| `.firebaserc` default | `demo-writtenboard` |
| `.firebaserc` staging alias | `staging` → `writtenboard-staging` |
| `.firebaserc` production alias | `production` → `writtenboard` |
| Staging loader | `scripts/with-staging-env.ts` via `npm run dev:staging` / `build:staging` |
| Private env file | `.env.staging` (gitignored; never copy over `.env.local`) |

The staging loader never reads, writes, prints, or deletes `.env.local`. It clears known Firebase and credential keys from the parent environment, applies only `.env.staging`, fails closed when required values are missing, and rejects production project, bucket, auth, and credential identifiers.

`npm run admin:bootstrap` refuses every project except production `writtenboard`. Staging staff claims use the guarded staging utilities in [staging.md](staging.md).

Production project `writtenboard` was not an authorized target of this Phase 2 work.

## Firestore rules and indexes

Repository-inspectable: `firestore.rules` denies client writes. Profile and own-submission reads are owner-or-moderator. Reports, queue, and audit reads are moderator-only. `nicknames`, `rate_limits`, and `system` are server-only. `firestore.indexes.json` contains seven composite indexes.

Operator-reported historical live results:

- Phase 2.3, inspected 2026-11-29 against HEAD `e8aae2785ab76de9a07b2648dc1c76337cf36e03`: deployed staging Firestore rules matched repository `firestore.rules`.
- The same inspection found all seven expected composite indexes **READY**, with no extras:
  - `submissions`: `userId` ASC, `createdAt` DESC
  - `submissions`: `status` ASC, `createdAt` ASC
  - `submissions`: `status` ASC, `updatedAt` ASC
  - `submissions`: `status` ASC, `updatedAt` DESC
  - `broadcast_queue`: `status` ASC, `createdAt` ASC
  - `reports`: `reporterUid` ASC, `submissionId` ASC
  - `reports`: `status` ASC, `createdAt` ASC
- That rules comparison was a deployed-configuration check. Live client enforcement was tested later in Phase 2.6B.

## Storage rules and staging CORS

Repository-inspectable:

- `storage.rules` denies every client read and write, including `pending-uploads/` and `submissions/`.
- `storage.cors.staging.json` allows GET, HEAD, PUT, and OPTIONS from `http://localhost:3000` and `http://127.0.0.1:3000` only, including `Content-Type` and `x-goog-content-length-range`.
- `storage.cors.json` is the separate production-oriented file. It also allows the production origins. Do not apply `storage.cors.json` to the staging bucket.
- `firebase deploy` of Storage rules does not set CORS.

Operator-reported historical live results:

- Phase 2.3, inspected 2026-11-29: deployed staging Storage rules matched repository `storage.rules`.
- The same inspection found the deployed staging CORS policy matched `storage.cors.staging.json`. Verified origins were `http://localhost:3000` and `http://127.0.0.1:3000`. No non-loopback origins were present.
- The exact historical command that applied that policy is not independently established. Future staging instructions use `storage.cors.staging.json`.

Future staging apply, owner-operated only:

```bash
gsutil cors set storage.cors.staging.json gs://writtenboard-staging.firebasestorage.app
```

Keep production CORS configuration separate. This record does not authorize a production CORS change.

## Authentication and IAM

Operator-reported historical live results from the 2026-11-29 staging inspection:

- Email/Password and Google sign-in were enabled.
- Authorized domains included `localhost`, `writtenboard-staging.firebaseapp.com`, and `writtenboard-staging.web.app`.
- MFA was disabled.
- Bucket IAM had no `allUsers` or `allAuthenticatedUsers` binding.

IAM and Storage hardening that remain pending, and are not PASS:

- Uniform bucket-level access was reported `false`.
- Public access prevention was reported `inherited`.
- The staging Admin service account held broad roles, including `roles/storage.admin` and `roles/iam.serviceAccountTokenCreator`.
- Staging IAM least-privilege review is deferred to Phase 3.
- A staging-only `roles/serviceusage.serviceUsageConsumer` binding was added during Storage verification and is retained for that Phase 3 review. It is not a least-privilege conclusion.

Authentication and session security hardening remain pending.

## Guarded administrator and moderator management

Repository-inspectable:

- `npm run staging:manage-admin` inspects, grants, promotes, and revokes the `admin` claim on `writtenboard-staging`. Live changes need `--apply`, a matching `--confirm-uid`, and `--yes` or an interactive `YES`. Prefer the direct Node launcher documented in [staging.md](staging.md).
- `npm run staging:grant-moderator` grants the `moderator` claim. Default is dry-run. A live write needs `--apply` and either `--yes` or `WRITTENBOARD_CONFIRM_STAGING_MODERATOR=YES`.
- Authorization comes from verified custom claims. `profiles.role` grants nothing.

Operator-reported historical live results:

- Administrator promotion and revocation were successfully tested in staging.
- The existing permanent administrator remains preserved.

The original local validation of `staging:manage-admin` used mocked Firebase adapters. That local validation is not the live staging test.

## Administrator-only quota exemption

Repository-inspectable: `isAdmin()` is true only when the verified token has `admin === true`. Submission and upload-preparation routes skip daily quota reservation for that claim. Visitors and moderator-only accounts keep 3 submissions and 10 upload preparations per rolling 24 hours. Nickname, authentication, MIME, size, signature, duration, signed-URL, and finalization checks still apply.

Operator-reported historical live results:

- Administrator submission-count bypass was verified live.
- Other quota behaviors have automated coverage in the repository test suite.
- Certain live quota-counter invariance checks were not completed. Those checks are not PASS.

## Visitor submissions, signed upload, and moderation

Operator-reported historical live results:

- Visitor text, image, and video submission testing was completed on staging.
- Signed GCS video upload verification was completed.
- Moderator preview and approval testing was completed.

Limitations that remain open:

- Exact image upload object verification was not completed.
- Signed URL and privileged IAM access paths are separate from the direct client Storage rules tests.
- Report form submission and moderator resolve/dismiss on staging are not marked complete in this record. No specific supporting evidence for that workflow was accepted here.

## Firestore live security matrix

Operator-reported historical live result, Phase 2.6B:

- Run ID: `20261229T121710-76d4393d`
- Date: 2026-12-29
- Result: **30/30 PASS**
- 5/5 positive controls passed
- 21/21 unauthorized authenticated operations denied
- 4/4 signed-out operations denied
- Journal state after cleanup: `cleaned`

This result covers the tested Firestore operation matrix. It is not a proof of every possible client or Admin path.

## Storage live security matrix

Operator-reported historical live result, Phase 2.6B:

- Run ID: `20261230T055738-f34109c6`
- Date: 2026-12-30
- Result: **20/20 PASS**
- Journal state after cleanup: `cleaned`

This result covers the tested direct client Storage operation matrix. Admin-signed URLs bypass Storage rules. Privileged IAM access is a separate path and is not proven by this matrix.

## Temporary harness offline checks

Operator-reported local result: **234/234 PASS**.

| Suite | Checks |
| --- | --- |
| Firestore harness | 45 |
| Storage harness | 19 |
| Storage preflight | 19 |
| Storage auth | 13 |
| Storage IAM | 23 |
| Account-cleanup preflight | 27 |
| Account cleanup | 24 |
| Post-isolation quiescence | 31 |
| Post-deletion final verify | 33 |

These checks ran against temporary scripts outside the repository. They are not repository CI.

## Synthetic fixture cleanup

Operator-reported historical live result: synthetic Firestore and Storage fixture cleanup **6/6**.

- Firestore run `20261229T121710-76d4393d`: three fixtures cleaned; expected-absent probe paths remained absent.
- Storage run `20261230T055738-f34109c6`: fixtures cleaned.

Storage object deletion does not establish permanent physical erasure. Staging Storage soft-delete retention was previously reported as 7 days.

## Disposable-account cleanup and absence verification

Operator-reported historical live results, Phase 2.6B, 2026-12-30:

- Isolation completed at `2026-12-30T07:04:26.420Z`.
- Disposable-account resource cleanup **6/6**: two Auth accounts, two profiles, and two nickname documents.
- Deletion completed at `2026-12-30T07:49:44.219Z`.
- Independent final absence verification: **PASS**.
- Both excluded permanent accounts were preserved.
- Permanent-account existence verification is not a complete audit of every account property.
- Final absence verification was point-in-time.
- Operational quiescence was not absolutely proven.
- No unresolved recovery operations remained.
- Final environment verification: **PASS**.
- Session-scoped `GOOGLE_APPLICATION_CREDENTIALS` removal was confirmed by the operator.

## Protected evidence integrity

Ten protected evidence files were verified unchanged at the final environment review. Hashes are SHA-256. The files themselves are not in this repository.

Firestore run `20261229T121710-76d4393d`:

| File | SHA-256 |
| --- | --- |
| journal | `3739AA42D7179C0BF6D9DDB24BC70D273B73476D4D416AF64432389E1C1CEDB5` |
| manifest | `50EC5FA1CECB6201FE3FC1F9B107B13F0FC3E558A0741E2E2770BA6BF63E34CB` |
| live-test | `C30A21498F85C57E773C6125C64E6FD3EE93127E1A482C174268AD50C57C2024` |
| planned | `6640EDFD2DE62D458E2E4DE14E1A58C8EB5A4D53427E0D62019BC28AF342746C` |

Storage run `20261230T055738-f34109c6`:

| File | SHA-256 |
| --- | --- |
| journal | `7E61C8E07F75447697C12B1828C066DF28FA9FA0FC19CFD1A9B02AAE9B6BAA2A` |
| manifest | `336D7BC7C72F187908AED9B405515571BD22876359C3053C66A0CC8E1F8B8DB9` |
| live-test | `54894ECB2D34B5BCDE8C27DCF2C781809D2EACA10C3525FC6C25CA245E1B6D9A` |
| planned | `829175D6895625063A8B732135752134C60ADC45DAF47781EDA0CA2FA3B91043` |

Account-cleanup evidence:

| File | SHA-256 |
| --- | --- |
| planned | `D287F6EFBDF0B2644778157081FDE2F0E261041201C837E083A6884AF7C20E5F` |
| journal | `BBD8EB91BDAB190EE9DA5B85340E440E6D63868D229DDBB6130D34165BD936BE` |

Do not copy credentials, raw account identifiers, email addresses, signed URLs, access tokens, stream keys, enrollment files, or raw journals into Git.

## Broadcast and later worker checks

Earlier worker playback and private RTMP verification are separate from Phase 2.6B. Phase 2.6B did not retest staging approval-to-broadcast delivery. That delivery path is not PASS in this record.

Staging worker launchers are documented in [broadcast-ops.md](broadcast-ops.md). Staging `obs` mode is not authorization to livestream. Staging `rtmp` is a private or unlisted owner-operated path, not a public launch.

## Limitations and deferred work

These items remain open. They are not upgraded to PASS.

- App Check enforcement is pending. Staging templates keep `APP_CHECK_MODE=off`.
- Staging IAM least-privilege review is pending.
- The staging-only `roles/serviceusage.serviceUsageConsumer` binding is retained for Phase 3 review.
- Storage ACL, uniform bucket-level access, and public access prevention review are pending.
- Authentication and session security hardening are pending.
- Firestore and Storage security tests cover the tested operation matrix only.
- Signed URL and privileged IAM access paths are separate from direct client Storage rules testing.
- Operational quiescence was not absolutely proven.
- Independent final absence verification was point-in-time.
- Storage soft-delete retention does not establish permanent physical erasure.
- Exact image upload object verification was not completed.
- Certain live quota-counter invariance checks were not completed.
- Staging approval-to-broadcast delivery was not retested in Phase 2.6B.
- Monitoring, cost controls, cleanup scheduling, backup restoration, and production infrastructure remain pending.
- A previously reported Google Cloud trial expiration of January 9, 2027 is recorded as that earlier report, not as a freshly verified billing fact. The operator deferred billing continuity review until that date. No billing upgrade is authorized. Billing review is not a Phase 2 closure gate.
- Production deployment and public launch remain **NO-GO**.
