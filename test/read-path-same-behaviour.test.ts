/**
 * Read-path behaviour the qfg-hcu43.3 performance work must keep exactly as
 * 2.3.0 had it (review of sdk-node #108). Each case was probed on 2.3.0 and
 * the expected answers below are the 2.3.0 answers.
 *
 * - A per-call context is read as a copy taken once per read: a getter runs
 *   once per read, a getter that throws fails the read even when no rule uses
 *   that field, and a non-enumerable field is not visible to rules.
 * - An installed config changed in place (rawConfig hands out the installed
 *   object) is evaluated as it is now, not as it was on the first read.
 */
import { describe, expect, it } from "vitest";

import { BoundQuonfig, Quonfig } from "../src/quonfig";
import type { ConfigEnvelope, Contexts } from "../src/types";

function envelope(): ConfigEnvelope {
  const crit = (propertyName: string, operator: string, valueToMatch?: unknown) => ({
    propertyName,
    operator,
    ...(valueToMatch === undefined ? {} : { valueToMatch }),
  });
  const rule = (criteria: unknown[], value: boolean) => ({
    criteria,
    value: { type: "bool", value },
  });
  const flag = (key: string, rules: unknown[]) => ({
    id: `id-${key}`,
    key,
    type: "feature_flag",
    valueType: "bool",
    sendToClientSdk: false,
    default: { rules },
  });
  const list = (value: string[]) => ({ type: "string_list", value });
  return {
    meta: { version: "v1", environment: "Production" },
    configs: [
      flag("f", [
        rule([crit("user.plan", "PROP_IS_ONE_OF", list(["a"]))], true),
        rule([crit("user.plan", "PROP_IS_ONE_OF", list(["b"]))], true),
        rule([{ operator: "ALWAYS_TRUE" }], false),
      ]),
      flag("pro", [
        rule([crit("user.plan", "PROP_IS_ONE_OF", list(["pro"]))], true),
        rule([{ operator: "ALWAYS_TRUE" }], false),
      ]),
      flag("s", [rule([{ operator: "ALWAYS_TRUE" }], true)]),
      flag("starts", [
        rule([crit("user.email", "PROP_STARTS_WITH_ONE_OF", list(["a"]))], true),
        rule([{ operator: "ALWAYS_TRUE" }], false),
      ]),
      flag("regex", [
        rule([crit("user.email", "PROP_MATCHES", { type: "string", value: "^a" })], true),
        rule([{ operator: "ALWAYS_TRUE" }], false),
      ]),
    ],
  } as unknown as ConfigEnvelope;
}

async function client(): Promise<Quonfig> {
  const q = new Quonfig({
    datafile: envelope(),
    environment: "Production",
    enableSSE: false,
    fallbackPollEnabled: false,
    enableQuonfigUserContext: false,
    globalContext: { app: { key: "api" } },
  });
  await q.init();
  return q;
}

type Reader = {
  name: string;
  /** 2.3.0: a bound client copies the per-call context before the client's
   *  own error handling, so isEnabled and details reads throw there too. */
  bound: boolean;
  make: (q: Quonfig) => Pick<Quonfig, "getBool" | "isEnabled" | "getBoolDetails">;
};

const readers: Reader[] = [
  { name: "client", bound: false, make: (q) => q },
  { name: "withContext", bound: true, make: (q) => q.withContext({ org: { key: "o-1" } }) },
  {
    name: "new BoundQuonfig",
    bound: true,
    make: (q) => new BoundQuonfig(q, { org: { key: "o-1" } }),
  },
];

describe.each(readers)("per-call context is copied once per read ($name)", ({ make, bound }) => {
  it("runs a getter once per read and uses one value for every rule", async () => {
    const q = await client();
    const r = make(q);
    let n = 0;
    const ctx = {
      user: {
        get plan() {
          n++;
          return n % 2 ? "b" : "a";
        },
      },
    } as Contexts;
    // 2.3.0: one copy per read, so plan is "b" for both rules: rule 1 matches.
    expect(r.getBool("f", ctx)).toBe(true);
    expect(n).toBe(1);
    await q.close();
  });

  it("fails the read on a getter that throws, even on a field no rule uses", async () => {
    const q = await client();
    const r = make(q);
    const ctx = {
      user: {
        get other(): string {
          throw new Error("boom");
        },
      },
    } as Contexts;
    expect(() => r.getBool("s", ctx)).toThrow("boom");
    if (bound) {
      expect(() => r.isEnabled("s", ctx)).toThrow("boom");
      expect(() => r.getBoolDetails("s", ctx)).toThrow("boom");
    } else {
      expect(r.isEnabled("s", ctx)).toBe(false);
      expect(r.getBoolDetails("s", ctx).reason).toBe("ERROR");
    }
    await q.close();
  });

  it("does not see a non-enumerable field", async () => {
    const q = await client();
    const r = make(q);
    const user: Record<string, unknown> = { plan: "free" };
    Object.defineProperty(user, "email", { value: "abc@x.com", enumerable: false });
    const ctx = { user } as Contexts;
    expect(r.getBool("starts", ctx)).toBe(false);
    expect(r.getBool("regex", ctx)).toBe(false);
    await q.close();
  });
});

describe("an installed config changed in place is evaluated as it is now", () => {
  it("re-reads a PROP_IS_ONE_OF list that was replaced", async () => {
    const q = await client();
    expect(q.getBool("pro", { user: { plan: "free" } })).toBe(false);
    expect(q.getBool("pro", { user: { plan: "pro" } })).toBe(true);
    const cfg = q.rawConfig("pro") as any;
    cfg.default.rules[0].criteria[0].valueToMatch.value = ["free"];
    expect(q.getBool("pro", { user: { plan: "free" } })).toBe(true);
    expect(q.getBool("pro", { user: { plan: "pro" } })).toBe(false);
    await q.close();
  });

  it("re-reads a PROP_IS_ONE_OF list that was edited in place", async () => {
    const q = await client();
    expect(q.getBool("pro", { user: { plan: "free" } })).toBe(false);
    const cfg = q.rawConfig("pro") as any;
    cfg.default.rules[0].criteria[0].valueToMatch.value[0] = "free";
    expect(q.getBool("pro", { user: { plan: "free" } })).toBe(true);
    await q.close();
  });

  it("re-computes the reason after the criteria change", async () => {
    const q = await client();
    expect(q.getBoolDetails("s").reason).toBe("STATIC");
    const cfg = q.rawConfig("s") as any;
    cfg.default.rules[0].criteria = [{ propertyName: "user.plan", operator: "IS_NOT_PRESENT" }];
    expect(q.getBoolDetails("s").reason).toBe("TARGETING_MATCH");
    await q.close();
  });
});
