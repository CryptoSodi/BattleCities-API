# Ranked solo verification on a disposable local database

The publisher and worker accept only an explicit loopback PostgreSQL URL for a database ending in `_test` or `_ci`, with `NODE_ENV=test` and no URL options. They have no HTTP entry points. The database starts with no approved content. Neither command enables ranking, payouts, or token delivery.

## Prepare and check the artifacts

Use a reviewed Unity checkout. In the commands below, `$unity` points to that checkout and `$work` is an existing local output directory. Run the Node commands from the API repository. Use only a new, disposable test database with synthetic identities and no real provider credentials.

```powershell
dotnet build "$unity/Tools/ReplayVerifier" -c Release
$dll = "$unity/Tools/ReplayVerifier/bin/Release/net9.0/ReplayVerifier.dll"
$file = "$work/registry.json"
Push-Location $unity
try {
    dotnet $dll --self-test
    dotnet $dll --registry $unity $file
} finally { Pop-Location }
Get-FileHash -Algorithm SHA256 $file, $dll
```

The exporter reads the project bundle version and campaign maps 01 through 35. It resolves default dimensions and constructs the ranked configuration for each of the four tiers with the same code Unity uses.

The local allowlist in `src/config/rankedBundles.js` binds build 1.0.52 to the saved campaign registry and verifier. The publisher verifies the build and both digests before writing. The worker checks the database pair on both evidence reads. Before each ranked simulation it checks the DLL, dependency manifest, runtime configuration and Newtonsoft.Json against SHA-256 pins. The process still requires the matching `BATTLECITY_RANKED_VERIFIER_SHA256`. Keep the host and artifact directory read-only to the worker. File pins do not authenticate the .NET installation or the origin of the saved files.

For a new release, review the source revision, exported registry, all four verifier files and the .NET runtime together. Add a reviewed release in source control and test it on a fresh database before changing the active allowlist. Keep the old bundle for rollback. Rebuilding the DLL can change its digest even for an identical registry. A changed digest requires new approval.

## Run the isolated integration check

Set `BATTLECITY_TEST_DATABASE_URL` to the disposable test database. Use a password via the local test environment. For an empty database, run the bootstrap and migration scripts once. The test installs reviewed-format content temporarily, generates a recording from the simulator, and exercises the real worker. Synthetic delivery records use inert placeholders. The test never loads a signing key or contacts a token provider.

```powershell
$env:NODE_ENV = 'test'
$env:BATTLECITY_STORAGE_MODE = 'postgres'
$env:BATTLECITY_DATABASE_SSL = 'disable'
$env:DATABASE_URL = $env:BATTLECITY_TEST_DATABASE_URL
node scripts/bootstrap-test-database.mjs
node scripts/migrate.mjs
$env:BC_TEST_DLL = $dll
$env:BC_TEST_MANIFEST = $file
node --test --test-concurrency=1 tests/ranked-worker.test.mjs
```

Run this test before installing persistent test content, with no other writers or workers. Its deterministic fixture uses the current stage 1 and seed 1. Review the expected collection tick when changing those assets or simulation rules. The Unity Editor check **Battle Cities / Checks / Replay delivery recovery** intercepts all requests and tests the preparation gate, interrupted claims and archive recovery.

## Local operator commands

For an interactive test, use the same database with migrations through 040. Supply the reviewed lowercase digests as `$manifestHash` and `$verifierHash`. The publisher installs all 140 entries in one transaction. Repeating the same approval is safe. A conflicting pin or revoked entry requires a new reviewed build. Disable a specific content row to exclude its matches from live eligibility.

```powershell
node scripts/ranked-content.mjs $file $manifestHash $verifierHash
$env:BATTLECITY_UNITY_REPLAY_VERIFIER = $dll
$env:BATTLECITY_RANKED_VERIFIER_SHA256 = $verifierHash
node scripts/ranked-worker.mjs --once
```

Omit `--once` to poll until interrupted. The worker leases one job for 90 seconds and runs the simulator outside the database transaction with a 30-second timeout and 64 KiB output cap. It rechecks the lease and evidence before committing a verdict and any pickup tickets together. A mismatch enters `review`. Service errors retry with backoff up to four attempts. A reviewer cannot approve missing or failed evidence. After resolving a service error, requeue only the affected job with unchanged evidence, a cleared lease, zero attempts and state `waiting`. Keep an audit trail.

Keep the web process separate from the worker and publisher. The API can insert a job for a bound match and read its status. Reserve updates to jobs and writes to verdicts and verified collections for the worker. Only the publisher should add approved content and assets. Separate administrative review remains required. This local test uses a disposable owner and does not provision production roles.

## Additional local checks

On a disposable database after migration 040 and a local TypeScript build, run the following from the API checkout. These checks are independent of GitHub. Keep all provider credentials out of the environment.

```powershell
node tests/fixtures/ranked-role-check.mjs
node --test --test-concurrency=1 tests/fixtures/economy-check.mjs tests/fixtures/rollback-check.mjs
```

The role check needs an empty database and a local owner allowed to create roles. It switches between four temporary PostgreSQL roles inside a rolled-back transaction, checks protected writes and executes the admin review route. This checks selected grants, not the complete service permission sets or a deployed database. The admin is the reviewer. The settlement test in `tests/ranked-worker.test.mjs` uses inert receipts and simulated transaction history. The economy check exercises real quote creation, ledger rollback and concurrent confirmations under a local provider simulator. The Windows pointer test adapts junction replacement and uses fake service restarts. The normal Linux tests remain separate.

## Unity Editor integration

Close the Unity checkout first. The fixture refuses databases that already have players. Use a second fresh test database with the same loopback settings and no real credentials. The Editor uses real HTTP requests, the campaign simulator, inventory client, replay archive and submission service. The fixture creates disposable player and admin sessions using test data. For each verified stage it checks player denial and admin approval through the application router and reconciles the recorded reviewer. Any collected ticket gets a deterministic local draw and an inert delivery record. No token provider is contacted.

```powershell
node scripts/bootstrap-test-database.mjs
node scripts/migrate.mjs
node node_modules/typescript/bin/tsc -p tsconfig.json
$env:BC_EDITOR_BIN = "C:/Program Files/Unity/Hub/Editor/6000.6.0f1/Editor/Unity.exe"
$env:BC_EDITOR_PROJECT = $unity
$env:BC_EDITOR_LOG = "$work/UnityRanked.log"
$env:BC_TEST_DLL = $dll
$env:BC_TEST_MANIFEST = $file
node tests/fixtures/ranked-editor.mjs
```

The run uses real elapsed time for two stages and records inventory debits, campaign wins and any collected tickets. It checks the resulting ranked matches and the single fuel consumption. Dispose of the test database after the run. This batch-mode test exercises the Editor and game services without launching a player or driving UI scenes.

## Client contract and limits

- Wallet solo campaigns start at stage one. The fuel route accepts `rankedBuild` and `rankedStage` and offers ranking when the API flag and approved tier agree. Unity passes the same receipt as `fuelRequestId`, checks the owner, active status, build, seed and hashes before tick one, and never silently downgrades a requested ranked start. A direct restart at a later stage, multiplayer, guests and MagicBlock stay unranked.
- Each continuation sends `previousSessionId` in place of a fuel receipt. HTTP 425 keeps tick zero paused while the previous upload and verification finish. A verified win permits one successor, before the parent session expires, with the same owner, wallet, build and tank tier. A retry reuses the issued seed. The verifier computes the carried lives, tank tier, health, upgrades and remaining speed and rapid-fire time. The API compares that state and its configuration hash. No extra fuel is charged. Reviewers must approve earlier stages first. A rejected stage or disabled ancestor excludes its descendants from ranking and monetary eligibility.
- V2 supports equipped inventory alongside fixed tier abilities and seeded map pickups. A ranked use on `/api/economy/powerups/consume` includes `rankedUse` with `sessionId`, the next simulation `tick` and a zero-based inventory `slot`. The API locks the session and inventory, checks the equipped item and inserts the ledger debit and use together. Only one use per tick is allowed. Unity pauses gameplay through ambiguous responses and retries with the original UUID. The verifier derives the effect from the recorded debit and requires the exact tick, type and order in the replay. The recording never includes a spend credential. An interrupted match does not automatically refund an already confirmed consumption. The verifier checks timing, single-player input slots, charge spacing, every checkpoint, terminal tick and the complete result. A recording cannot prove human input, continuous connectivity or absence of automation.
- The worker reconstructs each spawn on the tick after the simulator requests a drop. A physical collection earns one event indexed by its recorded spawn. An automatic application when the map has no free square earns none. `verified_tick` identifies the collection tick. `collected_at` is the database attestation time. The worker never rolls a reward or signs a transfer.
- A BATC draw requires both reward flags at start and at settlement, successful verification and independent match approval. The owner-only replay status returns `competitiveStatus` and outstanding `earnedDrops` with opaque request IDs or existing claim IDs. Tickets expire 30 days after attestation. Issued claims have a separate, shorter lifetime. The server enforces wallet identity, one draw per event and existing budgets. The client retries an outstanding claim, treats HTTP 202 as pending and displays only server-confirmed amounts. Public playback has no claim authority.
- Keep monetary switches off during local operation. The existing live delivery adapter requires production credentials. The integration tests exercise its storage boundary and simulated responses only. No client build, release approval, production data migration or payout authorization is part of these commands.
