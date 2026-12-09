/**
 * Read-path allocation guard (qfg-hcu43.3), in the operation-count style of
 * eval-summary-hot-path.test.ts: V8 has no per-operation allocation counter
 * and heap deltas are not usable, so each test counts the operations that
 * used to allocate on every typed read and holds them to a ceiling just
 * above what the current code needs. Every test runs with telemetry off and
 * at the SDK's default telemetry settings.
 *
 * - no context snapshot on an example-context dedup hit (counted as
 *   Object.entries calls: the snapshot and the old shapes walk both use it,
 *   the fast paths do not)
 * - no RegExp built per evaluation (counted with a construct trap)
 * - no per-call context copy (counted as reads of a getter-backed context:
 *   a spread copy reads every field on every call)
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { Quonfig } from "../src/quonfig";
import { contextTelemetryFastPath } from "../src/telemetry/fastPath";
import type { ConfigEnvelope, Contexts } from "../src/types";

const N = 1000;

function envelope(): ConfigEnvelope {
  const rule = (criteria: unknown[], value: unknown) => ({ criteria, value });
  return {
    meta: { version: "v1", environment: "Production" },
    configs: [
      {
        id: "cfg-level",
        key: "log-level.app",
        type: "log_level",
        valueType: "log_level",
        sendToClientSdk: false,
        default: {
          rules: [
            rule(
              [
                {
                  propertyName: "request.status",
                  operator: "PROP_GREATER_THAN_OR_EQUAL",
                  valueToMatch: { type: "int", value: 400 },
                },
              ],
              { type: "log_level", value: "DEBUG" }
            ),
            rule(
              [
                {
                  propertyName: "request.method",
                  operator: "PROP_IS_ONE_OF",
                  valueToMatch: { type: "string_list", value: ["OPTIONS"] },
                },
              ],
              { type: "log_level", value: "WARN" }
            ),
            rule([{ operator: "ALWAYS_TRUE" }], { type: "log_level", value: "INFO" }),
          ],
        },
      },
      {
        id: "cfg-flag",
        key: "flag",
        type: "feature_flag",
        valueType: "bool",
        sendToClientSdk: false,
        default: {
          rules: [
            rule(
              [
                {
                  propertyName: "user.email",
                  operator: "PROP_MATCHES",
                  valueToMatch: { type: "string", value: "^admin@" },
                },
              ],
              { type: "bool", value: true }
            ),
            rule(
              [
                {
                  propertyName: "user.email",
                  operator: "PROP_MATCHES",
                  valueToMatch: { type: "string", value: "([unclosed" },
                },
              ],
              { type: "bool", value: true }
            ),
            rule(
              [
                {
                  propertyName: "user.plan",
                  operator: "PROP_IS_ONE_OF",
                  valueToMatch: { type: "string_list", value: ["enterprise"] },
                },
              ],
              { type: "bool", value: true }
            ),
            rule([{ operator: "ALWAYS_TRUE" }], { type: "bool", value: false }),
          ],
        },
      },
    ],
  } as unknown as ConfigEnvelope;
}

type Telemetry = "off" | "default";

async function client(telemetry: Telemetry): Promise<Quonfig> {
  const q = new Quonfig({
    datafile: envelope(),
    environment: "Production",
    enableSSE: false,
    fallbackPollEnabled: false,
    enableQuonfigUserContext: false,
    globalContext: { app: { key: "api", role: "primary" } },
    ...(telemetry === "off"
      ? { collectEvaluationSummaries: false, contextUploadMode: "none" as const }
      : {}),
  });
  await q.init();
  return q;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each<Telemetry>(["off", "default"])("read path, telemetry %s (qfg-hcu43.3)", (t) => {
  it("takes no context snapshot on an example-context dedup hit", async () => {
    const q = await client(t);
    const read = () =>
      q.getString("log-level.app", { request: { status: 200, method: "GET", route: "x" } });
    expect(read()).toBe("INFO");

    const skipsBefore = contextTelemetryFastPath.exampleSkips;
    const spy = vi.spyOn(Object, "entries");
    for (let i = 0; i < N; i++) read();
    const calls = spy.mock.calls.length;
    spy.mockRestore();
    const skips = contextTelemetryFastPath.exampleSkips - skipsBefore;
    await q.close();

    // The old path ran Object.entries several times per read (snapshot,
    // shapes, merge). Now a repeat read runs it zero times.
    expect(calls).toBeLessThanOrEqual(0);
    // At default telemetry the fast path answered every repeat.
    expect(skips).toBe(t === "off" ? 0 : N);
  });

  it("builds no RegExp per evaluation, and an invalid pattern stays false", async () => {
    const q = await client(t);
    const original = globalThis.RegExp;
    let constructed = 0;
    globalThis.RegExp = new Proxy(original, {
      construct(target, args, newTarget) {
        constructed++;
        return Reflect.construct(target, args, newTarget);
      },
      apply(target, thisArg, args) {
        constructed++;
        return Reflect.apply(target, thisArg, args);
      },
    });
    let admin = 0;
    try {
      for (let i = 0; i < N; i++) {
        if (q.getBool("flag", { user: { email: "admin@x.test", plan: "free" } })) admin++;
        // Runs the invalid pattern: false, then on to the plan rule.
        expect(q.getBool("flag", { user: { email: "someone@x.test", plan: "free" } })).toBe(false);
      }
    } finally {
      globalThis.RegExp = original;
    }
    await q.close();

    expect(admin).toBe(N);
    // At most one compile per distinct pattern (two patterns, possibly cached
    // by an earlier test in this file), never one per evaluation.
    expect(constructed).toBeLessThanOrEqual(2);
  });

  it("copies no per-call context", async () => {
    const q = await client(t);
    let fieldReads = 0;
    const user = () => {
      const ctx: Record<string, unknown> = {};
      for (const f of ["key", "plan", "email", "country", "age"]) {
        Object.defineProperty(ctx, f, {
          enumerable: true,
          get() {
            fieldReads++;
            return f === "key" ? "u-1" : f === "age" ? 41 : `${f}-value`;
          },
        });
      }
      return ctx;
    };
    q.getBool("flag", { user: user() } as Contexts); // first read records shapes/examples
    fieldReads = 0;
    for (let i = 0; i < N; i++) q.getBool("flag", { user: user() } as Contexts);
    await q.close();

    // Evaluation reads user.email (twice: two PROP_MATCHES rules) and
    // user.plan; default telemetry adds user.key for the example dedup key.
    // A spread copy would read all five fields on every call.
    const perRead = t === "off" ? 3 : 4;
    expect(fieldReads).toBeLessThanOrEqual(N * perRead);
  });
});
