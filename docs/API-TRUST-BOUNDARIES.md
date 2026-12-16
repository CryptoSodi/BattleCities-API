# Battle Cities API trust boundaries

Local source review of the dispatch table at `aba38cd9` and the proposed remediation. All paths below are relative to `/api/`. Braces list alternatives. OPTIONS provides preflight only. The Vercel rewrite and the Node listener share the application dispatcher. Treat all body, URL, cookie, Origin and forwarding values as untrusted input.

## Identity and public reads

| Method and path | Input and authority | State or review boundary |
| --- | --- | --- |
| GET health, ready | Public probes | Readiness checks storage and migration state. Keep error details internal. |
| GET, PUT, POST, DELETE session | Cookie, guest choice, wallet address, nonce and signed message or SIWS response | PUT issues a challenge. POST verifies and consumes it or starts a guest. GET resolves the session and DELETE ends it. Sessions expire after 30 days idle. |
| POST auth/cherry | Launch bearer token, exact Cherry origin | Verify issuer, audience, signature and validity. Bind stable Cherry ID and wallet per session. The API returns a bearer session. |
| POST auth/cherry-chat | Cherry session | Scoped chat token. Check audience, expiry and key rotation operationally. |
| GET, PUT player | Session | Verified progression and high score on read. Direct score writes refused. Stored historical highs remain intact. |
| GET players/{playerId}/profile | Public player ID and page | Public wallet, dates, All Time display totals, reviewed season totals and high scores, recent non-rejected claims with review state. Review data minimization and consent for public history. |
| GET players/{playerId}/profile/matches/{matchId}/replay | Public IDs | Playback requires the matching player, attached result and non-rejected recording. Public playback includes inputs. |
| GET, POST, DELETE presence | Visitor cookie, optional session, client ID and activity | Counts and expiring heartbeats. Never a match or payment receipt. |
| POST notifications/devices | Device token, platform and permission, optional session | Upsert or relink device. Review proof of token possession and logout/unlink behavior. |
| GET, POST referrals | Wallet session, code/link or prompt action | Permanent attribution. Refuse self-referral and conflicting changes. Verified purchase accrual is unique by payment. Multiple wallets per human remain an abuse risk. |

## Gameplay and standings

| Method and path | Input and authority | State or review boundary |
| --- | --- | --- |
| GET, POST replay-sessions | Player session, ID or declared build, content, mode, tick rate, optional fuelRequestId or previousSessionId | Server seed, owner and expiry. Each ranked root binds one fuel debit. One verified win can unlock one successor with pinned content and verified carry state. |
| GET, POST replays/unity and GET replays/unity/status | Session owner, recording or ID | Bounded evidence and status. Same evidence retries return the same ID. Reproduction never grants approval. Only the owning wallet receives outstanding tickets for reviewed matches. |
| GET, POST replays and POST replays/validate | Legacy replay cookie, optional player association, claimed inputs, session and completion | Legacy storage and validation stay outside ranked authority. |
| POST matches/submit | Session, stage, score, win, replay ID | Validate schema and compare claims to owned evidence. Zero points pending. No recording means unsaved, unranked compatibility only. |
| GET rankings, seasons/current | Scope and season, optional player | All Time gaming includes supported historical and unranked wallet results for display only. Round and season gaming require independent verification and admin approval. Season gaming also requires a pass. Trading remains separate. Hold earlier gaming snapshots pending reconciliation. |
| GET leaderboard/rewards, leaderboard/cycles, leaderboard/payouts | Cycle, page, player or period filter | Live window, historic snapshot and public payment status. Historical lookup can close elapsed cycles. Never use a submitted score or a payment-history row as payout authority. |
| POST magicblock/session, magicblock/drop | Session, experimental origin, gameplay ID and drop index | Devnet feature gate. Excluded from ranked starts. Confirm external cost ceilings and program ownership before enabling. |

## Economy and trading

| Method and path | Input and authority | State or review boundary |
| --- | --- | --- |
| GET economy/catalog, seasons/pass | Public catalog, optional player | Server pricing and existing pass. A display price grants nothing. |
| GET, PUT economy/account | Session, optional expectedPlayerId, snapshot, loadout | Account lock, refill, ownership, non-increasing synced inventory and fuel. Preserve server balances. Review stale offline decreases. |
| GET economy/ledger, economy/wallet-balance | Session and linked wallet | Own ledger and configured RPC balances. No wallet input grants credit. |
| POST economy/fuel/consume | Session, expected player, request UUID, tier, optional ranked build and stage | Atomic cost, receipt and idempotent retries. One fresh debit can authorize one ranked start. |
| POST economy/powerups/consume, economy/powerups/refund | Owner session, item, type, request and match IDs or ranked session, tick and slot | Ranked consumption binds one equipped debit to one tick. A multiplayer claim or refund cannot use that debit. |
| GET, POST economy/powerups/redeem | Capability probe or multiplayer host receipt, player, item and match | Current Unity hosts present a receipt. Treat match IDs and host identity as untrusted outside this receipt. Do not use this flow as verified competition evidence. Plan authenticated match authorities with participant binding before competitive multiplayer. |
| POST economy/drops/roll, economy/drops/claim | Optional session for regular drops, wallet and server event for BATC, claim ID | A trusted event authorizes a roll, independent collection authorizes delivery. Hold missing evidence, uncertain transfers and expired claims. |
| POST economy/purchase/quote | Wallet, item, currency and optional season | Server selects price, network, mint, payment accounts and validity. Authenticated quote binds payment. |
| POST economy/purchase/track | Wallet, signed quote and optional signature | Persistent recovery registration only. A pending attempt grants nothing. |
| POST economy/purchase/submit | Wallet, quote and signed transaction | Register first, verify signed payment message, retain uncertainty. Never log bytes. |
| POST economy/purchase/verify | Wallet, quote, signature or recovery request | Verify RPC result, time, signer, transfer and memo. Unique signature and quote. Transaction includes grant, ledger and referral. |
| GET trading/tokens | Configured tokens | Public eligibility information. |
| POST trading/swap/quote, trading/swap/execute | Wallet, swap request, quote and signed message | Server swap terms and execution record. Review external market/RPC trust and replay during provider outages. |
| POST trading/verify-swap | Wallet and transaction signature | RPC-derived volume, unique signature, separate execution check for prizes. Mock verification is development-only. |

## Integrations and administration

| Method and path | Input and authority | State or review boundary |
| --- | --- | --- |
| GET integrations/{x,discord}/oauth/{start,callback} | Session, OAuth code and state, redirect origin | Bind provider identity through the original flow. Verify registered callback hosts and trusted proxy forwarding before production. |
| POST integrations/{x,discord}/oauth/native/start and GET integrations/oauth/native/status | Wallet session, return URL, flow ID | State, original session, PKCE and player ownership. Check app-link handling on devices. |
| GET integrations/x/status | Player session | Linked account and task status. |
| POST integrations/x/{verify-follow,verify-repost,verify-comment} | Player, linked social identity, server task and provider evidence | Limit paid checks and verify provider response before granting fuel. Monitor collusion and provider errors. |
| GET, POST integrations/discord/verification and POST integrations/discord/claim-reward | Session, server-issued verification code and verification state | Link and issue eligible one-time reward. |
| POST integrations/discord/interactions | Timestamp, raw body, application signature, user and guild | Check signature and freshness, then guild and code. A timestamp window alone does not deduplicate interactions. |
| GET integrations/discord/verified-users/{discordId} | Service bearer secret | Restricted verification lookup. Keep tokens out of logs. |
| GET admin/{session,overview,players,matches,replays,replays/unity,referrals,pending-purchases} | Allowlisted wallet session and matching player wallet, IDs and pagination | Privileged reporting. Preserve payment recovery state. Review operator separation, session lifetime and audit access. |
| GET, PUT admin/competitions and GET, PATCH admin/site-settings/live-users | Admin wallet, configuration | Validate settings and review monetary policy separately from runtime flags. |
| GET, POST admin/match-reviews | Admin wallet, result ID, decision and reason | Immutable reviewer decision. Acceptance requires independent verification. |
| GET, POST admin/notifications and POST admin/notifications/test | Admin wallet, recipient, route and content | Validate recipients, payload and opt-in. Tests use mock delivery only. |
| GET, POST admin/x/{repost-tasks,comment-tasks} and DELETE admin/players/{playerId}/x-connection | Admin wallet, task details or player ID | Task administration and unlinking. Audit reward eligibility on relinking. |

## Operational checks still required

- Confirm that all production entry points apply the same browser-write origin checks. Originless native calls still require their route credentials. Verify that the proxy overwrites forwarding headers and restricts Host, request sizes, rates and timeouts. Node caps the overall body at 8 MiB. Match submissions have an 8 KiB parser limit. Test the hosting adapter independently.
- Configure exact HTTPS production origins per deployment. Retain devnet origins only on the test deployment. Check OAuth redirects, credentialed CORS, cookie attributes and native login on physical devices. The admin list is currently maintained in source.
- Limit outbound RPC, social, notification and price-provider destinations. Verify TLS, timeouts, finality, fee-bearing token behavior, denial of service controls and provider failover with sandbox providers. No external providers were exercised.
- Monitor the PostgreSQL limiter's expiry index, cleanup throughput, 429s and write latency. The bounded file-mode fallback is process-local. Edge network limits and durable application limits serve different roles.
- Keep private-key files, session material, signed transactions, full provider errors and payment recovery records out of logs, crash reports and analytics. Review ingress and provider logging separately. Restrict access to the protection and reconciliation tables as described in the rollout guide.
