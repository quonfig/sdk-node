// Code generated from integration-test-data/tests/eval/get_or_raise.yaml. DO NOT EDIT.
// Regenerate with:
//   cd integration-test-data/generators && npm run generate -- --target=node
// Source: integration-test-data/generators/src/targets/node.ts

import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { withClient, withEnv } from "./setup";

async function initFailureClient(
  onInitFailure: string | undefined,
  apiUrls: string[],
  apiStatuses: number[],
  apiBody: string | undefined,
  initTimeoutMs: number
): Promise<{ client: any; error: unknown; elapsedMs: number; close: () => Promise<void> }> {
  const { Quonfig } = await import("../../src/quonfig");
  const http = await import("node:http");
  const servers: import("node:http").Server[] = [];
  let urls = apiUrls;
  if (apiStatuses.length > 0) {
    urls = [];
    for (const [i, status] of apiStatuses.entries()) {
      if (status === 0) {
        urls.push(apiUrls[i]);
        continue;
      }
      const server = http.createServer((_req, res) => {
        res.writeHead(status);
        res.end(apiBody);
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
      servers.push(server);
      urls.push(`http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`);
    }
  }
  const opts: Record<string, unknown> = {
    sdkKey: "itd-init-failure",
    apiUrls: urls,
    initTimeout: initTimeoutMs,
    enableSSE: false,
    enablePolling: false,
    collectEvaluationSummaries: false,
    contextUploadMode: "none",
    onNoDefault: "error",
  };
  if (onInitFailure !== undefined) opts.onInitFailure = onInitFailure;
  const client = new Quonfig(opts as ConstructorParameters<typeof Quonfig>[0]);
  const start = Date.now();
  let error: unknown;
  try {
    await client.init();
  } catch (e) {
    error = e;
  }
  const elapsedMs = Date.now() - start;
  const close = async (): Promise<void> => {
    await client.close();
    for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
  };
  return { client, error, elapsedMs, close };
}

function qf1TestKeyset(...labels: string[]): string {
  return labels
    .map(
      (label) =>
        "qf1-priv-" +
        createHash("sha256")
          .update("qf1 test vector private key: " + label, "utf8")
          .digest("base64url")
    )
    .join(",");
}

describe("get_or_raise", () => {
  it("get_or_raise can raise an error if value not found", async () => {
    await withClient({}, (client) => {
      expect(() => client.getString("my-missing-key")).toThrow(/^No value found for key "/);
    });
  });

  it("get_or_raise returns a default value instead of raising", async () => {
    await withClient({}, (client) => {
      expect(client.getString("my-missing-key", undefined, "DEFAULT")).toBe("DEFAULT");
    });
  });

  it("init fails by default when every delivery leg refuses the connection", async () => {
    const init = await initFailureClient(
      undefined,
      ["http://127.0.0.1:1", "http://127.0.0.1:2"],
      [],
      undefined,
      0
    );
    try {
      expect(init.error, "init() must reject (on_init_failure default = fail)").toBeDefined();
      expect((init.error as Error).name).toBe("QuonfigInitError");
      expect((init.error as { reason?: unknown }).reason).toBe("unavailable");
      expect(init.elapsedMs).toBeLessThan(8000);
    } finally {
      await init.close();
    }
  }, 20000);

  it("init with on_init_failure fail raises the init timeout when every delivery leg hangs", async () => {
    const init = await initFailureClient(
      "fail",
      ["http://192.0.2.1:8001", "http://192.0.2.1:8002"],
      [],
      undefined,
      200
    );
    try {
      expect(init.error, "init() must reject (on_init_failure fail)").toBeDefined();
      expect((init.error as Error).name).toBe("QuonfigInitError");
      expect((init.error as { reason?: unknown }).reason).toBe("timeout");
      expect(init.elapsedMs).toBeLessThan(2000);
    } finally {
      await init.close();
    }
  }, 20000);

  it("init with on_init_failure fail raises at once when every delivery leg answers 401", async () => {
    const init = await initFailureClient("fail", [], [401, 401], undefined, 8000);
    try {
      expect(init.error, "init() must reject (on_init_failure fail)").toBeDefined();
      expect((init.error as Error).name).toBe("QuonfigInitError");
      expect((init.error as { reason?: unknown }).reason).toBe("unauthorized");
      expect(init.elapsedMs).toBeLessThan(4000);
    } finally {
      await init.close();
    }
  }, 20000);

  it("get_or_raise returns the default after init continues past refused delivery legs", async () => {
    const init = await initFailureClient(
      "continue",
      ["http://127.0.0.1:1", "http://127.0.0.1:2"],
      [],
      undefined,
      500
    );
    try {
      expect(init.error, "on_init_failure continue: init() must resolve").toBeUndefined();
      const client = init.client;
      expect(client.getString("any-key", undefined, "DEFAULT")).toBe("DEFAULT");
    } finally {
      await init.close();
    }
  }, 20000);

  it("get_or_raise raises missing_default after init continues past refused delivery legs", async () => {
    const init = await initFailureClient(
      "continue",
      ["http://127.0.0.1:1", "http://127.0.0.1:2"],
      [],
      undefined,
      500
    );
    try {
      expect(init.error, "on_init_failure continue: init() must resolve").toBeUndefined();
      const client = init.client;
      expect(() => client.getString("any-key")).toThrow(/^No value found for key "/);
    } finally {
      await init.close();
    }
  }, 20000);

  // unsupported by sdk-node: sdk-node has no legacy on_init_failure spellings to keep as aliases (init-failure design B.2: "node: none")
  it.skip("deprecated on_init_failure raise behaves as fail when every delivery leg refuses the connection", async () => {
    const init = await initFailureClient(
      "raise",
      ["http://127.0.0.1:1", "http://127.0.0.1:2"],
      [],
      undefined,
      0
    );
    try {
      expect(init.error, "init() must reject (on_init_failure raise)").toBeDefined();
      expect((init.error as Error).name).toBe("QuonfigInitError");
      expect((init.error as { reason?: unknown }).reason).toBe("unavailable");
      expect(init.elapsedMs).toBeLessThan(8000);
    } finally {
      await init.close();
    }
  }, 20000);

  // unsupported by sdk-node: sdk-node has no legacy on_init_failure spellings to keep as aliases (init-failure design B.2: "node: none")
  it.skip("deprecated on_init_failure return behaves as continue when every delivery leg refuses the connection", async () => {
    const init = await initFailureClient(
      "return",
      ["http://127.0.0.1:1", "http://127.0.0.1:2"],
      [],
      undefined,
      500
    );
    try {
      expect(init.error, "on_init_failure continue: init() must resolve").toBeUndefined();
      const client = init.client;
      expect(() => client.getString("any-key")).toThrow(/^No value found for key "/);
    } finally {
      await init.close();
    }
  }, 20000);

  it("pre-ready STRING details report PROVIDER_NOT_READY", async () => {
    const init = await initFailureClient(
      "continue",
      ["http://127.0.0.1:1", "http://127.0.0.1:2"],
      [],
      undefined,
      500
    );
    try {
      expect(init.error, "on_init_failure continue: init() must resolve").toBeUndefined();
      const details = init.client.getStringDetails("any-key");
      expect(details.reason).toBe("ERROR");
      expect(details.errorCode).toBe("PROVIDER_NOT_READY");
      expect(details.value ?? null).toBeNull();
    } finally {
      await init.close();
    }
  }, 20000);

  it("pre-ready INT details report PROVIDER_NOT_READY", async () => {
    const init = await initFailureClient(
      "continue",
      ["http://127.0.0.1:1", "http://127.0.0.1:2"],
      [],
      undefined,
      500
    );
    try {
      expect(init.error, "on_init_failure continue: init() must resolve").toBeUndefined();
      const details = init.client.getNumberDetails("any-key");
      expect(details.reason).toBe("ERROR");
      expect(details.errorCode).toBe("PROVIDER_NOT_READY");
      expect(details.value ?? null).toBeNull();
    } finally {
      await init.close();
    }
  }, 20000);

  it("pre-ready DOUBLE details report PROVIDER_NOT_READY", async () => {
    const init = await initFailureClient(
      "continue",
      ["http://127.0.0.1:1", "http://127.0.0.1:2"],
      [],
      undefined,
      500
    );
    try {
      expect(init.error, "on_init_failure continue: init() must resolve").toBeUndefined();
      const details = init.client.getNumberDetails("any-key");
      expect(details.reason).toBe("ERROR");
      expect(details.errorCode).toBe("PROVIDER_NOT_READY");
      expect(details.value ?? null).toBeNull();
    } finally {
      await init.close();
    }
  }, 20000);

  it("pre-ready BOOLEAN details report PROVIDER_NOT_READY", async () => {
    const init = await initFailureClient(
      "continue",
      ["http://127.0.0.1:1", "http://127.0.0.1:2"],
      [],
      undefined,
      500
    );
    try {
      expect(init.error, "on_init_failure continue: init() must resolve").toBeUndefined();
      const details = init.client.getBoolDetails("any-key");
      expect(details.reason).toBe("ERROR");
      expect(details.errorCode).toBe("PROVIDER_NOT_READY");
      expect(details.value ?? null).toBeNull();
    } finally {
      await init.close();
    }
  }, 20000);

  it("pre-ready STRING_LIST details report PROVIDER_NOT_READY", async () => {
    const init = await initFailureClient(
      "continue",
      ["http://127.0.0.1:1", "http://127.0.0.1:2"],
      [],
      undefined,
      500
    );
    try {
      expect(init.error, "on_init_failure continue: init() must resolve").toBeUndefined();
      const details = init.client.getStringListDetails("any-key");
      expect(details.reason).toBe("ERROR");
      expect(details.errorCode).toBe("PROVIDER_NOT_READY");
      expect(details.value ?? null).toBeNull();
    } finally {
      await init.close();
    }
  }, 20000);

  it("pre-ready JSON details report PROVIDER_NOT_READY", async () => {
    const init = await initFailureClient(
      "continue",
      ["http://127.0.0.1:1", "http://127.0.0.1:2"],
      [],
      undefined,
      500
    );
    try {
      expect(init.error, "on_init_failure continue: init() must resolve").toBeUndefined();
      const details = init.client.getJSONDetails("any-key");
      expect(details.reason).toBe("ERROR");
      expect(details.errorCode).toBe("PROVIDER_NOT_READY");
      expect(details.value ?? null).toBeNull();
    } finally {
      await init.close();
    }
  }, 20000);

  it("pre-ready enabled returns false", async () => {
    const init = await initFailureClient(
      "continue",
      ["http://127.0.0.1:1", "http://127.0.0.1:2"],
      [],
      undefined,
      500
    );
    try {
      expect(init.error, "on_init_failure continue: init() must resolve").toBeUndefined();
      const client = init.client;
      expect(client.isEnabled("any-flag")).toBe(false);
    } finally {
      await init.close();
    }
  }, 20000);

  it("pre-ready INT get_or_raise raises missing_default", async () => {
    const init = await initFailureClient(
      "continue",
      ["http://127.0.0.1:1", "http://127.0.0.1:2"],
      [],
      undefined,
      500
    );
    try {
      expect(init.error, "on_init_failure continue: init() must resolve").toBeUndefined();
      const client = init.client;
      expect(() => client.getInt("any-key")).toThrow(/^No value found for key "/);
    } finally {
      await init.close();
    }
  }, 20000);

  it("pre-ready DOUBLE get_or_raise raises missing_default", async () => {
    const init = await initFailureClient(
      "continue",
      ["http://127.0.0.1:1", "http://127.0.0.1:2"],
      [],
      undefined,
      500
    );
    try {
      expect(init.error, "on_init_failure continue: init() must resolve").toBeUndefined();
      const client = init.client;
      expect(() => client.getNumber("any-key")).toThrow(/^No value found for key "/);
    } finally {
      await init.close();
    }
  }, 20000);

  it("pre-ready BOOLEAN get_or_raise raises missing_default", async () => {
    const init = await initFailureClient(
      "continue",
      ["http://127.0.0.1:1", "http://127.0.0.1:2"],
      [],
      undefined,
      500
    );
    try {
      expect(init.error, "on_init_failure continue: init() must resolve").toBeUndefined();
      const client = init.client;
      expect(() => client.getBool("any-key")).toThrow(/^No value found for key "/);
    } finally {
      await init.close();
    }
  }, 20000);

  it("pre-ready STRING_LIST get_or_raise raises missing_default", async () => {
    const init = await initFailureClient(
      "continue",
      ["http://127.0.0.1:1", "http://127.0.0.1:2"],
      [],
      undefined,
      500
    );
    try {
      expect(init.error, "on_init_failure continue: init() must resolve").toBeUndefined();
      const client = init.client;
      expect(() => client.getStringList("any-key")).toThrow(/^No value found for key "/);
    } finally {
      await init.close();
    }
  }, 20000);

  it("pre-ready DURATION get_or_raise raises missing_default", async () => {
    const init = await initFailureClient(
      "continue",
      ["http://127.0.0.1:1", "http://127.0.0.1:2"],
      [],
      undefined,
      500
    );
    try {
      expect(init.error, "on_init_failure continue: init() must resolve").toBeUndefined();
      const client = init.client;
      expect(() => client.getDuration("any-key")).toThrow(/^No value found for key "/);
    } finally {
      await init.close();
    }
  }, 20000);

  it("pre-ready JSON get_or_raise raises missing_default", async () => {
    const init = await initFailureClient(
      "continue",
      ["http://127.0.0.1:1", "http://127.0.0.1:2"],
      [],
      undefined,
      500
    );
    try {
      expect(init.error, "on_init_failure continue: init() must resolve").toBeUndefined();
      const client = init.client;
      expect(() => client.getJSON("any-key")).toThrow(/^No value found for key "/);
    } finally {
      await init.close();
    }
  }, 20000);

  it("init with on_init_failure fail raises at once when every delivery leg answers 404", async () => {
    const init = await initFailureClient("fail", [], [404, 404], undefined, 8000);
    try {
      expect(init.error, "init() must reject (on_init_failure fail)").toBeDefined();
      expect((init.error as Error).name).toBe("QuonfigInitError");
      expect((init.error as { reason?: unknown }).reason).toBe("unauthorized");
      expect(init.elapsedMs).toBeLessThan(4000);
    } finally {
      await init.close();
    }
  }, 20000);

  it("init with on_init_failure fail raises at once when every delivery leg answers 410", async () => {
    const init = await initFailureClient("fail", [], [410, 410], undefined, 8000);
    try {
      expect(init.error, "init() must reject (on_init_failure fail)").toBeDefined();
      expect((init.error as Error).name).toBe("QuonfigInitError");
      expect((init.error as { reason?: unknown }).reason).toBe("unauthorized");
      expect(init.elapsedMs).toBeLessThan(4000);
    } finally {
      await init.close();
    }
  }, 20000);

  it("init with on_init_failure fail raises unavailable after one attempt when only the primary answers 401 and the secondary 503", async () => {
    const init = await initFailureClient("fail", [], [401, 503], undefined, 0);
    try {
      expect(init.error, "init() must reject (on_init_failure fail)").toBeDefined();
      expect((init.error as Error).name).toBe("QuonfigInitError");
      expect((init.error as { reason?: unknown }).reason).toBe("unavailable");
      expect(init.elapsedMs).toBeLessThan(5000);
    } finally {
      await init.close();
    }
  }, 20000);

  it("init with on_init_failure fail raises unavailable at the deadline when the primary answers 401 and the secondary hangs", async () => {
    const init = await initFailureClient(
      "fail",
      ["", "http://192.0.2.1:8002"],
      [401, 0],
      undefined,
      9000
    );
    try {
      expect(init.error, "init() must reject (on_init_failure fail)").toBeDefined();
      expect((init.error as Error).name).toBe("QuonfigInitError");
      expect((init.error as { reason?: unknown }).reason).toBe("unavailable");
      expect(init.elapsedMs).toBeLessThan(12000);
    } finally {
      await init.close();
    }
  }, 20000);

  it("init with init_timeout_ms 0 and on_init_failure fail raises after one attempt when every delivery leg refuses the connection", async () => {
    const init = await initFailureClient(
      "fail",
      ["http://127.0.0.1:1", "http://127.0.0.1:2"],
      [],
      undefined,
      0
    );
    try {
      expect(init.error, "init() must reject (on_init_failure fail)").toBeDefined();
      expect((init.error as Error).name).toBe("QuonfigInitError");
      expect((init.error as { reason?: unknown }).reason).toBe("unavailable");
      expect(init.elapsedMs).toBeLessThan(8000);
    } finally {
      await init.close();
    }
  }, 20000);

  it("get_or_raise returns the default after init with init_timeout_ms 0 continues past refused delivery legs", async () => {
    const init = await initFailureClient(
      "continue",
      ["http://127.0.0.1:1", "http://127.0.0.1:2"],
      [],
      undefined,
      0
    );
    try {
      expect(init.error, "on_init_failure continue: init() must resolve").toBeUndefined();
      const client = init.client;
      expect(client.getString("any-key", undefined, "DEFAULT")).toBe("DEFAULT");
    } finally {
      await init.close();
    }
  }, 20000);

  it("init with on_init_failure fail raises the init timeout when every delivery leg hangs past its per-leg abort", async () => {
    const init = await initFailureClient(
      "fail",
      ["http://192.0.2.1:8001", "http://192.0.2.1:8002"],
      [],
      undefined,
      10000
    );
    try {
      expect(init.error, "init() must reject (on_init_failure fail)").toBeDefined();
      expect((init.error as Error).name).toBe("QuonfigInitError");
      expect((init.error as { reason?: unknown }).reason).toBe("timeout");
      expect(init.elapsedMs).toBeLessThan(14000);
    } finally {
      await init.close();
    }
  }, 20000);

  it("init error never carries the userinfo of a delivery URL", async () => {
    const init = await initFailureClient(
      "fail",
      ["http://qfguser:qfgsecret@127.0.0.1:1", "http://qfguser:qfgsecret@127.0.0.1:2"],
      [],
      undefined,
      0
    );
    try {
      expect(init.error, "init() must reject (on_init_failure fail)").toBeDefined();
      expect((init.error as Error).name).toBe("QuonfigInitError");
      expect((init.error as { reason?: unknown }).reason).toBe("unavailable");
      expect(init.elapsedMs).toBeLessThan(8000);
      const messages: string[] = [];
      for (
        let e: unknown = init.error;
        e !== undefined && e !== null;
        e = (e as { cause?: unknown }).cause
      ) {
        messages.push(e instanceof Error ? e.message : String(e));
        if (messages.length > 20) break;
      }
      for (const m of messages) {
        expect(m).not.toContain("qfgsecret");
        expect(m).not.toContain("qfguser");
      }
    } finally {
      await init.close();
    }
  }, 20000);

  it("init error never carries an upstream response body", async () => {
    const init = await initFailureClient(
      "fail",
      [],
      [503, 503],
      "upstream exploded: qfg-upstream-body-marker",
      0
    );
    try {
      expect(init.error, "init() must reject (on_init_failure fail)").toBeDefined();
      expect((init.error as Error).name).toBe("QuonfigInitError");
      expect((init.error as { reason?: unknown }).reason).toBe("unavailable");
      expect(init.elapsedMs).toBeLessThan(5000);
      const messages: string[] = [];
      for (
        let e: unknown = init.error;
        e !== undefined && e !== null;
        e = (e as { cause?: unknown }).cause
      ) {
        messages.push(e instanceof Error ? e.message : String(e));
        if (messages.length > 20) break;
      }
      for (const m of messages) {
        expect(m).not.toContain("qfg-upstream-body-marker");
      }
    } finally {
      await init.close();
    }
  }, 20000);

  it("raises an error if a config is provided by a missing environment variable", async () => {
    await withClient({}, (client) => {
      expect(() => client.getString("provided.by.missing.env.var")).toThrow(
        /^Environment variable ".*" not set for config "/
      );
    });
  });

  it("raises an error if a weighted variant is provided by a missing environment variable", async () => {
    await withClient({}, (client) => {
      expect(() =>
        client.getString("weighted.variant.provided.missing", { user: { tracking_id: "92a202f2" } })
      ).toThrow(/^Environment variable ".*" not set for config "/);
    });
  });

  it("get_or_raise on a weighted ENV_VAR variant returns the env var coerced to int", async () => {
    await withClient({}, (client) => {
      expect(
        client.getInt("weighted.variant.provided.int", { user: { tracking_id: "92a202f2" } })
      ).toBe(1234);
    });
  });

  it("raises an error if an env-var-provided config cannot be coerced to configured type", async () => {
    await withClient({}, (client) => {
      expect(() => client.getInt("provided.not.a.number")).toThrow(
        /^(environment variable ".*" cannot be converted to (int|double|duration) for config ".*"|\[quonfig\] Config ".*" has a malformed (int|double|duration) value)$/
      );
    });
  });

  it("coercion error for an int env var names the variable and never its value", async () => {
    await withEnv({ QUONFIG_ITD_SECRET_ENV: "postgres://admin:hunter2@db" }, async () => {
      await withClient({}, (client) => {
        expect(() => client.getInt("provided.secret.not.an.int")).toThrow(
          /^(environment variable ".*" cannot be converted to (int|double|duration) for config ".*"|\[quonfig\] Config ".*" has a malformed (int|double|duration) value)$/
        );
        let raised: unknown;
        try {
          client.getInt("provided.secret.not.an.int");
        } catch (e) {
          raised = e;
        }
        const raisedMessage = String((raised as Error | undefined)?.message);
        expect(raisedMessage).toContain(
          'environment variable "QUONFIG_ITD_SECRET_ENV" cannot be converted to int for config "provided.secret.not.an.int"'
        );
        expect(raisedMessage).not.toContain("hunter2");
        expect(raisedMessage).not.toContain("postgres://");
      });
    });
  });

  it("coercion error for a double env var names the variable and never its value", async () => {
    await withEnv({ QUONFIG_ITD_SECRET_ENV: "postgres://admin:hunter2@db" }, async () => {
      await withClient({}, (client) => {
        expect(() => client.getNumber("provided.secret.not.a.double")).toThrow(
          /^(environment variable ".*" cannot be converted to (int|double|duration) for config ".*"|\[quonfig\] Config ".*" has a malformed (int|double|duration) value)$/
        );
        let raised: unknown;
        try {
          client.getNumber("provided.secret.not.a.double");
        } catch (e) {
          raised = e;
        }
        const raisedMessage = String((raised as Error | undefined)?.message);
        expect(raisedMessage).toContain(
          'environment variable "QUONFIG_ITD_SECRET_ENV" cannot be converted to double for config "provided.secret.not.a.double"'
        );
        expect(raisedMessage).not.toContain("hunter2");
        expect(raisedMessage).not.toContain("postgres://");
      });
    });
  });

  it("get_or_raise decrypts a qf1 secret", async () => {
    await withEnv(
      {
        QUONFIG_KEYSET: qf1TestKeyset("QUONFIG_KEYSET/1"),
        QUONFIG_KEYSETX: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
        QUONFIG_KEYSET_TEST: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
        QUONFIG_KEYSET_TEST_PROD: qf1TestKeyset(
          "QUONFIG_KEYSET_TEST_PROD/new",
          "QUONFIG_KEYSET_TEST_PROD/old"
        ),
      },
      async () => {
        await withClient({}, (client) => {
          expect(client.getString("qf1.secret.short")).toBe("hello");
        });
      }
    );
  });

  it("raises unable_to_decrypt for a qf1 secret on a keyset the environment does not hold", async () => {
    await withEnv(
      {
        QUONFIG_KEYSET: qf1TestKeyset("QUONFIG_KEYSET/1"),
        QUONFIG_KEYSETX: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
        QUONFIG_KEYSET_TEST: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
        QUONFIG_KEYSET_TEST_PROD: qf1TestKeyset(
          "QUONFIG_KEYSET_TEST_PROD/new",
          "QUONFIG_KEYSET_TEST_PROD/old"
        ),
      },
      async () => {
        await withClient({}, (client) => {
          expect(() => client.getString("qf1.secret.keyset.missing")).toThrow(
            /\bqf1 (malformed|unsupported_version|invalid_keyset_name|keyset_missing|keyset_invalid|key_not_held|invalid_ephemeral_key|decrypt_failed)\b/
          );
          let raised: unknown;
          try {
            client.getString("qf1.secret.keyset.missing");
          } catch (e) {
            raised = e;
          }
          const raisedMessage = String((raised as Error | undefined)?.message);
          expect(raisedMessage).not.toContain("qf1-priv-");
        });
      }
    );
  });

  it("raises unable_to_decrypt for a qf1 secret whose fingerprint is not held", async () => {
    await withEnv(
      {
        QUONFIG_KEYSET: qf1TestKeyset("QUONFIG_KEYSET/1"),
        QUONFIG_KEYSETX: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
        QUONFIG_KEYSET_TEST: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
        QUONFIG_KEYSET_TEST_PROD: qf1TestKeyset(
          "QUONFIG_KEYSET_TEST_PROD/new",
          "QUONFIG_KEYSET_TEST_PROD/old"
        ),
      },
      async () => {
        await withClient({}, (client) => {
          expect(() => client.getString("qf1.secret.key.not.held")).toThrow(
            /\bqf1 (malformed|unsupported_version|invalid_keyset_name|keyset_missing|keyset_invalid|key_not_held|invalid_ephemeral_key|decrypt_failed)\b/
          );
          let raised: unknown;
          try {
            client.getString("qf1.secret.key.not.held");
          } catch (e) {
            raised = e;
          }
          const raisedMessage = String((raised as Error | undefined)?.message);
          expect(raisedMessage).not.toContain("qf1-priv-");
        });
      }
    );
  });

  it("raises unable_to_decrypt for a qf1 secret held only under another keyset", async () => {
    await withEnv(
      {
        QUONFIG_KEYSET: qf1TestKeyset("QUONFIG_KEYSET/1"),
        QUONFIG_KEYSETX: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
        QUONFIG_KEYSET_TEST: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
        QUONFIG_KEYSET_TEST_PROD: qf1TestKeyset(
          "QUONFIG_KEYSET_TEST_PROD/new",
          "QUONFIG_KEYSET_TEST_PROD/old"
        ),
      },
      async () => {
        await withClient({}, (client) => {
          expect(() => client.getString("qf1.secret.cross.keyset")).toThrow(
            /\bqf1 (malformed|unsupported_version|invalid_keyset_name|keyset_missing|keyset_invalid|key_not_held|invalid_ephemeral_key|decrypt_failed)\b/
          );
          let raised: unknown;
          try {
            client.getString("qf1.secret.cross.keyset");
          } catch (e) {
            raised = e;
          }
          const raisedMessage = String((raised as Error | undefined)?.message);
          expect(raisedMessage).not.toContain("qf1-priv-");
        });
      }
    );
  });

  it("raises unable_to_decrypt for a qf1 secret with a tampered header", async () => {
    await withEnv(
      {
        QUONFIG_KEYSET: qf1TestKeyset("QUONFIG_KEYSET/1"),
        QUONFIG_KEYSETX: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
        QUONFIG_KEYSET_TEST: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
        QUONFIG_KEYSET_TEST_PROD: qf1TestKeyset(
          "QUONFIG_KEYSET_TEST_PROD/new",
          "QUONFIG_KEYSET_TEST_PROD/old"
        ),
      },
      async () => {
        await withClient({}, (client) => {
          expect(() => client.getString("qf1.secret.tampered.header")).toThrow(
            /\bqf1 (malformed|unsupported_version|invalid_keyset_name|keyset_missing|keyset_invalid|key_not_held|invalid_ephemeral_key|decrypt_failed)\b/
          );
          let raised: unknown;
          try {
            client.getString("qf1.secret.tampered.header");
          } catch (e) {
            raised = e;
          }
          const raisedMessage = String((raised as Error | undefined)?.message);
          expect(raisedMessage).not.toContain("qf1-priv-");
        });
      }
    );
  });

  it("raises unable_to_decrypt for a qf1 secret whose keyset name is invalid even when that env var holds its key", async () => {
    await withEnv(
      {
        QUONFIG_KEYSET: qf1TestKeyset("QUONFIG_KEYSET/1"),
        QUONFIG_KEYSETX: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
        QUONFIG_KEYSET_TEST: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
        QUONFIG_KEYSET_TEST_PROD: qf1TestKeyset(
          "QUONFIG_KEYSET_TEST_PROD/new",
          "QUONFIG_KEYSET_TEST_PROD/old"
        ),
      },
      async () => {
        await withClient({}, (client) => {
          expect(() => client.getString("qf1.secret.keyset.name.invalid")).toThrow(
            /\bqf1 (malformed|unsupported_version|invalid_keyset_name|keyset_missing|keyset_invalid|key_not_held|invalid_ephemeral_key|decrypt_failed)\b/
          );
          let raised: unknown;
          try {
            client.getString("qf1.secret.keyset.name.invalid");
          } catch (e) {
            raised = e;
          }
          const raisedMessage = String((raised as Error | undefined)?.message);
          expect(raisedMessage).not.toContain("qf1-priv-");
        });
      }
    );
  });

  it("raises unable_to_decrypt for a qf1 secret with a trailing colon", async () => {
    await withEnv(
      {
        QUONFIG_KEYSET: qf1TestKeyset("QUONFIG_KEYSET/1"),
        QUONFIG_KEYSETX: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
        QUONFIG_KEYSET_TEST: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
        QUONFIG_KEYSET_TEST_PROD: qf1TestKeyset(
          "QUONFIG_KEYSET_TEST_PROD/new",
          "QUONFIG_KEYSET_TEST_PROD/old"
        ),
      },
      async () => {
        await withClient({}, (client) => {
          expect(() => client.getString("qf1.secret.trailing.colon")).toThrow(
            /\bqf1 (malformed|unsupported_version|invalid_keyset_name|keyset_missing|keyset_invalid|key_not_held|invalid_ephemeral_key|decrypt_failed)\b/
          );
          let raised: unknown;
          try {
            client.getString("qf1.secret.trailing.colon");
          } catch (e) {
            raised = e;
          }
          const raisedMessage = String((raised as Error | undefined)?.message);
          expect(raisedMessage).not.toContain("qf1-priv-");
        });
      }
    );
  });

  it("raises unable_to_decrypt for a qf1 secret whose shared secret is all zero", async () => {
    await withEnv(
      {
        QUONFIG_KEYSET: qf1TestKeyset("QUONFIG_KEYSET/1"),
        QUONFIG_KEYSETX: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
        QUONFIG_KEYSET_TEST: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
        QUONFIG_KEYSET_TEST_PROD: qf1TestKeyset(
          "QUONFIG_KEYSET_TEST_PROD/new",
          "QUONFIG_KEYSET_TEST_PROD/old"
        ),
      },
      async () => {
        await withClient({}, (client) => {
          expect(() => client.getString("qf1.secret.low.order.ephemeral")).toThrow(
            /\bqf1 (malformed|unsupported_version|invalid_keyset_name|keyset_missing|keyset_invalid|key_not_held|invalid_ephemeral_key|decrypt_failed)\b/
          );
          let raised: unknown;
          try {
            client.getString("qf1.secret.low.order.ephemeral");
          } catch (e) {
            raised = e;
          }
          const raisedMessage = String((raised as Error | undefined)?.message);
          expect(raisedMessage).not.toContain("qf1-priv-");
        });
      }
    );
  });

  it("raises an error if an env-var-provided duration 30s cannot be coerced", async () => {
    await withEnv({ QUONFIG_ITD_DURATION_30S: "30s" }, async () => {
      await withClient({}, (client) => {
        expect(() => client.getDuration("provided.duration.malformed.30s")).toThrow(
          /^(environment variable ".*" cannot be converted to (int|double|duration) for config ".*"|\[quonfig\] Config ".*" has a malformed (int|double|duration) value)$/
        );
      });
    });
  });

  it("raises an error if an env-var-provided duration PT0.5H cannot be coerced", async () => {
    await withEnv({ QUONFIG_ITD_DURATION_PT0_5H: "PT0.5H" }, async () => {
      await withClient({}, (client) => {
        expect(() => client.getDuration("provided.duration.malformed.PT0.5H")).toThrow(
          /^(environment variable ".*" cannot be converted to (int|double|duration) for config ".*"|\[quonfig\] Config ".*" has a malformed (int|double|duration) value)$/
        );
      });
    });
  });

  it("raises an error if an env-var-provided duration P1DT cannot be coerced", async () => {
    await withEnv({ QUONFIG_ITD_DURATION_P1DT: "P1DT" }, async () => {
      await withClient({}, (client) => {
        expect(() => client.getDuration("provided.duration.malformed.P1DT")).toThrow(
          /^(environment variable ".*" cannot be converted to (int|double|duration) for config ".*"|\[quonfig\] Config ".*" has a malformed (int|double|duration) value)$/
        );
      });
    });
  });

  it("raises an error if an env-var-provided duration garbage cannot be coerced", async () => {
    await withEnv({ QUONFIG_ITD_DURATION_GARBAGE: "garbage" }, async () => {
      await withClient({}, (client) => {
        expect(() => client.getDuration("provided.duration.malformed.garbage")).toThrow(
          /^(environment variable ".*" cannot be converted to (int|double|duration) for config ".*"|\[quonfig\] Config ".*" has a malformed (int|double|duration) value)$/
        );
      });
    });
  });

  it("raises an error if a stored duration 30s cannot be coerced", async () => {
    await withClient({}, (client) => {
      expect(() => client.getDuration("test.duration.malformed.30s")).toThrow(
        /^(environment variable ".*" cannot be converted to (int|double|duration) for config ".*"|\[quonfig\] Config ".*" has a malformed (int|double|duration) value)$/
      );
    });
  });

  it("raises an error if a stored duration PT0.5H cannot be coerced", async () => {
    await withClient({}, (client) => {
      expect(() => client.getDuration("test.duration.malformed.PT0.5H")).toThrow(
        /^(environment variable ".*" cannot be converted to (int|double|duration) for config ".*"|\[quonfig\] Config ".*" has a malformed (int|double|duration) value)$/
      );
    });
  });

  it("raises an error if a stored duration P1DT cannot be coerced", async () => {
    await withClient({}, (client) => {
      expect(() => client.getDuration("test.duration.malformed.P1DT")).toThrow(
        /^(environment variable ".*" cannot be converted to (int|double|duration) for config ".*"|\[quonfig\] Config ".*" has a malformed (int|double|duration) value)$/
      );
    });
  });

  it("raises an error if a stored duration garbage cannot be coerced", async () => {
    await withClient({}, (client) => {
      expect(() => client.getDuration("test.duration.malformed.garbage")).toThrow(
        /^(environment variable ".*" cannot be converted to (int|double|duration) for config ".*"|\[quonfig\] Config ".*" has a malformed (int|double|duration) value)$/
      );
    });
  });

  it("raises an error if a stored duration empty cannot be coerced", async () => {
    await withClient({}, (client) => {
      expect(() => client.getDuration("test.duration.malformed.empty")).toThrow(
        /^(environment variable ".*" cannot be converted to (int|double|duration) for config ".*"|\[quonfig\] Config ".*" has a malformed (int|double|duration) value)$/
      );
    });
  });

  it("STRING get_or_raise on stored int raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getString("getter.contract.int")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("STRING get_or_raise on stored double raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getString("getter.contract.double")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("STRING get_or_raise on stored bool raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getString("getter.contract.bool")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("STRING get_or_raise on stored string_list raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getString("getter.contract.string_list")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("STRING get_or_raise on stored json raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getString("getter.contract.json")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("STRING get_or_raise on stored duration raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getString("getter.contract.duration")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("INT get_or_raise on stored string raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getInt("getter.contract.string")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("INT get_or_raise on stored double 3.9 raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getInt("getter.contract.double")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("INT get_or_raise on stored bool raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getInt("getter.contract.bool")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("INT get_or_raise on stored string_list raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getInt("getter.contract.string_list")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("INT get_or_raise on stored json raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getInt("getter.contract.json")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("INT get_or_raise on stored duration raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getInt("getter.contract.duration")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("DOUBLE get_or_raise on stored string raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getNumber("getter.contract.string")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("DOUBLE get_or_raise on stored bool raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getNumber("getter.contract.bool")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("DOUBLE get_or_raise on stored string_list raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getNumber("getter.contract.string_list")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("DOUBLE get_or_raise on stored json raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getNumber("getter.contract.json")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("DOUBLE get_or_raise on stored duration raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getNumber("getter.contract.duration")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("BOOLEAN get_or_raise on stored string raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getBool("getter.contract.string")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("BOOLEAN get_or_raise on stored int raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getBool("getter.contract.int")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("BOOLEAN get_or_raise on stored double raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getBool("getter.contract.double")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("BOOLEAN get_or_raise on stored string_list raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getBool("getter.contract.string_list")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("BOOLEAN get_or_raise on stored json raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getBool("getter.contract.json")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("BOOLEAN get_or_raise on stored duration raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getBool("getter.contract.duration")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("STRING_LIST get_or_raise on stored string raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getStringList("getter.contract.string")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("STRING_LIST get_or_raise on stored int raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getStringList("getter.contract.int")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("STRING_LIST get_or_raise on stored double raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getStringList("getter.contract.double")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("STRING_LIST get_or_raise on stored bool raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getStringList("getter.contract.bool")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("STRING_LIST get_or_raise on stored json raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getStringList("getter.contract.json")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("STRING_LIST get_or_raise on stored duration raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getStringList("getter.contract.duration")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("JSON get_or_raise on stored string raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getJSON("getter.contract.string")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("JSON get_or_raise on stored int raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getJSON("getter.contract.int")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("JSON get_or_raise on stored double raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getJSON("getter.contract.double")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("JSON get_or_raise on stored bool raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getJSON("getter.contract.bool")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("JSON get_or_raise on stored string_list raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getJSON("getter.contract.string_list")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("JSON get_or_raise on stored duration raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getJSON("getter.contract.duration")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("DURATION get_or_raise on stored string raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getDuration("getter.contract.string")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("DURATION get_or_raise on stored int raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getDuration("getter.contract.int")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("DURATION get_or_raise on stored double raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getDuration("getter.contract.double")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("DURATION get_or_raise on stored bool raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getDuration("getter.contract.bool")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("DURATION get_or_raise on stored string_list raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getDuration("getter.contract.string_list")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("DURATION get_or_raise on stored json raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getDuration("getter.contract.json")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it('BOOLEAN get_or_raise on stored string "false" raises type_mismatch', async () => {
    await withClient({}, (client) => {
      expect(() => client.getBool("getter.contract.string.false")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it('BOOLEAN get_or_raise on stored string "true" raises type_mismatch', async () => {
    await withClient({}, (client) => {
      expect(() => client.getBool("getter.contract.string.true")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it('INT get_or_raise on stored string "3" raises type_mismatch', async () => {
    await withClient({}, (client) => {
      expect(() => client.getInt("getter.contract.string.number")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it('DOUBLE get_or_raise on stored string "3" raises type_mismatch', async () => {
    await withClient({}, (client) => {
      expect(() => client.getNumber("getter.contract.string.number")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it('DURATION get_or_raise on stored string "PT1S" raises type_mismatch', async () => {
    await withClient({}, (client) => {
      expect(() => client.getDuration("getter.contract.string.duration")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("DOUBLE get_or_raise on stored int 30 returns 30.0", async () => {
    await withClient({}, (client) => {
      expect(client.getNumber("getter.contract.int")).toBe(30);
    });
  });

  it("INT get_or_raise on stored whole double 3.0 returns 3", async () => {
    await withClient({}, (client) => {
      expect(client.getInt("getter.contract.double.whole")).toBe(3);
    });
  });

  it("INT get_or_raise on stored double 1e300 raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getInt("getter.contract.double.huge")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it("INT get_or_raise on stored double 2^53 (outside the safe int range) raises type_mismatch", async () => {
    await withClient({}, (client) => {
      expect(() => client.getInt("getter.contract.double.unsafe")).toThrow(
        /^Config ".*" has type .*, expected .*$/
      );
    });
  });

  it('INT get_or_raise on stored malformed int "twelve" raises unable_to_coerce_env_var', async () => {
    await withClient({}, (client) => {
      expect(() => client.getInt("getter.contract.int.malformed")).toThrow(
        /^(environment variable ".*" cannot be converted to (int|double|duration) for config ".*"|\[quonfig\] Config ".*" has a malformed (int|double|duration) value)$/
      );
    });
  });

  it('DOUBLE get_or_raise on stored malformed double "abc" raises unable_to_coerce_env_var', async () => {
    await withClient({}, (client) => {
      expect(() => client.getNumber("getter.contract.double.malformed")).toThrow(
        /^(environment variable ".*" cannot be converted to (int|double|duration) for config ".*"|\[quonfig\] Config ".*" has a malformed (int|double|duration) value)$/
      );
    });
  });

  it('INT get_or_raise on env-var-provided malformed int "twelve" raises unable_to_coerce_env_var', async () => {
    await withEnv({ QUONFIG_ITD_GETTER_INT: "twelve" }, async () => {
      await withClient({}, (client) => {
        expect(() => client.getInt("getter.contract.provided.int.malformed")).toThrow(
          /^(environment variable ".*" cannot be converted to (int|double|duration) for config ".*"|\[quonfig\] Config ".*" has a malformed (int|double|duration) value)$/
        );
      });
    });
  });

  it('DOUBLE get_or_raise on env-var-provided malformed double "abc" raises unable_to_coerce_env_var', async () => {
    await withEnv({ QUONFIG_ITD_GETTER_DOUBLE: "abc" }, async () => {
      await withClient({}, (client) => {
        expect(() => client.getNumber("getter.contract.provided.double.malformed")).toThrow(
          /^(environment variable ".*" cannot be converted to (int|double|duration) for config ".*"|\[quonfig\] Config ".*" has a malformed (int|double|duration) value)$/
        );
      });
    });
  });

  it("BOOLEAN get_or_raise on a missing bool env var raises missing_env_var", async () => {
    await withClient({}, (client) => {
      expect(() => client.getBool("getter.contract.provided.bool.missing")).toThrow(
        /^Environment variable ".*" not set for config "/
      );
    });
  });
});
