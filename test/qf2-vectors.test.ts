// qf2 known-answer vectors (bead qfg-71so0.4, spec project/plans/secrets-qf2-spec.md
// section 14, a delta on the qf1 spec). Every READER case in
// integration-test-data/tests/secrets/qf2-vectors.json runs here: the X-Wing
// draft's own vectors, every positive intermediate, decryptOnly, every
// negative with its exact class, and the private-entry and env-value key
// entry cases. The file mixes qf1 and qf2 strings, so values go through the
// prefix dispatcher (decryptSecret), as a customer's read does.
//
// Not run here, because sdk-node has no such code: writerCases[] (the SDK
// never encrypts) and publicKeyEntry key-entry cases (a reader derives public
// keys from private ones and never parses a public entry). The same split as
// the qf1 vectors test.
//
// unsupported_runtime cannot be a vector (spec 14): it is tested here by
// forcing the capability probe to say no, on every runtime, and for real on
// a Node without ML-KEM (CI's Node 20 and 22 rows).

import * as nodeCrypto from "crypto";
import { existsSync, readFileSync } from "fs";
import { resolve } from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  KeysetCache,
  Qf1Error,
  decryptQf1,
  fingerprint,
  parseKeysetEnv,
  parseKeysetEnvDetailed,
  publicKeyFromPrivate,
} from "../src/qf1";
import {
  aadForQf2,
  decryptQf2,
  decryptSecret,
  deriveQf2KeyAndNonce,
  parseQf2,
  parseQf2PrivateKeyEntry,
} from "../src/qf2";
import {
  setXwingProbeForTesting,
  xwingAvailable,
  xwingDecapsulate,
  xwingKeyFromSeed,
} from "../src/xwing";

const ITD = resolve(__dirname, "../../integration-test-data/tests/secrets");
const QF2_PATH = resolve(ITD, "qf2-vectors.json");
const QF1_PATH = resolve(ITD, "qf1-vectors.json");
if (!existsSync(QF2_PATH)) {
  throw new Error(
    `[qf2 vectors] ${QF2_PATH} not found. Clone integration-test-data (v2026.12.16.1 or later) as a sibling to sdk-node.`
  );
}

interface Env {
  [name: string]: string;
}
const V = JSON.parse(readFileSync(QF2_PATH, "utf-8"));
const Q1 = JSON.parse(readFileSync(QF1_PATH, "utf-8"));

const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");
const unhex = (h: string): Buffer => Buffer.from(h, "hex");
const sha256 = (b: Uint8Array): string => nodeCrypto.createHash("sha256").update(b).digest("hex");

/** Whether this Node offers crypto.decapsulate at all (for the probe's own test). */
const HAS_DECAPSULATE =
  typeof (nodeCrypto as unknown as { decapsulate?: unknown }).decapsulate === "function";
const XWING = xwingAvailable();

function lookupOver(env: Env): { lookup: (name: string) => string | undefined; asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    lookup: (name: string) => {
      asked.push(name);
      return Object.prototype.hasOwnProperty.call(env, name) ? env[name] : undefined;
    },
  };
}

function classOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof Qf1Error) return err.code;
    throw err;
  }
  return "<no error>";
}

function errorOf(fn: () => unknown): Qf1Error {
  try {
    fn();
  } catch (err) {
    if (err instanceof Qf1Error) return err;
    throw err;
  }
  throw new Error("expected a failure");
}

const PARSE_CLASSES = ["malformed", "unsupported_version", "invalid_keyset_name"];

describe("qf2 vectors file", () => {
  it("is the qf2 format with the spec's constants", () => {
    expect(V.format).toBe("qf2");
    expect(V.constants.hkdfInfoAscii).toBe("quonfig.com/qf2/X-Wing");
    expect(V.constants.xwingDraft).toBe("draft-connolly-cfrg-xwing-kem-11");
    expect(V.constants.minPayloadLength).toBe(1136);
  });

  it("has the case counts this suite was written against (spec 14)", () => {
    expect(V.xwingChecks).toHaveLength(3);
    expect(V.positive).toHaveLength(7);
    expect(V.decryptOnly).toHaveLength(4);
    expect(V.negative).toHaveLength(25);
    expect(V.keyEntryCases).toHaveLength(22);
  });
});

describe("capability probe (spec 9.4)", () => {
  it("says yes exactly when this Node can decapsulate ML-KEM", () => {
    // The SDK probes the primitives; it never compares version numbers.
    expect(xwingAvailable()).toBe(HAS_DECAPSULATE);
  });
});

describe.runIf(XWING)("with X-Wing", () => {
  describe("xwingChecks[] (draft-connolly-cfrg-xwing-kem-11 Appendix C)", () => {
    V.xwingChecks.forEach((v: any, i: number) => {
      it(`draft vector ${i}: public key and shared secret`, () => {
        const key = xwingKeyFromSeed(unhex(v.seedHex));
        expect(hex(key.publicKey)).toBe(v.publicKeyHex);
        expect(hex(xwingDecapsulate(key, unhex(v.ciphertextHex)).ss)).toBe(v.sharedSecretHex);
      });
    });
  });

  describe("keysets[]", () => {
    for (const ks of V.keysets) {
      it(`${ks.name}: every entry parses to its bytes, expansion, public key and fingerprint`, () => {
        for (const k of ks.keys) {
          if (k.version === "qf2") {
            const seed = parseQf2PrivateKeyEntry(k.privateKeyEntry);
            expect(hex(seed)).toBe(k.privateKeyHex);
            const key = xwingKeyFromSeed(seed);
            expect(hex(key.expanded)).toBe(k.expandedSeedHex);
            expect(hex(key.publicKey)).toBe(k.publicKeyHex);
            expect(fingerprint(key.publicKey)).toBe(k.fingerprint);
          } else {
            expect(k.version).toBe("qf1");
            const pub = publicKeyFromPrivate(unhex(k.privateKeyHex));
            expect(hex(pub)).toBe(k.publicKeyHex);
            expect(fingerprint(pub)).toBe(k.fingerprint);
          }
        }
      });

      it(`${ks.name}: its envValue yields exactly its fingerprints, each in its format`, () => {
        const held = parseKeysetEnv(ks.name, ks.envValue);
        expect([...held.keys()].sort()).toEqual(ks.keys.map((k: any) => k.fingerprint).sort());
        for (const k of ks.keys) expect(held.get(k.fingerprint)!.format).toBe(k.version);
      });
    }
  });

  describe("positive[]", () => {
    for (const p of V.positive) {
      it(`${p.name}: every intermediate matches`, () => {
        const parsed = parseQf2(p.ciphertext);
        expect(parsed.keyset).toBe(p.keyset);
        expect(parsed.fingerprint).toBe(p.fingerprint);
        expect(hex(parsed.kemCiphertext)).toBe(p.kemCiphertextHex);
        expect(hex(parsed.ciphertextAndTag)).toBe(p.ciphertextAndTagHex);
        expect(hex(parsed.aad)).toBe(p.aadHex);
        expect(aadForQf2(p.keyset, p.fingerprint).toString("latin1")).toBe(p.aadAscii);
        const payload = Buffer.from(p.ciphertext.split(":")[3], "base64url");
        expect(sha256(payload)).toBe(p.payloadSha256Hex);

        const key = xwingKeyFromSeed(parseQf2PrivateKeyEntry(p.recipientPrivateKeyEntry));
        expect(hex(key.publicKey)).toBe(p.recipientPublicKeyHex);
        expect(fingerprint(key.publicKey)).toBe(p.fingerprint);

        const kem = xwingDecapsulate(key, parsed.kemCiphertext);
        expect(hex(kem.ssM)).toBe(p.mlkemSharedSecretHex);
        expect(hex(kem.ssX)).toBe(p.x25519SharedSecretHex);
        expect(hex(kem.ss)).toBe(p.sharedSecretHex);
        // The X25519 half of the encapsulation randomness is public: ct_X from the eseed.
        expect(hex(publicKeyFromPrivate(unhex(p.eseedHex).subarray(32)))).toBe(
          p.kemCiphertextHex.slice(2176)
        );

        const d = deriveQf2KeyAndNonce(kem.ss, parsed.kemCiphertext, key.publicKey);
        expect(sha256(d.salt)).toBe(p.hkdfSaltSha256Hex);
        expect(d.salt).toHaveLength(2336);
        expect(hex(d.prk)).toBe(p.prkHex);
        expect(hex(d.okm)).toBe(p.okmHex);
        expect(hex(d.key)).toBe(p.aesKeyHex);
        expect(hex(d.nonce)).toBe(p.nonceHex);
        expect(p.hkdfInfoHex).toBe(V.constants.hkdfInfoHex);
      });

      it(`${p.name}: decrypts with positiveEnv, reading only its own keyset`, () => {
        const { lookup, asked } = lookupOver(V.positiveEnv);
        const plaintext = decryptSecret(p.ciphertext, lookup);
        expect(plaintext).toBe(p.plaintext);
        expect(Buffer.from(plaintext, "utf8").toString("hex")).toBe(p.plaintextHex);
        expect(asked).toEqual([p.keyset]);
      });
    }
  });

  describe("decryptOnly[]", () => {
    for (const d of V.decryptOnly) {
      it(`${d.name}: decrypts`, () => {
        const { lookup } = lookupOver(d.env);
        expect(decryptSecret(d.ciphertext, lookup)).toBe(d.plaintext);
      });
    }
  });

  describe("negative[]", () => {
    for (const n of V.negative) {
      const tag = n.mustReject ? " (mustReject)" : "";
      it(`${n.name}: ${n.expectedError}${tag}`, () => {
        const { lookup, asked } = lookupOver(n.env);
        expect(classOf(() => decryptSecret(n.ciphertext, lookup))).toBe(n.expectedError);
        expect(asked.length).toBeLessThanOrEqual(1);
        if (PARSE_CLASSES.includes(n.expectedError)) expect(asked).toEqual([]);
      });
    }

    it("covers every reader error class but unsupported_runtime and invalid_keyset_name", () => {
      // Keyset names are shared machinery, covered by the qf1 vectors (spec 14).
      const classes = new Set(V.negative.map((n: any) => n.expectedError));
      expect([...classes].sort()).toEqual(
        [
          "decrypt_failed",
          "invalid_ephemeral_key",
          "key_not_held",
          "keyset_invalid",
          "keyset_missing",
          "malformed",
          "unsupported_version",
        ].sort()
      );
    });
  });

  describe("keyEntryCases[] (reader kinds)", () => {
    const readerCases = V.keyEntryCases.filter((c: any) => c.kind !== "publicKeyEntry");

    it("has the reader cases this suite was written against", () => {
      expect(readerCases.filter((c: any) => c.kind === "privateKeyEntry")).toHaveLength(4);
      expect(readerCases.filter((c: any) => c.kind === "envValue")).toHaveLength(10);
    });

    for (const c of readerCases) {
      it(`${c.kind} ${c.name}`, () => {
        if (c.kind === "privateKeyEntry") {
          if (c.expectedError) {
            expect(classOf(() => parseQf2PrivateKeyEntry(c.input))).toBe(c.expectedError);
          } else {
            expect(hex(parseQf2PrivateKeyEntry(c.input))).toBe(c.expectedHex);
          }
          return;
        }
        const raw = c.input === null ? undefined : c.input;
        if (c.expectedError) {
          expect(classOf(() => parseKeysetEnv(c.keyset, raw))).toBe(c.expectedError);
        } else {
          const { held, skipped } = parseKeysetEnvDetailed(c.keyset, raw);
          expect([...held.keys()].sort()).toEqual([...c.expectedFingerprints].sort());
          expect(skipped.map((s) => ({ position: s.entry, version: s.version }))).toEqual(
            c.expectedSkipped ?? []
          );
        }
      });
    }
  });

  describe("error text (spec 9.2)", () => {
    const named = (name: string) =>
      [...V.negative, ...V.decryptOnly].find((c: any) => c.name === name);

    it("qf2 errors say qf2 and never echo a key, the payload or a secret", () => {
      const n = named("fingerprint-names-a-qf1-key");
      const err = errorOf(() => decryptSecret(n.ciphertext, lookupOver(n.env).lookup));
      expect(err.message).toMatch(/^qf2 key_not_held: /);
      expect(err.keyset).toBe(n.ciphertext.split(":")[1]);
      expect(err.fingerprint).toBe(n.ciphertext.split(":")[2]);
      // Held fingerprints are listed in both formats, each marked.
      expect(err.message).toMatch(/\(qf1\)/);
      expect(err.message).toMatch(/\(qf2\)/);
      for (const v of Object.values(n.env) as string[]) {
        for (const piece of v.split(",")) expect(err.message).not.toContain(piece.slice(9, 30));
      }
      expect(err.message).not.toContain(n.ciphertext.split(":")[3].slice(0, 20));
    });

    it("a qf1 value whose fingerprint names a qf2 key is a qf1 key_not_held", () => {
      const n = named("qf1-value-fingerprint-names-a-qf2-key");
      const err = errorOf(() => decryptSecret(n.ciphertext, lookupOver(n.env).lookup));
      expect(err.message).toMatch(/^qf1 key_not_held: /);
    });

    it("no negative's error carries a key entry, seed, payload, plaintext or shared secret", () => {
      const forbidden = new Set<string>();
      for (const k of V.keysets.flatMap((ks: any) => ks.keys)) {
        forbidden.add(k.privateKeyHex);
        forbidden.add(k.privateKeyEntry.slice(9, 25));
        if (k.expandedSeedHex) forbidden.add(k.expandedSeedHex.slice(0, 32));
      }
      for (const p of V.positive) {
        forbidden.add(p.plaintext.length >= 8 ? p.plaintext : "never");
        forbidden.add(p.sharedSecretHex);
        forbidden.add(p.mlkemSharedSecretHex);
        forbidden.add(p.aesKeyHex);
      }
      forbidden.delete("never");
      for (const n of V.negative) {
        const err = errorOf(() => decryptSecret(n.ciphertext, lookupOver(n.env).lookup));
        const own: Record<string, unknown> = {};
        for (const k of Object.keys(err)) own[k] = (err as any)[k];
        const text = [err.message, String(err.stack), JSON.stringify(own)].join("\n");
        const payload = n.ciphertext.split(":")[3] ?? "";
        if (payload.length >= 16) expect(text).not.toContain(payload.slice(0, 16));
        for (const v of Object.values(n.env ?? {}) as string[]) {
          for (const piece of v.split(",")) {
            const body = piece.trim().replace(/^qf\d+-(priv|pub)-/, "");
            if (body.length >= 16) expect(text).not.toContain(body.slice(0, 16));
          }
        }
        for (const f of forbidden) expect(text).not.toContain(f);
      }
    });

    it("a config key is appended", () => {
      const n = named("tampered-tag");
      const err = errorOf(() =>
        decryptSecret(n.ciphertext, lookupOver(n.env).lookup, { configKey: "db.password" })
      );
      expect(err.message).toMatch(/^qf2 decrypt_failed: .*\(config "db\.password"\)$/);
    });
  });
});

// ---- Without X-Wing: forced here on every runtime, and real on old Node ----

function withoutXwingSuite(): void {
  const qf2Values = [...V.positive, ...V.decryptOnly, ...V.negative].filter(
    (c: any) => c.ciphertext.startsWith("qf2:") && !PARSE_CLASSES.includes(c.expectedError)
  );

  it("every parseable qf2 value fails unsupported_runtime, reading no env var", () => {
    expect(qf2Values.length).toBeGreaterThan(20);
    for (const c of qf2Values) {
      const { lookup, asked } = lookupOver(c.env ?? V.positiveEnv);
      expect(classOf(() => decryptSecret(c.ciphertext, lookup))).toBe("unsupported_runtime");
      expect(asked).toEqual([]);
    }
  });

  it("parse failures keep their own class (parsing comes first, spec 8)", () => {
    for (const n of V.negative.filter((n: any) => PARSE_CLASSES.includes(n.expectedError))) {
      expect(classOf(() => decryptSecret(n.ciphertext, lookupOver(n.env).lookup))).toBe(
        n.expectedError
      );
    }
  });

  it("names what is missing, the version that has it, the keyset and fingerprint", () => {
    const p = V.positive[0];
    const err = errorOf(() => decryptQf2(p.ciphertext, lookupOver(V.positiveEnv).lookup));
    expect(err.message).toMatch(/^qf2 unsupported_runtime: /);
    expect(err.message).toContain("ML-KEM-768");
    expect(err.message).toContain("Node 24.7 or later");
    expect(err.message).toContain(`running ${process.versions.node}`);
    expect(err.keyset).toBe(p.keyset);
    expect(err.fingerprint).toBe(p.fingerprint);
  });

  it("qf1-value-in-mixed-keyset still decrypts: the qf2 entry is held, not usable", () => {
    const d = V.decryptOnly.find((c: any) => c.name === "qf1-value-in-mixed-keyset");
    expect(decryptSecret(d.ciphertext, lookupOver(d.env).lookup)).toBe(d.plaintext);
    // Also through a fresh keyset cache, as the resolver reads it.
    expect(
      decryptSecret(d.ciphertext, lookupOver(d.env).lookup, { cache: new KeysetCache() })
    ).toBe(d.plaintext);
  });

  it("a held-not-usable entry is left out of the collision check and is not warned about", () => {
    const c = V.keyEntryCases.find((c: any) => c.name === "env-cross-format-collision");
    const parsed = parseKeysetEnvDetailed(c.keyset, c.input);
    expect([...parsed.held.values()].every((k) => k.format === "qf1")).toBe(true);
    expect(parsed.skipped).toEqual([]);
    expect(parsed.unusable).toHaveLength(1);
  });

  it("the form of a qf2-priv- entry is still checked: a bad one fails the keyset", () => {
    for (const name of ["env-qf2-short-body", "env-qf2-non-canonical-body"]) {
      const c = V.keyEntryCases.find((c: any) => c.name === name);
      expect(classOf(() => parseKeysetEnv(c.keyset, c.input))).toBe("keyset_invalid");
    }
    // A qf1 value on a keyset whose qf2 entry is malformed fails keyset_invalid
    // (spec 12 hazard c).
    const d = V.decryptOnly.find((c: any) => c.name === "qf1-value-in-mixed-keyset");
    const ks = d.ciphertext.split(":")[1];
    const env = { [ks]: `${d.env[ks]},qf2-priv-${"A".repeat(42)}` };
    expect(classOf(() => decryptSecret(d.ciphertext, lookupOver(env).lookup))).toBe(
      "keyset_invalid"
    );
  });

  it("the qf1 vectors still pass on the qf1 path", () => {
    for (const p of Q1.positive) {
      expect(decryptQf1(p.ciphertext, lookupOver(Q1.positiveEnv).lookup)).toBe(p.plaintext);
    }
  });
}

describe("without X-Wing (probe forced off)", () => {
  beforeAll(() => setXwingProbeForTesting(false));
  afterAll(() => setXwingProbeForTesting(undefined));
  withoutXwingSuite();
});

describe.runIf(!XWING)("without X-Wing (this runtime)", () => {
  withoutXwingSuite();
});

// ---- The qf1 vectors through the dispatcher ------------------------------

describe("qf1 vectors through the prefix dispatcher", () => {
  it("every positive and decryptOnly qf1 value decrypts", () => {
    for (const p of Q1.positive) {
      expect(decryptSecret(p.ciphertext, lookupOver(Q1.positiveEnv).lookup)).toBe(p.plaintext);
    }
    for (const d of Q1.decryptOnly) {
      expect(decryptSecret(d.ciphertext, lookupOver(d.env).lookup)).toBe(d.plaintext);
    }
  });

  it("every negative but version-qf2 fails with its qf1 class", () => {
    for (const n of Q1.negative.filter((n: any) => n.name !== "version-qf2")) {
      expect([
        n.name,
        classOf(() => decryptSecret(n.ciphertext, lookupOver(n.env).lookup)),
      ]).toEqual([n.name, n.expectedError]);
    }
  });

  it("version-qf2 (qf1 vector) is unsupported_version on the qf1 path but malformed here", () => {
    // OPEN, qf2 spec 16 item 7: `qf2` + a qf1-sized body goes to the qf2 path,
    // whose 1136-byte minimum makes it malformed, as the Go reference does.
    const n = Q1.negative.find((n: any) => n.name === "version-qf2");
    expect(n.expectedError).toBe("unsupported_version");
    expect(classOf(() => decryptQf1(n.ciphertext, lookupOver(n.env).lookup))).toBe(
      "unsupported_version"
    );
    expect(classOf(() => decryptSecret(n.ciphertext, lookupOver(n.env).lookup))).toBe("malformed");
  });

  it("qf3: and qf10: are unsupported_version", () => {
    const body = Q1.positive[0].ciphertext.slice(4);
    for (const prefix of ["qf3:", "qf10:"]) {
      expect(classOf(() => decryptSecret(prefix + body, () => undefined))).toBe(
        "unsupported_version"
      );
    }
  });
});
