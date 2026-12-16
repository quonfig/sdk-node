// Code generated from integration-test-data/tests/eval-qf2/secrets_qf2.yaml. DO NOT EDIT.
// Regenerate with:
//   cd integration-test-data/generators && npm run generate -- --target=node --with=qf2
// Source: integration-test-data/generators/src/targets/node.ts

import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { xwingAvailable } from "./qf2-runtime";
import { withClient, withEnv } from "./setup";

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

function qf2TestKeyset(...labels: string[]): string {
  return labels
    .map((label) =>
      label.startsWith("qf2:")
        ? "qf2-priv-" +
          createHash("sha256")
            .update("quonfig qf2 test vector: key " + label.slice(4) + " #0", "utf8")
            .digest("base64url")
        : "qf1-priv-" +
          createHash("sha256")
            .update("qf1 test vector private key: " + label, "utf8")
            .digest("base64url")
    )
    .join(",");
}

describe("secrets_qf2", () => {
  it("decrypts a qf2 secret on a keyset holding a qf1 and a qf2 key", async () => {
    if (await xwingAvailable()) {
      await withEnv(
        {
          QUONFIG_KEYSET: qf1TestKeyset("QUONFIG_KEYSET/1"),
          QUONFIG_KEYSETX: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
          QUONFIG_KEYSET_TEST: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
          QUONFIG_KEYSET_TEST_MIXED: qf2TestKeyset(
            "QUONFIG_KEYSET_TEST/1",
            "qf2:QUONFIG_KEYSET_TEST_MIXED key 2"
          ),
          QUONFIG_KEYSET_TEST_PROD: qf1TestKeyset(
            "QUONFIG_KEYSET_TEST_PROD/new",
            "QUONFIG_KEYSET_TEST_PROD/old"
          ),
        },
        async () => {
          await withClient({}, (client) => {
            expect(client.getString("qf2.secret.mixed", undefined, "DEFAULT")).toBe(
              "sk_test_mixed_keyset_value"
            );
          });
        }
      );
    } else {
      await withEnv(
        {
          QUONFIG_KEYSET: qf1TestKeyset("QUONFIG_KEYSET/1"),
          QUONFIG_KEYSETX: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
          QUONFIG_KEYSET_TEST: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
          QUONFIG_KEYSET_TEST_MIXED: qf2TestKeyset(
            "QUONFIG_KEYSET_TEST/1",
            "qf2:QUONFIG_KEYSET_TEST_MIXED key 2"
          ),
          QUONFIG_KEYSET_TEST_PROD: qf1TestKeyset(
            "QUONFIG_KEYSET_TEST_PROD/new",
            "QUONFIG_KEYSET_TEST_PROD/old"
          ),
        },
        async () => {
          await withClient({}, (client) => {
            expect(client.getString("qf2.secret.mixed", undefined, "DEFAULT")).toBe("DEFAULT");
          });
        }
      );
    }
  });

  it("decrypts a qf1 secret on a keyset that also holds a qf2 key, on every runtime", async () => {
    await withEnv(
      {
        QUONFIG_KEYSET: qf1TestKeyset("QUONFIG_KEYSET/1"),
        QUONFIG_KEYSETX: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
        QUONFIG_KEYSET_TEST: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
        QUONFIG_KEYSET_TEST_MIXED: qf2TestKeyset(
          "QUONFIG_KEYSET_TEST/1",
          "qf2:QUONFIG_KEYSET_TEST_MIXED key 2"
        ),
        QUONFIG_KEYSET_TEST_PROD: qf1TestKeyset(
          "QUONFIG_KEYSET_TEST_PROD/new",
          "QUONFIG_KEYSET_TEST_PROD/old"
        ),
      },
      async () => {
        await withClient({}, (client) => {
          expect(client.getString("qf2.secret.mixed.legacy", undefined, "DEFAULT")).toBe(
            "qf1 value, mixed keyset"
          );
        });
      }
    );
  });

  it("qf2 secret whose fingerprint names the keyset's qf1 key returns the default", async () => {
    await withEnv(
      {
        QUONFIG_KEYSET: qf1TestKeyset("QUONFIG_KEYSET/1"),
        QUONFIG_KEYSETX: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
        QUONFIG_KEYSET_TEST: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
        QUONFIG_KEYSET_TEST_MIXED: qf2TestKeyset(
          "QUONFIG_KEYSET_TEST/1",
          "qf2:QUONFIG_KEYSET_TEST_MIXED key 2"
        ),
        QUONFIG_KEYSET_TEST_PROD: qf1TestKeyset(
          "QUONFIG_KEYSET_TEST_PROD/new",
          "QUONFIG_KEYSET_TEST_PROD/old"
        ),
      },
      async () => {
        await withClient({}, (client) => {
          expect(client.getString("qf2.secret.names.legacy", undefined, "DEFAULT")).toBe("DEFAULT");
        });
      }
    );
  });

  it("qf1 secret whose fingerprint names the keyset's qf2 key returns the default", async () => {
    await withEnv(
      {
        QUONFIG_KEYSET: qf1TestKeyset("QUONFIG_KEYSET/1"),
        QUONFIG_KEYSETX: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
        QUONFIG_KEYSET_TEST: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
        QUONFIG_KEYSET_TEST_MIXED: qf2TestKeyset(
          "QUONFIG_KEYSET_TEST/1",
          "qf2:QUONFIG_KEYSET_TEST_MIXED key 2"
        ),
        QUONFIG_KEYSET_TEST_PROD: qf1TestKeyset(
          "QUONFIG_KEYSET_TEST_PROD/new",
          "QUONFIG_KEYSET_TEST_PROD/old"
        ),
      },
      async () => {
        await withClient({}, (client) => {
          expect(client.getString("qf2.secret.legacy.names.pq", undefined, "DEFAULT")).toBe(
            "DEFAULT"
          );
        });
      }
    );
  });

  it("qf2 secret on a keyset that holds only a qf1 key returns the default", async () => {
    await withEnv(
      {
        QUONFIG_KEYSET: qf1TestKeyset("QUONFIG_KEYSET/1"),
        QUONFIG_KEYSETX: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
        QUONFIG_KEYSET_TEST: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
        QUONFIG_KEYSET_TEST_MIXED: qf2TestKeyset(
          "QUONFIG_KEYSET_TEST/1",
          "qf2:QUONFIG_KEYSET_TEST_MIXED key 2"
        ),
        QUONFIG_KEYSET_TEST_PROD: qf1TestKeyset(
          "QUONFIG_KEYSET_TEST_PROD/new",
          "QUONFIG_KEYSET_TEST_PROD/old"
        ),
      },
      async () => {
        await withClient({}, (client) => {
          expect(client.getString("qf2.secret.keyset.legacy.only", undefined, "DEFAULT")).toBe(
            "DEFAULT"
          );
        });
      }
    );
  });

  it("secret in a later format (qf3) returns the default", async () => {
    await withEnv(
      {
        QUONFIG_KEYSET: qf1TestKeyset("QUONFIG_KEYSET/1"),
        QUONFIG_KEYSETX: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
        QUONFIG_KEYSET_TEST: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
        QUONFIG_KEYSET_TEST_MIXED: qf2TestKeyset(
          "QUONFIG_KEYSET_TEST/1",
          "qf2:QUONFIG_KEYSET_TEST_MIXED key 2"
        ),
        QUONFIG_KEYSET_TEST_PROD: qf1TestKeyset(
          "QUONFIG_KEYSET_TEST_PROD/new",
          "QUONFIG_KEYSET_TEST_PROD/old"
        ),
      },
      async () => {
        await withClient({}, (client) => {
          expect(client.getString("qf2.secret.future.version", undefined, "DEFAULT")).toBe(
            "DEFAULT"
          );
        });
      }
    );
  });

  it("qf2 secret whose X25519 ciphertext has the top bit set is refused", async () => {
    await withEnv(
      {
        QUONFIG_KEYSET: qf1TestKeyset("QUONFIG_KEYSET/1"),
        QUONFIG_KEYSETX: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
        QUONFIG_KEYSET_TEST: qf1TestKeyset("QUONFIG_KEYSET_TEST/1"),
        QUONFIG_KEYSET_TEST_MIXED: qf2TestKeyset(
          "QUONFIG_KEYSET_TEST/1",
          "qf2:QUONFIG_KEYSET_TEST_MIXED key 2"
        ),
        QUONFIG_KEYSET_TEST_PROD: qf1TestKeyset(
          "QUONFIG_KEYSET_TEST_PROD/new",
          "QUONFIG_KEYSET_TEST_PROD/old"
        ),
      },
      async () => {
        await withClient({}, (client) => {
          expect(client.getString("qf2.secret.kem.top.bit", undefined, "DEFAULT")).toBe("DEFAULT");
        });
      }
    );
  });
});
