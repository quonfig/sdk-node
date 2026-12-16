# @quonfig/node

Node.js SDK for [Quonfig](https://quonfig.com) — Feature Flags, Live Config, and Dynamic Log Levels.

> **Note:** This SDK is stable (v1) and follows [Semantic Versioning](https://semver.org): breaking
> changes to the public API land only in a major (`x.0.0`) release.

## Installation

```bash
npm install @quonfig/node
```

## Quick Start

```typescript
import { Quonfig } from "@quonfig/node";

const quonfig = new Quonfig({ sdkKey: "your-sdk-key" });
await quonfig.init();

// Feature flags
if (quonfig.isEnabled("new-dashboard")) {
  // show new dashboard
}

// Config values, with the default to use when there is no value
const limit = quonfig.getInt("rate-limit", undefined, 100);
const regions = quonfig.getStringList("allowed-regions", undefined, ["us"]);

// Context-aware evaluation
const value = quonfig.get("homepage-hero", {
  user: { key: "user-123", country: "US" },
});

// Bound context for repeated lookups
const userClient = quonfig.withContext({
  user: { key: "user-123", plan: "pro" },
});
userClient.get("feature-x");
userClient.isEnabled("beta-feature");

// Clean up when done
quonfig.close();
```

> **Migrating from earlier releases:** `isFeatureEnabled` is still available as a deprecated alias
> of `isEnabled` — both behave identically. New code should prefer `isEnabled`, which matches
> `@quonfig/javascript` and `@quonfig/react`. `inContext` is likewise a deprecated alias for
> `withContext` — both behave identically; `withContext` is the canonical name across all Quonfig
> SDKs and `inContext` will be removed in a future major release.

## Typed getters

| Getter                                    | Reads                                                   |
| ----------------------------------------- | ------------------------------------------------------- |
| `getString(key, contexts?, default?)`     | string and log_level configs                            |
| `getBool(key, contexts?, default?)`       | bool configs                                            |
| `getInt(key, contexts?, default?)`        | int configs, and doubles that are whole numbers         |
| `getNumber(key, contexts?, default?)`     | int and double configs                                  |
| `getStringList(key, contexts?, default?)` | string_list configs                                     |
| `getDuration(key, contexts?, default?)`   | duration configs, in milliseconds                       |
| `getJSON(key, contexts?, default?)`       | json configs (a fresh copy on every call)               |
| `get(key, contexts?, default?)`           | any config, as its stored type                          |
| `isEnabled(key, contexts?)`               | bool flags; `false` for anything else, and never throws |

Every Quonfig SDK follows the same contract. A typed getter returns a value of its type or "no
value". It returns no value when:

- the key is missing, or no rule matches;
- the config holds another type. There is no string coercion: a stored string `"false"` is not a
  bool and `"3"` is not a number;
- the value is malformed, for example an int config holding `"twelve"` or a duration config holding
  `"30s"`;
- the value comes from an ENV_VAR that is not set, or it cannot be decrypted.

With no value, the getter returns your default if you passed one. If you did not, `onNoDefault`
decides: `"error"` (the default) throws the underlying error (`QuonfigTypeMismatchError` for a wrong
type), and `"warn"` and `"ignore"` return `undefined`. Every case except a missing key or no
matching rule logs one warning per key per client. The warning names the key, never the value.

Numbers convert only when the result is exact. `getNumber` reads an int as it is (`30`), and
`getInt` reads a double only when it is a whole number within ±(2^53-1) (`3.0` becomes `3`). `3.9`,
`1e300` and `2^53` are type mismatches for `getInt`. It never truncates.

The `*Details` getters (`getBoolDetails`, `getStringDetails`, `getNumberDetails`,
`getStringListDetails`, `getJSONDetails`) never throw. They report `reason: "ERROR"` with
`errorCode: "TYPE_MISMATCH"` for a value of another type than the one asked for,
`errorCode: "PARSE_ERROR"` for a value that does not parse as its declared type (a malformed stored
int, double or duration, or an ENV_VAR value that cannot be converted), and `errorCode: "GENERAL"`
for an unset ENV_VAR or a decryption failure.

### Reading a value in its stored form

`evaluateDetails(key, contexts?)` returns any config's value in its stored form, with the same
`reason`, `variant` and `flagMetadata` as the `*Details` getters. A duration comes back as its ISO
8601 text exactly as stored, for example `"PT90S"`, where `getDuration` gives milliseconds. It is on
`Quonfig` and `BoundQuonfig` and never throws.

```typescript
const details = quonfig.evaluateDetails("http.timeout");
// { value: "PT90S", valueType: "duration", reason: "STATIC", variant: "static", flagMetadata: {...} }
```

There is no type check and no parsing, so validate the value yourself. A malformed value such as a
duration stored as `"30s"` is returned as stored, with a success reason. `valueType` is the config's
stored type (`"duration"`, `"string"`, `"json"` and so on). ENV_VAR values and decryption still
apply. A missing key returns `value: undefined` with `reason: "ERROR"` and
`errorCode: "FLAG_NOT_FOUND"`.

**If a bad config must fail hard**, for example a wrong decryption key in production, read it
without a default on a client with `onNoDefault: "error"`. The getter then throws instead of
returning your default.

## Secrets

A secret is a document in your workspace's `secrets/` directory. It is a string config whose stored
values are encrypted in the `qf1` format (`qf1:<KEYSET>:<fingerprint>:<payload>`, X25519) or the
post-quantum `qf2` format (`qf2:...`, the X-Wing KEM: X25519 together with ML-KEM-768). The SDK
decrypts a value when you read it, so `getString("stripe.webhook.secret")` returns the plaintext.
Create and change secrets with the `qfg` CLI; the SDK only reads them.

**qf2 needs Node 24.7 or later.** That is the first Node with ML-KEM in `node:crypto`. The SDK still
runs on Node 20.9 and later and does not check version numbers: it probes once per process whether
`node:crypto` can do ML-KEM-768, SHA3-256 and SHAKE256. Where it cannot, each `qf2` value fails with
`unsupported_runtime` (the message names what is missing and the Node version that has it), while
`qf1` values, including those on the same keyset, keep working.

**Keysets.** Each value names the keyset it is encrypted to, for example `QUONFIG_KEYSET_PROD`. The
keyset name is also the name of the environment variable that holds that keyset's private keys in
your runtime:

```bash
QUONFIG_KEYSET_PROD="qf1-priv-..."              # one key
QUONFIG_KEYSET_PROD="qf1-priv-...,qf2-priv-..." # during a rotation: old and new key
```

- Names match `QUONFIG_KEYSET` or `QUONFIG_KEYSET_<NAME>`, where `<NAME>` is `A-Z`, `0-9` and `_`
  separated parts (`QUONFIG_KEYSET_PROD`, `QUONFIG_KEYSET_CI_2`). The SDK reads only the variable
  that a value names, and never reads a variable whose name does not match.
- Entries are separated by commas. Spaces, tabs, CR and LF around an entry are ignored; any other
  character makes the whole keyset invalid. Order does not matter: the SDK finds the key by its
  fingerprint and never tries keys one by one.
- `qf1-priv-` and `qf2-priv-` keys can sit in one variable, in any order. Each is exactly its prefix
  and 43 base64url characters. A value is decrypted only with a key of its own format.
- A private key of a newer secret format (`qf3-priv-...`, any `qfN-priv-` with N above 2) is
  skipped, with one warning that names the keyset, the entry's position and its version, never the
  key. The keys beside it keep working, so you can add a newer key to the variable before you
  upgrade. Any other entry that is not a valid `qf1` or `qf2` private key makes the whole keyset
  invalid, and that fails its `qf1` values too.
- **Upgrading with a `qf2-priv-` key already in the variable:** releases before qf2 support skip a
  `qf2-priv-` entry, even a truncated one. This release parses it, so a bad paste (a cut-off key)
  that was silently skipped before now makes the whole keyset invalid. Check that the entry is the
  full 52 characters before you upgrade.
- On Node without X-Wing a `qf2-priv-` key is checked for its form only and otherwise left unused,
  with no warning.
- The SDK reads the keyset variable on every secret read. It parses a value once and re-parses it
  only when the variable's value changes; a decrypted value is reused until its stored ciphertext or
  the variable's value changes.

**When a value cannot be decrypted** (the keyset variable is not set, it holds no key with the
value's fingerprint, it is malformed, the value is corrupt, or the runtime's crypto library refuses
X25519, as a FIPS-restricted OpenSSL does, or the value is `qf2` and Node cannot do X-Wing), only
that read fails. Startup does not fail, and other configs and secrets on other keysets still work.
The read behaves like any other unresolvable value: your default is returned, else `onNoDefault`
applies, and the `*Details` getters report `reason: "ERROR"` with `errorCode: "GENERAL"`. The
encrypted string is never returned as the value. The error message starts with `qf1 <class>:` or
`qf2 <class>:` (`keyset_missing`, `key_not_held`, `keyset_invalid`, `malformed`, `decrypt_failed`,
`unsupported_runtime`, ...) and names the keyset and the fingerprints needed and held. It never
contains a key, the encrypted payload or the plaintext.

**Telemetry** reports a secret evaluation with type `secret` and a redacted value (`*****` plus a
short hash of the stored encrypted string), never the plaintext.

**Datadir mode.** A document in `secrets/` replaces a document with the same key in `configs/`. A
`*.json` entry in `secrets/` that this SDK cannot load as a secret (invalid JSON, not an object, no
string `key`, `environments` that is not a list of objects, a `default` that is not an object, or a
directory named `*.json`) is skipped with one warning that names its path, never its content, and
startup goes on; other files and subdirectories are ignored.

**Detecting the error.** Every secret read failure has `err.name === "QuonfigDecryptionError"` and
an `err.code`: the class (`keyset_missing`, `key_not_held`, `unsupported_runtime`, ...). It also
carries `keyset`, `fingerprint`, `held` (fingerprints) or `entry` (a 1-based position) when they
apply. Compare `name` and `code`, not the message text.

**Minimum version.** Secrets need `@quonfig/node` 2.3.0 or newer. Earlier releases do not read `qf1`
secrets. Over the wire (`sdkKey`) they return the encrypted string as the value, with no error. In
datadir mode they never open `secrets/`: a secret-only key is missing, and a key that still has an
old copy in `configs/` is served from that copy. Upgrade every backend that reads a secret before
you create it. `qf2` secrets need the first release with qf2 support (see the CHANGELOG) on Node
24.7 or later; older releases fail a `qf2` value with `unsupported_version`.

## Options

```typescript
new Quonfig({
  sdkKey: "your-sdk-key",        // Required (or set QUONFIG_BACKEND_SDK_KEY)
  apiUrls: ["https://primary.quonfig.com", "https://secondary.quonfig.com"],
                                 // Ordered failover list. Defaults are derived
                                 // from QUONFIG_DOMAIN (see below).
  telemetryUrl: "https://telemetry.quonfig.com",
                                 // Default derived from QUONFIG_DOMAIN.
  enableSSE: true,               // Real-time updates via SSE (default: true)
  fallbackPollEnabled: true,     // Engage HTTP polling when SSE is unavailable (default: true)
  fallbackPollIntervalMs: 60000, // Fallback poll interval in ms (default: 60000)
  sseReadDeadlineMs: 90000,      // Drop SSE socket if no chunk arrives within this window
                                 // (default 90000 = 3x the 30s server heartbeat).
  initTimeout: 10000,            // How long init() retries for the first config, in ms (default: 10000)
  onInitFailure: "fail",         // "fail" | "wait" | "continue" (default: "fail"); see below
  onNoDefault: "error",          // "error" | "warn" | "ignore" (default: "error")
  globalContext: { ... },        // Context applied to all evaluations
  datadir: "./workspace-data",   // Load local workspace directories instead of API
  datafile: "./config.json",     // Legacy local envelope path
  dataDirAutoReload: false,      // Opt in to fs.watch-based re-read in datadir mode (default: false)
  dataDirAutoReloadDebounceMs: 200, // Debounce window for the watcher (default: 200)
  collectEvaluationSummaries: true, // Send evaluation counts (default: true)
  contextUploadMode: "periodic_example", // "periodic_example" | "shapes_only" | "none"
  telemetryFlushIntervalMs: 60000,  // How often telemetry is sent (default: 60000)
  telemetryTimeoutMs: 15000,        // Overall deadline per telemetry POST (default: 15000)
  telemetryMaxRetainedBatches: 5,   // Failed batches kept for resend (default: 5)
  telemetryMaxRetainedBytes: 2097152, // Bytes of failed batches kept (default: 2MB)
  telemetryMaxRetainedAgeMs: 300000,  // Discard kept batches older than this (default: 5 min)
  telemetryMaxEvaluationSummaries: 10000, // Distinct flag/config keys per window (default: 10000)
  telemetryMaxContextShapeFields: 10000,  // Distinct context fields per window (default: 10000)
  telemetryMaxExampleContexts: 10000,     // Example contexts per window (default: 10000)
});
```

See [Telemetry](#telemetry) for what these send and how failures are handled.

## When init() cannot load config

`init()` fetches config from the primary and secondary delivery hosts and retries through blips for
`initTimeout` (10 s by default). If no config has loaded by then, `onInitFailure` decides what
happens:

| `onInitFailure`    | At the timeout                                                                                                                    |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `"fail"` (default) | `init()` rejects with `QuonfigInitError` (`.reason`: `"timeout"`, `"unavailable"` or `"unauthorized"`; `.cause`: the last error). |
| `"wait"`           | `init()` keeps blocking and retrying with no upper bound, and resolves once config loads.                                         |
| `"continue"`       | `init()` resolves and the client starts on your code defaults.                                                                    |

If every delivery host rejects the SDK key (401, 403, 404 or 410), `"fail"` rejects at once instead
of waiting out the timeout.

`initTimeout: 0` (or any value of 0 or less) means one attempt, then the policy: `init()` makes a
single fetch and, if it loads nothing, applies `onInitFailure` at once. It never means "no
deadline"; use `onInitFailure: "wait"` to block until config loads.

`QuonfigInitError.reason` is `"timeout"` when the last attempt hung (no host answered in time) and
`"unavailable"` when it failed with an answer or a fast error. Its message and the init log lines
name each host and its HTTP status, never URL credentials or response bodies.

Calling `init()` again after catching a `QuonfigInitError` joins the background retry: it resolves
when the client heals, or rejects again after `initTimeout`.

The client object always keeps retrying in the background, including after you catch a
`QuonfigInitError`, and heals on the first successful fetch. Until then getters return the default
you pass (or follow `onNoDefault`), and `get*Details` return `reason: "ERROR"` with
`errorCode: "PROVIDER_NOT_READY"`.

**Reads while `init()` is still running.** A getter called after `init()` has started but before
config has loaded (a lazy singleton, a warm-up request, or any time under `onInitFailure: "wait"`)
never throws because of readiness. It returns the default you pass, or, with no default, applies
`onNoDefault` exactly as for a missing key, and logs one warning per key ("serving default: client
not ready"). `isEnabled` returns false, `keys()` returns `[]`, and `rawConfig` and `getRawMatch`
return `undefined`. A getter called before `init()` was ever called still throws
`[quonfig] Not initialized. Call init() first.`: that is a missing `await quonfig.init()`.

```typescript
import { Quonfig, QuonfigInitError } from "@quonfig/node";

const quonfig = new Quonfig({ sdkKey, onInitFailure: "fail", initTimeout: 10_000 });
try {
  await quonfig.init();
} catch (err) {
  if (err instanceof QuonfigInitError) console.error(err.reason, err.message);
  throw err; // let the orchestrator restart the process
}

quonfig.isReady(); // true once config is loaded
await quonfig.waitForReady({ timeoutMs: 30_000 }); // rejects with QuonfigInitError on timeout
```

Under `"wait"`, wire your readiness probe to `isReady()` so the orchestrator holds traffic until
config loads.

## Environment variables

| Variable                  | Purpose                                                                                                                                             |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `QUONFIG_BACKEND_SDK_KEY` | Fallback for `sdkKey` when omitted from options.                                                                                                    |
| `QUONFIG_DOMAIN`          | Domain used to derive default `apiUrls` and `telemetryUrl`. Defaults to `quonfig.com`. Set to `quonfig-staging.com` to point everything at staging. |
| `QUONFIG_ENVIRONMENT`     | Environment name to use in datadir mode (overridden by the `environment` option).                                                                   |
| `QUONFIG_DEV_CONTEXT`     | Set to `false` to stop injecting `quonfig-user.email` from `~/.quonfig/tokens.json` (on by default; see below).                                     |
| `QUONFIG_KEYSET*`         | Private keys for decrypting secrets, one variable per keyset (`QUONFIG_KEYSET`, `QUONFIG_KEYSET_PROD`, ...). See [Secrets](#secrets).               |

Resolution order for URLs (highest wins):

1. Explicit `apiUrls` / `telemetryUrl` option.
2. `QUONFIG_DOMAIN` env var (derives `https://primary.${DOMAIN}`, `https://secondary.${DOMAIN}`,
   `https://telemetry.${DOMAIN}`).
3. Hardcoded default `quonfig.com`.

Developer context: if `qfg login` has written `~/.quonfig/tokens.json` on the machine
(`tokens-<domain>.json` for a non-production `QUONFIG_DOMAIN`), the SDK adds a `quonfig-user`
context with your `email` to every evaluation (and to the example contexts sent in telemetry) so you
can target yourself in development; turn it off with `enableQuonfigUserContext: false` or
`QUONFIG_DEV_CONTEXT=false`.

## Failover & QUONFIG_DOMAIN

By default the SDK derives every hostname from `QUONFIG_DOMAIN` (default `quonfig.com`):

```
Role                       URL
-------------------------  ---------------------------------------
Config fetch (primary)     https://primary.quonfig.com
SSE stream (primary)       https://stream.primary.quonfig.com
Config fetch (secondary)   https://secondary.quonfig.com
SSE stream (secondary)     https://stream.secondary.quonfig.com
Telemetry                  https://telemetry.quonfig.com
```

Set `QUONFIG_DOMAIN` to move all of them together (e.g. `QUONFIG_DOMAIN=quonfig-staging.com`).
**Automatic failover and hedging between the primary and the secondary are on by default** — the
secondary runs on separate infrastructure, and the SDK fails over to it if the primary is
unreachable and hedges to it if the primary is slow.

The `apiUrls` option replaces the derived list wholesale. To keep automatic failover with custom
URLs, **pass both a primary and a secondary URL**:

```typescript
new Quonfig({
  sdkKey: "your-sdk-key",
  apiUrls: ["https://primary.your-proxy.example", "https://secondary.your-proxy.example"],
});
```

A single `apiUrls` entry disables failover, and the SDK logs a warning at init. See
[Reliability](https://docs.quonfig.com/docs/explanations/architecture/resiliency) for the full
model.

## SSE: real-time updates

When `enableSSE: true` (the default), the SDK opens a Server-Sent Events stream to
`https://stream.${primary}/api/v2/sse/config` and applies each pushed envelope to the in-memory
store. `get*` calls always read from the in-memory store, so flag reads never block on the network —
they continue returning the last-known values during a disconnect.

### Reconnection behavior

The SDK owns reconnection; it does not rely on the
[`eventsource`](https://www.npmjs.com/package/eventsource) library's built-in retry. On any stream
error (network failure, a non-200 response such as a 502 during a deploy, a server-side close, or
the read deadline below) the SDK closes the stream and opens a new one after a backoff:

- **Backoff:** exponential, starting at 500ms and doubling up to a 30s cap
- **Jitter:** each wait is a random time between half the current delay and the full delay
- **Reset:** a successful connection resets the delay to 500ms, so a routine server-side close
  reconnects quickly
- **Max retries:** unlimited. The stream always reconnects to the primary stream URL.
- **Read deadline (Layer 1, configurable via `sseReadDeadlineMs`):** the SDK wraps the underlying
  `fetch` with an `AbortController` whose deadline resets on every chunk. If no chunk arrives within
  the window (default 90s = 3x the 30s server heartbeat) the socket is dropped and the SDK
  reconnects. Without this, a silent server-side stall would wait on the OS TCP timeout (often 2+
  hrs).

### HTTP fallback polling (Layer 2)

When SSE is enabled (the default) and `fallbackPollEnabled: true` (the default), the SDK **only
polls when SSE is unavailable**:

- If the initial SSE connection fails (DNS, TLS, HTTP error before any successful onopen), the
  fallback poller engages immediately so you keep receiving updates while the supervisor retries
  SSE.
- If SSE has been disconnected for >= 2x `fallbackPollIntervalMs` (default 120s) without recovering,
  the fallback poller engages.
- When SSE recovers (next successful `connected` transition), the fallback poller stops.

This is a behavior change from earlier releases where `enablePolling: true` ran a parallel poller on
top of SSE (double bandwidth, no reconcile). The old options now map onto the new ones with a
deprecation warning.

### Observing connection health

Pass `onSSEConnectionStateChange` to surface SSE lifecycle transitions to your host application
(logging, metrics, status pages, etc.):

```typescript
const quonfig = new Quonfig({
  sdkKey: process.env.QUONFIG_BACKEND_SDK_KEY!,
  onSSEConnectionStateChange: (state) => {
    // state: "connecting" | "connected" | "error" | "disconnected"
    metrics.gauge("quonfig.sse.state", state);
    if (state === "error") log.warn("Quonfig SSE disconnected; reconnecting…");
  },
});
```

State semantics:

| State          | When it fires                                                          |
| -------------- | ---------------------------------------------------------------------- |
| `connecting`   | `init()` has started SSE; or after an error while the library retries. |
| `connected`    | The SSE stream is open and receiving events.                           |
| `error`        | The transport surfaced an error. The library will auto-reconnect.      |
| `disconnected` | `quonfig.close()` was called, or the SDK key was rejected (SSE stops). |

The callback is fired only on transitions — duplicate consecutive states are suppressed. During a
disconnect, `get*` calls keep returning the last-known config from the in-memory store.

### Diagnostic health signals

Two getters expose aggregate health for logging, dashboards, and ad-hoc debugging:

```typescript
quonfig.lastSuccessfulRefresh(); // Date | undefined — wall-clock time of the last installed envelope (any source).
quonfig.connectionState();
// "initializing" | "connected" | "disconnected" | "falling_back"
```

| State          | Meaning                                                                                                          |
| -------------- | ---------------------------------------------------------------------------------------------------------------- |
| `initializing` | `init()` has not yet returned, or the SSE stream has not yet delivered its first frame (or failed).              |
| `connected`    | SSE is live, or the SDK is running from a local `datadir`/`datafile`.                                            |
| `disconnected` | SSE has errored and the fallback grace timer has not elapsed, the SDK key was rejected, or `close()` was called. |
| `falling_back` | The Layer 2 HTTP fallback poller is the active update channel.                                                   |

A fetch cycle that gets no 200/304 on any leg and a 401, 403, 404 or 410 from the primary means the
SDK key was rejected: the SDK logs one error, stops SSE and polling, and sends one fetch every
150-300s until one is accepted, then resumes streaming. It reports `disconnected` meanwhile.

> Do not wire `lastSuccessfulRefresh()` or `connectionState()` directly into a Kubernetes liveness
> probe. These signals are diagnostic, not pass/fail. A liveness probe based on SDK freshness will
> amplify transient network blips into restart cascades.

If you need a binary signal in your own observability stack, compose your own threshold from the two
getters (e.g. "warn at 5 min stale, page at 15 min") and feed it into a metric or readiness probe —
never a liveness probe.

## Datadir mode: auto-reload on file changes

When you initialize the SDK with `datadir: "./path"`, configs are loaded once from disk at `init()`
time. Opt in to `dataDirAutoReload` to have the SDK watch the directory and re-read the envelope
whenever files change — an editor save, a `git pull`, or a build step.

```typescript
import { Quonfig } from "@quonfig/node";

const quonfig = new Quonfig({
  datadir: "./workspace-data",
  environment: "development",
  dataDirAutoReload: true, // off by default — must be opted in
  onConfigUpdate: () => {
    console.log("Quonfig configs reloaded from disk");
  },
});
await quonfig.init();

// Edit a file under ./workspace-data and onConfigUpdate fires within ~200ms.

// On shutdown, close() stops the watcher and clears any pending debounce timer.
quonfig.close();
```

### When to enable

- Local development with the datadir checked out from git.
- Self-hosted servers that `git pull` the datadir on a schedule.
- CI jobs that mutate the datadir between assertions.

### When NOT to enable

- **Read-only / immutable filesystems** (some containers, AWS Lambda, scratch images). Watch
  registration may fail; the SDK degrades gracefully (logs the error and continues serving the
  envelope it loaded at `init()` time) but you're paying for nothing.
- **Build-time-embedded workflows** where the datadir is bundled into the artifact and never changes
  at runtime. Watching wastes a file descriptor and a libuv handle.
- **Production paths where reload timing matters** — e.g. you'd rather pin the envelope you shipped
  with and roll forward through a redeploy than have it shift under traffic.

Default is `false`; datadir mode is silent until you opt in.

### Behavior contract

- **Parse-then-swap.** If the new envelope fails to parse (truncated write, mid-`git pull` state,
  invalid JSON), the SDK logs the error and **keeps serving the previous envelope**.
  `onConfigUpdate` is _not_ fired on parse failure — only on a successful swap.
- **Debounced.** Bursts of filesystem events (atomic-rename editor saves, `git pull` touching dozens
  of files) coalesce into a single re-read. Default window: **200ms** — long enough to absorb the
  3–5 events typical editors emit in <50ms, short enough that interactive edits feel immediate. Tune
  via `dataDirAutoReloadDebounceMs` if you need a different window.
- **Graceful degrade.** If watch registration fails (read-only fs, immutable container, EMFILE), the
  SDK logs and continues without watching — it does **not** throw from `init()`.
- **Symlinks.** The watcher resolves `datadir` to its real path at start time. Editing the file the
  symlink points at _is_ detected; atomic flips that retarget the link itself are **not**.
- **Shutdown.** `quonfig.close()` stops the watcher and clears any pending debounce timer. There is
  no separate handle to manage — the watcher lifecycle is tied to the client.

### Tuning the debounce window

```typescript
new Quonfig({
  datadir: "./workspace-data",
  dataDirAutoReload: true,
  dataDirAutoReloadDebounceMs: 1000, // wait a full second after the last event
});
```

The default (200ms) is tuned for interactive editing. Raise it if you have a noisy producer
(continuously regenerating files) and you'd rather see one reload per second than per save. Lower it
only if you've measured that 200ms is meaningfully too slow for your use case.

See the [open-source / local how-to](https://docs.quonfig.com/docs/how-tos/open-source-local) for
the cross-SDK story (sdk-node, sdk-go, sdk-ruby, sdk-python, sdk-java).

## Dynamic log levels with Winston

`winston` is an optional peer dependency. Install it alongside `@quonfig/node`, then compose the
format:

```typescript
import winston from "winston";
import { Quonfig } from "@quonfig/node";
import { createWinstonFormat } from "@quonfig/node/winston";

const quonfig = new Quonfig({
  sdkKey: process.env.QUONFIG_BACKEND_SDK_KEY!,
  loggerKey: "log-level.my-app",
});
await quonfig.init();

const logger = winston.createLogger({
  level: "silly", // let Winston emit everything; Quonfig decides.
  format: winston.format.combine(
    createWinstonFormat(quonfig, "myapp.services.auth"),
    winston.format.json()
  ),
  transports: [new winston.transports.Console()],
});

logger.info("live-controlled"); // emits iff shouldLog says so.
```

The `loggerPath` (second arg) is forwarded to `quonfig.shouldLog` verbatim — no normalization — so
rules can key on whatever identifier shape you actually log (`"com.app.Auth"`,
`"MyApp::Services::Auth"`, etc.).

## Dynamic log levels with Pino

`pino` is an optional peer dependency. Install it alongside `@quonfig/node`, then wire the hook:

```typescript
import pino from "pino";
import { Quonfig } from "@quonfig/node";
import { createPinoHooks } from "@quonfig/node/pino";

const quonfig = new Quonfig({
  sdkKey: process.env.QUONFIG_BACKEND_SDK_KEY!,
  loggerKey: "log-level.my-app",
});
await quonfig.init();

const logger = pino({
  level: "trace", // let Pino emit everything; Quonfig decides.
  hooks: createPinoHooks(quonfig, "myapp.services.auth"),
});

logger.debug("live-controlled");
```

Both adapters also ship convenience constructors — `createWinstonLogger` and `createPinoLogger` —
that return a ready-to-use logger with the Quonfig gate already attached.

## Telemetry

The SDK sends usage telemetry to `telemetryUrl` so the Quonfig dashboard can show which flags and
configs are evaluated and with what contexts. Telemetry never affects flag evaluation: every failure
below is contained in the background reporter.

**What is sent.** Evaluation summaries (per flag/config: counts per rule and value), context shapes
(context field names and types), example contexts (up to one per context key per hour) and failover
counters. Opt out with `collectEvaluationSummaries: false` and `contextUploadMode: "shapes_only"`
(no example contexts) or `"none"` (no context data). With all three off, no reporter runs.

**How it is sent.**

- One POST every `telemetryFlushIntervalMs` (60s), with at most one POST in flight. A tick that
  fires while a POST is still out is skipped and its data rolls into the next window.
- Each POST has an overall deadline of `telemetryTimeoutMs` (15s), connect and TLS included.
- When a POST fails (timeout, network error, 408, 429 or 5xx), the serialized batch is kept
  byte-for-byte and resent unchanged, never merged with newer data, so the server can recognize a
  resend of a batch that did land. Up to 5 batches / 2MB are kept for up to 5 minutes; beyond that
  the oldest is dropped, and a single batch larger than the byte cap is sent once and never kept.
  Resends happen no sooner than 30s after a failure and after any `Retry-After` (honored up to 10
  minutes), oldest first, then the current window.
- A 401, 403 or 404 means the SDK key or `telemetryUrl` is wrong: the SDK logs one error and
  disables telemetry for the rest of the process. Any other 4xx drops that one batch with an error
  (the server rejected the payload) and telemetry continues.

**Logging.** A failed POST logs at debug only. The first batch actually dropped logs one warning
with the last POST result and queue depth; further drops log at debug with a summary warning at most
every 10 minutes; the first success after failures logs one info line. The default console logger
does not print debug lines; pass `logger` to receive them.

**`flush()` and `close()`.** `flush()` sends the current window now (useful in serverless handlers);
after a failure it respects the 30s floor and `Retry-After`. `close()` sends the current window once
with a 5s deadline, does not resend kept batches, and never blocks process exit.

**Memory.** Everything is bounded: at most 10,000 evaluation-summary keys, 10,000 context-shape
fields and 10,000 example contexts per window (see the `telemetryMax*` options; keys already seen
keep counting at the cap), a 100,000-entry example-context rate-limit map, and the 2MB retained
queue.

## License

MIT
