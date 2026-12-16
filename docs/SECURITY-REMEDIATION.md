# Battle Cities API security remediation

Review date 16 December 2026. Base revision `aba38cd95d95e2aafd532350f44b40f7e89034a8`. Local changes only. See the [route inventory](API-TRUST-BOUNDARIES.md) for the scope and remaining controls.

## Release decision

**Hold competitive play, gaming payouts and monetary drops.** The new API can serve unranked play and keep purchase recovery running. The [local ranked implementation](RANKED-LOCAL.md) includes an artifact publisher, a verifier that attests collected pickups and Unity client support. The publisher and worker are restricted to disposable local databases. No production integration, client release or real transfer was performed. The safe initial state is an empty registry and no verdicts or events.

The owner reported a successful unsupported result on the previous release, disabled leaderboard payouts, enabled BATC drops and no configured trusted verifier. Source review confirmed the documented trust decisions. Local regression tests exercised the fixes using isolated records. No live status was queried. The example environment has the competition worker and monetary flags off. Verify actual process flags, the saved competition policy, active period policy, queue state and release revision with an operator before any switch. A sample environment cannot establish the live settings.

| Finding and impact | Mitigation and verification |
| --- | --- |
| High. Unsupported or unplayed matches could produce provisional points, standings and personal progression. | Strict stages 1–35, bounded typed facts, zero points on submission. The owner-reported stage 99, score 1,000,000 and win now returns 400 in isolated tests. No new history or high score. |
| High. Pending results reached standings. A separate review had limited prize eligibility. There is no evidence here of an improper payment. | The ranked view supplies competitive standings, progression, windows and high scores. Only competitive standings drive prize allocation. The separate All Time display and profile rank include supported historical and unranked results. They confer no eligibility. Admin approval requires an independent verdict. Old gaming archives and payout delivery are held. A mismatch with a newly frozen board also holds publication and delivery. |
| High. Direct score writes and provisional matches influenced public highs. | PUT player returns 403 for an authenticated player. Primary comes from ranked singles. Secondary returns zero pending a supported verified mode. Stored originals remain available for audit. |
| High. Matching client-defined recordings could not establish fair play. | Bind owner, wallet, recent fuel receipt, seed, tier, stage, version and approved content digests. Require a matched reproduction, independent result and event checks, then an audited human decision. Only a trusted service can supply the independent evidence. |
| High. Monetary issuance and collection lacked independent events. The earlier budget lock covered individual players. | Require a trusted event and separate collection evidence. A transaction-level shared lock serializes the UTC reservation calculation. Count all issued amounts, including expired reservations, conservatively. No automatic replacement of ambiguous transfers. See [PostgreSQL locking](https://www.postgresql.org/docs/16/explicit-locking.html#ADVISORY-LOCKS). |
| Medium. Tracking and some other call sites lacked active limits. Counters reset on restart or saturation. | PostgreSQL sliding windows use hashed keys and bounded hit lists. Tracking allows 30 requests per wallet player per minute. Unknown policies deny requests. File mode refuses new keys at capacity while retaining live limits. |
| Shop payment bypass remains unproven. | Verify the signed quote, wallet, transaction, transfer and memo. Concurrent identical inserts reuse the committed grant. Mismatched signatures or quotes fail. Keep unknown outcomes pending. No real purchase, RPC or broadcast was used to verify payments. |

Browser writes now reject disallowed origins before dispatch. Originless native JSON calls use route authentication. Test requests that lose Origin or Fetch Metadata through proxies before rollout. See [OWASP guidance on CSRF defenses](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html). Generic route, database and integration logs no longer include raw exceptions. Discord interactions have a five-minute timestamp check.

## Client contract

- Older clients send replay settings without a fuel receipt. The updated Unity client includes a receipt for a ranked stage-one start and references the previous verified win for continuations. Existing completed, supported recordings still upload, attach to personal history and retry by replay ID. Unranked results return an ID, zero points and `validationStatus=unranked`. The evidence state is reported separately. A valid submission without any recording returns `saved=false` and no ID. Non-Unity replay IDs are rejected for match attachment. Legacy replay storage and viewing remain available.
- Web, Cherry, Android/Seeker and PSG1 need platform testing before release. Retain the original fuel-consumption request UUID and pass it as optional `fuelRequestId` to the replay-session request. Use a wallet session, an approved release and a debit no older than five minutes. Require `rankedStart=true` before promising competition. Retry with the same receipt after a lost response. Never charge again on retry. No automatic fallback from an invalid ranked request. One receipt permits one start. Each verified win authorizes at most one continuation without a new fuel charge. See [ranked campaign rules](RANKED-LOCAL.md).
- Upload the original complete recording before session expiry and submit matching facts. Require `competitiveStatus=ranked` to display credited points. Preserve a pending or unranked label otherwise. A previously accepted submission may be retried after expiry. The player profile retains recent non-rejected history. Rejected replay evidence remains visible to the owner via replay status.
- Unranked `EconomyClient.cs` rolls use local request IDs and can only yield ordinary drops. The ranked replay service polls owner status after submission and uses only server-issued tickets after review. Keep pending claim IDs until `delivered=true`. HTTP 202 with `status=review` means held. Do not generate a replacement claim. Keep local high scores separate and stop PUT score writes.
- Tests cover native-style cookie requests, Web origins, Cherry bearer exchange and wallet challenge flows at the API boundary. No device, Unity player, browser wallet, signed release or production provider was exercised. Verify all platforms on a dedicated isolated environment, including wallet changes, logout, loss of connectivity after fuel debit or wallet confirmation, replay retries, stale clients and offline recovery.

## Migration and release gates

1. Record the release, non-secret flag values, database migration list, queue counts, outstanding prepared transfers and recovery-worker state. Preserve protected backups and check restore access and retention. Keep the shop quote secret and pending purchase worker intact. Never copy production keys into a test process.
2. Restore a protected copy at 037 on an isolated loopback PostgreSQL 16 instance with an unprivileged clone owner, egress blocked, no live workers and no production credentials. Name the clone with a `_test` suffix. Set `NODE_ENV=test` and point only `BATTLECITY_TEST_DATABASE_URL` at the clone using a protected environment. Run `node scripts/rehearse-gameplay-migration.mjs`. It applies 038 through 040 within a transaction, compares counts and two order-independent row hash totals for all original columns, checks initial eligibility, then rolls back. Hash totals are diagnostics. Retain the protected backup and perform normal reconciliation too.
3. Apply the migration separately to a disposable restore, confirm the expected 040 marker, test staging reads and review locks, query plans and timing on realistic data. The synthetic budget test assumes no existing daily reservations. Use a fresh baseline CI database for that test. The Oracle restore gate uses a read-only eligibility check instead. Keep the existing [checksum and release gate](oracle-deployment.md). The LF-normalized SHA-256 of `038_gameplay_authority.sql` is `6db101d91c501e0d7cb00c0fcbbd011085bf4e839333d5e389ad38be8a0ef9d7`. Recompute against the exact reviewed release. No approval was recorded.
4. Provision separate roles before activation. The API may read approved content and verdicts, insert and bind starts, enqueue a session by ID, read job state, record ranked inventory uses alongside debits, read verified carry state, and read events with column-level update only on `drop_id`. Deny it content, verdict and collection writes. Use a separate owner for tables and views. Limit manifest updates to the publisher. The local worker handles both adjudication and trusted collection. Reserve verdict and campaign win writes, job updates, event creation and collection attestation for its role. Check actual grants, including inherited roles, on the restore.
5. Keep `BATTLECITY_RANKED_STARTS_ENABLED`, `BATTLECITY_VERIFIED_DROPS_ENABLED`, `BATTLECITY_DROP_REWARDS_ENABLED`, `BATTLECITY_LEADERBOARD_REWARDS_ENABLED` and `BATTLECITY_COMPETITIONS_WORKER_ENABLED` at 0 for containment. Review sales of season passes while competition is suspended and preserve already purchased passes. Configure `BATTLECITY_WEB_ORIGINS` as an exact comma-separated HTTPS allowlist per deployment. Review admin and test hosts. No wildcard or implicit production preview origins.
6. After separate operator approval and backup, apply reviewed migrations 038 through 040 before the new binary. These add tables, views, a helper function, a nullable snapshot version, a draw eligibility flag and a verified collection tick. Migration 040 adds receipt and win tables and a unique campaign link. The application requires 040. Record the approved digest under the migration version using the existing protected procedure. Drain old writers. Run a canary with spending disabled. Check migration readiness, authenticated histories, recovery backlog, inventory, referrals, archive holds, response times, rate limits, log redaction and payment uniqueness.
7. Populate the manifest from approved build assets. Pin simulation, build, stage, tier, declared level/config hashes and the canonical SHA-256 from `unityReplayFormat.payloadHash` over actual map and config objects. Exclude debug, experimental and unsupported configurations. Use an isolated, resource-limited verifier with bounded queues, replay hash recomputation, input timing, progression, independent event/receipt checks, version and decision provenance. Matching simulation alone cannot issue a verdict. Review the five-minute closure grace against verification latency. Late decisions may hold frozen boards. Do not activate a prize cycle without reconciliation capacity.
8. Enable ranked starts only after platform acceptance. Enable the event service separately, verify collection timing, wallet ownership and budgets, then review both BATC switches. Reconcile every historical period and outstanding transfer before enabling payout workers. Monitor held snapshots, pending decisions, rate-window growth, lock latency, balance differences, duplicate attempts and provider failures. Stop affected workers on divergence.

## Evidence and correction procedure

1. Open separate case IDs for the suspicious match and the owner's live test. Get the exact result IDs from protected audit evidence. Verify creator, wallet at submission, UTC timestamp, level, score, outcome, release and absence or presence of session, fuel and replay evidence. Never identify a row by score alone. Record the owner's test as an authorized control, separate from any misconduct investigation.
2. Preserve restricted originals and hashes of each result, replay, session, ledger reference, review, legacy primary and secondary high score, season pass, affected cycle and season snapshots, and payout state. Keep secrets and signed bytes out of the case report. Query by scoped identifiers. No account-wide reset, balance reversal or blanket rejection.
3. Generate an impact preview with and without each result under the original season/pass and time rules. Record affected ranks, tie breaks, beneficiaries, progression and prize differences. Legacy scores of 999,999,999 and 888,888,888 are investigation leads. Retain them unchanged. Unknown legitimate best scores stay unresolved until independent evidence supports a correction.
4. Have a second reviewer confirm each ID. Propose a reasoned rejection of the confirmed test result and of any separately proven invalid result through the existing reviewed process. Do not overwrite an existing final decision. Escalate conflicts to a new audited corrective process. Preserve inconclusive records for review.
5. Retain original archived rows and payout policy. Prepare a separately versioned, signed-off corrected snapshot or an explicit historical annotation, with case IDs, before/after hashes, reviewer, date and reason. Do not mark old snapshots current by changing the version alone. Keep disputed archives held until a dedicated correction is approved. Do not recalculate or redistribute paid awards automatically.
6. Reconcile already delivered, prepared, failed, expired and unclaimed drops individually. Verify the original destination, amount, issuance and collection evidence and check the saved signature against authoritative finalized history. Record confirmed deliveries once. Where the result is unknown, keep the claim and original transaction on hold. Legacy entitlements without new event records require a separate reviewed recovery decision. Do not recreate, re-sign or automatically replace transfers.

## Rollback

Disable new ranked admissions, monetary drops and payout workers. Retain all tables added by migrations 038 through 040, the original ledgers, purchase attempts and recovery credentials. Prefer a forward fix. Before reverting the binary, block legacy score writes and unverified match or reward admission at the gateway and hide affected boards. The old binary lacks these checks. Use the existing release-pointer rollback only after those controls are active. Do not restore a pre-release database over new purchases. Reconcile pending purchase and payment records before resuming service.


## Local validation record

TypeScript compilation, a loopback HTTP smoke test and a full Node test run passed. PostgreSQL 16 was started on a temporary loopback port with synthetic data. The rehearsal compared 55 tables at 037, rolled back and applied 038 through the normal migration runner twice. There were 180 passing tests and three Windows skips for Linux release-pointer operations. An earlier mock payout test attempted a default local PostgreSQL connection and was denied authentication. The final run mocked its lookup and confined test connections to the disposable port.

The new concurrency test covered concurrent start retries on one receipt, foreign receipts, changed content, a matched replay without an independent verdict, a verdict awaiting event checks, duplicate reviewer calls, revocation of approved content, four simultaneous 100-unit roll requests with a 200-unit global ceiling, a separate player ceiling, durable limiting across two pools, parallel transfer preparation with inert placeholders, a rolled-back purchase and six concurrent settlements with one fuel grant and one referral accrual. Existing mock tests cover interrupted and unknown wallet flows, time windows, signature and memo checks, and pending recovery. These checks do not certify real settlement or device behavior.

## Changed files

### Configuration and entry points

- [.env.example](../.env.example)
- [src/database.js](../src/database.js)
- [src/index.ts](../src/index.ts)
- [src/middleware/cors.ts](../src/middleware/cors.ts)
- [src/middleware/errorHandler.ts](../src/middleware/errorHandler.ts)
- [migrations/038_gameplay_authority.sql](../migrations/038_gameplay_authority.sql)
- [scripts/rehearse-gameplay-migration.mjs](../scripts/rehearse-gameplay-migration.mjs)

### Request handlers

- [src/routes/cherryChat.ts](../src/routes/cherryChat.ts)
- [src/routes/cherrySession.ts](../src/routes/cherrySession.ts)
- [src/routes/leaderboardHistory.ts](../src/routes/leaderboardHistory.ts)
- [src/routes/magicblock.ts](../src/routes/magicblock.ts)
- [src/routes/player.ts](../src/routes/player.ts)
- [src/routes/presence.ts](../src/routes/presence.ts)
- [src/routes/rankings.ts](../src/routes/rankings.ts)
- [src/routes/ready.ts](../src/routes/ready.ts)
- [src/routes/referrals.ts](../src/routes/referrals.ts)
- [src/routes/replaySessions.ts](../src/routes/replaySessions.ts)
- [src/routes/session.ts](../src/routes/session.ts)
- [src/routes/_helpers.ts](../src/routes/_helpers.ts)
- [src/routes/economy/account.ts](../src/routes/economy/account.ts)
- [src/routes/economy/dropClaim.ts](../src/routes/economy/dropClaim.ts)
- [src/routes/economy/dropRoll.ts](../src/routes/economy/dropRoll.ts)
- [src/routes/economy/purchaseQuote.ts](../src/routes/economy/purchaseQuote.ts)
- [src/routes/economy/purchaseSubmit.ts](../src/routes/economy/purchaseSubmit.ts)
- [src/routes/economy/purchaseTrack.ts](../src/routes/economy/purchaseTrack.ts)
- [src/routes/economy/purchaseVerify.ts](../src/routes/economy/purchaseVerify.ts)
- [src/routes/integrations/nativeOAuth.ts](../src/routes/integrations/nativeOAuth.ts)
- [src/routes/matches/submit.ts](../src/routes/matches/submit.ts)
- [src/routes/players/profile.ts](../src/routes/players/profile.ts)
- [src/routes/replays/unity.ts](../src/routes/replays/unity.ts)
- [src/routes/trading/swap.ts](../src/routes/trading/swap.ts)
- [src/routes/trading/verify-swap.ts](../src/routes/trading/verify-swap.ts)
- [src/routes/integrations/discord/interactions.ts](../src/routes/integrations/discord/interactions.ts)
- [src/routes/integrations/discord/verification.ts](../src/routes/integrations/discord/verification.ts)
- [src/routes/integrations/x/verifyComment.ts](../src/routes/integrations/x/verifyComment.ts)
- [src/routes/integrations/x/verifyFollow.ts](../src/routes/integrations/x/verifyFollow.ts)
- [src/routes/integrations/x/verifyRepost.ts](../src/routes/integrations/x/verifyRepost.ts)
- [src/routes/integrations/x/oauth/callback.ts](../src/routes/integrations/x/oauth/callback.ts)
- [src/routes/integrations/x/oauth/start.ts](../src/routes/integrations/x/oauth/start.ts)

### Services and stores

- [src/services/batcPowerupDrops.js](../src/services/batcPowerupDrops.js)
- [src/services/competitionReadiness.js](../src/services/competitionReadiness.js)
- [src/services/competitions.js](../src/services/competitions.js)
- [src/services/leaderboardRewards.js](../src/services/leaderboardRewards.js)
- [src/services/rankingPayoutDelivery.js](../src/services/rankingPayoutDelivery.js)
- [src/services/rateLimiter.js](../src/services/rateLimiter.js)
- [src/services/sessionIdentity.js](../src/services/sessionIdentity.js)
- [src/services/shopPaymentService.js](../src/services/shopPaymentService.js)
- [src/stores/batcPowerupDropStore.js](../src/stores/batcPowerupDropStore.js)
- [src/stores/competitionStore.js](../src/stores/competitionStore.js)
- [src/stores/matchPrizeReviewStore.js](../src/stores/matchPrizeReviewStore.js)
- [src/stores/matchResultStore.js](../src/stores/matchResultStore.js)
- [src/stores/playerStore.js](../src/stores/playerStore.js)
- [src/stores/rankedStartStore.js](../src/stores/rankedStartStore.js)
- [src/stores/shopPaymentStore.js](../src/stores/shopPaymentStore.js)
- [src/stores/unityReplayStore.js](../src/stores/unityReplayStore.js)

### Automated checks

- [tests/api-boundaries.test.mjs](../tests/api-boundaries.test.mjs)
- [tests/batc-powerup-drops.test.mjs](../tests/batc-powerup-drops.test.mjs)
- [tests/competitions.test.mjs](../tests/competitions.test.mjs)
- [tests/gameplay-authority-postgres.test.mjs](../tests/gameplay-authority-postgres.test.mjs)
- [tests/gameplay-persistence-postgres.test.mjs](../tests/gameplay-persistence-postgres.test.mjs)
- [tests/gameplay-persistence.test.mjs](../tests/gameplay-persistence.test.mjs)
- [tests/guest-wallet-api.test.mjs](../tests/guest-wallet-api.test.mjs)
- [tests/notification-routes.test.mjs](../tests/notification-routes.test.mjs)
- [tests/shop-payments.test.mjs](../tests/shop-payments.test.mjs)
- [tests/unity-replays.test.mjs](../tests/unity-replays.test.mjs)

### Documentation

- [docs/API-TRUST-BOUNDARIES.md](../docs/API-TRUST-BOUNDARIES.md)
- [docs/SECURITY-REMEDIATION.md](../docs/SECURITY-REMEDIATION.md)
