/**
 * Chaos expectation timeline, shared by both sdk-node chaos runners
 * (`run-chaos.test.ts` and `run-failover-chaos.test.ts`). Pure: no toxiproxy,
 * no SDK, so it is unit-tested in `test/chaos-timeline.test.ts`.
 *
 * Spec: integration-test-data `chaos/README.md` "Timeline rules (every
 * harness)" (qfg-goi1.7).
 */

/** One expectation row as it appears in a scenario YAML. */
export interface ChaosExpectation {
  within_ms: number;
  must_hold_for_ms?: number;
  /**
   * ms from t=0 (absolute, like `at_ms`; default 0). Before it the expectation
   * is not evaluated at all: no PASS, no hold start, not terminal (rule 1).
   */
  after_ms?: number;
  assert: string;
  /** Rule 5: a runner state in which this expectation cannot be evaluated. */
  not_applicable?: NotApplicable;
}

/** `not_applicable: {when, reason}` on an expectation (rule 5, ITD v2026.12.14). */
export interface NotApplicable {
  when: "no_client_object_while_init_pending";
  reason: string;
}

/** The schema's `not_applicable.when` enum. */
export const NOT_APPLICABLE_WHEN: readonly string[] = ["no_client_object_while_init_pending"];

/** Every key the ITD schema allows on an expectation (additionalProperties: false). */
export const EXPECTATION_KEYS: readonly string[] = [
  "within_ms",
  "assert",
  "must_hold_for_ms",
  "after_ms",
  "not_applicable",
];

function validateNotApplicable(na: unknown, where: string, i: number): void {
  let problem = "";
  if (na === null || typeof na !== "object" || Array.isArray(na)) {
    problem = "must be an object with 'when' and 'reason'";
  } else {
    const o = na as Record<string, unknown>;
    const extra = Object.keys(o).filter((k) => k !== "when" && k !== "reason");
    if (extra.length > 0) problem = `has unknown key(s) ${extra.join(", ")}`;
    else if (typeof o.when !== "string" || !NOT_APPLICABLE_WHEN.includes(o.when))
      problem = `'when' must be one of ${NOT_APPLICABLE_WHEN.join(", ")}`;
    else if (typeof o.reason !== "string" || o.reason.trim() === "")
      problem = "needs a non-empty 'reason'";
  }
  if (problem) throw new Error(`${where}: expectation[${i}] not_applicable ${problem}`);
}

/**
 * Load a scenario's expectations, rejecting any key outside
 * {@link EXPECTATION_KEYS} (rule 4). A harness pinned to a newer ITD than it
 * implements must fail loudly, not silently drop a timing field.
 */
export function loadExpectations(raw: unknown, where: string): ChaosExpectation[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error(`${where}: expectations must be a list`);
  return raw.map((e, i) => {
    if (e === null || typeof e !== "object" || Array.isArray(e)) {
      throw new Error(`${where}: expectation[${i}] must be a mapping`);
    }
    for (const key of Object.keys(e)) {
      if (!EXPECTATION_KEYS.includes(key)) {
        throw new Error(
          `${where}: expectation[${i}] has unknown key '${key}' (allowed: ${EXPECTATION_KEYS.join(", ")})`
        );
      }
    }
    if ("not_applicable" in e) validateNotApplicable((e as any).not_applicable, where, i);
    return e as ChaosExpectation;
  });
}

/** Per-expectation timeline state, mutated by {@link stepExpectation}. */
export interface TimelineState {
  exp: ChaosExpectation;
  hitAt?: number;
  heldSince?: number;
  passed: boolean;
  failed: boolean;
  /** Every leaf is unevaluable (server_metric): reported SKIPPED, never PASS. */
  skipped: boolean;
  /** Rule 5 terminal status: never PASS, never SKIPPED, not a failure. */
  notApplicable: boolean;
  /** Rule 5: some tick had a client object while init was pending. */
  clientWhilePending: boolean;
  /** Rule 5: ticks skipped as not applicable (no client while pending). */
  notApplicableTicks: number;
  lastReason: string;
}

/**
 * The runner's view at one tick (rule 5): whether it holds a client object,
 * and the runner-tracked `initState()`.
 */
export interface RunnerView {
  hasClient: boolean;
  initState: string;
}

/** What an evaluator reports for one sample. */
export interface SampleResult {
  ok: boolean;
  why: string;
  skippedOnly?: boolean;
}

export function newTimelineState(exp: ChaosExpectation): TimelineState {
  return {
    exp,
    passed: false,
    failed: false,
    skipped: false,
    notApplicable: false,
    clientWhilePending: false,
    notApplicableTicks: 0,
    lastReason: "",
  };
}

export function isTerminal(s: TimelineState): boolean {
  return s.passed || s.failed || s.skipped || s.notApplicable;
}

/**
 * Advance one expectation by one tick. `elapsed` is ms since t=0, `now` the
 * wall clock (ms). `sample` evaluates the expression. Returns the sample, or
 * undefined when the expectation was not evaluated this tick (terminal, or
 * still before its `after_ms`, or a not-applicable tick).
 *
 * `view` is the runner's view this tick (rule 5). Omitted, the runner always
 * holds a client and a `not_applicable` key is inert. sdk-node constructs the
 * client before init, so in practice the key is always inert here.
 */
export function stepExpectation<R extends SampleResult>(
  s: TimelineState,
  sample: () => R,
  elapsed: number,
  now: number,
  view: RunnerView = { hasClient: true, initState: "" }
): R | undefined {
  if (isTerminal(s)) return undefined;
  const declared = s.exp.not_applicable !== undefined;
  const pending = view.initState === "pending";
  if (declared && pending && view.hasClient) s.clientWhilePending = true;
  if (elapsed < (s.exp.after_ms ?? 0)) return undefined;
  if (declared && !s.clientWhilePending && pending && !view.hasClient) {
    // Not applicable: no sample, the hold neither starts nor resets, no failure.
    s.notApplicableTicks++;
    if (elapsed > s.exp.within_ms) s.notApplicable = true;
    return undefined;
  }
  const r = sample();
  s.lastReason = r.why;
  if (r.skippedOnly) {
    s.skipped = true;
    return r;
  }
  if (r.ok) {
    if (s.heldSince === undefined) {
      s.heldSince = now;
      s.hitAt = elapsed;
    }
    const holdFor = s.exp.must_hold_for_ms ?? 0;
    if (holdFor <= 0 || now - s.heldSince >= holdFor) s.passed = true;
  } else {
    s.heldSince = undefined;
  }
  if (!s.passed && elapsed > s.exp.within_ms) {
    if (isNotApplicableOutcome(s)) s.notApplicable = true;
    else s.failed = true;
  }
  return r;
}

function isNotApplicableOutcome(s: TimelineState): boolean {
  return s.exp.not_applicable !== undefined && !s.clientWhilePending && s.notApplicableTicks > 0;
}

/**
 * Settle an expectation still open when the wall clock ends: NOT_APPLICABLE
 * under rule 5, otherwise FAIL. A terminal expectation is left as is.
 */
export function finalizeExpectation(s: TimelineState): void {
  if (isTerminal(s)) return;
  if (isNotApplicableOutcome(s)) s.notApplicable = true;
  else s.failed = true;
}
