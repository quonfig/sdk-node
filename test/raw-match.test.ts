import { afterEach, describe, expect, it, vi } from "vitest";

import { Quonfig } from "../src/quonfig";
import type { ConfigEnvelope } from "../src/types";

afterEach(() => {
  vi.unstubAllEnvs();
});

function alwaysTrue(value: any) {
  return {
    criteria: [{ operator: "ALWAYS_TRUE" }],
    value,
  };
}

function envelope(configs: ConfigEnvelope["configs"]): ConfigEnvelope {
  return {
    meta: { version: "test", environment: "Production" },
    configs,
  };
}

async function makeClient(datafile: ConfigEnvelope): Promise<Quonfig> {
  const q = new Quonfig({
    sdkKey: "test",
    datafile,
    environment: "Production",
  });
  await q.init();
  return q;
}

describe("Quonfig.getRawMatch", () => {
  it("returns provided ENV_VAR pointer WITHOUT reading process.env", async () => {
    vi.stubEnv("MY_RAW_SECRET", "evil-resolved-value-should-never-appear");

    const q = await makeClient(
      envelope([
        {
          id: "cfg-1",
          key: "api-token",
          type: "config",
          valueType: "string",
          sendToClientSdk: false,
          default: {
            rules: [
              alwaysTrue({
                type: "provided",
                value: { source: "ENV_VAR", lookup: "MY_RAW_SECRET" },
                confidential: true,
              }),
            ],
          },
        },
      ])
    );

    const raw = q.getRawMatch("api-token");
    expect(raw).toBeDefined();
    expect(raw!.config.key).toBe("api-token");
    expect(raw!.config.confidential).toBe(true);
    // Value must be the raw pointer, not the resolved env value.
    expect(raw!.config.value).toEqual({ source: "ENV_VAR", lookup: "MY_RAW_SECRET" });
    // The resolved env value MUST NOT appear anywhere in the serialized result.
    expect(JSON.stringify(raw)).not.toContain("evil-resolved-value-should-never-appear");
    // Dependencies should include a providedBy entry.
    expect(raw!.config.dependencies).toEqual([
      { dependencyType: "providedBy", source: "MY_RAW_SECRET" },
    ]);
  });

  it("reports no dependency for a value with a leftover decryptWith field (3.0.0)", async () => {
    // decryptWith is no longer read: it is an unknown field, so the value is
    // returned as stored and the named config is not looked up.
    const q = await makeClient(
      envelope([
        {
          id: "cfg-secret",
          key: "db.password",
          type: "config",
          valueType: "string",
          sendToClientSdk: false,
          default: {
            rules: [
              alwaysTrue({
                type: "string",
                value: "stored-value",
                confidential: true,
                decryptWith: "encryption-key",
              }),
            ],
          },
        },
        {
          id: "cfg-key",
          key: "encryption-key",
          type: "config",
          valueType: "string",
          sendToClientSdk: false,
          default: { rules: [alwaysTrue({ type: "string", value: "the-key" })] },
        },
      ])
    );

    const raw = q.getRawMatch("db.password");
    expect(raw).toBeDefined();
    expect(raw!.config.value).toBe("stored-value");
    expect(raw!.config.confidential).toBe(true);
    expect(raw!.config.dependencies).toBeUndefined();
  });

  it("returns undefined when the key is not in the store", async () => {
    const q = await makeClient(envelope([]));
    expect(q.getRawMatch("missing")).toBeUndefined();
  });

  it("populates metadata (configId, type, valueType, ruleIndex)", async () => {
    const q = await makeClient(
      envelope([
        {
          id: "cfg-meta",
          key: "plain.flag",
          type: "feature_flag",
          valueType: "bool",
          sendToClientSdk: true,
          default: {
            rules: [alwaysTrue({ type: "bool", value: true })],
          },
        },
      ])
    );

    const raw = q.getRawMatch("plain.flag");
    expect(raw).toBeDefined();
    expect(raw!.config.value).toBe(true);
    expect(raw!.config.metadata.id).toBe("cfg-meta");
    expect(raw!.config.metadata.type).toBe("feature_flag");
    expect(raw!.config.metadata.valueType).toBe("bool");
    expect(raw!.config.metadata.configRowIndex).toBe(0);
    expect(raw!.config.dependencies).toBeUndefined();
  });
});
