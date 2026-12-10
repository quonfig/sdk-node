import { randomUUID } from "crypto";
import { readFileSync } from "fs";

import type {
  ConfigEnvelope,
  ConfigTypeString,
  ConnectionState,
  Contexts,
  ContextUploadMode,
  EvalMatch,
  Evaluation,
  EvaluationDetails,
  StoredEvaluationDetails,
  EvaluationErrorCode,
  EvaluationReason,
  GetValue,
  LogLevelName,
  LogLevelNumber,
  OnInitFailure,
  OnNoDefault,
  QuonfigOptions,
  RawMatch,
  SSEConnectionState,
  Value,
  ValueType,
} from "./types";
import { QUONFIG_SDK_LOGGING_CONTEXT_NAME } from "./types";

import { ConfigStore } from "./store";
import { Evaluator } from "./evaluator";
import { Resolver } from "./resolver";
import { ConfigDependencyResolver } from "./rawMatch";
import {
  ConfigBodyTooLargeError,
  Transport,
  defaultApiUrls,
  type LegResult,
  redactUrlCredentials,
} from "./transport";
import { computeReason, ReasonStatic, ReasonTargetingMatch, ReasonSplit } from "./reason";
import { SSEConnection, type EventSourceFactory, type SupervisorCounters } from "./sse";
import { layerContexts, mergeContexts, ownedContexts } from "./context";
import { normalizeLogger, type NormalizedLogger } from "./sdkLogger";
import { parseLevel, shouldLog } from "./logger";
import { InvalidDurationError } from "./duration";
import {
  QuonfigMalformedValueError,
  QuonfigTypeMismatchError,
  convertNatural,
  convertTyped,
  storedForm,
  type ReadType,
} from "./typedRead";
import { loadEnvelopeFromDatadir } from "./datadir";
import { DatadirWatcher } from "./datadirWatcher";
import { QuonfigInitError, type QuonfigInitErrorReason } from "./initError";
import { loadQuonfigUserContext } from "./devContext";

import { EvaluationSummaryCollector } from "./telemetry/evaluationSummaries";
import { ContextShapeCollector } from "./telemetry/contextShapes";
import { ExampleContextCollector } from "./telemetry/exampleContexts";
import { FailoverCollector } from "./telemetry/failoverAggregator";
import { TelemetryReporter } from "./telemetry/reporter";
import { TELEMETRY_DEFAULTS } from "./telemetry/transportQueue";
import type { TelemetryClock } from "./telemetry/clock";

const DEFAULT_FALLBACK_POLL_INTERVAL_MS = 60000;
const DEFAULT_INIT_TIMEOUT = 10000;
const DEFAULT_LOG_LEVEL: LogLevelNumber = 5; // warn
const DEFAULT_DATADIR_AUTORELOAD_DEBOUNCE_MS = 200;

// Auth-failure rule (qfg-goi1.10.24; plan 2026-10-07-sdk-auth-failure-rule.md
// R1-R6): the auth-failed probe period T is uniform in [min, max], fixed (no
// doubling). Internal: tests reach it through the private wait hook, never an
// option.
const AUTH_PROBE_MIN_MS = 150_000;
/** Background init-retry backoff after a rejected init() (design B.3). */
const INIT_RETRY_BASE_MS = 500;
const INIT_RETRY_MAX_MS = 30_000;
/** Not-ready WARN cadence (design section C): every 30s for 5 min, then every 5 min. */
const INIT_RETRY_WARN_FIRST_MS = 30_000;
const INIT_RETRY_WARN_FAST_WINDOW_MS = 5 * 60_000;
const INIT_RETRY_WARN_SLOW_MS = 5 * 60_000;
const AUTH_PROBE_MAX_MS = 300_000;
/** Init progress WARN cadence before the timeout, and under `wait` after it (design section C). */
const INIT_PROGRESS_MS = 5_000;
const INIT_WAIT_PROGRESS_MS = 30_000;
const ON_INIT_FAILURE_VALUES: readonly OnInitFailure[] = ["fail", "wait", "continue"];

/** One failed leg of a hedged fetch cycle, for the `<errs>` part of init log lines. */
interface LegFailure {
  index: number;
  status?: number;
  error: Error;
  /** The leg ended on its own deadline (hedge abort), not on an answer. */
  hung?: boolean;
}

/**
 * The failed legs behind a rejected fetchAndInstall() cycle, keyed by the
 * rejection error. A side table rather than a wrapper so callers that inspect
 * the error itself (updateIfStalerThan) see it unchanged.
 */
const cycleLegFailures = new WeakMap<object, LegFailure[]>();

/** Seconds with one decimal, per the logging contract ("10.0s"). */
function secs1(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/** A configured duration: "10s", "0.5s". */
function secsShort(ms: number): string {
  return `${Number((ms / 1000).toFixed(3))}s`;
}

/**
 * The error text for a log line, with the network cause code when there is
 * one. URL userinfo is stripped (init-failure design, decision 9).
 */
function describeError(err: unknown): string {
  if (!(err instanceof Error)) return redactUrlCredentials(String(err));
  const cause = (err as { cause?: { code?: unknown; message?: unknown } }).cause;
  const code = cause && typeof cause.code === "string" ? cause.code : undefined;
  const msg = redactUrlCredentials(err.message);
  return code && !msg.includes(code) ? `${msg} (${code})` : msg;
}

/**
 * One leg's error for `<errs>`: "timed out" for a leg that ended on its
 * deadline, "HTTP <status>" for an HTTP answer, else the transport error.
 * Never an upstream body or URL credentials (decision 9).
 */
function legErrorText(l: LegFailure): string {
  if (l.hung) return "timed out";
  if (l.status && l.status !== 200 && l.status !== 304) return `HTTP ${l.status}`;
  return describeError(l.error);
}

/**
 * Whether an attempt hung (decision 7): every leg that settled ended on its
 * deadline. Legs still in flight count as hung, so an attempt with no settled
 * leg at all hung.
 */
function attemptHung(legs: readonly LegFailure[]): boolean {
  return legs.every((l) => l.hung === true);
}

/** Structured field for init log lines (design section C). */
function initEvent(name: string): { event: string } {
  return { event: `quonfig.init.${name}` };
}

/**
 * The installed value an evaluation's eval-summary counter identity can be
 * cached on, or undefined when the resolved value is not the stored
 * one: an ENV_VAR or decrypted value is resolved per read and can change while
 * the stored descriptor stays the same, so it must not hit a cached key.
 */
function summaryValueRef(match: EvalMatch, resolved: Value): object | undefined {
  return resolved === match.value ? match.storedValue : undefined;
}

/** R1: the statuses on a config fetch leg that make up the auth class. */
function isAuthClassStatus(status: number | undefined): boolean {
  return status === 401 || status === 403 || status === 404 || status === 410;
}

/**
 * Rejection of a fetch cycle in which no leg returned 200/304 and the primary
 * leg returned an auth-class status (R2). Carries the usual error's message,
 * so init() and updateIfStalerThan() callers see the same text as before;
 * only the fallback poller acts on it.
 */
class AuthRejectedError extends Error {
  readonly status: number;
  readonly host: string;
  constructor(status: number, host: string, cause: Error) {
    super(cause.message);
    this.name = "AuthRejectedError";
    this.status = status;
    this.host = host;
  }
}

/** Caller-side type token used by the *Details API for type-mismatch detection. */

/**
 * Decide whether the requested type is compatible with the config's declared
 * valueType. The requested side is the caller's intent (e.g. `getBoolDetails`);
 * the actual side is the server-declared `valueType`. Weighted-values configs
 * declare their underlying type in `valueType`, so the check is straightforward.
 */
function isCompatibleValueType(requested: ReadType, actual: ValueType): boolean {
  switch (requested) {
    case "bool":
      return actual === "bool";
    case "string":
      // log-level configs are commonly read as strings ("DEBUG", etc.).
      return actual === "string" || actual === "log_level";
    case "number":
    case "int":
      return actual === "int" || actual === "double";
    case "string_list":
      return actual === "string_list";
    case "json":
      return actual === "json";
    case "duration":
      return actual === "duration";
  }
}

/** The message a failed read logs and reports; never the value. */
function describeReadError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The details error code for a failed read: a value that does not parse as
 * its declared type (a malformed stored int/double/duration, an ENV_VAR value
 * that cannot be converted) is PARSE_ERROR; a value of another type than the
 * one asked for is TYPE_MISMATCH; anything else is GENERAL.
 */
function readErrorCode(err: unknown): EvaluationErrorCode {
  if (err instanceof QuonfigTypeMismatchError) return "TYPE_MISMATCH";
  if (err instanceof QuonfigMalformedValueError) return "PARSE_ERROR";
  if (err instanceof InvalidDurationError) return "PARSE_ERROR";
  if (err instanceof Error && /cannot be converted to/.test(err.message)) return "PARSE_ERROR";
  return "GENERAL";
}

/**
 * BoundQuonfig is a Quonfig client bound to a specific context.
 * All get* calls automatically include the bound context.
 */
export class BoundQuonfig {
  private client: Quonfig;
  private boundContexts: Contexts;

  constructor(client: Quonfig, contexts: Contexts) {
    this.client = client;
    this.boundContexts = contexts;
  }

  get(key: string, contexts?: Contexts, defaultValue?: any): any {
    return this.client.get(key, this.scope(contexts), defaultValue);
  }

  getString(key: string, contexts?: Contexts): string | undefined;
  getString(key: string, contexts: Contexts | undefined, defaultValue: string): string;
  getString(key: string, contexts?: Contexts, defaultValue?: string): string | undefined {
    return defaultValue === undefined
      ? this.client.getString(key, this.scope(contexts))
      : this.client.getString(key, this.scope(contexts), defaultValue);
  }

  getNumber(key: string, contexts?: Contexts): number | undefined;
  getNumber(key: string, contexts: Contexts | undefined, defaultValue: number): number;
  getNumber(key: string, contexts?: Contexts, defaultValue?: number): number | undefined {
    return defaultValue === undefined
      ? this.client.getNumber(key, this.scope(contexts))
      : this.client.getNumber(key, this.scope(contexts), defaultValue);
  }

  getInt(key: string, contexts?: Contexts): number | undefined;
  getInt(key: string, contexts: Contexts | undefined, defaultValue: number): number;
  getInt(key: string, contexts?: Contexts, defaultValue?: number): number | undefined {
    return defaultValue === undefined
      ? this.client.getInt(key, this.scope(contexts))
      : this.client.getInt(key, this.scope(contexts), defaultValue);
  }

  getBool(key: string, contexts?: Contexts): boolean | undefined;
  getBool(key: string, contexts: Contexts | undefined, defaultValue: boolean): boolean;
  getBool(key: string, contexts?: Contexts, defaultValue?: boolean): boolean | undefined {
    return defaultValue === undefined
      ? this.client.getBool(key, this.scope(contexts))
      : this.client.getBool(key, this.scope(contexts), defaultValue);
  }

  getStringList(key: string, contexts?: Contexts): string[] | undefined;
  getStringList(key: string, contexts: Contexts | undefined, defaultValue: string[]): string[];
  getStringList(key: string, contexts?: Contexts, defaultValue?: string[]): string[] | undefined {
    return defaultValue === undefined
      ? this.client.getStringList(key, this.scope(contexts))
      : this.client.getStringList(key, this.scope(contexts), defaultValue);
  }

  getDuration(key: string, contexts?: Contexts): number | undefined;
  getDuration(key: string, contexts: Contexts | undefined, defaultValue: number): number;
  getDuration(key: string, contexts?: Contexts, defaultValue?: number): number | undefined {
    return defaultValue === undefined
      ? this.client.getDuration(key, this.scope(contexts))
      : this.client.getDuration(key, this.scope(contexts), defaultValue);
  }

  getJSON(key: string, contexts?: Contexts, defaultValue?: any): any {
    return this.client.getJSON(key, this.scope(contexts), defaultValue);
  }

  // The contexts for one read: bound, then per-call (see layerContexts: the
  // bound set is not copied again when withContext made it).
  private scope(contexts?: Contexts): Contexts {
    return layerContexts(this.boundContexts, contexts, true);
  }

  getBoolDetails(key: string, contexts?: Contexts): EvaluationDetails<boolean> {
    return this.client.getBoolDetails(key, this.scope(contexts));
  }

  getStringDetails(key: string, contexts?: Contexts): EvaluationDetails<string> {
    return this.client.getStringDetails(key, this.scope(contexts));
  }

  getNumberDetails(key: string, contexts?: Contexts): EvaluationDetails<number> {
    return this.client.getNumberDetails(key, this.scope(contexts));
  }

  getStringListDetails(key: string, contexts?: Contexts): EvaluationDetails<string[]> {
    return this.client.getStringListDetails(key, this.scope(contexts));
  }

  getJSONDetails(key: string, contexts?: Contexts): EvaluationDetails<unknown> {
    return this.client.getJSONDetails(key, this.scope(contexts));
  }

  evaluateDetails(key: string, contexts?: Contexts): StoredEvaluationDetails {
    return this.client.evaluateDetails(key, this.scope(contexts));
  }

  isEnabled(key: string, contexts?: Contexts): boolean {
    return this.client.isEnabled(key, this.scope(contexts));
  }

  /** @deprecated Use `isEnabled` instead. Kept for backwards compatibility with the Reforge launch SDK and earlier Quonfig releases. */
  isFeatureEnabled(key: string, contexts?: Contexts): boolean {
    return this.isEnabled(key, contexts);
  }

  shouldLog(args: {
    configKey: string;
    desiredLevel: string;
    defaultLevel?: string;
    contexts?: Contexts;
  }): boolean;
  shouldLog(args: {
    loggerPath: string;
    desiredLevel: string;
    defaultLevel?: string;
    contexts?: Contexts;
  }): boolean;
  shouldLog(args: {
    configKey?: string;
    loggerPath?: string;
    desiredLevel: string;
    defaultLevel?: string;
    contexts?: Contexts;
  }): boolean {
    return this.client.shouldLog({
      ...(args as any),
      contexts: this.scope(args.contexts),
    });
  }

  async flush(): Promise<void> {
    return this.client.flush();
  }

  keys(): string[] {
    return this.client.keys();
  }

  withContext(contexts: Contexts): BoundQuonfig;
  withContext<T>(contexts: Contexts, fn: (rf: BoundQuonfig) => T): T;
  withContext<T>(contexts: Contexts, fn?: (rf: BoundQuonfig) => T): BoundQuonfig | T {
    const bound = new BoundQuonfig(this.client, ownedContexts(this.boundContexts, contexts));
    return fn ? fn(bound) : bound;
  }

  /** @deprecated Use {@link BoundQuonfig.withContext} instead. A deprecated alias kept for backwards compatibility with the Prefab-fork lineage; it behaves exactly like `withContext`. */
  inContext(contexts: Contexts): BoundQuonfig;
  /** @deprecated Use {@link BoundQuonfig.withContext} instead. A deprecated alias kept for backwards compatibility with the Prefab-fork lineage; it behaves exactly like `withContext`. */
  inContext<T>(contexts: Contexts, fn: (rf: BoundQuonfig) => T): T;
  inContext<T>(contexts: Contexts, fn?: (rf: BoundQuonfig) => T): BoundQuonfig | T {
    return fn ? this.withContext(contexts, fn) : this.withContext(contexts);
  }
}

/**
 * Quonfig is the main SDK client.
 *
 * Usage:
 * ```typescript
 * const quonfig = new Quonfig({ sdkKey: "your-key" });
 * await quonfig.init();
 * const value = quonfig.get("my-config");
 * ```
 */
/** Outcome text for the never-throwing `*Details` reads. */
const DETAILS_ERROR_OUTCOME = 'returning reason "ERROR" with no value';

export class Quonfig {
  private readonly sdkKey: string;
  private readonly apiUrls: string[];
  private readonly telemetryUrl?: string;
  private readonly enableSSE: boolean;
  private readonly fallbackPollEnabled: boolean;
  private readonly fallbackPollIntervalMs: number;
  private readonly sseReadDeadlineMs?: number;
  private readonly namespace?: string;
  private readonly onNoDefault: OnNoDefault;
  private readonly globalContext: Contexts;
  private readonly initTimeout: number;
  private readonly onInitFailure: OnInitFailure;
  private readonly supervisorCountersValue: SupervisorCounters = {
    sseConnectAttempts: 0,
    workerRestartsLayer1: 0,
    callbackErrorsOnConfigUpdate: 0,
    callbackErrorsOnConnectionStateChange: 0,
  };
  /** Pending waitForReady() calls; settled by completeInit() or close(). */
  private readyWaiters: { resolve: () => void; reject: (err: Error) => void }[] = [];
  /** Wakes the init loop's sleeps when close() runs. */
  private closeWaiters: (() => void)[] = [];
  private readonly datadir?: string;
  private readonly datafile?: string | object;
  private readonly requestedEnvironment: string;
  private readonly dataDirAutoReload: boolean;
  private readonly dataDirAutoReloadDebounceMs: number;
  private datadirWatcher?: DatadirWatcher;
  private readonly onConfigUpdate?: () => void;
  private readonly onSSEConnectionStateChange?: (state: SSEConnectionState) => void;
  private readonly loggerKey?: string;
  private readonly logger: NormalizedLogger;
  private readonly testEventSourceFactory?: EventSourceFactory;
  /**
   * Private test seam: sees every background wait the client
   * requests ("sse", "engage", "poll", "probe") and returns the delay actually
   * used. NOT part of the public API.
   */
  private readonly testWaitHook?: (kind: string, ms: number) => number;

  private store: ConfigStore;
  private evaluator: Evaluator;
  // Config keys already warned about a missing weighted-rollout hash property (qfg-9dxb.8).
  private readonly warnedMissingHashProperty = new Set<string>();
  private readonly warnedReadFailure = new Set<string>();
  // Separate from warnedReadFailure so an isEnabled call before init() never
  // hides a later real read failure for the same key.
  private readonly warnedNotInitialized = new Set<string>();
  /** Keys a getter already warned about serving a default while init() is pending. */
  private readonly warnedNotReady = new Set<string>();
  private resolver: Resolver;
  private dependencyResolver: ConfigDependencyResolver;
  private transport: Transport;
  private sseConnection?: SSEConnection;
  private pollTimer?: ReturnType<typeof setTimeout>;
  private fallbackPollerEngaged: boolean = false;
  private fallbackEngageTimer?: ReturnType<typeof setTimeout>;
  private sseEverConnected: boolean = false;
  /**
   * True while the client is in the auth-failed regime (R3): SSE and the
   * fallback poller are off and one probe cycle runs per auth period.
   */
  private authFailed: boolean = false;
  private authProbeTimer?: ReturnType<typeof setTimeout>;
  private lastSSEState?: SSEConnectionState;
  /**
   * True once the SSE stream has reported any edge past `connecting` (its
   * first frame, an error, or a teardown). Until then connectionState()
   * reports `initializing`, per the supervisor contract (Test 6: "after 200
   * headers, no frame : initializing").
   */
  private sseEdgeSeen = false;
  private lastSuccessfulRefreshAt?: Date;
  private inFlightRefresh?: Promise<void>;
  private closed: boolean = false;
  /** The in-flight or successful init(); cleared if it rejects. */
  private initPromise?: Promise<void>;
  /**
   * True once init() has been called. Separates a getter during a pending
   * init() (serves the default) from one before init() was ever called
   * (throws "Not initialized": the forgot-`await init()` programmer error).
   */
  private initCalled: boolean = false;
  private telemetryReporter?: TelemetryReporter;
  private testTelemetryClock?: TelemetryClock;
  private telemetryTransportOptions: {
    flushIntervalMs?: number;
    timeoutMs?: number;
    maxRetainedBatches?: number;
    maxRetainedBytes?: number;
    maxRetainedAgeMs?: number;
  };
  private instanceHash: string;
  private environmentId: string = "";
  private initialized: boolean = false;
  /**
   * True once an init() call has rejected. The client is kept
   * alive: getters serve the caller default / `onNoDefault` instead of throwing
   * "Not initialized", and a background retry loop runs until config loads.
   */
  private initFailed: boolean = false;
  /** When the first init() started (ms epoch), for the heal / retry log lines. */
  private initStartedAt?: number;
  /** True while the background init-retry loop owns retrying. */
  private initRetryActive: boolean = false;
  private initRetryTimer?: ReturnType<typeof setTimeout>;
  private initRetryNextWarnAt?: number;
  /** The background init-retry loop's last failed cycle (for a joined init()). */
  private initRetryLastErr?: unknown;
  /** Settled by the background init-retry loop after each attempt. */
  private initRetryAttemptWaiters: Array<() => void> = [];
  /** Start the background loop's next attempt now, if it is backing off. */
  private initRetryKick?: () => void;
  /** SSE / poller and the telemetry reporter have been started (once per client). */
  private backgroundWorkersStarted: boolean = false;

  // ---- canonical-ordering + failover observability (qfg-7h5d.1.7) ----
  /** Highest positive Meta.generation installed (0 until a versioned install; never lowered). */
  private heldGenerationValue: number = 0;
  /** Count of installEnvelope calls over the client's lifetime (every install path). */
  private configInstalls: number = 0;
  /** baseUrls index of the last HTTP fetch that installed; -1 until the first. */
  private resolvedFromIndex: number = -1;
  /** HTTP legs inside an oversized-body WARN episode (size-caps rule, R4). */
  private oversizedHttpLegs = new Set<number>();

  // Telemetry collectors
  private evaluationSummaries: EvaluationSummaryCollector;
  private contextShapes: ContextShapeCollector;
  private exampleContexts: ExampleContextCollector;
  /**
   * Failover-behavior counters (hedge-fired / guard-rejected / resolved-from).
   * Instantiated in the constructor so it exists before the initial fetch, and
   * gated on the same telemetry opt-out as the reporter — the reporter drains it
   * into the periodic flush only when telemetry is enabled.
   */
  private failover: FailoverCollector;
  /** Set once a collector push has thrown, so the debug line is logged once. */
  private loggedTelemetryRecordError: boolean = false;

  constructor(options: QuonfigOptions) {
    this.sdkKey = options.sdkKey ?? process.env.QUONFIG_BACKEND_SDK_KEY ?? "";
    if (!this.sdkKey && !options.datadir && !options.datafile) {
      throw new Error(
        'Quonfig SDK requires an SDK key. Pass sdkKey: "qf_sk_..." in the constructor options, or set the QUONFIG_BACKEND_SDK_KEY environment variable. Note: the option name is sdkKey, not apiKey.'
      );
    }
    // apiUrls resolution: explicit option > options.domain > QUONFIG_DOMAIN > default.
    this.apiUrls = options.apiUrls ?? defaultApiUrls({ domain: options.domain });
    if (this.apiUrls.length === 0) {
      throw new Error("[quonfig] apiUrls must not be empty");
    }
    this.telemetryUrl = options.telemetryUrl;
    this.enableSSE = options.enableSSE ?? true;
    this.logger = normalizeLogger(options.logger);

    // A single explicit apiUrls entry disables automatic failover. The default
    // (and every QUONFIG_DOMAIN-derived) list carries both a primary and a
    // secondary leg, and the SDK hedges/fails over between them. An explicit
    // `apiUrls` replaces that list wholesale, so a one-entry override silently
    // drops the secondary. Warn once at init; do NOT warn on the default or the
    // two-URL derived list.
    if (options.apiUrls !== undefined && this.apiUrls.length < 2) {
      this.logger.warn(
        "[quonfig] explicit apiUrls disables automatic failover to the secondary; pass both primary and secondary URLs to keep it"
      );
    }

    // Map deprecated enablePolling/pollInterval onto the new fallback options.
    // The behavior change (parallel → fallback-only) is intentional per the
    // sdk-hardening plan; alpha phase, no semver hold (resolved Q1).
    let fallbackEnabled: boolean;
    let fallbackInterval: number;
    if (options.enablePolling !== undefined) {
      this.logger.warn(
        "[quonfig] `enablePolling` is deprecated; use `fallbackPollEnabled`. The new option only polls when SSE is unavailable (was: parallel poll on top of SSE)."
      );
      fallbackEnabled = options.fallbackPollEnabled ?? options.enablePolling;
    } else {
      fallbackEnabled = options.fallbackPollEnabled ?? true;
    }
    if (options.pollInterval !== undefined) {
      this.logger.warn("[quonfig] `pollInterval` is deprecated; use `fallbackPollIntervalMs`.");
      fallbackInterval = options.fallbackPollIntervalMs ?? options.pollInterval;
    } else {
      fallbackInterval = options.fallbackPollIntervalMs ?? DEFAULT_FALLBACK_POLL_INTERVAL_MS;
    }
    this.fallbackPollEnabled = fallbackEnabled;
    this.fallbackPollIntervalMs = fallbackInterval;
    this.sseReadDeadlineMs = options.sseReadDeadlineMs;
    this.testEventSourceFactory = (options as any).__testEventSourceFactory;
    this.testWaitHook = (options as any).__testWaitHook;
    this.testTelemetryClock = (options as any).__testTelemetryClock;

    this.namespace = options.namespace;
    this.onNoDefault = options.onNoDefault ?? "error";
    // Default ON, gated only by the presence of the token file (the loader
    // no-ops without it, so this is dead in prod). Precedence: explicit
    // option ?? QUONFIG_DEV_CONTEXT env ?? true.
    const envDevContext =
      process.env.QUONFIG_DEV_CONTEXT === "true"
        ? true
        : process.env.QUONFIG_DEV_CONTEXT === "false"
          ? false
          : undefined;
    const devContextEnabled = options.enableQuonfigUserContext ?? envDevContext ?? true;
    const devContext = devContextEnabled
      ? loadQuonfigUserContext(this.apiUrls, options.logger)
      : undefined;
    this.globalContext = ownedContexts(devContext, options.globalContext);
    // initTimeout <= 0 (and NaN) means "one attempt, then onInitFailure"
    // (decision 8); normalize so every later check is `initTimeout > 0`.
    const initTimeout = options.initTimeout ?? DEFAULT_INIT_TIMEOUT;
    this.initTimeout = initTimeout > 0 ? initTimeout : 0;
    const onInitFailure = options.onInitFailure ?? "fail";
    if (!ON_INIT_FAILURE_VALUES.includes(onInitFailure)) {
      throw new Error(
        `[quonfig] onInitFailure must be one of "fail", "wait" or "continue" (got ${JSON.stringify(onInitFailure)})`
      );
    }
    this.onInitFailure = onInitFailure;
    this.datadir = options.datadir;
    this.datafile = options.datafile;
    // Environment: explicit option supersedes QUONFIG_ENVIRONMENT env var
    this.requestedEnvironment = options.environment || process.env.QUONFIG_ENVIRONMENT || "";
    // In delivery (SDK-key) mode the active environment is determined by the
    // SDK key via the server's meta.environment, so an environment pin is
    // silently ignored. Warn once at construction so the misconfiguration is
    // visible. The pin only applies when loading from a local data dir/file.
    if (this.requestedEnvironment && !this.datadir && !this.datafile) {
      this.logger.warn(
        `[quonfig] environment '${this.requestedEnvironment}' was set but the client is in delivery (SDK-key) mode; the active environment is determined by the SDK key, so this setting is ignored (it applies only when loading from a local data dir)`
      );
    }
    this.dataDirAutoReload = options.dataDirAutoReload ?? false;
    this.dataDirAutoReloadDebounceMs =
      options.dataDirAutoReloadDebounceMs ?? DEFAULT_DATADIR_AUTORELOAD_DEBOUNCE_MS;
    this.onConfigUpdate = options.onConfigUpdate;
    this.onSSEConnectionStateChange = options.onSSEConnectionStateChange;
    this.loggerKey = options.loggerKey;
    this.instanceHash = randomUUID();

    // Initialize core components
    this.store = new ConfigStore((message, ...args) => this.logger.warn(message, ...args));
    this.evaluator = new Evaluator(this.store);
    this.resolver = new Resolver(this.store, this.evaluator, (message) =>
      this.logger.warn(message)
    );
    this.dependencyResolver = new ConfigDependencyResolver(this.store, this.evaluator);
    this.transport = new Transport(
      this.apiUrls,
      this.sdkKey,
      this.telemetryUrl,
      options.domain,
      options.logger
    );
    // Per-URL deadline for the sequential transport.fetchConfigs path
    // (qfg-7h5d.1.7). The client's own init and fallback-poll fetches use the
    // hedged path (configFetchHedgeDelayMs / configFetchHedgeAbortMs).
    if (options.configFetchTimeoutMs !== undefined) {
      if (options.configFetchTimeoutMs <= 0) {
        throw new Error("[quonfig] configFetchTimeoutMs must be a positive number of milliseconds");
      }
      this.transport.fetchTimeoutMs = options.configFetchTimeoutMs;
    }

    // Parallel-failover hedge knobs (qfg-7h5d.1.14). Additive; the defaults sit
    // between a healthy sub-second primary and the default 10s initTimeout, so
    // existing callers need not set them. Set before any fetch runs.
    if (options.configFetchHedgeDelayMs !== undefined) {
      if (options.configFetchHedgeDelayMs <= 0) {
        throw new Error(
          "[quonfig] configFetchHedgeDelayMs must be a positive number of milliseconds"
        );
      }
      this.transport.hedgeDelayMs = options.configFetchHedgeDelayMs;
    }
    if (options.configFetchHedgeAbortMs !== undefined) {
      if (options.configFetchHedgeAbortMs <= 0) {
        throw new Error(
          "[quonfig] configFetchHedgeAbortMs must be a positive number of milliseconds"
        );
      }
      this.transport.hedgeAbortMs = options.configFetchHedgeAbortMs;
    }
    // The hedge abort must be below initTimeout, or the init-path heal leg is
    // clipped and a late-but-newer primary can't heal forward before init gives
    // up. Warn rather than throw — it's a tuning smell, not a hard error.
    if (this.initTimeout > 0 && this.initTimeout <= this.transport.hedgeAbortMs) {
      this.logger.warn(
        `[quonfig] initTimeout (${this.initTimeout}ms) <= config-fetch hedge abort (${this.transport.hedgeAbortMs}ms); the init-path heal-forward leg may be clipped — raise initTimeout or lower configFetchHedgeAbortMs`
      );
    }

    // Initialize telemetry collectors
    const contextUploadMode: ContextUploadMode = options.contextUploadMode ?? "periodic_example";
    const cap = (v: number | undefined, fallback: number): number =>
      typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.max(1, Math.floor(v)) : fallback;
    this.evaluationSummaries = new EvaluationSummaryCollector(
      options.collectEvaluationSummaries ?? true,
      cap(options.telemetryMaxEvaluationSummaries, TELEMETRY_DEFAULTS.maxEvaluationSummaries)
    );
    this.contextShapes = new ContextShapeCollector(
      contextUploadMode,
      cap(options.telemetryMaxContextShapeFields, TELEMETRY_DEFAULTS.maxContextShapeFields)
    );
    this.exampleContexts = new ExampleContextCollector(
      contextUploadMode,
      cap(options.telemetryMaxExampleContexts, TELEMETRY_DEFAULTS.maxExampleContexts)
    );
    this.telemetryTransportOptions = {
      flushIntervalMs: options.telemetryFlushIntervalMs,
      timeoutMs: options.telemetryTimeoutMs,
      maxRetainedBatches: options.telemetryMaxRetainedBatches,
      maxRetainedBytes: options.telemetryMaxRetainedBytes,
      maxRetainedAgeMs: options.telemetryMaxRetainedAgeMs,
    };
    // Failover counters ride any enabled telemetry stream regardless of the
    // eval/context opt-outs, but a full telemetry opt-out disables them too.
    this.failover = new FailoverCollector(this.isTelemetryEnabled());
  }

  /**
   * Whether the telemetry reporter runs: an sdk key is present (a workspace to
   * attribute to) AND at least one collector is enabled. Mirrors sdk-go's
   * Options.TelemetryEnabled(); the single source of truth for both the failover
   * collector's enabled state and whether {@link startTelemetry} starts the
   * reporter.
   */
  private isTelemetryEnabled(): boolean {
    if (!this.sdkKey) return false;
    return (
      this.evaluationSummaries.isEnabled() ||
      this.contextShapes.isEnabled() ||
      this.exampleContexts.isEnabled()
    );
  }

  /**
   * Initialize the SDK. Downloads configs from the API (or loads from datadir/datafile)
   * and starts background update mechanisms (SSE/polling).
   *
   * Must be called before using any get* methods.
   *
   * Retries through delivery failures for `initTimeout`, then applies
   * `onInitFailure`: `"fail"` (default) rejects with {@link QuonfigInitError},
   * `"wait"` keeps retrying with no upper bound, `"continue"` resolves on code
   * defaults. In every mode the client keeps retrying in the background and
   * heals; see {@link Quonfig.isReady} and {@link Quonfig.waitForReady}.
   *
   * With `initTimeout <= 0` init() makes exactly one attempt and then applies
   * `onInitFailure`.
   *
   * Calling init() again (concurrently or after it succeeded) returns the same
   * promise rather than starting a second fetch, SSE stream and telemetry
   * reporter. A rejected init() is not remembered, so it can be called again:
   * that call joins the background retry already running, resolving when it
   * heals or applying `onInitFailure` again at `initTimeout`.
   */
  init(): Promise<void> {
    this.initCalled = true;
    if (!this.initPromise) {
      const attempt = this.runInit();
      this.initPromise = attempt;
      attempt.catch(() => {
        if (this.initPromise === attempt) this.initPromise = undefined;
      });
    }
    return this.initPromise;
  }

  private async runInit(): Promise<void> {
    if (this.datadir || this.datafile) {
      this.loadLocalData();
      this.initialized = true;
      this.settleReadyWaiters();
      if (this.datadir && this.dataDirAutoReload) {
        this.startDatadirWatcher();
      }
      this.startTelemetry();
      return;
    }

    // The background retry loop (qfg-9p4i.2) may already have healed the
    // client after an earlier rejection; nothing more to start.
    if (this.initialized) return;
    // A caught failure left the background retry running: join it rather
    // than starting a second fetch loop beside it (qfg-9p4i.17).
    if (this.initFailed && this.initRetryActive) return this.joinInitRetry();
    const start = Date.now();
    this.initStartedAt ??= start;
    const mode = this.onInitFailure;
    // initTimeout <= 0: exactly one attempt, then the policy (decision 8).
    const bounded = this.initTimeout > 0;
    const deadline = bounded ? start + this.initTimeout : Infinity;
    this.logger.debug(
      `[quonfig] init: fetching config (initTimeout=${secsShort(this.initTimeout)}, onInitFailure=${mode})`,
      initEvent("start")
    );

    let attempt = 0;
    let lastErr: unknown;
    /** The last attempt hung (decision 7), and its `<errs>`. */
    let lastHung = true;
    let lastErrs = "";
    let warnedFailure = false;
    let pastDeadline = false;
    let authLogged = false;
    let nextProgressAt = start + INIT_PROGRESS_MS;

    // "deadline" when the deadline, not the backoff, ended the sleep (go's
    // select on the deadline channel). Decided from the wake target, not by
    // re-reading the clock: a timer can fire a millisecond before Date.now()
    // reaches it, which would otherwise start one more doomed attempt.
    const backoffSleep = async (): Promise<"slept" | "deadline" | "closed"> => {
      const base = Math.min(INIT_RETRY_MAX_MS, INIT_RETRY_BASE_MS * 2 ** (attempt - 1));
      const backoff = this.requestWait("init-retry", base / 2 + Math.random() * (base / 2));
      const wakeAt = Date.now() + backoff;
      const cutByDeadline = !pastDeadline && wakeAt >= deadline;
      const r = await this.sleepUntil(cutByDeadline ? deadline : wakeAt);
      if (r === "closed") return "closed";
      return cutByDeadline ? "deadline" : "slept";
    };

    // Attempts are hedged primary+secondary fetches. Between attempts: jittered
    // backoff 0.5s, 1s, 2s, ... capped at 30s (design B.3), cut short by the
    // deadline and by close().
    for (;;) {
      // close() during init wins, as before: init() settles quietly and
      // starts nothing (completeInit is a no-op once closed).
      if (this.closed) return;
      attempt++;
      const legs: LegFailure[] = [];
      const inFlight = this.fetchAndInstall(legs);
      const outcome = await this.settleBefore(inFlight, pastDeadline ? Infinity : deadline);

      if (outcome.kind === "ok") break;
      if (outcome.kind === "closed") return;

      if (outcome.kind === "error") {
        lastErr = outcome.error;
        lastHung = attemptHung(this.legsOf(lastErr) ?? []);
        lastErrs = this.formatErrs(lastErr);
        if (this.isUnauthorized(lastErr)) {
          const status = this.rejectedStatus(lastErr);
          if (mode !== "wait") {
            const msg = `[quonfig] init FAILED: SDK key rejected (${status}) by ${this.legNames()}. Check the key and environment.`;
            this.logger.error(
              `${msg} onInitFailure=${mode}: ${mode === "fail" ? "raising now" : "STARTING ON CODE DEFAULTS. Retrying in background"}.`,
              initEvent("unauthorized")
            );
            this.keepRetryingAfterInit(Promise.reject(lastErr), lastErr);
            if (mode === "continue") return;
            throw new QuonfigInitError("unauthorized", msg, lastErr);
          }
          if (!authLogged) {
            authLogged = true;
            this.logger.error(
              `[quonfig] init: SDK key rejected (${status}) by ${this.legNames()}. Check the key and environment. onInitFailure=wait: still blocking startup and retrying.`,
              initEvent("unauthorized")
            );
          }
        }
        const now = Date.now();
        if (!warnedFailure) {
          warnedFailure = true;
          if (!pastDeadline && bounded) {
            this.logger.warn(
              `[quonfig] init: config not loaded yet, retrying until initTimeout (${secsShort(this.initTimeout)}). ${lastErrs}`,
              initEvent("retrying")
            );
          }
        } else if (now >= nextProgressAt) {
          if (pastDeadline) {
            nextProgressAt = now + INIT_WAIT_PROGRESS_MS;
            this.logger.warn(
              `[quonfig] init: still blocked waiting for config (${Math.floor((now - start) / 1000)}s elapsed, attempt ${attempt}). ${lastErrs}`,
              initEvent("waiting")
            );
          } else {
            nextProgressAt = now + INIT_PROGRESS_MS;
            this.logger.warn(
              `[quonfig] init: still waiting for config (${secs1(now - start)} elapsed of ${secsShort(this.initTimeout)}, attempt ${attempt}). ${lastErrs}`,
              initEvent("waiting")
            );
          }
        }
        if (bounded || pastDeadline) {
          const slept = await backoffSleep();
          if (slept === "closed") return;
          // A new attempt starts whenever time remains before the deadline.
          if (pastDeadline || (slept === "slept" && Date.now() < deadline)) continue;
        }
        // Unbounded (initTimeout <= 0): the one attempt is done; apply the policy.
      } else {
        // The deadline fired mid-attempt: that attempt is the last one (the
        // first included), and `<errs>` describe it, not an earlier completed
        // attempt. Decisions 7 and 10: timeout iff none of its legs has
        // answered yet (every settled leg timed out, the rest still pending).
        lastHung = attemptHung(legs);
        lastErrs = this.formatAttempt(legs);
      }

      // The deadline passed: either mid-attempt (outcome "timeout") or while
      // backing off after a failed attempt, or the one unbounded attempt failed.
      const pending = (): Promise<void> =>
        outcome.kind === "timeout" ? inFlight : Promise.reject(lastErr ?? new Error("no response"));
      const elapsed = secs1(Date.now() - start);
      const errs = lastErrs;
      if (mode === "wait") {
        pastDeadline = true;
        nextProgressAt = Date.now() + INIT_WAIT_PROGRESS_MS;
        this.logger.warn(
          `[quonfig] init: no config after ${elapsed}. onInitFailure=wait: still blocking startup and retrying indefinitely. ${errs}. Use onInitFailure=fail or continue to bound startup.`,
          initEvent("wait")
        );
        if (outcome.kind === "timeout") {
          // Let the attempt in flight finish before starting the next one.
          const late = await this.settleBefore(inFlight, Infinity);
          if (late.kind === "ok") break;
          if (late.kind === "error") lastErr = late.error;
        } else if (!bounded) {
          if ((await backoffSleep()) === "closed") return;
        }
        continue;
      }
      if (mode === "continue") {
        this.logger.error(
          `[quonfig] init: no config after ${elapsed}. onInitFailure=continue: STARTING ON CODE DEFAULTS. This instance may disagree with the rest of your fleet. Retrying in background. ${errs}`,
          initEvent("continue")
        );
        this.keepRetryingAfterInit(pending(), lastErr);
        return;
      }
      const reason: QuonfigInitErrorReason = lastHung ? "timeout" : "unavailable";
      this.logger.error(
        `[quonfig] init FAILED: no config after ${elapsed}. ${errs}. onInitFailure=fail: raising QuonfigInitError. Options: onInitFailure=wait to keep waiting, onInitFailure=continue to start on code defaults, or raise initTimeout.`,
        initEvent("failed")
      );
      this.keepRetryingAfterInit(pending(), lastErr);
      throw this.initError(reason, elapsed, errs, lastErr);
    }

    if (warnedFailure || pastDeadline) {
      // WARN, not INFO: the filter level that saw the failure must also see
      // the recovery (design section C).
      this.logger.warn(
        `[quonfig] init recovered: config loaded after ${secs1(Date.now() - start)}${this.healDetail()}. Now serving live config.`,
        initEvent("recovered")
      );
    }
    this.completeInit();
  }

  private initError(
    reason: QuonfigInitErrorReason,
    elapsed: string,
    errs: string,
    cause: unknown
  ): QuonfigInitError {
    const head =
      reason === "timeout"
        ? `[quonfig] Initialization timed out: no config after ${elapsed}`
        : `[quonfig] init failed: no config after ${elapsed}`;
    return new QuonfigInitError(reason, `${head}. ${errs}`, cause);
  }

  /**
   * init() called again after a caught failure, while the background retry
   * loop runs (I5). Joins that loop instead of starting a second
   * one: resolves when it heals, otherwise applies `onInitFailure` once at
   * `initTimeout` (or after the loop's next attempt when initTimeout <= 0).
   */
  private async joinInitRetry(): Promise<void> {
    const mode = this.onInitFailure;
    const start = Date.now();
    this.logger.debug(
      `[quonfig] init: joining the background retry (initTimeout=${secsShort(this.initTimeout)}, onInitFailure=${mode})`,
      initEvent("start")
    );
    let waiter!: { resolve: () => void; reject: (err: Error) => void };
    const ready = new Promise<void>((resolve, reject) => {
      waiter = { resolve, reject };
      this.readyWaiters.push(waiter);
    });
    const attemptDone = Symbol("attempt-done");
    let gate: Promise<void> = ready;
    if (mode !== "wait" && this.initTimeout <= 0) {
      const next = new Promise<void>((resolve) => this.initRetryAttemptWaiters.push(resolve));
      gate = Promise.race([
        ready,
        next.then(() => {
          if (!this.initialized) throw attemptDone;
        }),
      ]);
    }
    this.initRetryKick?.();
    const outcome = await this.settleBefore(
      gate,
      mode === "wait" || this.initTimeout <= 0 ? Infinity : start + this.initTimeout
    );
    this.readyWaiters = this.readyWaiters.filter((w) => w !== waiter);
    ready.catch(() => {});
    if (outcome.kind === "ok" || outcome.kind === "closed" || this.closed || this.initialized) {
      return;
    }
    if (outcome.kind === "error" && outcome.error !== attemptDone) return;

    const elapsed = secs1(Date.now() - start);
    const lastErr = this.initRetryLastErr;
    const errs = this.formatErrs(lastErr);
    if (mode === "continue") {
      this.logger.error(
        `[quonfig] init: no config after ${elapsed}. onInitFailure=continue: STARTING ON CODE DEFAULTS. This instance may disagree with the rest of your fleet. Retrying in background. ${errs}`,
        initEvent("continue")
      );
      return;
    }
    const legs = this.legsOf(lastErr);
    const reason: QuonfigInitErrorReason =
      lastErr === undefined || attemptHung(legs ?? []) ? "timeout" : "unavailable";
    this.logger.error(
      `[quonfig] init FAILED: no config after ${elapsed}. ${errs}. onInitFailure=fail: raising QuonfigInitError. Options: onInitFailure=wait to keep waiting, onInitFailure=continue to start on code defaults, or raise initTimeout.`,
      initEvent("failed")
    );
    throw this.initError(reason, elapsed, errs, lastErr);
  }

  /**
   * After init() gave up (fail rejected, or continue resolved on defaults): keep
   * the object alive and hand retrying to the background loop (Decisions 4).
   */
  private keepRetryingAfterInit(pending: Promise<void>, lastErr: unknown): void {
    // The loop attaches its handler at once, but make sure a rejected
    // placeholder can never surface as unhandled.
    pending.catch(() => {});
    if (this.closed || this.initialized) return;
    this.initFailed = true;
    // Start the update channel and telemetry now, like a healthy boot would,
    // so a degraded client still reports telemetry and can heal from SSE or
    // the poller (qfg-9p4i.17, I6). completeInit does not start them again.
    this.startBackgroundWorkers();
    this.startInitRetry(pending, lastErr);
  }

  /** Await `p` until the epoch-ms `deadline` or close(), whichever is first. */
  private async settleBefore(
    p: Promise<void>,
    deadline: number
  ): Promise<{ kind: "ok" } | { kind: "error"; error: unknown } | { kind: "timeout" | "closed" }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wake: (() => void) | undefined;
    const guards: Promise<{ kind: "timeout" | "closed" }>[] = [
      new Promise((resolve) => {
        wake = () => resolve({ kind: "closed" });
        this.closeWaiters.push(wake);
      }),
    ];
    if (deadline !== Infinity) {
      guards.push(
        new Promise((resolve) => {
          timer = setTimeout(
            () => resolve({ kind: "timeout" }),
            Math.max(0, deadline - Date.now())
          );
        })
      );
    }
    try {
      return await Promise.race([
        p.then(
          () => ({ kind: "ok" as const }),
          (error: unknown) => ({ kind: "error" as const, error })
        ),
        ...guards,
      ]);
    } finally {
      // An armed timer would keep the event loop alive after init() settles.
      clearTimeout(timer);
      this.closeWaiters = this.closeWaiters.filter((w) => w !== wake);
    }
  }

  /** Sleep until the epoch-ms `until`, or until close(). */
  private async sleepUntil(until: number): Promise<"slept" | "closed"> {
    const never = new Promise<void>(() => {});
    const r = await this.settleBefore(never, until);
    return r.kind === "closed" ? "closed" : "slept";
  }

  /** The failed legs of the cycle behind `err`, when it was a fetch cycle. */
  private legsOf(err: unknown): LegFailure[] | undefined {
    return err && typeof err === "object" ? cycleLegFailures.get(err) : undefined;
  }

  /**
   * Every fired leg (primary and, when configured, secondary) answered
   * auth-class (401/403/404/410, decision 6) in the cycle behind `err`. Never
   * decided from the primary alone.
   */
  private isUnauthorized(err: unknown): boolean {
    const legs = this.legsOf(err);
    // The hedge fires at most primary + secondary, so with more apiUrls those
    // two are every leg that can answer.
    const required = Math.min(2, this.transport.legCount());
    if (!legs || new Set(legs.map((l) => l.index)).size < required) return false;
    return legs.every((l) => isAuthClassStatus(l.status));
  }

  /** The primary's auth-class status (else the first leg's) for the log line. */
  private rejectedStatus(err: unknown): number {
    const legs = this.legsOf(err) ?? [];
    return (legs.find((l) => l.index === 0) ?? legs[0])?.status ?? 401;
  }

  /** "primary and secondary", or "primary" with one configured leg. */
  private legNames(): string {
    return this.transport.legCount() > 1 ? "primary and secondary" : "primary";
  }

  /**
   * `<errs>` from the logging contract: `primary=<host>: <error>; secondary=<host>: <error>`.
   * Hosts and `HTTP <status>` only; never the SDK key, URL credentials or an
   * upstream response body (decision 9).
   */
  private formatErrs(err: unknown): string {
    const name = (i: number): string => (i === 0 ? "primary" : "secondary");
    const legs = this.legsOf(err);
    if (legs && legs.length > 0) {
      return [...legs]
        .sort((a, b) => a.index - b.index)
        .map((l) => `${name(l.index)}=${this.transport.hostAt(l.index)}: ${legErrorText(l)}`)
        .join("; ");
    }
    const n = Math.min(2, this.transport.legCount());
    const what = err === undefined ? "no response" : describeError(err);
    const parts: string[] = [];
    for (let i = 0; i < n; i++) parts.push(`${name(i)}=${this.transport.hostAt(i)}: ${what}`);
    return parts.join("; ");
  }

  /**
   * `<errs>` for an attempt still in flight at the deadline: the legs that
   * failed so far, and "timed out" for every leg that had not answered.
   */
  private formatAttempt(failed: readonly LegFailure[]): string {
    const n = Math.min(2, this.transport.legCount());
    const parts: string[] = [];
    for (let i = 0; i < n; i++) {
      const l = failed.find((f) => f.index === i);
      const name = i === 0 ? "primary" : "secondary";
      parts.push(`${name}=${this.transport.hostAt(i)}: ${l ? legErrorText(l) : "timed out"}`);
    }
    return parts.join("; ");
  }

  /** " via secondary (version v)" for the heal line. */
  private healDetail(): string {
    // -1 (no HTTP leg recorded, e.g. healed by SSE, which is pinned to the
    // primary stream) reads as primary.
    const via = this.resolvedFromIndex > 0 ? "secondary" : "primary";
    const v = this.store.getVersion();
    return ` via ${via}${v ? ` (version ${v})` : ""}`;
  }

  /**
   * Whether the client holds Quonfig config and is serving it (design B.4).
   * False before init(), and while a failed or `continue` init is still
   * retrying in the background.
   */
  isReady(): boolean {
    return this.initialized;
  }

  /**
   * Resolve once the client holds config (design B.4). With `timeoutMs`, reject
   * with `QuonfigInitError` (reason `"timeout"`) if it is not ready by then.
   * Rejects (reason `"unavailable"`) if the client is closed first. Does not
   * start init(); call init() first.
   */
  waitForReady(options: { timeoutMs?: number } = {}): Promise<void> {
    if (this.initialized) return Promise.resolve();
    if (this.closed) {
      return Promise.reject(
        new QuonfigInitError("unavailable", "[quonfig] waitForReady: the client is closed")
      );
    }
    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      this.readyWaiters.push(waiter);
      const timeoutMs = options.timeoutMs;
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          this.readyWaiters = this.readyWaiters.filter((w) => w !== waiter);
          reject(
            new QuonfigInitError(
              "timeout",
              `[quonfig] waitForReady: no config after ${secs1(timeoutMs)}`
            )
          );
        }, timeoutMs);
      }
    });
  }

  private settleReadyWaiters(err?: Error): void {
    const waiters = this.readyWaiters;
    this.readyWaiters = [];
    for (const w of waiters) {
      if (err) w.reject(err);
      else w.resolve();
    }
  }

  /**
   * Flip ready and start the update channel and telemetry. Idempotent: an
   * explicit init() retry and the background retry loop can both land here.
   */
  private completeInit(): void {
    // close() ran while the fetch was in flight: don't start SSE, the poller
    // or the telemetry reporter that nothing would ever stop.
    if (this.closed || this.initialized) return;

    this.initialized = true;
    this.stopInitRetry();
    this.settleReadyWaiters();
    this.startBackgroundWorkers();
  }

  /**
   * Start the update channel (SSE, or the poller when SSE is off) and the
   * telemetry reporter. Once per client: at a healthy init, or at the init
   * decision point of a degraded client (fail caught, or continue), whose heal
   * then starts nothing new (I6).
   */
  private startBackgroundWorkers(): void {
    if (this.closed || this.backgroundWorkersStarted) return;
    this.backgroundWorkersStarted = true;

    // Boot log: announce the chosen update mode so deployers can see the new
    // SSE-with-fallback behavior at startup. Per qfg-47c2.7 acceptance.
    this.logBootMode();

    // Start SSE for real-time updates
    if (this.enableSSE) {
      this.startSSE();
    } else if (this.fallbackPollEnabled) {
      // No SSE configured — Layer 2 acts as the *only* update channel.
      this.engageFallbackPoller("sse-disabled");
    }

    // Start telemetry reporter
    this.startTelemetry();
  }

  /**
   * Background retry after a rejected init(). First lets the
   * attempt init() gave up on settle (its late install heals at once), then
   * retries with jittered backoff 0.5s, 1s, 2s, ... capped at 30s (design B.3).
   * An auth-class rejection (401/403 from the primary) waits the auth-probe
   * period instead, like the existing auth-failed regime. Stops on heal or
   * close().
   */
  private startInitRetry(inFlight: Promise<void>, firstErr: unknown): void {
    if (this.initRetryActive) return;
    this.initRetryActive = true;
    this.initRetryNextWarnAt = Date.now() + INIT_RETRY_WARN_FIRST_MS;
    let attempt = 0;
    let lastErr: unknown = firstErr;
    this.initRetryLastErr = firstErr;

    const attemptSettled = (): void => {
      const waiters = this.initRetryAttemptWaiters;
      this.initRetryAttemptWaiters = [];
      for (const w of waiters) w();
    };

    const onSettled = (p: Promise<void>): void => {
      p.then(
        () => {
          if (!this.initRetryActive) return;
          this.healFromInitRetry();
          attemptSettled();
        },
        (err) => {
          if (!this.initRetryActive || this.closed || this.initialized) return;
          lastErr = err;
          this.initRetryLastErr = err;
          this.maybeWarnInitRetry(lastErr);
          attemptSettled();
          schedule();
        }
      );
    };

    const runNow = (): void => {
      this.initRetryTimer = undefined;
      if (!this.initRetryActive || this.closed || this.initialized) return;
      onSettled(this.fetchAndInstall());
    };
    // A joined init() (I5) wants an attempt now rather than after the
    // backoff: run it at once, or right after the attempt in flight settles.
    let kicked = false;
    this.initRetryKick = () => {
      if (!this.initRetryTimer) {
        kicked = true;
        return;
      }
      clearTimeout(this.initRetryTimer);
      runNow();
    };

    const schedule = (): void => {
      const base = Math.min(INIT_RETRY_MAX_MS, INIT_RETRY_BASE_MS * 2 ** attempt);
      attempt++;
      // Uniform in [base/2, base], mirroring the SSE reconnect jitter.
      let wait = base / 2 + Math.random() * (base / 2);
      if (lastErr instanceof AuthRejectedError) wait = this.authProbeWaitMs();
      if (kicked) {
        kicked = false;
        wait = 0;
      }
      this.initRetryTimer = setTimeout(runNow, this.requestWait("init-retry", wait));
      const t = this.initRetryTimer as any;
      if (t && typeof t === "object" && "unref" in t) t.unref();
    };

    onSettled(inFlight);
  }

  private stopInitRetry(): void {
    this.initRetryActive = false;
    this.initRetryKick = undefined;
    if (this.initRetryTimer) {
      clearTimeout(this.initRetryTimer);
      this.initRetryTimer = undefined;
    }
  }

  private healFromInitRetry(): void {
    if (this.closed || this.initialized) {
      this.stopInitRetry();
      return;
    }
    const elapsed = secs1(Date.now() - (this.initStartedAt ?? Date.now()));
    // WARN, not INFO: the filter level that saw the failure must also see the
    // recovery (design section C).
    this.logger.warn(
      `[quonfig] init recovered: config loaded after ${elapsed}${this.healDetail()}. Now serving live config.`,
      initEvent("recovered")
    );
    this.completeInit();
  }

  /** Throttled WARN while not ready: every 30s for 5 min, then every 5 min. */
  private maybeWarnInitRetry(err: unknown): void {
    const now = Date.now();
    if (this.initRetryNextWarnAt === undefined || now < this.initRetryNextWarnAt) return;
    const sinceStart = now - (this.initStartedAt ?? now);
    this.initRetryNextWarnAt =
      now +
      (sinceStart < INIT_RETRY_WARN_FAST_WINDOW_MS
        ? INIT_RETRY_WARN_FIRST_MS
        : INIT_RETRY_WARN_SLOW_MS);
    const secs = Math.floor(sinceStart / 1000);
    this.logger.warn(
      `[quonfig] still not connected to Quonfig delivery (${Math.floor(secs / 60)}m${secs % 60}s since start); serving defaults. ${this.formatErrs(err)}`,
      initEvent("not_connected")
    );
  }

  private logBootMode(): void {
    if (this.enableSSE && this.fallbackPollEnabled) {
      this.logger.info(
        `[quonfig] update channel: SSE (real-time) with HTTP fallback poll every ${this.fallbackPollIntervalMs}ms when SSE is unavailable`
      );
    } else if (this.enableSSE) {
      this.logger.info(
        "[quonfig] update channel: SSE only (fallback poll disabled — set fallbackPollEnabled=true for HTTP fallback during SSE outages)"
      );
    } else if (this.fallbackPollEnabled) {
      this.logger.info(
        `[quonfig] update channel: HTTP polling only (every ${this.fallbackPollIntervalMs}ms; SSE disabled)`
      );
    } else {
      this.logger.info(
        "[quonfig] update channel: NONE (both SSE and fallback poll are disabled — config will not refresh after init)"
      );
    }
  }

  // ---- Reads ---------------------------------------------------------------
  //
  // The typed getters share one contract (qfg-zvyy), the same in every
  // Quonfig SDK. Each returns a value of its type, or "no value":
  //
  //   - a missing key, or a flag with no matching rule;
  //   - a value of another type (no string coercion: a stored "false" is a
  //     string, never a bool);
  //   - a malformed stored or ENV_VAR value;
  //   - an unset ENV_VAR or a decryption failure.
  //
  // "No value" returns the caller's default when one is passed. Without one,
  // the `onNoDefault` policy decides: "error" (the default) throws the
  // underlying error, "warn" and "ignore" return undefined. Every case but a
  // missing key / no match logs one WARN per key per client; it names the
  // key, never the value.

  /**
   * Get a config value by key, as its stored type. Returns `defaultValue`
   * when the key is missing or the value cannot be resolved (unset ENV_VAR,
   * decryption failure, malformed value).
   */
  get(key: string, contexts?: Contexts, defaultValue?: any): any {
    return this.read(key, contexts, defaultValue, undefined);
  }

  /** Get the value of a string (or log_level) config. */
  getString(key: string, contexts?: Contexts): string | undefined;
  getString(key: string, contexts: Contexts | undefined, defaultValue: string): string;
  getString(key: string, contexts?: Contexts, defaultValue?: string): string | undefined {
    return this.read(key, contexts, defaultValue, "string") as string | undefined;
  }

  /**
   * Get the value of an int or double config. A string, even "3", is a type
   * mismatch. Use {@link Quonfig.getInt} to require a whole number.
   */
  getNumber(key: string, contexts?: Contexts): number | undefined;
  getNumber(key: string, contexts: Contexts | undefined, defaultValue: number): number;
  getNumber(key: string, contexts?: Contexts, defaultValue?: number): number | undefined {
    return this.read(key, contexts, defaultValue, "number") as number | undefined;
  }

  /**
   * Get the value of an int config, or of a double config holding a whole
   * number within +/-(2^53-1) (3.0 -> 3). It never truncates: 3.9 is a type
   * mismatch.
   */
  getInt(key: string, contexts?: Contexts): number | undefined;
  getInt(key: string, contexts: Contexts | undefined, defaultValue: number): number;
  getInt(key: string, contexts?: Contexts, defaultValue?: number): number | undefined {
    return this.read(key, contexts, defaultValue, "int") as number | undefined;
  }

  /** Get the value of a bool config. A stored string "false" is a type mismatch. */
  getBool(key: string, contexts?: Contexts): boolean | undefined;
  getBool(key: string, contexts: Contexts | undefined, defaultValue: boolean): boolean;
  getBool(key: string, contexts?: Contexts, defaultValue?: boolean): boolean | undefined {
    return this.read(key, contexts, defaultValue, "bool") as boolean | undefined;
  }

  /** Get the value of a string_list config. */
  getStringList(key: string, contexts?: Contexts): string[] | undefined;
  getStringList(key: string, contexts: Contexts | undefined, defaultValue: string[]): string[];
  getStringList(key: string, contexts?: Contexts, defaultValue?: string[]): string[] | undefined {
    return this.read(key, contexts, defaultValue, "string_list") as string[] | undefined;
  }

  /**
   * Get the value of a duration config, in milliseconds. A malformed value,
   * stored or ENV_VAR-provided, is "no value".
   */
  getDuration(key: string, contexts?: Contexts): number | undefined;
  getDuration(key: string, contexts: Contexts | undefined, defaultValue: number): number;
  getDuration(key: string, contexts?: Contexts, defaultValue?: number): number | undefined {
    return this.read(key, contexts, defaultValue, "duration") as number | undefined;
  }

  /** Get the parsed value of a json config (a fresh copy on every call). */
  getJSON(key: string, contexts?: Contexts, defaultValue?: any): any {
    return this.read(key, contexts, defaultValue, "json");
  }

  /**
   * Get a boolean config value with evaluation details (reason + error code).
   *
   * Never throws: errors are surfaced as `{ value: undefined, reason:
   * "ERROR", errorCode: ... }`. A non-bool value is `TYPE_MISMATCH`; a
   * value that does not parse as its declared type (a malformed stored or
   * ENV_VAR value) is `PARSE_ERROR`.
   */
  getBoolDetails(key: string, contexts?: Contexts): EvaluationDetails<boolean> {
    return this.evaluateDetailsTyped<boolean>(key, "bool", contexts);
  }

  /**
   * Get a string config value with evaluation details (reason + error code).
   * Never throws — errors surface via `reason: "ERROR"` + `errorCode`.
   */
  getStringDetails(key: string, contexts?: Contexts): EvaluationDetails<string> {
    return this.evaluateDetailsTyped<string>(key, "string", contexts);
  }

  /**
   * Get an int or double config value with evaluation details (reason +
   * error code). Never throws — errors surface via `reason: "ERROR"` +
   * `errorCode`.
   */
  getNumberDetails(key: string, contexts?: Contexts): EvaluationDetails<number> {
    return this.evaluateDetailsTyped<number>(key, "number", contexts);
  }

  /**
   * Get a string-list config value with evaluation details (reason + error code).
   * Never throws — errors surface via `reason: "ERROR"` + `errorCode`.
   */
  getStringListDetails(key: string, contexts?: Contexts): EvaluationDetails<string[]> {
    return this.evaluateDetailsTyped<string[]>(key, "string_list", contexts);
  }

  /**
   * Get a JSON config value with evaluation details (reason + error code).
   * Never throws — errors surface via `reason: "ERROR"` + `errorCode`.
   */
  getJSONDetails(key: string, contexts?: Contexts): EvaluationDetails<unknown> {
    return this.evaluateDetailsTyped<unknown>(key, "json", contexts);
  }

  /**
   * Evaluate a config of any type and return its value in its stored form,
   * with evaluation details. There is no type check, coercion or parse
   * validation: a duration is its ISO 8601 text exactly as stored ("PT90S"),
   * a json config its object, a string_list its array; the caller validates.
   * `valueType` is the config's stored value type. ENV_VAR provision and
   * decryption still apply. Reason, variant, flagMetadata and telemetry match
   * the typed `*Details` getters. Never throws.
   */
  evaluateDetails(key: string, contexts?: Contexts): StoredEvaluationDetails {
    return this.evaluateDetailsTyped<unknown>(key, undefined, contexts);
  }

  /**
   * Check if a feature flag is enabled. Never throws: a missing key, a flag
   * with no matching rule, a non-bool value (a stored string "true" is not a
   * bool), any resolution error, or a call before `init()` returns false.
   * Each of those logs one WARN per key per client (a missing key or no
   * match is not logged under `onNoDefault: "ignore"`).
   */
  isEnabled(key: string, contexts?: Contexts): boolean {
    try {
      if (!this.initialized && !this.initFailed) {
        this.warnNotInitializedOnce(key);
        return false;
      }
      const result = this.resolveForRead(key, contexts);
      if (result.kind === "absent") {
        if (this.onNoDefault !== "ignore") {
          this.warnReadFailureOnce(key, `No value found for key "${key}"`, "returning false");
        }
        return false;
      }
      if (result.kind === "error") {
        this.warnReadFailureOnce(key, describeReadError(result.error), "returning false");
        return false;
      }
      return convertTyped(key, result.value, "bool") as boolean;
    } catch (err) {
      this.warnReadFailureOnce(key, describeReadError(err), "returning false");
      return false;
    }
  }

  /** @deprecated Use `isEnabled` instead. Kept for backwards compatibility with the Reforge launch SDK and earlier Quonfig releases. */
  isFeatureEnabled(key: string, contexts?: Contexts): boolean {
    return this.isEnabled(key, contexts);
  }

  /**
   * One read through the contract: resolve, convert to `want` (the stored
   * type when `want` is undefined), and map "no value" to the default or the
   * onNoDefault policy.
   */
  private read(
    key: string,
    contexts: Contexts | undefined,
    defaultValue: unknown,
    want: ReadType | undefined
  ): any {
    if (this.notReady()) {
      this.warnNotReadyOnce(key);
      return this.handleNoDefault(key, defaultValue);
    }
    const result = this.resolveForRead(key, contexts);
    if (result.kind === "absent") return this.handleNoDefault(key, defaultValue);
    if (result.kind === "ok") {
      try {
        return want === undefined
          ? convertNatural(key, result.value)
          : convertTyped(key, result.value, want);
      } catch (err) {
        return this.readFailed(key, defaultValue, err);
      }
    }
    return this.readFailed(key, defaultValue, result.error);
  }

  /**
   * Evaluate and resolve `key` (ENV_VAR, decryption). Records context and
   * evaluation telemetry for a resolved value. Never throws for a config
   * problem: those come back as `{ kind: "error" }`.
   */
  private resolveForRead(
    key: string,
    contexts: Contexts | undefined,
    storedFormRead = false,
    withEvaluation = false
  ):
    | { kind: "absent" }
    | { kind: "error"; error: unknown }
    | {
        kind: "ok";
        value: Value;
        /** Built when `withEvaluation` (details reads) or for eval summaries. */
        evaluation: Evaluation | undefined;
        hashPropertyMissing: boolean;
      } {
    const mergedContexts = layerContexts(this.globalContext, contexts);
    const config = this.store.get(key);
    if (config === undefined) return { kind: "absent" };

    this.recordContextTelemetry(mergedContexts);

    const match = this.evaluator.evaluateConfig(config, this.environmentId, mergedContexts);
    this.warnIfHashPropertyMissing(config.key, match);
    if (!match.isMatch || match.value === undefined) return { kind: "absent" };

    let resolved: Value;
    let reportableValue: GetValue | undefined;
    try {
      ({ resolved, reportableValue } = this.resolver.resolveValue(
        match.value,
        config.key,
        config.valueType,
        this.environmentId,
        mergedContexts,
        config.type,
        match.storedValue
      ));
    } catch (error) {
      return { kind: "error", error };
    }

    let unwrapped: unknown;
    try {
      unwrapped = convertNatural(config.key, resolved);
    } catch (error) {
      // A malformed stored value: no evaluation to report, except for a
      // stored-form read (evaluateDetails), which reports the value as stored.
      if (!storedFormRead) return { kind: "error", error };
      unwrapped = resolved.value;
    }

    // A typed getter only needs the Evaluation for eval summaries, and the
    // summary collector ignores log_level configs (and everything when it is
    // off), so skip building it (and computing the reason) in those cases.
    let evaluation: Evaluation | undefined;
    if (withEvaluation || (config.type !== "log_level" && this.evaluationSummaries.isEnabled())) {
      evaluation = {
        configId: config.id,
        configKey: config.key,
        configType: config.type,
        unwrappedValue: unwrapped as GetValue,
        reportableValue: reportableValue,
        ruleIndex: match.ruleIndex,
        weightedValueIndex: match.weightedValueIndex >= 0 ? match.weightedValueIndex : undefined,
        reason: computeReason(match, config),
      };
      this.evaluationSummaries.push(evaluation, summaryValueRef(match, resolved));
    }
    return {
      kind: "ok",
      value: resolved,
      evaluation,
      hashPropertyMissing: match.missingHashProperty !== undefined,
    };
  }

  /**
   * A read that found the key but could not produce a value: log once per
   * key, then the caller's default, else the onNoDefault policy (which
   * rethrows the underlying error under "error").
   */
  private readFailed(key: string, defaultValue: unknown, err: unknown): any {
    const outcome =
      defaultValue !== undefined
        ? "returning the caller's default"
        : this.onNoDefault === "error"
          ? 'no default was passed, so the read throws (onNoDefault: "error")'
          : "no default was passed, returning undefined";
    this.warnReadFailureOnce(key, describeReadError(err), outcome);
    if (defaultValue !== undefined) return defaultValue;
    if (this.onNoDefault === "error") throw err;
    return undefined;
  }

  /**
   * Check if a log message should be logged at the given level.
   *
   * Two shapes are supported:
   *
   * 1. `{configKey, ...}` — primitive shape. Evaluates the named config
   *    as a log level. The caller is responsible for any per-logger routing.
   *
   * 2. `{loggerPath, ...}` — convenience shape. Requires `loggerKey` on
   *    the Quonfig constructor. The SDK evaluates `loggerKey` with
   *    `contexts["quonfig-sdk-logging"] = { key: loggerPath }` merged in,
   *    letting a single config drive per-logger rules. `loggerPath` is
   *    passed through without normalization.
   */
  shouldLog(args: {
    configKey: string;
    desiredLevel: string;
    defaultLevel?: string;
    contexts?: Contexts;
  }): boolean;
  shouldLog(args: {
    loggerPath: string;
    desiredLevel: string;
    defaultLevel?: string;
    contexts?: Contexts;
  }): boolean;
  shouldLog(args: {
    configKey?: string;
    loggerPath?: string;
    desiredLevel: string;
    defaultLevel?: string;
    contexts?: Contexts;
  }): boolean {
    const desiredLevelNum = parseLevel(args.desiredLevel);
    if (desiredLevelNum === undefined) {
      this.logger.warn(`Invalid desiredLevel "${args.desiredLevel}". Returning true.`);
      return true;
    }

    const defaultLevelNum = parseLevel(args.defaultLevel) ?? DEFAULT_LOG_LEVEL;

    let resolvedConfigKey: string;
    let resolvedContexts: Contexts | undefined = args.contexts;

    if (args.loggerPath !== undefined) {
      if (args.configKey !== undefined) {
        throw new Error("[quonfig] shouldLog: pass either `configKey` or `loggerPath`, not both.");
      }
      if (!this.loggerKey) {
        throw new Error(
          "[quonfig] shouldLog({loggerPath}) requires the `loggerKey` option on the Quonfig constructor. " +
            'Pass `loggerKey: "log-level.<your-app>"` or use the `configKey` form instead.'
        );
      }
      resolvedConfigKey = this.loggerKey;
      // Inject the logger path under the quonfig-sdk-logging context with a
      // `key` property. The existing example-context telemetry (see
      // src/telemetry/exampleContexts.ts) auto-captures contexts that have a
      // `key`, so logger paths show up in the dashboard for free.
      resolvedContexts = mergeContexts(args.contexts, {
        [QUONFIG_SDK_LOGGING_CONTEXT_NAME]: { key: args.loggerPath },
      });
    } else if (args.configKey !== undefined) {
      resolvedConfigKey = args.configKey;
    } else {
      throw new Error("[quonfig] shouldLog requires either `configKey` or `loggerPath`.");
    }

    return shouldLog({
      configKey: resolvedConfigKey,
      desiredLevel: desiredLevelNum,
      defaultLevel: defaultLevelNum,
      getConfig: (logKey: string) => {
        try {
          return this.get(logKey, resolvedContexts, undefined);
        } catch {
          return undefined;
        }
      },
    });
  }

  /**
   * Get all config keys currently in the store.
   */
  keys(): string[] {
    if (this.notReady()) return [];
    return this.store.keys();
  }

  /**
   * Server-safe raw match: returns the matched Value + a dependency tree
   * (providedBy) WITHOUT reading process.env and WITHOUT decrypting
   * secrets. For use on servers that ship config to customer SDKs;
   * customer SDKs resolve the dependencies in their own runtime.
   */
  getRawMatch(key: string, contexts?: Contexts): RawMatch | undefined {
    if (this.notReady()) return undefined;
    const mergedContexts = mergeContexts(this.globalContext, contexts);
    return this.dependencyResolver.resolveWithDependencies(key, this.environmentId, mergedContexts);
  }

  /**
   * Get the raw ConfigResponse for a key (for advanced usage / CLI tooling).
   */
  rawConfig(key: string): import("./types").ConfigResponse | undefined {
    if (this.notReady()) return undefined;
    return this.store.get(key);
  }

  /**
   * Wall-clock time of the most recent successful refresh — the last moment the
   * SDK confirmed its config source was reachable and its held config current.
   * This is a LIVENESS signal, not an install counter:
   *
   * - any envelope install (initial fetch, SSE push, fallback poll, datadir
   *   load/reload) advances it, and
   * - so does an HTTP config fetch that completed successfully WITHOUT
   *   installing — a 304 Not Modified, or a 200 the reject-older guard dropped
   *   as equal-or-older — and a received-and-processed SSE message that was a
   *   guard no-op. In all of those the source answered and the held config was
   *   confirmed current.
   *
   * Transport errors never advance it. Returns `undefined` before the first
   * successful refresh.
   *
   * Without this, a healthy long-lived client parked on 304s under-reports
   * liveness — the stamp freezes even though every fetch succeeds.
   *
   * **Diagnostic only.** Do NOT wire this into a Kubernetes liveness probe —
   * a transient network blip will trip any freshness threshold and cause a
   * rolling restart cascade. See the README "Diagnostic health signals"
   * section.
   */
  lastSuccessfulRefresh(): Date | undefined {
    return this.lastSuccessfulRefreshAt;
  }

  /**
   * Stamp "now" as the most recent successful refresh. Called by
   * {@link Quonfig.installEnvelope} for installs (inline), and directly at the
   * successful-but-NOT-installed sites: a 304, a 200 dropped by the
   * reject-older guard, or a guard-no-op'd SSE message. Transport errors never
   * call it. Callers on the fetch/SSE paths must stamp ONLY for the
   * not-installed outcomes so an install never double-stamps.
   */
  private recordSuccessfulRefresh(): void {
    this.lastSuccessfulRefreshAt = new Date();
  }

  /**
   * Conditionally refresh the in-memory envelope from api-delivery, but only
   * if the last successful refresh is older than `durationMs`. Intended for
   * serverless / lambda environments where background timers are paused
   * while the container is frozen — call this at the top of each request to
   * bound staleness without doing a network round-trip on every invocation.
   *
   * Returns the in-flight refresh `Promise<void>` when a fetch is started, or
   * `undefined` when no fetch was needed (still fresh, already refreshing,
   * running from datadir/datafile, or `close()` has been called). Concurrent
   * calls coalesce onto the same in-flight promise.
   *
   * The returned promise rejects if the underlying HTTP fetch fails; callers
   * that don't await it (fire-and-forget) should attach `.catch()` to avoid
   * an unhandled-rejection warning.
   */
  updateIfStalerThan(durationMs: number): Promise<void> | undefined {
    if (this.closed) return undefined;
    if (this.datadir || this.datafile) return undefined;
    if (this.inFlightRefresh) return this.inFlightRefresh;
    const last = this.lastSuccessfulRefreshAt?.getTime();
    if (last === undefined) return undefined;
    if (Date.now() - last < durationMs) return undefined;

    const p = this.fetchAndInstall().finally(() => {
      this.inFlightRefresh = undefined;
    });
    this.inFlightRefresh = p;
    return p;
  }

  /**
   * Current aggregate connection state for this client.
   *
   * - `initializing` — `init()` has not yet completed, or the SSE stream has
   *   not yet delivered its first frame (nor failed) since init.
   * - `connected` — SSE is live, or the SDK is running from a local
   *   datadir/datafile and has loaded its envelope.
   * - `disconnected` — no channel is currently delivering updates (SSE has
   *   errored but the fallback grace timer has not elapsed yet, the client is
   *   auth-failed after a rejected fetch cycle (401/403/404/410), or `close()`
   *   has been called).
   * - `falling_back` — the Layer 2 HTTP fallback poller is the active update
   *   channel.
   *
   * **Diagnostic only.** Do NOT wire this into a Kubernetes liveness probe —
   * see the README "Diagnostic health signals" section.
   */
  connectionState(): ConnectionState {
    if (this.closed) return "disconnected";
    if (!this.initialized) return "initializing";
    // R6: auth-failed reports disconnected, never falling_back.
    if (this.authFailed) return "disconnected";
    if (this.fallbackPollerEngaged) return "falling_back";
    if (this.sseConnection && this.lastSSEState !== "connected") {
      // Before the stream's first edge (connecting, or 200 headers with no
      // frame yet) the client is still initializing, not disconnected.
      return this.sseEdgeSeen ? "disconnected" : "initializing";
    }
    return "connected";
  }

  /**
   * Create a BoundQuonfig with the given context baked in.
   *
   * With a callback, invokes `fn` with the BoundQuonfig and returns its result
   * (including Promises), so callers can scope work to a context without
   * leaking the bound client.
   */
  withContext(contexts: Contexts): BoundQuonfig;
  withContext<T>(contexts: Contexts, fn: (rf: BoundQuonfig) => T): T;
  withContext<T>(contexts: Contexts, fn?: (rf: BoundQuonfig) => T): BoundQuonfig | T {
    const bound = new BoundQuonfig(this, ownedContexts(this.globalContext, contexts));
    return fn ? fn(bound) : bound;
  }

  /** @deprecated Use {@link Quonfig.withContext} instead. A deprecated alias kept for backwards compatibility with the Prefab-fork lineage; it behaves exactly like `withContext`. */
  inContext(contexts: Contexts): BoundQuonfig;
  /** @deprecated Use {@link Quonfig.withContext} instead. A deprecated alias kept for backwards compatibility with the Prefab-fork lineage; it behaves exactly like `withContext`. */
  inContext<T>(contexts: Contexts, fn: (rf: BoundQuonfig) => T): T;
  inContext<T>(contexts: Contexts, fn?: (rf: BoundQuonfig) => T): BoundQuonfig | T {
    return fn ? this.withContext(contexts, fn) : this.withContext(contexts);
  }

  /**
   * Flush pending telemetry data immediately. Useful in serverless environments
   * (Vercel, Lambda) where the process may be frozen before the background
   * timer fires.
   *
   * ```typescript
   * const value = quonfig.get("my-flag", contexts);
   * await quonfig.flush();
   * return NextResponse.json({ value });
   * ```
   */
  async flush(): Promise<void> {
    if (this.telemetryReporter) {
      await this.telemetryReporter.flush();
    }
  }

  /**
   * Close the SDK. Sends the live telemetry window once (5s deadline; failed
   * batches retained for resend are not drained), then stops SSE, polling,
   * and the telemetry reporter. Returns a Promise so callers can
   * `await close()` before exiting; never blocks exit on a slow telemetry
   * endpoint.
   */
  async close(): Promise<void> {
    if (this.telemetryReporter) {
      const reporter = this.telemetryReporter;
      this.telemetryReporter = undefined;
      await reporter.close();
    }

    if (this.sseConnection) {
      this.sseConnection.close();
      this.sseConnection = undefined;
    }

    if (this.datadirWatcher) {
      this.datadirWatcher.close();
      this.datadirWatcher = undefined;
    }

    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }
    this.cancelPendingFallbackEngage();
    this.fallbackPollerEngaged = false;
    if (this.authProbeTimer) {
      clearTimeout(this.authProbeTimer);
      this.authProbeTimer = undefined;
    }
    this.stopInitRetry();

    this.closed = true;
    const wake = this.closeWaiters;
    this.closeWaiters = [];
    for (const w of wake) w();
    if (!this.initialized) {
      this.settleReadyWaiters(
        new QuonfigInitError("unavailable", "[quonfig] waitForReady: the client was closed")
      );
    }
  }

  // ---- Private methods ----

  /**
   * Whether a read must be served without config because init() is still in
   * flight (including all of onInitFailure "wait"): the caller then returns
   * the default / applies `onNoDefault` (getters), `[]` (keys) or undefined
   * (rawConfig, getRawMatch). Throws when init() was never called: that is
   * the forgot-`await init()` programmer error and stays loud.
   *
   * After a caught init() rejection the client is kept alive (qfg-9p4i.2):
   * this returns false, and getters evaluate against the (empty) store, so
   * they return the caller default or apply `onNoDefault` while the
   * background retry heals it.
   */
  private notReady(): boolean {
    if (this.initialized || this.initFailed) return false;
    if (!this.initCalled) {
      throw new Error("[quonfig] Not initialized. Call init() first.");
    }
    return true;
  }

  /**
   * Internal: evaluate a config and return {value, reason, errorCode} without
   * throwing. The `requestedType` is used to detect TYPE_MISMATCH against the
   * config's declared `valueType`. When the evaluation produces metadata
   * (configId, configType, ruleIndex, weightedValueIndex), it is returned in
   * `evaluation` so callers can build OpenFeature-style flagMetadata.
   */
  private evaluateDetailsRaw(
    key: string,
    requestedType: ReadType | undefined,
    contexts?: Contexts
  ): {
    value: GetValue | unknown;
    valueType?: ValueType;
    reason: EvaluationReason;
    errorCode?: EvaluationErrorCode;
    errorMessage?: string;
    evaluation?: Evaluation;
    configId?: string;
    configType?: ConfigTypeString;
    hashPropertyMissing?: boolean;
  } {
    if (!this.initialized) {
      return {
        value: undefined,
        reason: "ERROR",
        errorCode: "PROVIDER_NOT_READY",
        errorMessage: "Quonfig SDK not initialized",
      };
    }

    let mergedContexts: Contexts;
    let config;
    try {
      mergedContexts = mergeContexts(this.globalContext, contexts);
      config = this.store.get(key);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { value: undefined, reason: "ERROR", errorCode: "GENERAL", errorMessage: message };
    }

    if (config === undefined) {
      return {
        value: undefined,
        reason: "ERROR",
        errorCode: "FLAG_NOT_FOUND",
        errorMessage: `No config found for key "${key}"`,
      };
    }

    // Type-mismatch check against the config's declared valueType, before
    // evaluating (no telemetry for a read that cannot succeed).
    if (requestedType !== undefined && !isCompatibleValueType(requestedType, config.valueType)) {
      const error = new QuonfigTypeMismatchError(key, config.valueType, requestedType);
      this.warnReadFailureOnce(key, error.message, DETAILS_ERROR_OUTCOME);
      return {
        value: undefined,
        reason: "ERROR",
        errorCode: "TYPE_MISMATCH",
        errorMessage: error.message,
        configId: config.id,
        configType: config.type,
      };
    }

    let failure: unknown;
    try {
      // An untyped read (evaluateDetails) keeps the stored form: no type
      // check, no parse validation, so a malformed value is still reported.
      const untyped = requestedType === undefined;
      const result = this.resolveForRead(key, contexts, untyped, true);
      if (result.kind === "absent") {
        return {
          value: undefined,
          reason: "DEFAULT",
          configId: config.id,
          configType: config.type,
          valueType: untyped ? config.valueType : undefined,
        };
      }
      if (result.kind === "ok") {
        const value = untyped
          ? storedForm(key, result.value)
          : convertTyped(key, result.value, requestedType);
        const reasonNum = result.evaluation!.reason;
        const reason: EvaluationReason =
          reasonNum === ReasonStatic
            ? "STATIC"
            : reasonNum === ReasonSplit
              ? "SPLIT"
              : "TARGETING_MATCH";
        return {
          value,
          valueType: untyped ? config.valueType : undefined,
          reason,
          evaluation: result.evaluation,
          hashPropertyMissing: result.hashPropertyMissing,
        };
      }
      failure = result.error;
    } catch (err) {
      failure = err;
    }

    // A failed read (type mismatch, malformed value, unset ENV_VAR,
    // decryption failure): log once per key, report it, never throw.
    const message = describeReadError(failure);
    this.warnReadFailureOnce(key, message, DETAILS_ERROR_OUTCOME);
    return {
      value: undefined,
      reason: "ERROR",
      errorCode: readErrorCode(failure),
      errorMessage: message,
      configId: config.id,
      configType: config.type,
    };
  }

  /** Internal: typed wrapper around evaluateDetailsRaw. */
  private evaluateDetailsTyped<T>(
    key: string,
    requestedType: ReadType | undefined,
    contexts: Contexts | undefined
  ): EvaluationDetails<T> & { valueType?: ValueType } {
    const raw = this.evaluateDetailsRaw(key, requestedType, contexts);
    if (raw.reason !== "STATIC" && raw.reason !== "TARGETING_MATCH" && raw.reason !== "SPLIT") {
      // DEFAULT or ERROR — pass through with no value but still attach
      // variant + flagMetadata per the cross-SDK spec.
      const base: EvaluationDetails<T> & { valueType?: ValueType } = {
        value: undefined,
        reason: raw.reason,
        variant: this.buildVariant(raw.reason, undefined, undefined),
        flagMetadata: this.buildFlagMetadata(raw.configId, raw.configType, undefined, undefined),
      };
      if (raw.errorCode) base.errorCode = raw.errorCode;
      if (raw.errorMessage) base.errorMessage = raw.errorMessage;
      return base;
    }

    const coerced = raw.value as T;
    const ev = raw.evaluation;
    const flagMetadata = this.buildFlagMetadata(
      ev?.configId,
      ev?.configType,
      ev?.ruleIndex,
      ev?.weightedValueIndex,
      raw.reason
    );
    if (raw.hashPropertyMissing) flagMetadata.hashPropertyMissing = true;
    const details: EvaluationDetails<T> & { valueType?: ValueType } = {
      value: coerced,
      reason: raw.reason,
      variant: this.buildVariant(raw.reason, ev?.ruleIndex, ev?.weightedValueIndex),
      flagMetadata,
    };
    if (raw.valueType !== undefined) details.valueType = raw.valueType;
    return details;
  }

  /** Warn once per config key when a weighted rollout's hash property is missing. */
  private warnIfHashPropertyMissing(configKey: string, match: EvalMatch): void {
    if (match.missingHashProperty === undefined || this.warnedMissingHashProperty.has(configKey)) {
      return;
    }
    this.warnedMissingHashProperty.add(configKey);
    this.logger.warn(
      `quonfig: weighted rollout for "${configKey}" hashes on "${match.missingHashProperty}" which is missing from context; hashing an empty value instead`
    );
  }

  /**
   * Build the variant string per the cross-SDK spec
   * (project/plans/openfeature-resolution-details.md §2).
   */
  private buildVariant(
    reason: EvaluationReason,
    ruleIndex: number | undefined,
    weightedValueIndex: number | undefined
  ): string {
    switch (reason) {
      case "STATIC":
        return "static";
      case "TARGETING_MATCH":
        return ruleIndex !== undefined ? `targeting:${ruleIndex}` : "targeting:0";
      case "SPLIT":
        return weightedValueIndex !== undefined ? `split:${weightedValueIndex}` : "split:0";
      case "DEFAULT":
      case "ERROR":
      default:
        return "default";
    }
  }

  /**
   * Build the flagMetadata map per the cross-SDK spec
   * (project/plans/openfeature-resolution-details.md §3) using node/go/java
   * camelCase keys and SHOUTY_SNAKE configType values.
   */
  private buildFlagMetadata(
    configId: string | undefined,
    configType: ConfigTypeString | undefined,
    ruleIndex: number | undefined,
    weightedValueIndex: number | undefined,
    reason?: EvaluationReason
  ): Record<string, unknown> {
    const md: Record<string, unknown> = {};
    if (configId !== undefined) md.configId = configId;
    if (configType !== undefined) md.configType = configType.toUpperCase();
    if (this.requestedEnvironment) md.environment = this.requestedEnvironment;
    if (
      ruleIndex !== undefined &&
      ruleIndex >= 0 &&
      (reason === "TARGETING_MATCH" || reason === "SPLIT")
    ) {
      md.ruleIndex = ruleIndex;
    }
    if (weightedValueIndex !== undefined && reason === "SPLIT") {
      md.weightedValueIndex = weightedValueIndex;
    }
    return md;
  }

  /**
   * Feed the context collectors. Telemetry must never throw into evaluation:
   * a value the collectors cannot handle (e.g. a BigInt context key, which
   * JSON.stringify rejects) skips this sample and is logged once at debug.
   */
  private recordContextTelemetry(contexts: Contexts): void {
    try {
      this.contextShapes.push(contexts);
      this.exampleContexts.push(contexts);
    } catch (err) {
      if (!this.loggedTelemetryRecordError) {
        this.loggedTelemetryRecordError = true;
        this.logger.debug(`telemetry: skipped recording a context: ${err}`);
      }
    }
  }

  /**
   * Warn once per config key per client that a read returned no value (type
   * mismatch, malformed value, unset ENV_VAR, decryption failure), so a
   * broken config is not mistaken for "using the default". `reason` names the
   * key and types, never the value; `outcome` says what the read then did
   * (returned the default, returned undefined/false, or threw), so the line
   * never claims a default applied when the read actually threw.
   */
  private warnReadFailureOnce(key: string, reason: string, outcome: string): void {
    if (this.warnedReadFailure.has(key)) return;
    this.warnedReadFailure.add(key);
    this.logger.warn(`[quonfig] read of "${key}" failed (${reason}); ${outcome}`);
  }

  /** Warn once per key that a getter served its default because init() is still pending. */
  private warnNotReadyOnce(key: string): void {
    if (this.warnedNotReady.has(key)) return;
    this.warnedNotReady.add(key);
    this.logger.warn(
      `[quonfig] read of "${key}" before init() completed; serving default: client not ready`
    );
  }

  /** Warn once per key that isEnabled was called before init() and returned false. */
  private warnNotInitializedOnce(key: string): void {
    if (this.warnedNotInitialized.has(key)) return;
    this.warnedNotInitialized.add(key);
    this.logger.warn(
      `[quonfig] isEnabled("${key}") called before init() completed; returning false`
    );
  }

  private handleNoDefault(key: string, defaultValue?: any): any {
    if (defaultValue !== undefined) {
      return defaultValue;
    }

    switch (this.onNoDefault) {
      case "error":
        throw new Error(`No value found for key "${key}"`);
      case "warn":
        this.logger.warn(`No value found for key "${key}"`);
        return undefined;
      case "ignore":
        return undefined;
    }
  }

  private loadLocalData(): void {
    const data = this.loadLocalEnvelope();
    this.installEnvelope(data);
  }

  /**
   * Wire up filesystem watching for `datadir` when `dataDirAutoReload` is on.
   * On registration failure (read-only fs, immutable container) we log and
   * continue without watching — the SDK keeps serving the envelope captured
   * at init() time rather than throwing.
   */
  private startDatadirWatcher(): void {
    if (!this.datadir) return;
    const watcher = new DatadirWatcher({
      datadir: this.datadir,
      debounceMs: this.dataDirAutoReloadDebounceMs,
      onChange: () => this.reloadDatadir(),
      onError: (err) => {
        this.logger.warn("[quonfig] datadir watcher error:", err);
      },
    });
    if (!watcher.start()) {
      this.logger.warn(
        "[quonfig] dataDirAutoReload requested but watcher registration failed; continuing without auto-reload"
      );
      return;
    }
    this.datadirWatcher = watcher;
  }

  /**
   * Re-read the datadir into a fresh envelope and atomically install it. Parse
   * errors (mid-write JSON, garbage file) are logged and swallowed: the
   * previous envelope stays in the store and `onConfigUpdate` does NOT fire.
   */
  private reloadDatadir(): void {
    if (this.closed) return;
    if (!this.datadir) return;
    try {
      const envelope = loadEnvelopeFromDatadir(this.datadir, this.requestedEnvironment, (m) =>
        this.logger.warn(m)
      );
      this.installEnvelope(envelope);
    } catch (err) {
      this.logger.warn("[quonfig] datadir reload failed; keeping previous envelope:", err);
    }
  }

  /**
   * Apply a freshly received envelope to the store, advance the environment id,
   * record the wall-clock refresh time (surfaced via {@link Quonfig.lastSuccessfulRefresh}),
   * and notify the user's `onConfigUpdate` callback.
   *
   * Every install stamps `lastSuccessfulRefreshAt` here — callers on the
   * fetch/SSE paths must therefore only stamp separately for
   * successful-but-NOT-installed outcomes (a 304, or a guard-rejected payload),
   * never both.
   */
  private installEnvelope(envelope: ConfigEnvelope): void {
    this.store.update(envelope);
    this.environmentId = envelope.meta.environment;
    // Fix A (qfg-9dxb.3): an unversioned install (generation absent or <= 0 —
    // `qfg serve`, datadir, or a network payload installed while no real
    // generation is held yet) carries no ordering information, so it never
    // LOWERS a positive held generation. Otherwise a single unversioned payload
    // would reset the watermark and let a later, older versioned snapshot
    // regress an established client — breaking "never goes backward".
    const incoming = envelope.meta.generation ?? 0;
    if (incoming > 0) {
      this.heldGenerationValue = incoming;
    }
    this.configInstalls++;
    this.lastSuccessfulRefreshAt = new Date();
    this.invokeOnConfigUpdate();
    // A degraded client (caught fail, or continue) runs SSE and the poller
    // (I6): config from either heals it, not only the init-retry loop. After
    // this synchronous install step, so the installing leg is recorded first.
    if (this.initFailed && !this.initialized && !this.closed) {
      queueMicrotask(() => {
        if (this.initFailed && !this.initialized) this.healFromInitRetry();
      });
    }
  }

  /**
   * Canonical reject-older rule for an incoming snapshot on a network install
   * path (initial fetch, failover/refresh fetch, SSE initial snapshot, SSE
   * update, fallback poll). Reject-older is the whole rule — there is no source
   * ranking:
   *
   *   - A fresh client (nothing installed yet) always accepts the first
   *     snapshot, even an unversioned one. A stale secondary payload can
   *     therefore seed a fresh client, but...
   *   - ...an established client installs a *versioned* snapshot only if the
   *     incoming Meta.generation is strictly greater than the held generation.
   *     An older payload is dropped, so a late failover to a stale secondary can
   *     never move the client backward; a later, newer leg heals forward.
   *   - A same-generation snapshot is not strictly greater, so it is a no-op —
   *     an equal second leg can't re-install or flap.
   *   - An unversioned snapshot (generation absent or <= 0) installs ONLY while
   *     the client has never held a real generation (held == 0), e.g. against
   *     `qfg serve`. Once a positive generation is held it is a silent no-op.
   *     The pre-watermark servers that sent gen 0 on every
   *     payload are long gone; gen 0 now only comes from an api-delivery
   *     machine whose git object store is damaged (rev-count failed) — the
   *     least trustworthy source — so it must not override a held real
   *     generation and move the client back to older content. Such an install
   *     never lowers the held generation.
   *
   * Node is single-threaded, so this synchronous check plus the installEnvelope
   * that follows it run as one atomic step with respect to every other install
   * path. Datadir install/reload is a local source of truth (generation 0) and
   * intentionally bypasses this guard by calling installEnvelope directly.
   */
  private shouldInstall(envelope: ConfigEnvelope): boolean {
    if (this.configInstalls === 0) return true;
    const incoming = envelope.meta.generation ?? 0;
    // Unversioned incoming snapshot (gen <= 0): install only if no real
    // generation has ever been held. Over a held positive generation it comes
    // from a damaged-store server and must not win (qfg-9dxb.9).
    if (incoming <= 0) return this.heldGenerationValue === 0;
    return incoming > this.heldGenerationValue;
  }

  /**
   * Whether a guard-rejected envelope was STRICTLY older than the held
   * generation — i.e. an upstream actually tried to move this client backwards.
   * That is the only outcome `guardRejected` counts.
   *
   * An EQUAL-generation re-delivery is deliberately not counted: api-delivery's
   * SSE `sendInitialConfig` re-sends the current envelope on every connect, and
   * a config poll returns a full 200 at the same generation whenever the
   * per-leg ETag slot is cold (a fresh transport, a reconnect, the fallback
   * poller's engage-time fetch). All of that is expected steady-state traffic,
   * so counting it polluted the `sdk_failover` signal, where `guardRejected` is
   * supposed to mean "a leg tried to move us backwards". It stays a silent
   * no-op: not installed, and liveness still advances at the call sites exactly
   * as it did before.
   *
   * A gen<=0 snapshot rejected by {@link Quonfig.shouldInstall} (held > 0) is
   * not provably older — it carries no ordering information — so it is a
   * silent no-op too and never counted.
   */
  private isStrictlyOlderThanHeld(envelope: ConfigEnvelope): boolean {
    const incoming = envelope.meta.generation ?? 0;
    if (incoming <= 0) return false;
    return incoming < this.heldGenerationValue;
  }

  /**
   * Highest positive Meta.generation the client has installed (0 until a
   * versioned snapshot installs, e.g. when the server predates the watermark).
   * A higher generation is strictly newer; the canonical-ordering guard
   * compares against it on every install path.
   *
   * An unversioned install (generation absent or 0) still installs but does
   * not lower this value.
   */
  heldGeneration(): number {
    return this.heldGenerationValue;
  }

  /**
   * Number of times an envelope has been installed over the client's lifetime
   * (every install path). The reject-older guard keeps this from advancing on a
   * same-or-older payload.
   */
  configInstallCount(): number {
    return this.configInstalls;
  }

  /**
   * Which configured upstream leg produced the config the client is currently
   * holding: `"primary"` (the first apiUrl), `"secondary"` (any later URL
   * reached via failover), or `""` before the first successful HTTP install.
   * Reflects the HTTP config-fetch path; SSE installs do not change it.
   */
  resolvedFrom(): string {
    if (this.resolvedFromIndex < 0) return "";
    return this.resolvedFromIndex === 0 ? "primary" : "secondary";
  }

  /**
   * Whether `init()` has completed and the client is serving config. Used by the
   * failover/ordering chaos suite.
   */
  ready(): boolean {
    return this.initialized;
  }

  /**
   * Whether the SSE stream is currently derived from a non-primary leg. SSE is
   * pinned to the primary stream and failover is an HTTP-only property (the
   * chaos suite asserts `false` in f05), so this should stay `false`. It reads
   * the transport's real stream leg, so a regression that repoints the stream
   * shows up here.
   */
  sseFailedOverToSecondary(): boolean {
    return this.transport.activeStreamLegIndex() > 0;
  }

  /**
   * Internal, test-only: a snapshot of the
   * supervisor counters the chaos harness reads for
   * `quonfig_sse_connect_attempts_total`,
   * `quonfig_sdk_worker_restart_total{layer="1"}` and
   * `quonfig_sdk_callback_errors_total{callback}`. NOT part of the public API;
   * it may change or go away without a semver bump.
   *
   * @internal
   */
  supervisorCounters(): SupervisorCounters {
    return { ...this.supervisorCountersValue };
  }

  /**
   * Invoke the user's onConfigUpdate callback, catching any thrown error (or
   * rejected promise from an async callback) so an exception in user code does
   * not crash the SDK supervisor (Tier 1 supervisor contract Test 5; chaos
   * scenario 10).
   */
  private invokeOnConfigUpdate(): void {
    if (!this.onConfigUpdate) return;
    this.invokeUserCallback("on_config_update", "onConfigUpdate", () => this.onConfigUpdate!());
  }

  /**
   * Run one user callback invocation in isolation (contract Test 5).
   * A throw or a rejected promise is caught, counted in
   * `callback_errors_total{callback}` and logged at ERROR with the error (and
   * so its stack). It is NOT a worker restart: no worker was restarted, so
   * `worker_restart_total` does not move.
   */
  private invokeUserCallback(
    callback: "on_config_update" | "on_connection_state_change",
    name: string,
    fn: () => unknown
  ): void {
    const onError = (err: unknown): void => {
      if (callback === "on_config_update")
        this.supervisorCountersValue.callbackErrorsOnConfigUpdate++;
      else this.supervisorCountersValue.callbackErrorsOnConnectionStateChange++;
      this.logger.error(`${name} callback threw:`, err);
    };
    try {
      const result = fn();
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        (result as PromiseLike<unknown>).then(undefined, onError);
      }
    } catch (err) {
      onError(err);
    }
  }

  private loadLocalEnvelope(): ConfigEnvelope {
    if (this.datadir) {
      return loadEnvelopeFromDatadir(this.datadir, this.requestedEnvironment, (m) =>
        this.logger.warn(m)
      );
    }

    if (typeof this.datafile === "string") {
      const raw = readFileSync(this.datafile, "utf-8");
      return JSON.parse(raw);
    }

    if (typeof this.datafile === "object") {
      return this.datafile as ConfigEnvelope;
    }

    throw new Error("Invalid local configuration: expected datadir or datafile");
  }

  /**
   * Drive one parallel-failover hedge cycle and install whatever arrives through
   * the reject-older guard. The transport fires the primary leg
   * first and, only if it is slow or errors, the secondary in parallel; each leg
   * is delivered here as it settles and installed if it advances the held
   * generation, so watermark-max falls out — higher generation wins, a late older
   * payload never regresses, a late newer payload heals forward.
   *
   * Concurrent hedge cycles (a manual refresh racing the fallback poller, say)
   * are SAFE and intentionally NOT coalesced: each leg uses its own per-URL ETag
   * slot, every install is serialized through the synchronous shouldInstall +
   * installEnvelope step (so an equal-or-older payload is a no-op and the install
   * count can't double), and each leg is bounded by the hedge abort. Coalescing
   * here would make a manual refresh silently no-op whenever a background fetch
   * is in flight, which violates the refresh contract.
   *
   * Resolves on the FIRST successful install (so init latches ready promptly);
   * the remaining legs keep draining in the background so a late-but-newer leg
   * heals forward after. If every fired leg fails, rejects with the last error so
   * init applies its failure semantics; an all-304 cycle is a no-op success.
   */
  /**
   * One WARN per oversized-body episode per HTTP leg, repeats at DEBUG
   * (size-caps rule, R4). The episode ends when an envelope installs from
   * that leg.
   */
  private logOversizedLeg(leg: LegResult): void {
    const msg = `[quonfig] ${leg.error!.message}; the leg failed and nothing was installed`;
    if (this.oversizedHttpLegs.has(leg.sourceIndex)) {
      this.logger.debug(msg);
      return;
    }
    this.oversizedHttpLegs.add(leg.sourceIndex);
    this.logger.warn(msg);
  }

  private async fetchAndInstall(failedLegs?: LegFailure[]): Promise<void> {
    let installedOnce = false;
    let fired = 0;
    let failures = 0;
    let primaryStatus: number | undefined;
    let lastError: Error | undefined;
    const legFailures: LegFailure[] = [];
    let resolveFirstInstall!: () => void;
    let rejectAllFailed!: (err: Error) => void;
    const firstInstall = new Promise<void>((resolve, reject) => {
      resolveFirstInstall = resolve;
      rejectAllFailed = reject;
    });

    // Install one settled leg through the reject-older guard. Node is
    // single-threaded, so shouldInstall + installEnvelope run as one atomic step
    // against every other install path (SSE, datadir, a concurrent hedge).
    const onLeg = (leg: LegResult): void => {
      fired++;
      if (leg.sourceIndex === 0) primaryStatus = leg.status;
      if (leg.error) {
        failures++;
        lastError = leg.error;
        const f: LegFailure = {
          index: leg.sourceIndex,
          status: leg.status,
          error: leg.error,
          hung: leg.hung === true,
        };
        legFailures.push(f);
        failedLegs?.push(f);
        if (leg.error instanceof ConfigBodyTooLargeError) this.logOversizedLeg(leg);
        return;
      }
      try {
        installLeg(leg);
      } catch (err) {
        // Any throw while installing a leg (a payload that passed transport
        // validation but still can't be applied) fails THAT leg rather than
        // escaping into the hedge's drain, where it would leave firstInstall
        // unsettled and wedge fetchAndInstall — and with it the fallback poller
        // and updateIfStalerThan — for the life of the process (qfg-4k7d).
        failures++;
        lastError = err instanceof Error ? err : new Error(String(err));
        // The payload was not installed, so its ETag must not stay in the
        // leg's slot either: a fixed payload for the same sha would be answered
        // 304 until the next commit (qfg-j7ui).
        leg.rollbackEtag?.();
        const f: LegFailure = { index: leg.sourceIndex, status: leg.status, error: lastError };
        legFailures.push(f);
        failedLegs?.push(f);
        this.logger.warn("[quonfig] failed to install config payload:", err);
      }
    };

    const installLeg = (leg: LegResult): void => {
      const res = leg.result!;
      if (res.notChanged) {
        // 304 Not Modified: the leg answered and confirmed the held config is
        // current — a successful refresh with nothing to install. Liveness
        // advances even though no envelope was applied (qfg-41nh.11).
        this.recordSuccessfulRefresh();
        return;
      }
      if (!res.envelope) return;
      if (this.shouldInstall(res.envelope)) {
        this.installEnvelope(res.envelope);
        // Snapshot the leg that actually installed so resolvedFrom() reflects
        // the upstream holding the config; a rejected older leg never flips it.
        // markActiveLeg keeps getActiveBaseUrlIndex()/SSE consistent.
        this.resolvedFromIndex = leg.sourceIndex;
        // An install from this leg ends its oversized-body episode.
        this.oversizedHttpLegs.delete(leg.sourceIndex);
        // Failover observability: record which leg (primary/secondary) served
        // the config now held (qfg-41nh.18).
        this.failover.recordResolvedFrom(leg.sourceIndex);
        // SSE stays pinned to the primary stream regardless of which HTTP leg
        // won (f05); track the base-url index for resolvedFrom() but not the
        // stream.
        this.transport.markActiveLeg(leg.sourceIndex, false);
        if (!installedOnce) {
          installedOnce = true;
          resolveFirstInstall();
        }
      } else {
        // 200 dropped by the reject-older guard (equal-or-older payload, or a
        // gen<=0 one over a held real generation — qfg-9dxb.9): the
        // fetch succeeded, only the install was a no-op — so liveness still
        // advances (qfg-41nh.11). Only a STRICTLY older payload is counted for
        // failover observability; an equal-generation re-delivery is a silent
        // no-op (qfg-rr5b).
        this.recordSuccessfulRefresh();
        const strictlyOlder = this.isStrictlyOlderThanHeld(res.envelope);
        if (strictlyOlder) {
          this.failover.recordGuardRejected();
        }
        // A strictly older or an ignored gen<=0 payload must not leave its ETag
        // (the git sha) in the leg's slot: the server can repair the generation
        // for the same sha, which would then be answered 304 until the next
        // commit (qfg-9dxb.9, qfg-j7ui; supervisor contract Test 11). Only a
        // same-generation re-delivery keeps its ETag: it is the held config.
        if (strictlyOlder || (res.envelope.meta.generation ?? 0) <= 0) {
          leg.rollbackEtag?.();
        }
      }
    };

    // Drain every fired leg in the background. The first successful install
    // resolves `firstInstall` (via onLeg) so the await below returns promptly;
    // later legs keep installing — a late-but-newer leg heals forward even after
    // this method's caller (init) has moved on. Once all legs settle with nothing
    // installed, resolve (all-304 no-op) or reject (every leg failed).
    const allSettled = this.transport.fetchConfigsHedged(onLeg).then(() => {
      // Failover observability: if more than the primary leg fired, the hedge
      // fired its secondary leg this cycle (the primary was slow or errored).
      // Recorded once per cycle regardless of which leg's payload won the guard
      // (qfg-41nh.18).
      if (fired > 1) this.failover.recordHedgeFired();
      if (installedOnce) return;
      if (fired > 0 && failures === fired) {
        const err = lastError ?? new Error("All API URLs failed");
        // Auth-failure rule R2: no leg returned 200/304 and the primary leg
        // returned an auth-class status. Primary 503 + secondary 401 is not
        // this (a new key can lag the secondary's manifest). Only the fallback
        // poller acts on it; init and updateIfStalerThan see the usual error.
        const rejection = isAuthClassStatus(primaryStatus)
          ? new AuthRejectedError(primaryStatus!, this.transport.primaryHost(), err)
          : err;
        cycleLegFailures.set(rejection, legFailures);
        rejectAllFailed(rejection);
      } else {
        resolveFirstInstall();
      }
    });
    // Never let the background drain surface as an unhandled rejection; its
    // outcome is funneled into `firstInstall`, which the caller awaits.
    allSettled.catch(() => {});

    await firstInstall;
  }

  private startSSE(): void {
    this.sseConnection = new SSEConnection(this.transport, this.logger, {
      onConnectionStateChange: (state) => this.handleSSEStateChange(state),
      eventSourceFactory: this.testEventSourceFactory,
      readDeadlineMs: this.sseReadDeadlineMs,
      waitHook: this.testWaitHook,
      counters: this.supervisorCountersValue,
    });
    this.sseConnection.start((envelope: ConfigEnvelope) => this.handleSSEEnvelope(envelope));
  }

  /**
   * Sink for every received-and-parsed SSE config message (initial snapshot or
   * update). Either it advances the held generation and installs, or the
   * reject-older guard drops it as equal-or-older — but either way the message
   * was received and processed, so the stream proved live and the held config
   * current: it counts as a successful refresh. Connection-level
   * SSE failures never reach here — they flow through onConnectionStateChange
   * and do not stamp.
   */
  private handleSSEEnvelope(envelope: ConfigEnvelope): void {
    // Reject-older guard (qfg-7h5d.1.7): an SSE initial snapshot or update
    // installs only if it advances the held generation, same as the fetch
    // path, so the live stream can heal forward but never regress.
    if (this.shouldInstall(envelope)) {
      // installEnvelope stamps lastSuccessfulRefreshAt itself.
      this.installEnvelope(envelope);
    } else {
      // Guard-rejected SSE message (equal-or-older, or gen<=0 over a held real
      // generation — qfg-9dxb.9): nothing installs, but the
      // message was received and processed, so liveness still advances
      // (qfg-41nh.11). Only a STRICTLY older message is counted for failover
      // observability — api-delivery re-sends the current envelope on every
      // connect, so an equal-generation resend is expected traffic, not a
      // regression attempt (qfg-rr5b). SSE installs carry no HTTP leg, so
      // resolved-from is not recorded here (qfg-41nh.18).
      this.recordSuccessfulRefresh();
      if (this.isStrictlyOlderThanHeld(envelope)) {
        this.failover.recordGuardRejected();
      }
    }
  }

  /**
   * Layer 2 supervisor: react to SSE lifecycle transitions.
   *
   * - First successful "connected" → mark sseEverConnected, clear any fallback.
   * - Subsequent "connected" → clear any fallback (SSE recovered).
   * - "error" before any "connected" → engage fallback immediately (initial-
   *   connect failure: DNS, TLS, HTTP 5xx, etc.).
   * - "error" after a successful "connected" → schedule a 2x-poll-interval
   *   grace timer; if still not reconnected when it fires, engage fallback.
   */
  private handleSSEStateChange(state: SSEConnectionState): void {
    this.lastSSEState = state;
    if (state !== "connecting") this.sseEdgeSeen = true;

    if (this.onSSEConnectionStateChange) {
      const cb = this.onSSEConnectionStateChange;
      this.invokeUserCallback("on_connection_state_change", "onSSEConnectionStateChange", () =>
        cb(state)
      );
    }

    if (!this.fallbackPollEnabled) return;
    // SSE is stopped while auth-failed; a late edge from the stream being torn
    // down changes nothing.
    if (this.authFailed) return;

    switch (state) {
      case "connected":
        this.sseEverConnected = true;
        this.cancelPendingFallbackEngage();
        if (this.fallbackPollerEngaged) {
          this.disengageFallbackPoller("sse-recovered");
        }
        break;
      case "error":
        if (!this.sseEverConnected) {
          // Initial-connect failure — start polling now.
          this.engageFallbackPoller("initial-sse-failure");
        } else if (!this.fallbackPollerEngaged && !this.fallbackEngageTimer) {
          // Connected → disconnected edge. Give the SSE reconnect
          // supervisor 2x the poll interval to re-establish the stream
          // (default 120s) before falling back to HTTP polling.
          const grace = this.fallbackPollIntervalMs * 2;
          this.fallbackEngageTimer = setTimeout(
            () => {
              this.fallbackEngageTimer = undefined;
              // Immediate first poll: the store is already `grace` stale.
              this.engageFallbackPoller("sse-disconnected-grace-elapsed", true);
            },
            this.requestWait("engage", grace)
          );
          if (
            this.fallbackEngageTimer &&
            typeof this.fallbackEngageTimer === "object" &&
            "unref" in this.fallbackEngageTimer
          ) {
            (this.fallbackEngageTimer as any).unref();
          }
        }
        break;
      case "connecting":
      case "disconnected":
        // No-op for Layer 2: "connecting" is the lifecycle preamble before
        // either "connected" or "error"; "disconnected" only fires on close().
        break;
    }
  }

  private cancelPendingFallbackEngage(): void {
    if (this.fallbackEngageTimer) {
      clearTimeout(this.fallbackEngageTimer);
      this.fallbackEngageTimer = undefined;
    }
  }

  /**
   * Engage Layer 2 fallback polling. No-op if already engaged or disabled.
   *
   * `immediateFirstPoll` fires a fetch right away instead of waiting a full
   * poll interval. The grace-elapsed engage passes `true` — by then the store
   * is already ≥120s stale, and waiting another 60s would put first data at
   * ~180s after SSE loss vs ~120s in sdk-go/java/net. The
   * boot-time engages (sse-disabled, initial-sse-failure) pass `false`
   * because init() fetched moments earlier.
   */
  private engageFallbackPoller(reason: string, immediateFirstPoll = false): void {
    if (!this.fallbackPollEnabled || this.fallbackPollerEngaged) return;
    this.fallbackPollerEngaged = true;
    this.logger.warn(
      `[quonfig] SSE unavailable (${reason}); engaging HTTP fallback poll every ${this.fallbackPollIntervalMs}ms`
    );
    this.startFallbackPolling(immediateFirstPoll);
  }

  /** Stop Layer 2 fallback polling. No-op if not engaged. */
  private disengageFallbackPoller(reason: string): void {
    if (!this.fallbackPollerEngaged) return;
    this.fallbackPollerEngaged = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }
    this.logger.info(`[quonfig] HTTP fallback poll disengaged (${reason})`);
  }

  private startFallbackPolling(immediateFirstPoll: boolean): void {
    const poll = (): void => {
      // If we were disengaged while a poll was in flight, abandon scheduling.
      if (!this.fallbackPollerEngaged) return;
      this.fetchAndInstall()
        .catch((err) => {
          if (err instanceof AuthRejectedError && this.fallbackPollerEngaged && !this.closed) {
            // R2: this cycle enters auth-failed; its ERROR replaces the usual
            // "Fallback poll error" line, and the poller stops.
            this.enterAuthFailed(err);
            return;
          }
          if (err instanceof ConfigBodyTooLargeError) {
            // Already reported once per episode by logOversizedLeg.
            this.logger.debug("Fallback poll error:", err);
            return;
          }
          this.logger.warn("Fallback poll error:", err);
        })
        .finally(() => {
          if (!this.fallbackPollerEngaged) return;
          this.pollTimer = setTimeout(poll, this.requestWait("poll", this.fallbackPollIntervalMs));
          if (this.pollTimer && typeof this.pollTimer === "object" && "unref" in this.pollTimer) {
            this.pollTimer.unref();
          }
        });
    };

    if (immediateFirstPoll) {
      // Immediate fetch on engagement so the first refresh doesn't wait
      // another full interval — mirrors sdk-go's fallback_poller engage().
      // `poll` schedules the next tick itself once the fetch settles.
      poll();
      return;
    }

    this.pollTimer = setTimeout(poll, this.requestWait("poll", this.fallbackPollIntervalMs));
    if (this.pollTimer && typeof this.pollTimer === "object" && "unref" in this.pollTimer) {
      this.pollTimer.unref();
    }
  }

  /** Apply the private test wait hook, if any (see `testWaitHook`). */
  private requestWait(kind: string, ms: number): number {
    return this.testWaitHook ? this.testWaitHook(kind, ms) : ms;
  }

  /**
   * Enter the auth-failed regime (R3-R6) from the poller cycle that qualified:
   * stop the poller and SSE (state reads disconnected), log ONE config ERROR
   * naming the status and host (never the key), and arm the first probe.
   */
  private enterAuthFailed(err: AuthRejectedError): void {
    this.authFailed = true;
    this.fallbackPollerEngaged = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }
    this.cancelPendingFallbackEngage();
    if (this.sseConnection) {
      const sse = this.sseConnection;
      this.sseConnection = undefined;
      sse.close();
    }
    this.logger.error(
      `[quonfig] config fetch rejected: the SDK key is invalid or revoked (check the SDK key); streaming and polling stopped, retrying every few minutes until it is accepted (status=${err.status} host=${err.host})`
    );
    this.armAuthProbe();
  }

  /**
   * Wait before the next auth-failed probe: T uniform in [150s, 300s], re-drawn
   * each time, no doubling. With SSE disabled (polling mode) the wait is
   * max(T, poll interval).
   */
  private authProbeWaitMs(): number {
    const t =
      AUTH_PROBE_MIN_MS + Math.floor(Math.random() * (AUTH_PROBE_MAX_MS - AUTH_PROBE_MIN_MS + 1));
    return !this.enableSSE ? Math.max(t, this.fallbackPollIntervalMs) : t;
  }

  private armAuthProbe(): void {
    this.authProbeTimer = setTimeout(
      () => {
        this.authProbeTimer = undefined;
        this.runAuthProbe();
      },
      this.requestWait("probe", this.authProbeWaitMs())
    );
    if (
      this.authProbeTimer &&
      typeof this.authProbeTimer === "object" &&
      "unref" in this.authProbeTimer
    ) {
      (this.authProbeTimer as any).unref();
    }
  }

  /**
   * One auth-failed probe: one fetch cycle across every leg. A rejected probe
   * logs DEBUG and re-arms (forever, no latch). The first 200 or 304 on any
   * leg (fetchAndInstall resolves) installs and exits (R4).
   */
  private runAuthProbe(): void {
    if (this.closed || !this.authFailed) return;
    this.fetchAndInstall().then(
      () => {
        if (this.closed) return;
        this.exitAuthFailed();
      },
      (err) => {
        if (this.closed) return;
        this.logger.debug(
          "[quonfig] auth-failed probe rejected; retrying later:",
          err instanceof Error ? err.message : String(err)
        );
        this.armAuthProbe();
      }
    );
  }

  /**
   * Leave auth-failed (R4): one INFO, then SSE restarts as a brand-new
   * connection (base backoff) and the poller is back on its normal engage
   * rule. In polling mode, polling resumes at the interval (the probe just
   * fetched, so no immediate fetch).
   */
  private exitAuthFailed(): void {
    this.authFailed = false;
    this.logger.info(
      "[quonfig] config fetch accepted; leaving auth-failed and resuming streaming and polling"
    );
    if (this.enableSSE) {
      this.startSSE();
    } else if (this.fallbackPollEnabled) {
      this.fallbackPollerEngaged = true;
      this.startFallbackPolling(false);
    }
  }

  /**
   * Internal accessor for the chaos harness and test suite — `true` when the
   * Layer 2 HTTP fallback poller is currently scheduled. NOT part of the
   * public API; use `connectionState()` instead.
   */
  fallbackPollerActive(): boolean {
    return this.fallbackPollerEngaged;
  }

  private startTelemetry(): void {
    // No-account local mode (only datadir/datafile, no sdkKey) has nowhere to
    // post telemetry and no workspace to attribute it to, and a full collector
    // opt-out means there's nothing to send — in both cases skip the reporter
    // so an offline/open-source consumer doesn't generate failed POST attempts
    // to telemetry.quonfig.com. The failover collector shares this exact gate,
    // so when the reporter is skipped its record calls are no-ops.
    if (!this.isTelemetryEnabled()) return;

    this.telemetryReporter = new TelemetryReporter({
      transport: this.transport,
      instanceHash: this.instanceHash,
      evaluationSummaries: this.evaluationSummaries,
      contextShapes: this.contextShapes,
      exampleContexts: this.exampleContexts,
      failover: this.failover,
      logger: this.logger,
      ...this.telemetryTransportOptions,
      // Private test seam (like __testEventSourceFactory): a manual clock for
      // the telemetry transport contract tests. NOT part of the public API.
      clock: this.testTelemetryClock,
    });

    this.telemetryReporter.start();
  }
}
