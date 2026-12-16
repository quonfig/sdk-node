import { describe, expect, it } from "vitest";
import {
  finalizeExpectation,
  isTerminal,
  loadExpectations,
  newTimelineState,
  stepExpectation,
  type ChaosExpectation,
  type RunnerView,
  type SampleResult,
} from "../chaos/timeline";

// Unit tests for the chaos expectation timeline (qfg-goi1.10.33), per the ITD
// chaos/README.md "Timeline rules (every harness)" (qfg-goi1.7).

const TRUE: SampleResult = { ok: true, why: "" };
const FALSE: SampleResult = { ok: false, why: "nope" };
const SKIP: SampleResult = { ok: true, why: "SKIPPED server_metric", skippedOnly: true };

/** Drive one expectation through ticks of `tick` ms from t=0 up to `until`. */
function run(
  exp: ChaosExpectation,
  sample: (elapsed: number) => SampleResult,
  until: number,
  tick = 250
) {
  const s = newTimelineState(exp);
  let evaluatedAt: number[] = [];
  for (let t = 0; t <= until; t += tick) {
    stepExpectation(
      s,
      () => {
        evaluatedAt.push(t);
        return sample(t);
      },
      t,
      t
    );
    if (s.passed || s.failed || s.skipped) break;
  }
  return { s, evaluatedAt };
}

describe("chaos timeline: after_ms (rule 1)", () => {
  it("does not evaluate, hold or PASS before after_ms", () => {
    const exp = { within_ms: 5000, after_ms: 1000, assert: "x" } as ChaosExpectation;
    const { s, evaluatedAt } = run(exp, () => TRUE, 5000);
    expect(evaluatedAt[0]).toBe(1000);
    expect(s.passed).toBe(true);
    expect(s.hitAt).toBe(1000);
  });

  it("is not terminal before after_ms even if the expression is true at t=0", () => {
    const exp = { within_ms: 5000, after_ms: 1000, assert: "x" } as ChaosExpectation;
    const s = newTimelineState(exp);
    const r = stepExpectation(s, () => TRUE, 0, 0);
    expect(r).toBeUndefined();
    expect(s.passed).toBe(false);
    expect(s.heldSince).toBeUndefined();
  });

  it("starts the hold at or after after_ms and PASSes when it completes", () => {
    const exp = {
      within_ms: 5000,
      after_ms: 1000,
      must_hold_for_ms: 2000,
      assert: "x",
    } as ChaosExpectation;
    const { s } = run(exp, () => TRUE, 5000);
    expect(s.hitAt).toBe(1000);
    expect(s.passed).toBe(true);
  });

  it("FAILs when after_ms leaves no time for the hold before within_ms", () => {
    const exp = {
      within_ms: 2500,
      after_ms: 1000,
      must_hold_for_ms: 2000,
      assert: "x",
    } as ChaosExpectation;
    const { s } = run(exp, () => TRUE, 5000);
    expect(s.passed).toBe(false);
    expect(s.failed).toBe(true);
  });

  it("a server_metric row with after_ms still reports SKIPPED", () => {
    const exp = { within_ms: 5000, after_ms: 1000, assert: "server_metric" } as ChaosExpectation;
    const { s } = run(exp, () => SKIP, 5000);
    expect(s.skipped).toBe(true);
    expect(s.passed).toBe(false);
  });
});

describe("chaos timeline: hold to window end (rule 3)", () => {
  it("a false sample resets the hold", () => {
    const exp = { within_ms: 10000, must_hold_for_ms: 2000, assert: "x" } as ChaosExpectation;
    const { s } = run(exp, (t) => (t === 1500 ? FALSE : TRUE), 10000);
    expect(s.passed).toBe(true);
    expect(s.hitAt).toBe(1750);
  });

  it("FAILs past within_ms when the hold has not completed", () => {
    const exp = { within_ms: 3000, must_hold_for_ms: 2000, assert: "x" } as ChaosExpectation;
    const { s } = run(exp, (t) => (t < 1500 ? FALSE : TRUE), 10000);
    expect(s.passed).toBe(false);
    expect(s.failed).toBe(true);
  });
});

describe("chaos timeline: loader rejects unknown expectation keys (rule 4)", () => {
  it("loads the four known keys", () => {
    const exps = loadExpectations(
      [{ within_ms: 5000, after_ms: 1000, must_hold_for_ms: 2000, assert: "x" }],
      "05 / run"
    );
    expect(exps).toHaveLength(1);
    expect(exps[0].after_ms).toBe(1000);
  });

  it("throws naming the unknown key", () => {
    expect(() =>
      loadExpectations([{ within_ms: 5000, not_before_ms: 1000, assert: "x" }], "05 / run")
    ).toThrow(/not_before_ms/);
  });
});

// ----- not_applicable (rule 5, ITD v2026.12.14) -----

const NA = {
  when: "no_client_object_while_init_pending",
  reason: "the constructor is the init call",
} as const;

describe("chaos timeline: loader validates not_applicable (rule 5)", () => {
  it("loads a valid not_applicable", () => {
    const exps = loadExpectations(
      [{ within_ms: 5000, assert: "x", not_applicable: NA }],
      "00 / run"
    );
    expect(exps[0].not_applicable).toEqual(NA);
  });

  it.each([
    ["missing reason", { when: NA.when }],
    ["empty reason", { when: NA.when, reason: "  " }],
    ["unknown when", { when: "something_else", reason: "r" }],
    ["extra key", { when: NA.when, reason: "r", extra: 1 }],
    ["not an object", NA.when],
  ])("rejects %s", (_label, bad) => {
    expect(() =>
      loadExpectations([{ within_ms: 5000, assert: "x", not_applicable: bad }], "00 / run")
    ).toThrow(/not_applicable/);
  });
});

/** Drive with a runner view per tick. */
function runView(
  exp: ChaosExpectation,
  sample: (elapsed: number) => SampleResult,
  view: (elapsed: number) => RunnerView,
  until: number,
  tick = 250
) {
  const s = newTimelineState(exp);
  let sampled = 0;
  for (let t = 0; t <= until; t += tick) {
    stepExpectation(
      s,
      () => {
        sampled++;
        return sample(t);
      },
      t,
      t,
      view(t)
    );
    if (isTerminal(s)) break;
  }
  return { s, sampled };
}

describe("chaos timeline: not_applicable semantics (rule 5)", () => {
  const exp = { within_ms: 2000, assert: "x", not_applicable: NA } as ChaosExpectation;
  const noClientPending: RunnerView = { hasClient: false, initState: "pending" };
  const clientPending: RunnerView = { hasClient: true, initState: "pending" };

  it("no client while pending for the whole window ends NOT_APPLICABLE, never sampled", () => {
    const { s, sampled } = runView(
      exp,
      () => FALSE,
      () => noClientPending,
      5000
    );
    expect(s.notApplicable).toBe(true);
    expect(s.passed).toBe(false);
    expect(s.failed).toBe(false);
    expect(s.skipped).toBe(false);
    expect(sampled).toBe(0);
  });

  it("a not-applicable tick neither starts nor resets the hold", () => {
    const held = { ...exp, within_ms: 5000, must_hold_for_ms: 1000 } as ChaosExpectation;
    // client appears (init returned) at 500; true from then on; a no-client tick never recurs.
    const { s } = runView(
      held,
      () => TRUE,
      (t) => (t < 500 ? noClientPending : { hasClient: true, initState: "returned" }),
      5000
    );
    expect(s.passed).toBe(true);
    expect(s.hitAt).toBe(500);
  });

  it("any tick with a client while pending makes it a normal test (FAIL)", () => {
    const { s } = runView(
      exp,
      () => FALSE,
      (t) => (t === 250 ? clientPending : noClientPending),
      5000
    );
    expect(s.notApplicable).toBe(false);
    expect(s.failed).toBe(true);
  });

  it("is inert for a runner that always holds a client (node): normal FAIL", () => {
    const { s } = runView(
      exp,
      () => FALSE,
      () => clientPending,
      5000
    );
    expect(s.notApplicable).toBe(false);
    expect(s.failed).toBe(true);
  });

  it("without the key, a no-client tick is sampled and fails normally", () => {
    const plain = { within_ms: 2000, assert: "x" } as ChaosExpectation;
    const { s, sampled } = runView(
      plain,
      () => FALSE,
      () => noClientPending,
      5000
    );
    expect(sampled).toBeGreaterThan(0);
    expect(s.failed).toBe(true);
  });

  it("finalizeExpectation at wall-clock end: NOT_APPLICABLE vs FAIL", () => {
    const a = newTimelineState(exp);
    stepExpectation(a, () => FALSE, 0, 0, noClientPending);
    finalizeExpectation(a);
    expect(a.notApplicable).toBe(true);
    expect(a.failed).toBe(false);

    const b = newTimelineState(exp);
    stepExpectation(b, () => FALSE, 0, 0, clientPending);
    finalizeExpectation(b);
    expect(b.failed).toBe(true);
  });
});
