# Changelog

## Unreleased

## 3.1.0 - 2026-12-17

A minor release: read `qf2` (X-Wing, post-quantum) secrets beside `qf1`.

### Added

- Read `qf2` secrets, the post-quantum format (X-Wing: X25519 and ML-KEM-768), beside `qf1`
  (qfg-71so0.4). A keyset variable may hold `qf1-priv-` and `qf2-priv-` keys together; each value is
  decrypted only with a key of its own format. qf2 needs Node 24.7 or later, found by probing
  `node:crypto` once per process, not by version number. On older Node a `qf2` value fails with the
  new `unsupported_runtime` class and `qf1` values keep working. No new dependency; `engines.node`
  is unchanged.

### Changed

- A `qf2-priv-` entry in a keyset variable is now parsed instead of skipped, so a malformed one (a
  bad paste) makes the whole keyset `keyset_invalid`, including its `qf1` values. Check that each
  `qf2-priv-` entry is whole (52 characters) before upgrading. `qf3-priv-` and later entries are
  still skipped with a warning.
- `key_not_held` messages mark each held fingerprint with its format once the keyset holds a `qf2`
  key. A `qf1`-only keyset's message is unchanged.

## 3.0.0 - 2026-12-14

A major release: the old `decryptWith` secrets format is removed, and getters no longer throw while
`init()` is still running.

### BREAKING

- Removed the old secrets format, `decryptWith` (qfg-8seuf.29.8). Secrets are `qf1` values in
  `secrets/` only. Removed: the `Value.decryptWith` field; the `"decryptWith"` member of
  `RawDependencyType` (now just `"providedBy"`) and the decryptWith dependency `getRawMatch`
  reported; the `encrypt`, `decrypt` and `generateNewHexKey` exports and the `encryption` namespace;
  the `decryptWith` field of the CLI-compat `ConfigValue`; and the `"decrypt_with_not_supported"`
  error code. A stored value that still carries a `decryptWith` field is no longer an error: it is
  read like any other value with an unknown field.
- Getters called while `init()` is in flight, including all of `onInitFailure: "wait"`, return the
  default you pass instead of throwing `[quonfig] Not initialized. Call init() first.`
  (qfg-8seuf.29.18). With no default, `onNoDefault` applies exactly as for a missing key. Each key
  logs one warning, "serving default: client not ready". `keys()` returns `[]`, and `rawConfig` and
  `getRawMatch` return `undefined`. A getter called before `init()` was ever called still throws.
  `isEnabled` (false) and the `*Details` getters (`PROVIDER_NOT_READY`) are unchanged.

### Added

- A keyset environment variable may hold private keys of a newer secret format (`qf2-priv-...`, any
  `qfN-priv-` with N above 1). They are skipped with one warning that names the keyset, the entry's
  position and its version, never the key; the `qf1-priv-` keys beside them keep working. A variable
  that holds only newer keys fails a `qf1` read with `key_not_held`. Any other entry that is not a
  `qf1` private key is still `keyset_invalid`. This is the first release that is safe to hold a qf2
  key (qfg-0wbpl.3, qf1 spec 6.2).
- `Resolver` takes an optional third constructor argument, a `warn` callback for warnings raised
  while resolving.

### Upgrading from 2.x

- If you import `encrypt`, `decrypt`, `generateNewHexKey` or `encryption`, remove them: they handled
  only the old format. Create secrets with the `qfg` CLI.
- If you branch on `err.code === "decrypt_with_not_supported"` or on a `"decryptWith"` raw-match
  dependency, remove that branch; neither occurs any more.
- If you relied on a getter throwing while `init()` was pending, check `quonfig.isReady()` instead,
  or `await quonfig.init()` / `waitForReady()` before reading.

### Tests and tooling

- integration-test-data pin bumped to `v2026.12.10` in every workflow, and the generated integration
  tests regenerated from it (decryptWith cases dropped; pre-ready getter cases added).

## 2.3.1 - 2026-12-10

Faster flag and config reads. No behaviour or API change: every getter returns the same values and
sends the same telemetry as 2.3.0.

### Performance

- Faster typed reads, with the same results and the same telemetry (qfg-hcu43.3). On the shared
  benchmark's log-level and targeted-flag scenarios, a read now allocates 55-80% less and runs about
  2-3x faster at default telemetry settings. Measured before (2.3.0) and after, per call, on an M1
  Max: log-level read 1,765 -> 517 ns and ~4.9 KB -> ~0.9 KB at default telemetry (826 -> 326 ns
  with telemetry off); targeted flag 1,643 -> 739 ns and ~4.5 KB -> ~1.5 KB at default telemetry
  (1,001 -> 578 ns off); targeted flag with a listed context 1,177 -> 411 ns. A read no longer
  copies the global context or a `withContext` binding (a per-call context is still copied once per
  read, as before), merges twice on a bound client, splits a property name, copies an all-string
  list or compiles a `PROP_MATCHES` pattern on every evaluation, or builds evaluation records that
  nothing uses. Example-context telemetry no longer deep-copies a context it has already recorded in
  the current hour, and the context-shape collector reads only fields it has not seen. The
  golden-corpus output hash is unchanged, and a differential test checks that flushed telemetry is
  byte-identical with and without the new telemetry fast paths.

### Tests and tooling

No change to the library from these: tests, a benchmark runner and CI only (qfg-hcu43.3).

- Tests: `test/golden-corpus.test.ts` replays integration-test-data's golden evaluation corpus
  (`corpus/golden-v1`, 20,000 cases, 160,000 reads) through the public client with telemetry at its
  default settings, and pins the SHA-256 of this SDK's own outputs (`test/golden/golden-v1.sha256`,
  made on 2.3.0). `GOLDEN_V1_DUMP=<file>` writes the full output stream; differences from the
  corpus's expected outputs go to a report (`GOLDEN_V1_REPORT=<file>`) and never fail the test.
- Benchmarks: `npm run bench` runs integration-test-data's `bench/` scenarios through the public
  typed getters and prints one JSON line per scenario, case, telemetry setting and context mode. Run
  by hand; not a CI gate.
- CI: integration-test-data pin bumped to `v2026.12.09` in every workflow.
- CI: a weekly `Bench` workflow (Monday 10:30 UTC, and on demand) runs `npm run bench`, keeps the
  JSON lines as a 90-day artifact, writes a table to the run summary and posts the headline numbers
  to Slack. It never gates a PR (qfg-hcu43.8).

## 2.3.0 - 2026-11-30

Secrets in the `qf1` format (qfg-8seuf.8, qfg-8seuf). Store secrets in your workspace's `secrets/`
directory with the `qfg` CLI, set the keyset environment variable in your runtime, and read them
with the normal getters: `getString("stripe.webhook.secret")` returns the plaintext.

### Added

- Secrets: documents in the workspace's `secrets/` directory (type `secret`) are decrypted on read
  with X25519, HKDF-SHA256 and AES-256-GCM. Private keys come from the environment variable named by
  each value's keyset (`QUONFIG_KEYSET`, `QUONFIG_KEYSET_<NAME>`); the key is found by its
  fingerprint. Parsed keysets and decrypted values are cached, and re-derived when the keyset
  variable's value or the stored ciphertext changes. See the README "Secrets" section. (qfg-8seuf.8)
- Datadir mode loads `secrets/` after `configs/`, `feature-flags/`, `segments/` and `log-levels/`,
  so a secret replaces a same-key document in `configs/`. A file in `secrets/` that is not a secret
  document is skipped with one warning naming its path (startup does not fail, since earlier
  releases never opened `secrets/`); `configs/` and the other directories are unchanged. Over the
  wire, `type: "secret"` entries behave like configs for every getter.
- A value that cannot be decrypted fails only that read (your default, else `onNoDefault`), never
  startup. Its error message starts with `qf1 <class>:` and names keysets and fingerprints, never
  key material, the payload or the plaintext. The encrypted string is never returned as the value.
- Telemetry reports secret evaluations with type `secret` and redacts the value over the stored
  encrypted string, as for any confidential value.
- Every secret read failure has `err.name === "QuonfigDecryptionError"` and an `err.code` (the qf1
  class, or `"decrypt_with_not_supported"`).
- `ConfigTypeString` gains `"secret"` and `ConfigType` gains `Secret`. `Resolver.resolveValue` takes
  two optional trailing arguments: the config type and the stored value object (the cache key for
  decrypted secrets).

### Changed (behaviour change)

- Old-format (`decryptWith`) values no longer decrypt. A value that carries `decryptWith` (any value
  other than absent, `null` or `""`) is not decrypted and its key config is never read. The read
  fails with a `QuonfigDecryptionError` whose `code` is `"decrypt_with_not_supported"` and whose
  message mentions `decryptWith`: the getter returns your default, else `onNoDefault` applies (the
  default `"error"` throws that error; `"warn"` and `"ignore"` return `undefined`), and the
  `*Details` getters report `reason: "ERROR"` with `errorCode: "GENERAL"`. The stored value is never
  returned. Move those values to `secrets/` with the `qfg` CLI before upgrading. `getRawMatch` is
  unchanged: it never decrypted and still reports `decryptWith` dependencies. (qfg-8seuf.8) Approved
  as a minor by Jeff (qfg-8seuf.8, 2026-11-30; prod corpus scan 2026-11-30: 0 customer workspaces
  hold decryptWith values).

### Minimum version for secrets

- Workspaces that store secrets in `secrets/` need `@quonfig/node` 2.3.0 or newer, in both API
  (delivery, `sdkKey`) and datadir mode. Older releases do not read `qf1` secrets: over the wire
  they return the encrypted `qf1:...` string as the value, with no error, and in datadir mode they
  never open `secrets/` (a secret-only key is missing; a key that still has an old `configs/` copy
  is served from that copy). Upgrade every backend that reads a secret before you create it.
  (qfg-8seuf.8)

### Deprecated

- `encrypt`, `decrypt`, `generateNewHexKey`, the `encryption` namespace, the `Value.decryptWith` and
  `ConfigValue.decryptWith` fields and the `"decryptWith"` member of `RawDependencyType`. They
  handle only the old format and still work; they may be removed in a future major. (qfg-8seuf.8)

## 2.2.1 - 2026-11-12

Documentation-only patch (qfg-csepk). No runtime change.

- `inContext` JSDoc no longer says it is "removed in 2.0.0". It is a deprecated alias for
  `withContext`, kept in 2.x.
- `configFetchTimeoutMs` JSDoc now says what it bounds: the sequential fetch path only. The initial
  fetch and fallback polls use the hedged path, bounded by `configFetchHedgeDelayMs` and
  `configFetchHedgeAbortMs`.
- The `namespace` option is marked `@deprecated`. The SDK never read it, so setting it has no
  effect.
- Removed internal tracker IDs and old-version history from the JSDoc in the published types.

## 2.2.0 - 2026-10-29

Malformed data now has its own error code (qfg-wg1n). Error path only: a well-formed value resolves
exactly as before.

### Changed (edge-case behaviour change, minor)

- The `*Details` getters and `evaluateDetails` report a value that does not parse as its declared
  type with the new error code `PARSE_ERROR`, where they reported `TYPE_MISMATCH` before. This
  covers a malformed stored int, double or duration and an ENV_VAR value that cannot be converted
  (for example `twelve` for an int config). The value is still absent and the reason is still
  `ERROR`, so your default applies as before. Only the error code changes. Reading a config as
  another type is still `TYPE_MISMATCH`, and an unset ENV_VAR or a decryption failure is still
  `GENERAL`. `EvaluationErrorCode` gains `"PARSE_ERROR"`. The plain getters (`getNumber` and the
  rest) are unchanged.
- Upgrade note: code that compares `errorCode` with `"TYPE_MISMATCH"` to detect a malformed value
  should compare with `"PARSE_ERROR"`. `@quonfig/openfeature-node` 3.3.0 and later pass the new code
  straight through as OpenFeature `PARSE_ERROR`; 3.2.x and earlier report it as `GENERAL`, so
  upgrade the provider to 3.3.0 with this release.

### Fixed

- Console log lines from the default logger no longer read `[quonfig] [quonfig] ...`; the prefix
  appears once. A logger you supply sees the same messages as before. (qfg-nsqn)
- Added a live-server regression test that `connectionState()` is `initializing` (not
  `disconnected`) while a 200 SSE response has sent no frame yet. The behaviour itself shipped in
  2.0.0 (qfg-j600). (qfg-rzgo)

## 2.1.0 - 2026-10-29

### Added

- `evaluateDetails(key, contexts?)` reads a config's value in its stored form, for example a
  duration's ISO 8601 text (`"PT90S"`) exactly as stored, where `getDuration` returns milliseconds.
  It reads any config type, with the same `reason`, `variant`, `flagMetadata` and telemetry as the
  `*Details` getters, and adds `valueType`, the config's stored type. It does no type check and no
  parsing, so a malformed value is returned as stored for you to validate. It is on `Quonfig` and
  `BoundQuonfig` and never throws. The existing getters are unchanged. It matches sdk-go's
  `EvaluateDetails` and lets OpenFeature providers return a duration's stored text. (qfg-177f)

### Fixed

- A 200 from `/api/v2/configs` that is dropped as older than the installed config, or whose install
  fails, no longer keeps its ETag. A server that repairs the same config version no longer answers
  304 and leaves the client on old config. (qfg-j7ui)

## 2.0.0 - 2026-10-26

The typed-getter contract (qfg-zvyy). Every Quonfig SDK now shares it, and the integration-test-data
matrix (`getter.contract.*`) pins it. If a typed read cannot return a value of the getter's type, it
now returns no value instead of a made-up one, so your default applies.

### UPGRADE to 2.0

1. **No string coercion.** 1.x converted mismatched values with JavaScript rules. `getBool` on a
   stored string `"false"` returned `true`, `getNumber("abc")` returned `NaN`, and `getString` on an
   int returned its text. In 2.0 a value of another type is a type mismatch. A stored `"false"` is
   never a bool, and `"3"` is never a number. Store values with the config type you read them with.

2. **Typed getters take a default.** `getString`, `getNumber`, `getInt`, `getBool`, `getStringList`,
   `getDuration` and `getJSON` take an optional third argument, `(key, contexts?, default?)`. They
   return it when there is no value: a missing key, no matching rule, a wrong type, a malformed
   value, an unset ENV_VAR or a decryption failure. Without a default, `onNoDefault` decides.
   `"error"` (the default) throws the underlying error, and `"warn"` and `"ignore"` return
   `undefined`. `BoundQuonfig` (`withContext`) takes the same default.

   **On default settings a typed read with no default throws.** A client built without `onNoDefault`
   uses `"error"`, so `getBool("k")` with no default throws `QuonfigTypeMismatchError` on a
   wrong-type value, and the malformed-value, unset-ENV_VAR or decryption error on those failures.
   That is the same policy node has always applied to a missing key. To get `undefined` instead (the
   "absent" result other SDKs return), pass a default or construct the client with
   `onNoDefault: "warn"` or `"ignore"`. `isEnabled` is the exception and never throws.

3. **`get(key, contexts, default)` returns the default on a resolution error.** In 1.x an unset
   ENV_VAR or a decryption failure threw even when you passed a default. In 2.0 it returns the
   default.

4. **`isEnabled` never throws.** It returns `false` for a missing key, a flag with no matching rule,
   a non-bool value (a stored string `"true"` is not a bool), an unset ENV_VAR, a decryption
   failure, and a call before `init()`. In 1.x a present flag with no matching rule, a resolution
   error, or a call before `init()` threw under the default `onNoDefault: "error"`.

5. **Numbers convert only when exact.** `getNumber` reads int and double configs. The new `getInt`
   reads an int, or a double that is a whole number within ±(2^53-1) (`3.0` becomes `3`). `3.9`,
   `1e300` and `2^53` are type mismatches for `getInt`, which never truncates. A malformed stored
   int or double (for example `"twelve"`) is no value, where 1.x returned `NaN`.

6. **Narrower getters.** `getNumber` and `getNumberDetails` no longer read duration configs (use
   `getDuration`). `getJSON` and `getJSONDetails` no longer read string_list configs (use
   `getStringList`).

7. **One warning per key.** A type mismatch, a malformed value, an unset ENV_VAR or a decryption
   failure logs one WARN per key per client. It names the key, never the value. `isEnabled` also
   logs once per key when it returns `false` for a missing key or no matching rule, except under
   `onNoDefault: "ignore"`. The malformed-duration warning is now this warning. An `isEnabled` call
   before `init()` logs its own once-per-key warning, which does not suppress a later read-failure
   warning for that key.

8. **A wrong decryption key now degrades to your defaults** with one WARN per key, instead of
   throwing from reads that pass a default. If that must be fatal, read the secret without a default
   on a client with `onNoDefault: "error"` (the default). The getter then throws the decryption
   error.

### Added

- `getInt(key, contexts?, default?)` on `Quonfig` and `BoundQuonfig`.
- `QuonfigTypeMismatchError`, thrown by a typed getter on a wrong-type value under
  `onNoDefault: "error"` with no default. Its message is
  `Config "<key>" has type <stored>, expected <requested>`.

### Changed

- The `*Details` getters never coerce. A wrong-type or malformed value reports `reason: "ERROR"`
  with `errorCode: "TYPE_MISMATCH"`. A malformed ENV_VAR value also reports `TYPE_MISMATCH`, where
  1.x reported `GENERAL`. An unset ENV_VAR or a decryption failure still reports `GENERAL`.
- A malformed stored int, double or duration that is read with no default throws
  `[quonfig] Config "<key>" has a malformed <type> value` under `onNoDefault: "error"`.
- A bool config whose stored value is not a JSON boolean (for example the string `"false"`) is a
  malformed bool for every read, including the untyped `get()`. 1.x returned `!!value`, so `"false"`
  read as `true`.

### Tests

- The integration-test-data pins move to `v2026.10.26`, the typed-getter contract matrix plus the
  node generator fix (`INT` reads go through `getInt`, and the malformed stored int/double message).
- New `test/typed-getter-contract.test.ts` covers once-per-key logging, `isEnabled` on a flag with
  no matching rule, `BoundQuonfig` defaults, the Details error codes and the ±(2^53-1) edges.

## 1.10.0 - 2026-10-23

### Minor

- **UPGRADE: size caps** (ITD "Rule — size caps", qfg-6vno.20.3). One SSE event is capped at 4 MiB
  (4,194,304 bytes), counted while the stream is read, so an event with no line terminator is
  bounded too. Over the cap the connection is a failed attempt: backoff grows, the client does not
  report `connected`, and the fallback poller takes over; later connections that deliver only a
  keepalive do not report `connected` until an SSE envelope installs. One WARN per oversized episode
  (redacted stream URL and the cap in bytes), repeats at DEBUG. A 200 body from `/api/v2/configs` is
  capped at 16 MiB (16,777,216 bytes): a `Content-Length` over the cap fails before reading, else
  the read stops at the cap. Over the cap the leg fails like a 5xx (nothing installed, no ETag
  stored, `lastSuccessfulRefresh()` does not advance). A non-2xx body is read for at most 1 KiB and
  the rest is cancelled; the deprecated `Transport.postTelemetry()` WARN now carries at most 1 KiB
  of the error body. The caps are constants, not options.
- **UPGRADE: callback errors are not worker restarts** (ITD contract Test 5, qfg-6vno.27). A throw
  from `onConfigUpdate` or `onSSEConnectionStateChange`, or a rejected promise from an async one, is
  caught and counted in the new internal `quonfig_sdk_callback_errors_total{callback}` counter
  (`on_config_update` / `on_connection_state_change`). It no longer counts toward
  `worker_restart_total{layer="1"}`, which now counts only real SSE worker restarts. A throwing
  `onSSEConnectionStateChange` is now logged at ERROR (was WARN), with the error and its stack, like
  `onConfigUpdate`; the `onConfigUpdate` line drops its duplicated `[quonfig]` prefix. Everything
  else (connection state, `lastSuccessfulRefresh()`, later envelopes) is unchanged.
- **Size caps follow-up** (qfg-6vno.20.3). An oversized `/api/v2/configs` body now logs one WARN per
  oversized episode per HTTP leg (redacted URL and the 16,777,216-byte cap), with repeats at DEBUG,
  instead of a "Fallback poll error" WARN on every poll. The episode ends when an envelope installs
  from that leg. The telemetry reporter now reads at most 1 KiB of a response body; it read the
  whole body and then kept the first 1 KiB.
- `sseFailedOverToSecondary()` now reads the SSE stream leg the client actually holds. It returned a
  constant `false`, so a regression that repointed the stream to a secondary host could not show up.
  It still returns `false` in every supported configuration: SSE stays on the primary stream.
  (qfg-6vno.2)

### Patch

- Client construction no longer throws when `os.homedir()` fails (HOME unset and no passwd entry, as
  in some containers). Dev context is skipped instead, matching sdk-go. (qfg-za5s)

### Tests

- Chaos harness: the probe reads `connectionState()`, `fallbackPollerActive()` and a new internal,
  test-only `supervisorCounters()` hook (SSE connect attempts and Layer 1 restarts) from the SDK
  instead of tracking its own state, so it can no longer report the non-contract `reconnecting`.
  `worker_restart_total{layer=2}` is SKIPPED with a reason (sdk-node has no layer-2 restart). An
  unknown or failed inject, clear or process action now fails the scenario. Chaos and failover ITD
  pins move to `v2026.10.21.1` (the init-failure scenario 00 and the f01/f04 `sdkLog` rows are
  implemented), and CI fails when the three ITD pins differ. (qfg-6vno.2, qfg-6vno.7)
- ITD pins move to `v2026.10.22.2` (size caps Test 10, callback-errors Test 5, chaos scenario 10
  asserts `callback_errors_total`). The chaos probe reads `quonfig_sdk_callback_errors_total` with a
  `callback` label. (qfg-6vno.20.3, qfg-6vno.27)

## 1.9.0 - 2026-10-21

### Minor

- **UPGRADE: `onInitFailure`, readiness API and `QuonfigInitError` (qfg-9p4i.10).** New option
  `onInitFailure: "fail" | "wait" | "continue"` decides what `init()` does when no config has loaded
  by `initTimeout`. The default is `"fail"`, which is what node already did, so most apps need no
  change. What is new or different:
  - `init()` now **retries through blips until `initTimeout`** (jittered backoff 0.5 s doubling to
    30 s) instead of rejecting on the first attempt where both delivery legs fail. A fast failure,
    such as connection refused, now rejects after `initTimeout` (10 s by default) instead of within
    milliseconds. If every delivery leg rejects the SDK key (401/403/404/410), `init()` still
    rejects at once.
  - `init()` rejects with the new exported **`QuonfigInitError`** (`.reason`: `"timeout"`,
    `"unavailable"` or `"unauthorized"`; `.cause`: the last delivery error). Its message names each
    failed host and its error. A hang keeps the `Initialization timed out` text. Code that only
    checks for a rejection is unaffected; code that matched the old raw error type or message
    (`TypeError: fetch failed`, `AuthRejectedError`) should switch to `QuonfigInitError`.
  - `"wait"` keeps `init()` blocking and retrying with no upper bound. `"continue"` resolves at the
    timeout and starts on code defaults (logged at ERROR). Either way the client heals in the
    background.
  - New readiness API: `isReady()` and `waitForReady({ timeoutMs? })`. `waitForReady` rejects with
    `QuonfigInitError` (reason `"timeout"`) when the deadline passes, or (reason `"unavailable"`)
    when the client is closed first.
  - `get*Details` before the client has config now return `errorCode: "PROVIDER_NOT_READY"` (was
    `"GENERAL"`); `EvaluationErrorCode` gains that member.
  - Init logging follows the shared contract: a DEBUG start line, one WARN on the first failed
    attempt, WARN progress every 5 s, then one ERROR at the timeout naming
    `primary=<host>: <error>; secondary=<host>: <error>` and the options. A healthy boot logs
    nothing above DEBUG. The SDK key is never logged.
  - An unknown `onInitFailure` value throws at construction. Node had no older spellings, so there
    are no deprecated aliases.

### Patch

- **`QuonfigInitError.reason` at the init deadline follows the cross-SDK rule (qfg-9p4i.17.12).**
  When `initTimeout` cuts an attempt in flight, including the first, the reason is `"timeout"` only
  if none of its legs has answered; a leg that already failed fast (e.g. primary 503 while the
  secondary hangs) now gives `"unavailable"`, matching sdk-go. A deadline that lands in the backoff
  between attempts no longer starts one extra attempt when the backoff timer fires a millisecond
  early, so the last completed attempt decides the reason.

- **Init-failure conformance with the other SDKs (qfg-9p4i.17.6).** Unreleased behavior from
  qfg-9p4i.10 brought in line with the cross-SDK decisions:
  - `init()` rejects at once as `"unauthorized"` only when every delivery leg answers 401, 403, 404
    or 410 (404/410 were missing). One leg alone never decides it.
  - `QuonfigInitError.reason` is `"timeout"` when the last attempt hung or none completed, else
    `"unavailable"`. A fully blackholed network at the default timeouts now reports `"timeout"` (it
    reported `"unavailable"` because the per-leg hedge abort fired first), and the message describes
    that last attempt rather than an older failure.
  - `initTimeout` of 0 or less (or `NaN`) makes one attempt and then applies `onInitFailure`.
    Before, it meant no deadline, so `"fail"` blocked forever.
  - Init log lines and `QuonfigInitError` (its `cause` included) name hosts and `HTTP <status>`
    only. They no longer carry URL credentials (`user:pass@`) or upstream response bodies; the
    transport's `Unexpected status` error drops the body too.
  - Calling `init()` again after a caught failure joins the background retry instead of starting a
    second retry loop and repeating the init warnings.
  - A client that is not ready (`"continue"`, or a caught `"fail"`) starts SSE/polling and telemetry
    at the decision point instead of at heal, and config arriving over SSE or the poller heals it.
  - Every init log line passes a structured `{ event: "quonfig.init.<name>" }` argument to the
    logger. The default console logger leaves it out.

- **A caught `init()` failure no longer leaves a dead client (qfg-9p4i.2).** Before, if `init()`
  rejected (both delivery legs down, or `initTimeout` elapsed) and the app caught the error and kept
  the client, nothing ever retried and every getter threw `[quonfig] Not initialized` until the app
  called `init()` again. Now the client keeps retrying in the background (jittered backoff 0.5 s
  doubling to 30 s; the auth-probe period after a 401/403), heals on the first successful fetch,
  logs `[quonfig] init recovered: ...` at WARN, and starts SSE/polling and telemetry as a normal
  init would. Until it heals, `get(key, ctx, default)` returns the default, `isEnabled` returns
  `false`, and a getter without a default follows `onNoDefault`. `init()` still rejects exactly as
  before, and `close()` stops the retry loop. Getters called before any `init()` still throw.

## 1.8.0 - 2026-10-20

- **UPGRADE: SSE reports `connected` at the first frame, not at the 200 response (qfg-goi1.10.9).**
  A stream connection now counts as connected, for `connectionState()`,
  `onSSEConnectionStateChange`, the reconnect backoff and the fallback poller, only after it
  delivers its first valid frame: a config envelope or a keepalive. Before, it counted as soon as
  the 200 response headers arrived.
  - Against Quonfig's servers the headers and the first frame arrive together, so you should see no
    difference.
  - Behind a proxy or server that sends 200 headers early, `connected` is reported when the first
    frame arrives: at most one keepalive interval (30 s) later.
  - A connection that closes before any frame is now a failed attempt. The reconnect delay grows,
    the client reports disconnected (`onSSEConnectionStateChange` gets `error`; `connectionState()`
    is `disconnected`), and the fallback poller takes over after its usual threshold. If the very
    first connection after boot delivers no frame, the poller engages at once, as for any other
    initial connect failure.

  Before this change, a server that answered 200 and closed at once made the SDK reconnect in a
  tight loop and keep stale config indefinitely.

- **Changed (minor, qfg-goi1.10.40):** the SSE `connected` edge and the reconnect-backoff reset
  moved from eventsource's `onopen` to the connection's first valid frame. eventsource@4 does not
  surface SSE comment lines, so keepalives are detected on the response body the SDK already wraps
  for the read deadline. Keepalives do not advance `lastSuccessfulRefresh()`. No new dependency.

- **Fix: eval-summary telemetry no longer serializes the value on every read (qfg-23uf).** Each
  per-value counter was keyed by `JSON.stringify` of the selected value on every evaluation, so a
  large JSON or string config paid a full serialization per `get()` (about 50us per read for a 60KB
  JSON config). The counter identity is now computed once per installed value, and a repeat read in
  the same telemetry window is a counter increment. Counters and the telemetry payload are
  unchanged.

- **Tests:** supervisor Test 9 (a)-(d), the Test 2 reset amendment and a first-frame parser table
  against a local 127.0.0.1 server (`test/sse-first-frame.test.ts`); integration-test-data pin
  bumped to v2026.10.16.4 (get_or_raise init-timeout cases now use `http://192.0.2.1:1`).

## 1.7.0 - 2026-10-16

Approved as minors under Decision 1 (qfg-goi1.5, 2026-10-09; prod corpus scan: 0 affected criteria):
the timestamp grammar and abbreviated semver changes below, which change who matches.

- **Minor: a rejected SDK key slows down instead of retrying at the normal cadence (auth-failure
  rule, qfg-goi1.10.24).** When a fallback-poll cycle (or a poll with `enableSSE: false`) gets no
  200/304 on any leg and the primary leg answered 401, 403, 404 or 410, the client enters an
  internal auth-failed regime: SSE and the fallback poller stop, and the client sends one fetch
  probe across every leg every 150-300s (uniform, no doubling, never giving up; with
  `enableSSE: false` the wait is the larger of that and `fallbackPollIntervalMs`). It logs one ERROR
  naming the status and host (never the key) in place of that cycle's "Fallback poll error" WARN,
  DEBUG per probe, and one INFO on exit. The first probe that gets a valid 200 or a 304 on any leg
  installs it, leaves auth-failed and restarts SSE from its base backoff; a later rejected cycle
  enters again. `connectionState()` reports `disconnected` while auth-failed (never `falling_back`);
  there is no new state or getter. A primary 503 with a secondary 401, a 200 on any leg, an SSE 401
  on its own, `init()` and `updateIfStalerThan()` never enter; SSE behavior and its log lines before
  entry are unchanged. Pinned by supervisor Test 8 (integration-test-data v2026.10.16), matching
  sdk-go.

  UPGRADE: retry cadence and log levels change after a rejected 401/403/404/410 fetch cycle; a
  revoked key logs one config ERROR.

- **Minor: one strict timestamp grammar for `PROP_BEFORE` / `PROP_AFTER` (qfg-goi1.5.6).** Both the
  context value and the rule value were read with `Date.parse`, so date-only strings
  (`"2020-01-01"`), offset-less strings (read as host local time), free-form strings
  (`"Jan 1 2020"`) and short digit strings (a rule value of `"999"` became the year 999) all parsed.
  A timestamp is now, on both sides, a finite number (epoch ms, truncated), an all-digit string
  (epoch ms), or an RFC3339 string with an uppercase `T` and a `Z` or numeric offset (fractional
  seconds allowed). Anything else does not match. Matches sdk-go, sdk-java and `qfg verify`.

  UPGRADE: pass dates as epoch ms or ISO 8601 with Z/offset (for example `Date.now()`,
  `date.getTime()` or `date.toISOString()`). A context date such as `"2024-11-01"` or
  `"2024-11-01T00:00:00"` now fails `PROP_BEFORE` / `PROP_AFTER` instead of matching.

- **Minor: abbreviated versions in `PROP_SEMVER_*` (qfg-goi1.5.6).** `"2"` and `"2.0"` now read as
  `2.0.0`, on both the context and rule sides, as LaunchDarkly and Statsig do. A `v` prefix is still
  not a version. The exported `parseSemver()` is unchanged (strict SemVer 2.0).

  UPGRADE: changes who matches. A context such as `appVersion: "4.1"` used to fail every
  `PROP_SEMVER_*` rule and now compares as `4.1.0`, so it can start matching.

- **Minor: `getJSON()`, `get()` and `getJSONDetails()` return a copy of a json value
  (qfg-goi1.10.1).** They returned the store's own object, so mutating the result rewrote that
  config for every later read in the process until the next config update. Each call now returns a
  deep copy. Matches sdk-go.

  UPGRADE: may change returned values. A json value is a new object on every call, so code that
  compared two reads with `===`, or that relied on mutating the returned object to change later
  reads, behaves differently. Each call now pays a deep copy (`structuredClone`) of the value; for a
  large json config read on a hot path, read it once and keep the result.

- **Minor: one config that fails to load no longer rejects the whole payload (qfg-goi1.10.1).** A
  delivery payload or datadir envelope with one malformed config entry (for example one with no
  `default`) threw while installing, so the SDK kept the previous configs, or failed `init()`, for
  every key. That entry is now skipped with a WARN naming its key, the rest installs, and the
  skipped key reads as not found (your default, or `FLAG_NOT_FOUND` in `get*Details()`). A payload
  whose every entry fails is still rejected, so it cannot install as an empty workspace. Matches
  sdk-go.

- **Patch: example-context telemetry snapshots the context when it is recorded (qfg-goi1.2.34).**
  The collector kept the caller's context objects until the next flush, so mutating a nested object
  or list after `get()` changed what was sent, and a cyclic value made the whole example-contexts
  event fail to serialize. The context is now copied at record time, following `JSON.stringify`:
  `toJSON()` runs then (a `Date`, or an ObjectId/UUID-like key, becomes its string, so the example
  keeps its identifying key), plain objects and arrays are copied, and `undefined`, functions and
  symbols are dropped. Dropped instead of failing the event: the edge that closes a cycle, values
  nested more than 32 levels deep, and a value whose `toJSON()` or getter throws. BigInt values are
  kept as before. Context shapes already recorded only the field type and are unchanged.

- **Patch: an ENV_VAR coercion error no longer echoes the env var's contents (qfg-goi1.2.31).** An
  int or double config backed by an env var that did not parse threw
  `Cannot convert "<value>" to int`, so a secret such as a connection string reached thrown errors,
  `get*Details().errorMessage` and the OpenFeature provider's logs. The message is now
  `environment variable "<NAME>" cannot be converted to <type> for config "<key>"`, the same
  template as sdk-go and sdk-net, and names only the env var, the type and the key. A malformed
  ENV_VAR duration uses the same message.

## 1.6.0 - 2026-10-09

- **`isEnabled()` on a flag key that does not exist returns false (qfg-goi1.3).** It threw
  `No value found for key "..."` under the default `onNoDefault: "error"`, contradicting its own
  JSDoc. It now returns false under every `onNoDefault` policy, with or without a context (`"warn"`
  still logs the warning). `get()` and the typed getters (`getBool()`, `getString()`, ...) are
  unchanged: a missing key still follows `onNoDefault`. Pinned by the integration-test-data
  v2026.10.07 `enabled.yaml` cases.

- **A rule with `"criteria": null` no longer throws (qfg-goi1.2.5).** api-delivery serializes an
  empty criteria list as `null`. The store already accepted `rules: null`, but a rule with
  `criteria: null` made every `get()` of that key throw `TypeError: criteria is not iterable`, even
  with a default. The store now normalizes `criteria: null` to `[]`, so the rule matches everything,
  the same as an empty list.

- **`init()` no longer keeps the process alive after it settles (qfg-goi1.2.5).** The init timeout
  timer stayed armed after a successful `init()`, so CLI scripts, cron jobs and test runners exited
  `initTimeout` ms (default 10s) late, even after `close()`. The timer is now cleared when `init()`
  settles. Timeout behavior is unchanged.

- **Telemetry no longer throws into `get()`/`isEnabled()` (qfg-goi1.2.5).** A BigInt context key
  (Prisma and some DB drivers return them for `BIGINT` ids) made every evaluation throw
  `TypeError: Do not know how to serialize a BigInt` from the example-contexts collector. Recording
  a context for telemetry is now best-effort: a failure skips that sample (logged once at debug) and
  the evaluation returns as normal. A BigInt in another attribute used to make the whole telemetry
  window fail to serialize, losing its evaluation summaries and context shapes too, and made
  `close()` reject. Now only the example-contexts event is dropped and the rest of the window is
  sent. How BigInt values should appear in telemetry is still open; they are not sent yet.

- **`init()` is safe to call twice and respects `close()` (qfg-goi1.2.5).** A second `init()`,
  either concurrent or after success, opened a second SSE stream and telemetry reporter that
  `close()` never stopped. It now returns the first call's promise. A rejected `init()` is not
  remembered, so catching the error and calling `init()` again still retries. Calling `close()`
  while `init()` was still fetching no longer lets `init()` start SSE, the poller or the telemetry
  reporter afterwards.

- **Decryption requires the full 16-byte AES-GCM auth tag (qfg-goi1.2.5).** Node accepted a
  truncated tag (a 4-byte tag decrypted and only printed a `DEP0182` deprecation warning). The SDK
  always writes 16-byte tags, so valid encrypted values are unaffected; a value with a short tag now
  fails to decrypt.

- **README: SSE reconnection and developer context are described correctly (qfg-goi1.2.5).** The
  "Reconnection behavior" section said reconnection was left to the `eventsource` library (v3) with
  a constant 1000ms delay. The SDK has its own reconnect loop: jittered exponential backoff from
  500ms to a 30s cap, reset on a successful connection, retrying forever. The README also now says
  that a `~/.quonfig/tokens.json` from `qfg login` adds `quonfig-user.email` to every evaluation by
  default, and how to turn that off (`enableQuonfigUserContext: false` or
  `QUONFIG_DEV_CONTEXT=false`). Docs only.

- **Chaos: corpus pin bumped and `server_metric` is reported as SKIPPED (qfg-goi1.1.2).** The chaos
  and failover-chaos workflows now pin integration-test-data `v2026.10.03`, the same tag as the unit
  tests (was `v2026.05.13` / `v2026.06.19.1`). The new tag holds scenario 05's freshness expectation
  for 60s. `server_metric(...)` expectations used to read a stubbed `0`, so `== 0` passed without
  checking anything. They now print `SKIPPED` with the reason: api-delivery exports metrics only via
  OTLP push, nothing in the rig can scrape them, and server lag is covered by the staging drill
  (qfg-47c2.19) and the `QuonfigSubscriberLagHigh` alert. Inside an `AND` the skipped part is
  neutral and the other parts are still enforced. The run ends with a tally of skipped expressions.
  Both workflows also write the api-delivery commit they built (still `main`, on purpose) to the job
  summary. No library change.

- **Chaos: an unknown `sdkMetric` name fails the expectation (qfg-goi1.2.20).** The chaos probe
  returned `0` for a metric name it does not implement, so a typo such as
  `client.sdkMetric('typo_total') == 0` passed without checking anything. The probe now reports
  whether it knows the metric (as sdk-go does), and an unknown name fails with
  `unknown sdkMetric <name>`. Every metric name in integration-test-data `v2026.10.03` is
  implemented, so no current chaos result changes. No library change.

- **Tests: the datadir auto-reload debounce test no longer flakes on slow CI runners (qfg-vnjw).**
  `debounces bursts` rewrote a config file five times with a 5ms sleep between writes and expected
  one reload from an 80ms debounce. On a starved runner (Node 20.19.0 CI) a 5ms sleep can take
  longer than 80ms, so each write reloaded on its own and the test saw 5 callbacks. The debounce was
  working as designed. The test now writes the burst with no await between writes, so it cannot
  outlast the window, and also checks that the one reload saw the final value. A new fake-timer test
  (`datadir-watcher-debounce.test.ts`) covers the timing exactly: events spread across the window
  coalesce into one reload a full window after the last event, an event after a quiet window reloads
  again, and `close()` cancels a pending reload. No library change.

- **Security: confidential ENV_VAR-provided values are no longer sent in telemetry
  (qfg-goi1.2.47).** For a `provided` value the SDK reported the resolved environment variable's
  contents as the evaluation summary's `selectedValue`, even with `confidential: true`, so secrets
  supplied through `ENV_VAR` (DB passwords, API keys) were POSTed to the telemetry endpoint every
  60s. `selectedValue` for a provided value marked `confidential: true` is now a redaction
  (`{"string": "*****<first 5 hex of md5>"}`) computed over the stored descriptor
  (`{"source":"ENV_VAR","lookup":"..."}`), never the env contents. A provided value that is not
  confidential still reports its resolved value, like any other value. The value returned to the
  caller is unchanged. Upgrade if you use confidential ENV_VAR-provided configs.

## 1.5.0 - 2026-10-02

- **Tests: every integration-test-data case now runs through the public `Quonfig` client
  (qfg-2agi.32).** The generated suite used test-only copies of the store/evaluator/resolver, its
  own not-found error and hand-built telemetry records, so bugs in `getDuration`, `isEnabled`,
  `get`'s default, `globalContext`, the telemetry reason, redaction at the `get()` call site and the
  `onNoDefault: "error"` raise all stayed green. Cases now call the typed getter (or `get` with a
  default, or `isEnabled`), pass context tiers through `globalContext` / `withContext` / the
  per-call argument, and assert telemetry on what the real reporter POSTs. No library change.

- **Fixed: an ENV_VAR-provided value now has the same type as a stored one (qfg-2agi.22).** `get()`
  on a duration config provided by an environment variable returned the ISO string (`"PT1.5S"`)
  instead of integer milliseconds (`1500`), which is what a stored duration returns. Int and double
  configs provided by an environment variable now need the whole value to be a number: `"30s"` used
  to read as `30` (`parseInt`/`parseFloat` took the numeric prefix) and now fails coercion like
  `"abc"` already did (`get_or_raise` raises `unable_to_coerce_env_var`). Surrounding whitespace is
  still allowed.

- **Changed (behavior change): a same-named context now replaces the whole earlier one
  (qfg-2agi.35).** When two context tiers both supply the same named context, the newer one replaces
  it wholesale, as the docs ("Adding to and Merging Contexts") have always described. Before, the
  SDK merged them property by property, so attributes from the older tier leaked into the newer one.
  Example: with `globalContext: { user: { email }, team: { key } }`, a call
  `getString(key, { user: { plan } })` now evaluates with `user = { plan }` only, so a rule on
  `user.email` no longer matches; `team.key` still matches because the call did not mention `team`.
  This applies to every tier: the injected `quonfig-user` dev context + `globalContext`,
  `globalContext` + per-call contexts, `withContext` / `inContext`, and nested scopes. If you relied
  on global attributes surviving a per-call context of the same name, pass the full named context in
  the newer tier (for example `{ user: { ...globalUser, plan } }`). This matches sdk-go, sdk-java,
  sdk-net and sdk-python.
- **Tests: integration-test-data DURATION cases now assert through the public `getDuration`
  (qfg-2agi.4).** The generated suite used to read the internal resolver, so a broken public getter
  stayed green. No library change.
- **Fixed: durations follow the one Quonfig grammar, with exact integer milliseconds (qfg-2agi.9).**
  The parser was unanchored with every part optional, so `-PT5S` read as 5000 ms, `xxPT5Sxx` as
  5000, `PT5M3H` as 300000 and `30s` or `garbage` as 0, and fractions were floats (`PT2.01S` gave
  2009.9999999999998). Durations now must match `integration-test-data/tests/duration/grammar.yaml`:
  `P[nD][T[nH][nM][n[.f]S]]` with ASCII digits, at least one component, a fraction (up to 9 digits)
  only on seconds, and at most `P36500D`. Milliseconds are computed exactly and rounded half up
  (`PT2.01S` = 2010, `PT0.0005S` = 1). `PT0.5H`, `PT1.5M`, `P0.5D` and `P1DT` are now malformed.
- **Fixed: a malformed duration value (stored or from an `ENV_VAR`) is no longer served as a number
  (qfg-2agi.9).** `getDuration` returns `undefined` (or throws under the default
  `onNoDefault: "error"`), `get(key, contexts, default)` returns the default, `getNumberDetails`
  reports `reason: "ERROR"` with an `errorCode`, and the SDK logs one warning per key without the
  raw value. The exported `durationToMilliseconds` keeps its `number` return type and returns 0 for
  a malformed string.

## 1.4.0 - 2026-09-28

- **Fixed: a weighted rollout serving its first variant (bucket 0) now reports `SPLIT` (qfg-stbb).**
  The reason check treated the 0-based weighted-value index as "not weighted" when it was 0, so a
  caller landing in the first bucket was reported as `STATIC` (telemetry reason 1,
  `variant: "static"`) and `flagMetadata.weightedValueIndex` was left out. It now reports `SPLIT`,
  `variant: "split:0"` and `weightedValueIndex: 0`. The telemetry `weighted_value_index` field is
  unchanged (still 0-based).
- **Changed (behavior change): a weighted rollout that hashes on a missing property now gives every
  such caller the same variant (qfg-9dxb.8).** When a weighted rollout hashes on a context property
  (for example `user.tracking_id`) and that property is missing from the context (no context at all,
  the named context missing, or the property missing or `null`), the SDK now hashes an empty value,
  the same as when the property is an empty string. Every such caller gets the same variant for that
  flag. Before, they got a random variant on every call. A variant with weight 0 is not served. The
  `get*Details` methods include `hashPropertyMissing: true` in `flagMetadata` when the property is
  missing, and the SDK logs one warning per flag. A weighted rollout with no hash property
  configured still picks a random variant on every evaluation, unchanged. When the property is
  present, users land in the same variant as in 1.3.0.
- **A generation-0 payload no longer overrides a held generation (qfg-9dxb.9).** Once the client has
  installed a payload with a positive `meta.generation`, a later payload with generation 0 (or none)
  is ignored and the client keeps the config it has. In 1.3.0 such a payload always installed, so a
  server with a damaged git store could move the client back to older config. The trade-off: while
  the client holds a real generation, a generation-0 payload is ignored even if its config is newer;
  the client picks that config up when it is next served with a positive generation higher than the
  one it holds. A client that has never seen a positive generation (for example against `qfg serve`)
  still installs every such payload. The ignored payload is not counted as `guardRejected`.
- **Segment and decryption-key reference loops no longer crash `get()` (qfg-9dxb.7).** A segment
  that references itself through `IN_SEG` / `NOT_IN_SEG` (directly or through a chain such as A -> B
  -> A) is now treated as a missing segment at the point where the loop closes: `IN_SEG` is false
  and `NOT_IN_SEG` is true. A confidential value whose `decryptWith` chain loops now fails with a
  normal decryption error, the same as a missing key. Before this, both cases recursed until a
  `RangeError: Maximum call stack size exceeded` was thrown out of `get()`. Behavior matches sdk-go.
- **Reject non-envelope config payloads (qfg-9dxb.3, qfg-4k7d).** A config response must now have a
  `meta` object with a non-empty `version`. Over HTTP, a 200 that fails this check (for example `{}`
  or `{"error":"x"}` from a proxy or WAF) counts as a failed leg: hedging and failover continue and
  its ETag is not stored. Over SSE, such an event is dropped the same way malformed JSON is. Before
  this, such a 200 on an established client threw inside the install path and permanently wedged
  `fetchAndInstall`, the fallback poller and `updateIfStalerThan`. Any other error while installing
  a leg now fails that leg instead of wedging the refresh. `qfg serve` payloads (version and
  environment, no generation) still install.
- **`heldGeneration()` is no longer lowered by an unversioned install (qfg-9dxb.3).** A payload with
  no `meta.generation` (or 0) no longer resets `heldGeneration()` to 0 when it installs; it keeps
  the highest positive generation seen. A later, older versioned snapshot is therefore still
  rejected, so an established client can never go backward.

## 1.3.0 - 2026-09-25

- **Telemetry transport policy (qfg-mol-9u0, qfg-mol-m3c.1).** The telemetry POST timeout goes from
  3s to 15s (`telemetryTimeoutMs`; fetch has no separate connect timeout, so this deadline covers
  connect and TLS too). A failed batch is kept byte-for-byte and resent (no merging, so the server
  dedups a resend of a batch that did land). Resends happen no sooner than 30s after a failure and
  honor `Retry-After` up to 10 min. The retained queue is capped at 5 batches / 2MB / 5 min (oldest
  dropped; a batch larger than the byte cap is never kept). At most one POST is in flight.
  401/403/404 disable telemetry for the process with one ERROR; any other 4xx drops that batch with
  one ERROR. Logging: a failed POST logs at debug, one WARN when data is actually dropped (then a
  summary at most every 10 min), one INFO on recovery. Before this, every failed POST logged a WARN.
- **Flush interval 8s -> 60s** (`telemetryFlushIntervalMs`); the dead adaptive backoff is removed.
  `flush()` still sends immediately when healthy; after a failure it respects the 30s floor and
  `Retry-After`.
- **`close()`** sends the live window once with a 5s deadline and no longer waits on retained
  batches; it never blocks exit.
- **Memory caps:** evaluation-summary keys, context-shape fields (before: context names only) and
  example contexts are capped at 10,000 per window, and the example-context rate-limit map at
  100,000. An existing summary key keeps counting at the cap (before, it stopped counting: a bug).
- **New options:** `telemetryFlushIntervalMs`, `telemetryTimeoutMs`, `telemetryMaxRetainedBatches`,
  `telemetryMaxRetainedBytes`, `telemetryMaxRetainedAgeMs`, `telemetryMaxEvaluationSummaries`,
  `telemetryMaxContextShapeFields`, `telemetryMaxExampleContexts`. Invalid values (non-finite or
  <= 0) fall back to the default.
- The default console logger no longer prints debug lines. A supplied `logger` still receives every
  level.
- Exported classes: `Transport` gains `sendTelemetry()` and `getTelemetryUrl()`;
  `Transport.postTelemetry()` is deprecated (unused by the SDK, behavior unchanged).
  `TelemetryReporter` gains `tick()`, `flush()`, `close()`; `sync()` and `stop()` are deprecated
  aliases, `initialDelay` is read as the flush interval and `maxDelay` is ignored. The collectors
  gain `disable()`.
- `contextUploadMode` default is unchanged (`periodic_example`). No wire change, no removed public
  API, no new dependencies.

## 1.2.1 - 2026-09-14

- **`guardRejected` now counts only a STRICTLY older payload (qfg-rr5b, qfg-bcgf).** The
  reject-older ordering guard drops any envelope that does not advance the held generation, and
  1.2.0 counted every one of those drops as `guardRejected` in the `failover` telemetry event. Most
  of them were not regressions at all: api-delivery re-sends the current envelope on every SSE
  connect, and a config poll returns a full 200 at the same generation whenever the per-leg ETag
  slot is cold (a fresh transport, a reconnect, the fallback poller's engage-time fetch). An
  equal-generation re-delivery is now a silent no-op — still not installed, and it still advances
  `lastSuccessfulRefresh()` exactly where it did before — and only an incoming generation _strictly
  less than_ the held generation is counted, which is the case the `sdk_failover` signal exists to
  alert on ("a leg tried to move us backwards"). The unversioned carve-out (incoming generation
  absent or 0, a pre-watermark server) is unchanged: those snapshots install and are never counted.
  **Expect `guardRejected` to read LOWER on 1.2.1 than on 1.2.0 for the same traffic** — the drop is
  this narrowing, not a change in upstream behavior. Nothing else moved: no wire-shape, ClickHouse,
  or dashboard-query change, no public API change, and no new dependencies. Matches the cross-SDK
  rule shipped in sdk-ruby 1.4.1 and sdk-python 1.4.1.

## 1.2.0 - 2026-07-08

- **`lastSuccessfulRefresh()` now tracks liveness, not just installs (qfg-41nh.11).** The stamp is a
  liveness signal — the last moment the SDK confirmed its config source reachable and its held
  config current — but it previously advanced only on an envelope install. A healthy long-lived
  client parked on 304s (or same-generation payloads) under-reported liveness: the stamp froze even
  though every fetch succeeded. It now also advances on an HTTP config fetch that completed
  successfully WITHOUT installing (a 304 Not Modified, or a 200 the reject-older guard dropped as
  equal-or-older) and on a received-and-processed SSE message that was a guard no-op. Transport
  errors still never advance it. Diagnostic-only accessor; no behavior change to config resolution
  and no new dependencies. Matches sdk-go.
- **Warning when an explicit `apiUrls` disables failover (qfg-41nh.26).** The default (and every
  `QUONFIG_DOMAIN`-derived) `apiUrls` list carries a primary and a secondary leg, and the SDK
  hedges/fails over between them. An explicit `apiUrls` with a single entry silently dropped the
  secondary; the SDK now logs a one-line WARN at init pointing the caller at the fix (pass both a
  primary and a secondary URL). Behavior is otherwise unchanged; no new dependencies. A new README
  "Failover & QUONFIG_DOMAIN" section documents the `QUONFIG_DOMAIN` derivation and the failover
  model.
- **Failover telemetry (qfg-41nh.18).** The SDK now folds failover-behavior counters into the
  existing periodic telemetry flush so the failover dashboards can be built. A new `failover` event
  reports, per flush window: `hedgeFired` (config-fetch cycles where the parallel hedge fired its
  secondary leg), `guardRejected` (installs dropped by the reject-older ordering guard, on both the
  HTTP fetch path and the SSE message path), and `resolvedFromPrimary` / `resolvedFromSecondary`
  (which leg served each successful HTTP install; SSE/datadir installs are not counted). The event
  is additive on the wire — an older telemetry backend strips the unknown field — and is emitted
  only when at least one counter is non-zero, so a steady-state client streaming updates over SSE
  sends nothing. It rides the existing telemetry opt-out (no sdk key, or every collector disabled,
  disables it too). No new options or dependencies; near-zero overhead.

## 1.1.1 - 2026-07-03

- **SSE now survives non-200 responses (qfg-41nh.9).** The SDK owns SSE reconnection instead of
  delegating it to the `eventsource` package, which treats any non-200 response as terminal — a
  single 502 from the edge during a deploy used to kill real-time updates for the process lifetime
  (silently degrading to the 60s fallback poll). Every SSE failure now tears down and recreates the
  connection with jittered exponential backoff (500ms doubling to a 30s cap, retrying forever),
  matching sdk-go. This also replaces the previous constant ~3s reconnect delay on network failures.
  The stream stays pinned to the primary stream URL; there is no rotation.
- **Immediate fetch when the fallback poller engages after SSE loss (qfg-41nh.9).** When the Layer 2
  HTTP poller engages after the 120s disconnect grace window, it now fetches immediately instead of
  waiting a further full poll interval — first data after SSE loss arrives at ~120s (matching
  sdk-go/java/net) instead of ~180s.

## 1.1.0 - 2026-07-01

- **Install-guard carve-out for unversioned snapshots.** A delivery payload whose `generation` is
  absent or `<= 0` (e.g. from a server that predates the generation watermark) is installed by an
  established client rather than rejected as older. Defensive back-compat guard — with servers that
  emit true generations it never triggers.
- **Parallel-failover hedge on the HTTP config-fetch path (qfg-7h5d.1.14).** The init/refresh config
  fetch is now a parallel hedge instead of a sequential primary→secondary failover. The primary
  upstream is fired first; if it answers within the hedge delay (~2s) it wins and the **secondary is
  never contacted** (cold standby, zero extra load on a healthy system). Only if the primary is slow
  past the hedge delay **or** errors fast does the SDK **also** fire the secondary **in parallel**
  (the primary is not cancelled). Whatever arrives is installed through the existing reject-older
  guard, so watermark-max falls out: the higher `meta.generation` wins, a late older payload never
  regresses an established client, and a late newer payload heals forward. `ready()` latches on the
  first successful install; a late-but-newer leg heals forward afterward. SSE is untouched — it
  never fails over and stays pinned to the primary stream.
- **Two new additive options.** `configFetchHedgeDelayMs` (default 2000) tunes how long to wait for
  the primary before also firing the secondary in parallel. `configFetchHedgeAbortMs` (default 6000)
  is the per-leg hard-abort deadline; it must exceed the longest healable primary latency (so a
  late-but-newer primary heals forward rather than aborting) and should be below `initTimeout` (the
  SDK logs a one-time warning at construction if `initTimeout <= configFetchHedgeAbortMs`). The
  existing `configFetchTimeoutMs` is unchanged — it still governs the sequential fetch path.
- **Backward-compatible behavioral notes.** This is a backward-compatible **minor** release;
  existing callers need not set anything. Three observable differences in a fast-both topology:
  - `resolvedFrom()` may now return `"primary"` where 1.0.0 returned `"secondary"` — a fast healthy
    primary wins even when the secondary holds a higher generation, because the hedge never contacts
    the secondary.
  - An extra post-`ready()` config-update callback (`onConfigUpdate`) may fire on heal-forward when
    a late newer leg lands after the first install.
  - ETags are now tracked **per leg** (each upstream has its own `If-None-Match` slot) so a 304 from
    one leg can never mask the other and two in-flight legs cannot race a shared ETag.

## 1.0.0 - 2026-06-06

- **Stable 1.0.0 release.** The Quonfig Node SDK is now declared stable. No API or behavior changes
  from 0.0.37 — this is a coordinated 1.0.0 version stamp across the entire Quonfig SDK family.

## 0.0.37 - 2026-06-02

- **Restore `updateIfStalerThan(durationMs)` for serverless / lambda use (qfg-q612).** Inlines a
  conditional refresh when the in-memory envelope is older than `durationMs`, otherwise no-ops.
  Intended to be called at the top of each request in environments where background timers (SSE,
  fallback poll) are paused while the container is frozen. Returns the in-flight `Promise<void>`
  when a fetch is started, `undefined` when still fresh / already refreshing / running from datadir
  or datafile / closed. Concurrent calls coalesce onto the same in-flight promise. Method existed in
  the original Reforge sdk-node and was lost during the Quonfig rewrite.

## 0.0.36 - 2026-06-02

- **Dev-context injection is now default-on (qfg-bw7g.2).** `enableQuonfigUserContext` is now a
  tri-state (`boolean | null`); when left unset it defaults to **on**, gated solely by the presence
  of `~/.quonfig/tokens.json`. The loader no-ops without that file, so this stays inert in
  production (no token file there). Precedence: explicit `enableQuonfigUserContext` option ??
  `QUONFIG_DEV_CONTEXT` env (`true`/`false`) ?? `true`. Set `enableQuonfigUserContext: false` or
  `QUONFIG_DEV_CONTEXT=false` to opt out. Existing callers that passed `true` are unaffected.
- **Bound the telemetry POST with a timeout so `close()` can't hang (qfg-i2ar).** A slow or stalled
  telemetry endpoint could previously block shutdown; the final flush is now time-bounded.

## 0.0.35 - 2026-05-29

- **Warn when an environment pin is set in delivery (SDK-key) mode (qfg-pinh).** When the SDK runs
  against api-delivery with an SDK key, the environment is determined by the key, so the
  `environment` option (or `QUONFIG_ENVIRONMENT`) is ignored. The SDK now logs a one-time WARN in
  that case so the ignored pin is visible rather than silently dropped. Evaluation behavior is
  unchanged — the pin was already correctly ignored; this only surfaces it. Ships with the
  regenerated delivery-wire test gate covering the decided contract.

## 0.0.34 - 2026-05-28

- **Add `withContext`; deprecate `inContext` (qfg-pccq, sdk-1.0-unification).** `Quonfig` and
  `BoundQuonfig` now expose `withContext(ctx)` and `withContext(ctx, fn)` with identical semantics
  to `inContext`. `withContext` is the canonical implementation across all Quonfig SDKs; `inContext`
  is now a thin forwarder marked with JSDoc `@deprecated`. **No runtime warning** — the Prefab-fork
  lineage means there is heavy existing `inContext` usage and a server-boot log line per call would
  be noise. The `inContext` shim is retained through 1.0.0 and removed in 2.0.0. No behavior change
  for existing callers.

## 0.0.33 - 2026-05-21

- **CI/dependency maintenance release — no functional SDK change.** Pins `integration-test-data` to
  `v2026.05.20` and guards the build against stale generated tests (#14); skips the Chaos CI job on
  Dependabot PRs so dependency bumps don't gate on it (`5e69c38`); and applies three Dependabot
  bumps — `actions/setup-go` 5.6.0 → 6.4.0 (#10), `actions/upload-artifact` 4.6.2 → 7.0.1 (#11), and
  the `@types/node` dev dependency 25.6.0 → 25.9.1 (#12). No public API or runtime behavior change.

## 0.0.32 - 2026-05-20

- **Datadir loader coerces int/double config values to numbers at load time (qfg-38sf.8).** Config
  files store `int` and `double` value fields as JSON strings on disk
  (`{"type":"int","value":"123"}`). The datadir loader (`src/datadir.ts`) now walks the raw parsed
  config document and coerces every int/double Value node — anywhere in the doc (`default.rules`,
  `environment.rules`, `criteria`, `weightedValues`, `variants`) — from a string to a real number
  via `parseInt`/`parseFloat`. On parse failure the original string is left untouched (passthrough,
  no throw). This makes the loaded envelope carry real numbers regardless of who consumes it,
  matching the canonical behavior of `api-delivery` and `sdk-go`, whose loaders already coerce at
  load. The downstream `Resolver.unwrapValue` coercion stays in place as defense-in-depth. No public
  API change.

## 0.0.31 - 2026-05-19

- **Remove dead `collectLoggerCounts` option from `InitOptions` (qfg-phab).** The field was declared
  on `InitOptions` but never referenced anywhere in the SDK — a leftover from earlier work that
  silently accepted user input and did nothing. **Typing-level breaking change**: TypeScript callers
  passing `collectLoggerCounts: true | false` will now get a type error. No runtime behavior change;
  the field had no effect either before or after this release. JavaScript callers are unaffected.

## 0.0.30 - 2026-05-19

- **Opt-in datadir auto-reload (qfg-mol-0kr, qfg-zx3y.1).** New `dataDirAutoReload` option (default
  `false`) makes the SDK watch the configured `datadir` via Node's built-in
  `fs.watch({recursive: true})` and re-read the envelope when files change on disk (editor save,
  `git pull`, build step). On a successful re-read the SDK fires the existing `onConfigUpdate`
  callback — no parallel notification path. Behavior contract: **parse-then-swap** (on JSON parse
  error the previous envelope keeps serving reads and the callback does not fire); **debounced** via
  `dataDirAutoReloadDebounceMs` (default 200ms) to coalesce atomic-rename editor bursts and git-pull
  churn into a single reload; **graceful degrade** — if watch registration fails (read-only fs,
  immutable container) the SDK logs and continues without watching rather than throwing;
  **symlinks** are resolved to their real path at start time (editing the file the link points at is
  detected, atomic flips of the link itself are not); `close()` stops the watcher and clears any
  pending debounce timer. No new runtime dependencies. Datadir mode stays silent until callers opt
  in. README documents when to enable vs. when not to (build-time-embedded artifacts, read-only fs,
  prod paths where reload timing matters).

## 0.0.29 - 2026-05-18

- **Telemetry off by default in fully-local mode.** When the SDK is initialized with `datadir` (or
  `datafile`) and **no** `sdkKey`, the telemetry reporter no longer starts. Previously, an
  open-source / no-account consumer pointed at a local Quonfig workspace would still queue
  evaluation summaries and attempt to POST them to `telemetry.quonfig.com` on every `close()` — a
  guaranteed failure with no destination workspace to attribute the data to. The dogfood path
  (datadir/datafile + sdkKey, used by `app-quonfig` / `api-telemetry` to self-report) is unchanged:
  if a key is present, the reporter still starts. Surfaced while writing the
  `docs.quonfig.com/docs/tutorials/nextjs-typescript-local` tutorial; new regression test asserts
  `postTelemetry` is never called when a datafile is loaded without an sdkKey.

## 0.0.28 - 2026-05-14

- **SSE silent-stall fix (Layer 1, qfg-47c2.7).** The SDK now wraps the `eventsource` library's
  underlying `fetch` with an `AbortController` whose deadline resets on every chunk. If no chunk
  arrives within `sseReadDeadlineMs` (default **90s = 3x the 30s server heartbeat**), the socket is
  dropped and the eventsource library reconnects. Previously the SDK relied on the OS TCP timeout
  (often 2+ hours), so a silent server-side stall could go unnoticed for hours.
- **Polling is now a fallback, not a parallel stream (Layer 2, qfg-47c2.7).** New options
  `fallbackPollEnabled` (default `true`) and `fallbackPollIntervalMs` (default `60000`) configure an
  HTTP poll that **only runs when SSE is unavailable** — either because the initial SSE connection
  failed (DNS, TLS, HTTP error before any successful onopen) or because SSE has been disconnected
  for >= 2x the poll interval (default 120s) without recovering. When SSE recovers (next successful
  `connected` transition), the fallback poller stops. The previous `enablePolling` / `pollInterval`
  options are deprecated and now map onto the new options with a deprecation warning; **the behavior
  changes** — those options previously ran a parallel poller on top of SSE (double bandwidth, no
  reconcile logic). Alpha-phase, no semver hold per resolved Q1 in
  `project/plans/sdk-hardening-and-verification.md`.
- **Boot log.** `init()` now emits a single info-level log line announcing the chosen update channel
  (SSE-with-fallback / SSE-only / polling-only / none) so deployers can see the new default at
  startup.
- **Health getters (qfg-47c2.14).** New public methods `lastSuccessfulRefresh()` and
  `connectionState()` expose diagnostic state for composing custom freshness checks. The aggregate
  `ConnectionState` type (`initializing` / `connected` / `disconnected` / `falling_back`) is now
  exported. Diagnostic only — see the README on why these must not be wired into a k8s liveness
  probe.
- **datadir: exclude `schemas/` and reject empty-key files (qfg-2inx).** Files under a workspace's
  `schemas/` directory are no longer loaded as configs, and a config file whose key is empty is
  rejected with a clear error instead of being silently mis-keyed.
- **Chaos harness (qfg-47c2.7, qfg-47c2.29, qfg-47c2.32, qfg-mzg2).** sdk-node ships a chaos-test
  runner under `chaos/` (invoked via `npm run test:chaos` / `npm run chaos`) that drives the
  cross-SDK scenarios in `integration-test-data/chaos/scenarios/` against the SDK via toxiproxy.
  Scenario 07 switched to proxy-disable instead of the `limit_data` toxic; the runner identifies its
  session to the shared chaos lock; and `scripts/run-chaos.sh` boots api-delivery + toxiproxy and
  tears them down on exit. The chaos smoke suite now runs on every push and PR and gates the release
  workflow.
- **Dependencies.** `eventsource` `^3.0.0` → `^4.1.0`; dev deps `typescript` `^5.3.0` → `^6.0.3`
  (tsconfig gains `types: ["node"]` + `ignoreDeprecations: "6.0"` for the TS 6 lib/baseUrl changes),
  `vitest` `^1.0.0` → `^4.1.6` (CI test-matrix floor raised to Node 20.19.0 for vitest 4's rolldown
  binding), `pino` `9.14.0` → `10.3.1`, `@types/node` `^20.11.0` → `^25.6.0`. CI actions
  `actions/checkout` → v6.0.2 and `actions/setup-node` → v6.4.0.

## 0.0.27 - 2026-05-10

- Expose `variant`, `errorMessage`, and `flagMetadata` on `EvaluationDetails`, plumbing internal
  evaluation metadata (`configId`, `configType`, `ruleIndex`, `weightedValueIndex`, `environment`)
  through to the public details API per the cross-SDK spec
  (`project/plans/openfeature-resolution-details.md`). `configType` values are SHOUTY_SNAKE,
  metadata keys are camelCase, and `environment` is read from `QUONFIG_ENVIRONMENT` (qfg-9dbl).
- Add `isEnabled(key, contexts?)` as the canonical flag-check method on both `Quonfig` and
  `BoundQuonfig`, aligning sdk-node with `@quonfig/javascript` and `@quonfig/react`.
  `isFeatureEnabled` remains as a `@deprecated` passthrough so existing callers (including code
  migrated from the Reforge launch SDK) keep working unchanged (qfg-rp6t).
- Bump `engines.node` floor to `>=20.9.0`. Node 18 hit EOL on 2025-04-30, and 20.9.0 is the
  strictest 20.x floor any installed dep currently requires. CI matrix drops Node 18 and pins the
  lowest entry to 20.9.0 (qfg-y7xh).

## 0.0.26 - 2026-05-07

- Add `IS_PRESENT` and `IS_NOT_PRESENT` targeting operators (qfg-7jnb.3). Both are presence-only
  operators — they take only `propertyName` (no `valueToMatch`). `IS_PRESENT(prop)` resolves the
  dotted path against the merged context and returns `true` iff the path resolves AND the value is
  not `null` and not `undefined`. Empty string `""`, `0`, and `false` are intentionally considered
  present (the question is "is the field set", type-agnostic). Missing intermediate keys in dotted
  paths count as not present. `IS_NOT_PRESENT` is the negation. Exported as `OP_IS_PRESENT` /
  `OP_IS_NOT_PRESENT`.

## 0.0.25 - 2026-05-04

- Fix: start the telemetry reporter in datadir/datafile mode. Previously `init()` returned early
  when `datadir` or `datafile` was set and skipped `startTelemetry()`, so dogfood services running
  in datadir mode silently dropped every eval summary even with a valid sdk key. Surfaced while
  wiring the Quonfig dogfood services (app-quonfig, api-telemetry) to send telemetry from
  `our-config/`.

## 0.0.23 - 2026-05-02

- Fix: throw a clear error when `sdkKey` is empty in cloud mode instead of failing silently
  downstream (qfg-zcsj).
- Fix: align `ApiClient` auth header with the Transport — both now send
  `Authorization: Basic <base64("1:<sdkKey>")>` so REST and SSE auth go through the same code path
  (qfg-ds7v).
- Test: regression coverage for URL fall-through on transport-layer errors (the SDK now retries the
  secondary URL when the primary throws, not just on non-2xx responses).

## 0.0.22 - 2026-05-02

- New `domain` init option that flips api + sse + telemetry URLs in lockstep — mirrors the `domain`
  option added in `@quonfig/javascript@0.0.13`. Resolution order: explicit `apiUrls` /
  `telemetryUrl` > `options.domain` > `process.env.QUONFIG_DOMAIN` > `"quonfig.com"`. Existing
  callers using only the env var or only `apiUrls` are unaffected (qfg-ppuc.3).

## 0.0.21 - 2026-05-02

- `close()` now drains pending telemetry before stopping the reporter, and returns a `Promise<void>`
  instead of `void`. Buffered eval summaries / context shapes that hadn't hit the periodic flush
  window were previously dropped on clean shutdown — they're now POSTed before the timers stop.
  Mirrors the `sdk-javascript@0.0.12` contract (qfg-q3cx) and the Go/Ruby/Python "close drains"
  behavior. Also fixes the OpenFeature provider foot-gun (qfg-vrfm): consumers calling
  `OpenFeature.close()` no longer silently lose telemetry, even without an explicit
  `await provider.getClient().flush()`.
- Migration: existing call sites that did `quonfig.close()` synchronously continue to work but no
  longer block on the drain. To preserve the new behavior, switch to `await quonfig.close()`.

## 0.0.20 - 2026-05-01

- The `X-Quonfig-SDK-Version` telemetry header now reflects the published `package.json` version
  instead of the hardcoded `node-0.1.0` string. A new `scripts/generate-version.mjs` runs in
  `prebuild` to write `src/version.ts` from `package.json`, and a regression test in
  `test/transport.test.ts` asserts the header value matches `package.json` at runtime so future
  bumps can't drift again.

## 0.0.19 - 2026-05-01

- Replace `QUONFIG_TELEMETRY_URL` with `QUONFIG_DOMAIN` derivation: a single env var now governs
  api, sse, and telemetry URLs in lockstep, eliminating the silent prod-telemetry mismatch when
  reading from staging (qfg-3uo8). The explicit `apiUrls` / `telemetryUrl` constructor options still
  take precedence.

## 0.0.18 - 2026-04-27

- Added `getBoolDetails`, `getStringDetails`, `getNumberDetails`, `getStringListDetails`, and
  `getJSONDetails` (with `BoundQuonfig` parity), returning `EvaluationDetails<T>` with `reason` in
  `{STATIC, TARGETING_MATCH, SPLIT, DEFAULT, ERROR}` and an `errorCode` in
  `{FLAG_NOT_FOUND, TYPE_MISMATCH, GENERAL}` on `ERROR`. Lets callers introspect _why_ an evaluation
  returned what it did without a separate API.
- Fix: `selectedValue` redaction now hashes only the value (not the whole row) and uses the
  **first** 5 hex chars of the md5 instead of the last 5, matching the cross-SDK redaction spec. Two
  bugs carried over from the Reforge predecessor.
- Fix: dev-context now reads `~/.quonfig/tokens-<domain-with-dashes>.json` when the SDK is
  configured against a non-production domain, mirroring `cli/src/util/token-storage.ts:14`.
  Locally-authenticated agents pointed at staging now get user-scoped evaluation again (qfg-pj0.9).
- Test: added the `dev_overrides` generated suite covering `quonfig-user.email IS_ONE_OF [...]`
  rules — fires on match, falls through when the attribute is absent (qfg-pj0.7).

## 0.0.17 - 2026-04-26

- Integration test infrastructure: regenerated tests from the unified TS generator and wired
  aggregator-helpers to real telemetry collectors so cross-SDK suites exercise the actual emission
  path. No public API changes.
- Telemetry: emit proto-style wrapper keys in `selectedValue` payloads (matches the wire format the
  server expects).
- Dev experience: dev-context now injects `quonfig-user.email` from `~/.quonfig/tokens.json` when
  available (qfg-pj0.3), so locally-authenticated agents get user-scoped evaluation without manual
  context.

## 0.0.16 - 2026-04-24

- Widen `ContextValue` from the scalar union
  (`string | number | boolean | string[] | null | undefined`) to `unknown`, matching the Reforge
  SDK's public input shape. Callers can now pass loose context objects (e.g. request payloads
  containing `Date`, nullable numbers, enum types) without upfront narrowing — the evaluator
  continues to apply per-operator runtime type checks. Internal storage is unchanged (plain object,
  not Map). Also exports `ContextObj` as an alias for `Contexts` so generated code emitting
  `contexts?: Contexts | ContextObj` compiles against this SDK (the CLI
  `qfg generate --targets node-ts` output was silently broken against 0.0.15 because the narrower
  `ContextValue` type rejected the generator's local
  `ContextObj = Record<string, Record<string, unknown>>`).

## 0.0.15 - 2026-04-22

- Added Winston and Pino ecosystem adapters for drop-in dynamic log levels. Both adapters route
  every emitted record through `quonfig.shouldLog({ loggerPath, desiredLevel, contexts })` — there
  is no up-front "set the logger's level" phase, so per-logger rules update live as Quonfig config
  changes without touching the logger instance.

  ```ts
  // Winston
  import winston from "winston";
  import { createWinstonFormat } from "@quonfig/node/winston";
  const logger = winston.createLogger({
    level: "silly",
    format: winston.format.combine(
      createWinstonFormat(quonfig, "myapp.services.auth"),
      winston.format.json()
    ),
    transports: [new winston.transports.Console()],
  });

  // Pino
  import pino from "pino";
  import { createPinoHooks } from "@quonfig/node/pino";
  const logger = pino({
    level: "trace",
    hooks: createPinoHooks(quonfig, "myapp.services.auth"),
  });
  ```

- Exposed four public functions: `createWinstonFormat`, `createWinstonLogger`, `createPinoHooks`,
  `createPinoLogger`. Formats / hooks are the recommended path; the `*Logger` factories are
  convenience constructors for greenfield use.
- `winston` and `pino` are declared as **optional peer dependencies** — the main `@quonfig/node`
  install stays lean, and subpath entries throw a clear error if the matching peer is missing.
- Added subpath exports: `@quonfig/node/winston` and `@quonfig/node/pino`. The main entry point is
  unchanged.
- `loggerPath` is passed through to `shouldLog` verbatim, preserving the no-normalization guarantee
  from v0.0.14 across the ecosystem adapters.

## 0.0.14 - 2026-04-22

- Added a `loggerKey` option to the `Quonfig` constructor and a new
  `shouldLog({loggerPath, desiredLevel, defaultLevel?, contexts?})` overload on both `Quonfig` and
  `BoundQuonfig`. When `loggerKey` is set (e.g. `"log-level.app-quonfig"`), callers can evaluate
  per-logger log rules by passing a logical `loggerPath`; the SDK injects it under
  `contexts["quonfig-sdk-logging"] = { key: loggerPath }` and evaluates the configured `loggerKey`.
  Because the injected context uses the `key` property, logger paths are auto-captured by the
  existing example-context telemetry and surface in the dashboard with no extra wiring.

  ```ts
  const quonfig = new Quonfig({
    sdkKey: "...",
    loggerKey: "log-level.app-quonfig",
  });
  await quonfig.init();

  // Evaluates log-level.app-quonfig with the logger path in context.
  if (quonfig.shouldLog({ loggerPath: "com.myapp.Auth", desiredLevel: "DEBUG" })) {
    // ...
  }
  ```

- `loggerPath` is passed through without normalization. Native identifiers such as
  `"MyApp::Services::Auth"` reach the config evaluator exactly as written — authors write rules
  against whatever shape they actually log.
- `shouldLog({loggerPath})` throws a clear error if `loggerKey` was not set at init, steering
  callers to either configure `loggerKey` or use the `configKey` primitive.
- `BoundQuonfig` inherits `loggerKey` from its parent; bound contexts are merged with the injected
  `quonfig-sdk-logging.key` at call time.
- Exported a new `QUONFIG_SDK_LOGGING_CONTEXT_NAME` constant (value: `"quonfig-sdk-logging"`) for
  advanced users and test fixtures.

This change is additive and non-breaking: the existing `shouldLog({configKey, ...})` primitive is
unchanged and remains the escape hatch when callers want full control over the config key or don't
want context injection.

## 0.0.13 - 2026-04-22

- BREAKING: `shouldLog({loggerName})` renamed to `shouldLog({configKey})`. Callers must now pass the
  full stored key (e.g. `log-level.my-app`) instead of the bare logger name — the SDK no longer
  auto-prefixes `log-level.`. This matches what users see in the Quonfig UI and aligns with
  sdk-ruby's API.

  Migration:

  ```ts
  // Before
  quonfig.shouldLog({ loggerName: "my-app", desiredLevel: "info" });
  // After
  quonfig.shouldLog({ configKey: "log-level.my-app", desiredLevel: "info" });
  ```

- Removed the exported `LOG_LEVEL_PREFIX` constant (no longer needed).

## 0.0.9 - 2026-04-18

- Added `quonfig.getRawMatch()` plus `RawMatch`, `RawConfigWithDependencies`, `RawDependency`,
  `RawDependencyType`, and `RawEvaluationMetadata` types. Lets callers inspect the matched config
  row (including `decryptWith` / `providedBy` dependency chain) without resolving `ENV_VAR` or
  decrypting ciphertext on the caller's host.
- Fixed tsup DTS build regression in `transport.ts` — typed the fetch init as
  `RequestInit & { cache?: string }` so `dist/index.d.ts` builds and ships with the rest of the
  public API.

## 0.0.3 - 2026-04-02

- Added `quonfig.flush()` and `boundQuonfig.flush()` to force pending telemetry delivery in
  short-lived serverless runtimes.
- Fixed dynamic log level resolution so string config values like `"info"` and `"warn"` are parsed
  correctly by `shouldLog()`.
- Exposed telemetry reporter syncing internally to support manual flushes.
- Added tests covering string log level parsing and telemetry flush behavior.
