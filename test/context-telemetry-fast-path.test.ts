/**
 * Differential test for the context-telemetry fast paths (qfg-hcu43.3).
 *
 * ExampleContextCollector answers a repeat (or keyless) context from the live
 * contexts without deep-copying them, and ContextShapeCollector reads a field
 * only when it is new. Neither may change what is sent. This test runs the
 * same sequence of reads twice through the public client, once with the fast
 * paths on and once with them off (the original code, behind the test-only
 * switch in src/telemetry/fastPath.ts), and requires every flushed telemetry
 * body to be byte-identical. It fails if the fast path skipped too few
 * records to be exercising anything.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { Quonfig } from "../src/quonfig";
import { contextTelemetryFastPath } from "../src/telemetry/fastPath";
import { Transport } from "../src/transport";
import type { ConfigEnvelope, Contexts } from "../src/types";
import { ManualClock } from "./helpers/manualClock";
import { spyOnSendTelemetry } from "./helpers/telemetrySpy";

const HOUR = 60 * 60 * 1000;

function envelope(): ConfigEnvelope {
  return {
    meta: { version: "v1", environment: "Production" },
    configs: [
      {
        id: "cfg-flag",
        key: "flag",
        type: "feature_flag",
        valueType: "bool",
        sendToClientSdk: false,
        default: {
          rules: [
            {
              criteria: [
                {
                  propertyName: "user.plan",
                  operator: "PROP_IS_ONE_OF",
                  valueToMatch: { type: "string_list", value: ["pro"] },
                },
              ],
              value: { type: "bool", value: true },
            },
            { criteria: [{ operator: "ALWAYS_TRUE" }], value: { type: "bool", value: false } },
          ],
        },
      } as any,
      {
        id: "cfg-level",
        key: "log-level.app",
        type: "log_level",
        valueType: "log_level",
        sendToClientSdk: false,
        default: {
          rules: [
            {
              criteria: [{ operator: "ALWAYS_TRUE" }],
              value: { type: "log_level", value: "INFO" },
            },
          ],
        },
      } as any,
    ],
  };
}

class Id {
  constructor(private readonly hex: string) {}
  toJSON(): string {
    return this.hex;
  }
}

class UserCtx {
  constructor(
    public key: string,
    public plan: string
  ) {}
}

/** The read sequence: repeats, keyless contexts, odd key types, new fields, window expiry. */
async function runSequence(
  client: Quonfig,
  setNow: (ms: number) => void,
  start: number
): Promise<void> {
  const reads: Array<Contexts | undefined> = [];
  for (let i = 0; i < 50; i++) reads.push({ user: { key: `u${i % 5}`, plan: "pro" } });
  for (let i = 0; i < 20; i++) reads.push({ request: { method: "GET", status: 200 } });
  for (let i = 0; i < 10; i++) reads.push(undefined);
  reads.push({ user: { key: 7, plan: "free" } }, { user: { key: 7, plan: "free" } });
  reads.push({ user: { key: true } }, { user: { key: null, trackingId: "t-1" } });
  reads.push({ user: { trackingId: "t-1", country: "DE" } }, { user: { key: "", plan: "pro" } });
  reads.push({ user: { key: new Id("6f1c"), plan: "pro" } } as unknown as Contexts);
  reads.push({ user: { key: new Id("6f1c"), plan: "pro" } } as unknown as Contexts);
  reads.push({ user: new UserCtx("u-class", "pro") } as unknown as Contexts);
  reads.push({ user: { key: "u1", plan: "pro", age: 41, tags: ["a"], score: 1.5 } });
  reads.push({ user: { key: "u1" }, team: { key: "t9", size: 3 } });
  reads.push({ "": { key: "anon", domain: "example.test" } });
  reads.push({ user: { key: "u1", nested: { deep: { x: 1 } } } });

  const bound = client.withContext({ team: { key: "bound-team" } });
  let t = start;
  for (let round = 0; round < 3; round++) {
    for (const ctx of reads) {
      setNow((t += 1000));
      client.getBool("flag", ctx);
      client.getString("log-level.app", ctx);
      bound.getBool("flag", ctx);
    }
    await client.flush();
    // Past the one-hour example rate limit, so examples are recorded again.
    if (round === 1) t += HOUR + 1;
  }
}

async function capture(fastPath: boolean): Promise<{ bodies: string[]; skips: number }> {
  vi.restoreAllMocks();
  vi.spyOn(Transport.prototype, "fetchFromUrlAt").mockResolvedValue({
    result: { envelope: envelope(), notChanged: false },
    sourceIndex: 0,
  });
  const { spy } = spyOnSendTelemetry();
  const start = Date.parse("2026-12-09T00:00:00Z");
  let now = start;
  vi.spyOn(Date, "now").mockImplementation(() => now);

  contextTelemetryFastPath.enabled = fastPath;
  contextTelemetryFastPath.exampleSkips = 0;
  const client = new Quonfig({
    sdkKey: "test-sdk-key",
    enableSSE: false,
    fallbackPollEnabled: false,
    enableQuonfigUserContext: false,
    globalContext: { app: { key: "api", role: "primary" } },
    __testTelemetryClock: new ManualClock(start),
  } as any);
  await client.init();
  await runSequence(client, (ms) => (now = ms), start);
  await client.close();
  const skips = contextTelemetryFastPath.exampleSkips;
  contextTelemetryFastPath.enabled = true;

  const hash = (client as any).instanceHash as string;
  const bodies = spy.mock.calls.map((c: unknown[]) =>
    (c[0] as Buffer).toString("utf8").split(hash).join("<instance>")
  );
  return { bodies, skips };
}

afterEach(() => {
  contextTelemetryFastPath.enabled = true;
  vi.restoreAllMocks();
});

describe("context telemetry fast path (qfg-hcu43.3)", () => {
  it("flushes byte-identical payloads with the fast path on and off", async () => {
    const on = await capture(true);
    const off = await capture(false);

    // Not vacuous: there was context telemetry to compare...
    expect(on.bodies.length).toBeGreaterThanOrEqual(3);
    const all = on.bodies.join("\n");
    expect(all).toContain('"exampleContexts"');
    expect(all).toContain('"contextShapes"');
    expect(all).toContain("6f1c");
    // ...and the fast path answered most pushes (3 reads per context, 3 rounds).
    expect(off.skips).toBe(0);
    expect(on.skips).toBeGreaterThan(300);

    expect(on.bodies).toEqual(off.bodies);
  });
});
