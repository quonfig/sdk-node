/**
 * qfg-8seuf.29.18 (sdk-node 3.0.0): a getter called while init() is still in
 * flight, including all of onInitFailure "wait", returns the caller's default
 * (or applies onNoDefault exactly as for a missing key) with one WARN per key,
 * instead of throwing "[quonfig] Not initialized". A getter before init() was
 * ever called keeps the throw: that is the "forgot await init()" programmer
 * error (decision qfg-7j88p, analysis 2026-11-03-sdk-sync-async-analysis.md
 * section 5).
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { Quonfig } from "../src/quonfig";
import { Transport, type LegResult } from "../src/transport";
import type { ConfigEnvelope, OnInitFailure, OnNoDefault } from "../src/types";

const ENVELOPE: ConfigEnvelope = {
  meta: { version: "v1", environment: "Production" },
  configs: [
    {
      id: "c-1",
      key: "my.string",
      type: "config",
      valueType: "string",
      sendToClientSdk: false,
      default: {
        rules: [
          { criteria: [{ operator: "ALWAYS_TRUE" }], value: { type: "string", value: "live" } },
        ],
      },
    } as any,
  ],
};

const OK: LegResult = { result: { envelope: ENVELOPE, notChanged: false }, sourceIndex: 0 };

function makeLogger() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

/** Hold every config fetch until release() is called. */
function holdFetches(): { release: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  vi.spyOn(Transport.prototype, "fetchFromUrlAt").mockImplementation(async () => {
    await gate;
    return OK;
  });
  return { release };
}

function makeClient(
  opts: { onInitFailure?: OnInitFailure; onNoDefault?: OnNoDefault } = {},
  logger = makeLogger()
): Quonfig {
  return new Quonfig({
    sdkKey: "test-sdk-key",
    apiUrls: ["https://primary.example.test"],
    enableSSE: false,
    enablePolling: false,
    fallbackPollEnabled: false,
    enableQuonfigUserContext: false,
    collectEvaluationSummaries: false,
    contextUploadMode: "none",
    initTimeout: 60_000,
    logger,
    ...opts,
  } as any);
}

function notReadyWarnings(logger: ReturnType<typeof makeLogger>): string[] {
  return logger.warn.mock.calls
    .map((c) => c.map(String).join(" "))
    .filter((line) => line.includes("serving default: client not ready"));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("getters while init() is pending (qfg-8seuf.29.18)", () => {
  for (const mode of ["continue", "fail", "wait"] as const) {
    it(`onInitFailure ${mode}: every getter returns the caller's default`, async () => {
      const { release } = holdFetches();
      const logger = makeLogger();
      const q = makeClient({ onInitFailure: mode }, logger);
      const pending = q.init();

      expect(q.get("my.string", undefined, "D")).toBe("D");
      expect(q.getString("my.string", undefined, "D")).toBe("D");
      expect(q.getNumber("n", undefined, 1.5)).toBe(1.5);
      expect(q.getInt("i", undefined, 7)).toBe(7);
      expect(q.getBool("b", undefined, true)).toBe(true);
      expect(q.getStringList("l", undefined, ["a"])).toEqual(["a"]);
      expect(q.getDuration("d", undefined, 250)).toBe(250);
      expect(q.getJSON("j", undefined, { a: 1 })).toEqual({ a: 1 });
      expect(q.keys()).toEqual([]);
      expect(q.rawConfig("my.string")).toBeUndefined();
      expect(q.getRawMatch("my.string")).toBeUndefined();
      // Unchanged: the predicate is false and details report PROVIDER_NOT_READY.
      expect(q.isEnabled("b")).toBe(false);
      expect(q.getStringDetails("my.string").errorCode).toBe("PROVIDER_NOT_READY");

      release();
      await pending;
      expect(q.getString("my.string", undefined, "D")).toBe("live");
      expect(q.keys()).toEqual(["my.string"]);
      await q.close();
    });
  }

  it("bound clients (inContext) return the default too", async () => {
    const { release } = holdFetches();
    const q = makeClient();
    const pending = q.init();
    expect(q.inContext({ user: { key: "u" } }).getString("my.string", undefined, "D")).toBe("D");
    release();
    await pending;
    await q.close();
  });

  it("warns once per key, saying the client is not ready", async () => {
    const { release } = holdFetches();
    const logger = makeLogger();
    const q = makeClient({}, logger);
    const pending = q.init();

    q.getString("a", undefined, "x");
    q.getString("a", undefined, "y");
    q.getNumber("a", undefined, 1);
    q.getString("b", undefined, "z");

    const lines = notReadyWarnings(logger);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('"a"');
    expect(lines[1]).toContain('"b"');
    release();
    await pending;
    await q.close();
  });

  describe("no default: onNoDefault applies exactly as for a missing key", () => {
    it("error (the default policy) throws the missing-key error, not 'Not initialized'", async () => {
      const { release } = holdFetches();
      const q = makeClient();
      const pending = q.init();
      expect(() => q.getString("my.string")).toThrow('No value found for key "my.string"');
      expect(() => q.getString("my.string")).not.toThrow(/Not initialized/);
      expect(() => q.get("my.string")).toThrow('No value found for key "my.string"');
      release();
      await pending;
      await q.close();
    });

    it("warn returns undefined", async () => {
      const { release } = holdFetches();
      const q = makeClient({ onNoDefault: "warn" });
      const pending = q.init();
      expect(q.getString("my.string")).toBeUndefined();
      expect(q.getBool("my.string")).toBeUndefined();
      release();
      await pending;
      await q.close();
    });

    it("ignore returns undefined", async () => {
      const { release } = holdFetches();
      const q = makeClient({ onNoDefault: "ignore" });
      const pending = q.init();
      expect(q.getNumber("my.string")).toBeUndefined();
      release();
      await pending;
      await q.close();
    });
  });
});

describe("getters before init() was ever called keep the throw (decision)", () => {
  it("get, typed getters, keys, rawConfig and getRawMatch throw Not initialized", () => {
    const q = makeClient();
    expect(() => q.get("k", undefined, "D")).toThrow("Not initialized");
    expect(() => q.getString("k", undefined, "D")).toThrow("Not initialized");
    expect(() => q.keys()).toThrow("Not initialized");
    expect(() => q.rawConfig("k")).toThrow("Not initialized");
    expect(() => q.getRawMatch("k")).toThrow("Not initialized");
  });
});
