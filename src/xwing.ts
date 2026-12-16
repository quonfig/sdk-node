/**
 * Key agreement primitives for secrets: X25519 (qf1, and half of X-Wing) and
 * the X-Wing KEM (qf2).
 *
 * X-Wing is draft-connolly-cfrg-xwing-kem-11 as restated in qf2 spec 5.2
 * (project/plans/secrets-qf2-spec.md): ML-KEM-768 (FIPS 203) and X25519,
 * combined with SHA3-256. Readers only decapsulate; the SDK never encrypts.
 *
 * `node:crypto` only, no new dependency. ML-KEM arrived in Node 24.7, and the
 * SDK supports older Node (engines >= 20.9), so whether this process can do
 * X-Wing is PROBED once (spec 9.4), never decided by comparing versions. Every
 * ML-KEM call goes through the `crypto` namespace object, never a named import,
 * because a named import of an export an older Node lacks fails at load.
 *
 * This module holds no secret-format rules and raises no format errors: a
 * library failure propagates for the qf1/qf2 code to classify.
 */

import * as nodeCrypto from "crypto";
import type { KeyObject } from "crypto";

// ---- X25519 (RFC 7748) --------------------------------------------------------

const PKCS8_X25519_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_X25519_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const BASE_POINT = Buffer.concat([Buffer.of(9), Buffer.alloc(31)]);

/**
 * X25519(scalar, u): OpenSSL clamps the scalar, masks the top bit of u and
 * reduces a non-canonical u. Its refusal of an all-zero result
 * (ERR_OSSL_FAILED_DURING_DERIVATION) is returned as 32 zero bytes, so the
 * caller's all-zero check covers both behaviours; any other error propagates.
 */
export function x25519Raw(scalar: Uint8Array, u: Uint8Array): Buffer {
  try {
    const privateKey = nodeCrypto.createPrivateKey({
      key: Buffer.concat([PKCS8_X25519_PREFIX, scalar]),
      format: "der",
      type: "pkcs8",
    });
    const publicKey = nodeCrypto.createPublicKey({
      key: Buffer.concat([SPKI_X25519_PREFIX, u]),
      format: "der",
      type: "spki",
    });
    return nodeCrypto.diffieHellman({ privateKey, publicKey });
  } catch (err) {
    if ((err as { code?: unknown })?.code === "ERR_OSSL_FAILED_DURING_DERIVATION") {
      return Buffer.alloc(32);
    }
    throw err;
  }
}

/** X25519(scalar, 9). */
export function x25519PublicRaw(scalar: Uint8Array): Buffer {
  return x25519Raw(scalar, BASE_POINT);
}

export function isAllZero(b: Uint8Array): boolean {
  for (const x of b) if (x !== 0) return false;
  return true;
}

// ---- X-Wing (qf2 spec 5.1, 5.2) ---------------------------------------------

export const XWING_PUBLIC_KEY_LENGTH = 1216;
export const XWING_CIPHERTEXT_LENGTH = 1120;
const MLKEM_PUBLIC_KEY_LENGTH = 1184;
const MLKEM_CIPHERTEXT_LENGTH = 1088;
const XWING_LABEL = Buffer.from("5c2e2f2f5e5c", "hex"); // ASCII \.//^\

/** A seed-only ML-KEM-768 PKCS#8 (RFC 9935 "seed" choice), then the 64 bytes d || z. */
const MLKEM768_PKCS8_SEED_PREFIX = Buffer.from(
  "3054020100300b060960864801650304040204428040",
  "hex"
);
/** The SPKI header in front of the 1184-byte ML-KEM-768 public key. */
const MLKEM768_SPKI_HEADER_LENGTH = 22;

type Decapsulate = (key: KeyObject, ciphertext: Uint8Array) => Buffer;

function decapsulateFn(): Decapsulate | undefined {
  const fn = (nodeCrypto as unknown as { decapsulate?: unknown }).decapsulate;
  return typeof fn === "function" ? (fn as Decapsulate) : undefined;
}

function shake256(data: Uint8Array, length: number): Buffer {
  return nodeCrypto.createHash("shake256", { outputLength: length }).update(data).digest();
}

/** An expanded X-Wing private key (spec 5.2). Built once per keyset parse. */
export interface XwingKey {
  /** SHAKE256(seed, 96). */
  expanded: Buffer;
  mlkemPrivateKey: KeyObject;
  /** sk_X, unclamped as stored (clamped at use). */
  x25519PrivateKey: Buffer;
  x25519PublicKey: Buffer;
  /** pk_M || pk_X, 1216 bytes: what the fingerprint and HKDF salt use. */
  publicKey: Buffer;
}

/** Key expansion from the 32-byte seed. Call only when xwingAvailable(). */
export function xwingKeyFromSeed(seed: Uint8Array): XwingKey {
  const expanded = shake256(seed, 96);
  const mlkemPrivateKey = nodeCrypto.createPrivateKey({
    key: Buffer.concat([MLKEM768_PKCS8_SEED_PREFIX, expanded.subarray(0, 64)]),
    format: "der",
    type: "pkcs8",
  });
  const mlkemPublicKey = (
    nodeCrypto.createPublicKey(mlkemPrivateKey).export({ format: "der", type: "spki" }) as Buffer
  ).subarray(MLKEM768_SPKI_HEADER_LENGTH);
  if (mlkemPublicKey.length !== MLKEM_PUBLIC_KEY_LENGTH) {
    throw Object.assign(new Error("ML-KEM-768 public key has an unexpected length"), {
      code: "ERR_QUONFIG_MLKEM_SHAPE",
    });
  }
  const x25519PrivateKey = Buffer.from(expanded.subarray(64, 96));
  const x25519PublicKey = x25519PublicRaw(x25519PrivateKey);
  return {
    expanded,
    mlkemPrivateKey,
    x25519PrivateKey,
    x25519PublicKey,
    publicKey: Buffer.concat([mlkemPublicKey, x25519PublicKey]),
  };
}

export interface XwingSharedSecret {
  ssM: Buffer;
  /** All zero when ct_X is a small-order point; the caller must check. */
  ssX: Buffer;
  ss: Buffer;
}

/**
 * Decapsulate the 1120-byte ciphertext as transmitted. ML-KEM never fails for
 * a 1088-byte input (implicit rejection); the GCM tag catches a wrong one.
 */
export function xwingDecapsulate(key: XwingKey, ciphertext: Uint8Array): XwingSharedSecret {
  const decapsulate = decapsulateFn();
  if (decapsulate === undefined) {
    throw Object.assign(new Error("crypto.decapsulate is not available"), {
      code: "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
    });
  }
  const ctM = ciphertext.subarray(0, MLKEM_CIPHERTEXT_LENGTH);
  const ctX = ciphertext.subarray(MLKEM_CIPHERTEXT_LENGTH, XWING_CIPHERTEXT_LENGTH);
  const ssM = Buffer.from(decapsulate(key.mlkemPrivateKey, ctM));
  const ssX = x25519Raw(key.x25519PrivateKey, ctX);
  const ss = nodeCrypto
    .createHash("sha3-256")
    .update(Buffer.concat([ssM, ssX, ctX, key.x25519PublicKey, XWING_LABEL]))
    .digest();
  return { ssM, ssX, ss };
}

// ---- Capability probe (qf2 spec 9.4) ----------------------------------------

/** What this runtime lacks for X-Wing, or undefined when it has everything. */
function probe(): string | undefined {
  try {
    if (nodeCrypto.createHash("sha3-256").update("").digest().length !== 32) return "SHA3-256";
  } catch {
    return "SHA3-256";
  }
  try {
    if (shake256(Buffer.alloc(0), 96).length !== 96) return "SHAKE256";
  } catch {
    return "SHAKE256";
  }
  const decapsulate = decapsulateFn();
  if (decapsulate === undefined) return "ML-KEM-768";
  try {
    // Import a fixed seed and decapsulate a fixed ciphertext: the exact calls
    // a read makes. The result is an implicit-rejection secret; only its
    // length matters here.
    const key = nodeCrypto.createPrivateKey({
      key: Buffer.concat([MLKEM768_PKCS8_SEED_PREFIX, Buffer.alloc(64)]),
      format: "der",
      type: "pkcs8",
    });
    const pub = nodeCrypto.createPublicKey(key).export({ format: "der", type: "spki" });
    if (pub.length !== MLKEM768_SPKI_HEADER_LENGTH + MLKEM_PUBLIC_KEY_LENGTH) return "ML-KEM-768";
    if (decapsulate(key, Buffer.alloc(MLKEM_CIPHERTEXT_LENGTH)).length !== 32) return "ML-KEM-768";
  } catch {
    return "ML-KEM-768";
  }
  return undefined;
}

let probed: { missing: string | undefined } | undefined;
let forced: boolean | undefined;

/** What is missing for X-Wing in this process (probed once), or undefined. */
export function xwingMissing(): string | undefined {
  if (forced !== undefined) return forced ? undefined : "ML-KEM-768";
  if (probed === undefined) probed = { missing: probe() };
  return probed.missing;
}

/** Whether this process can perform X-Wing (spec 9.4). Probed once, lazily. */
export function xwingAvailable(): boolean {
  return xwingMissing() === undefined;
}

/**
 * TEST ONLY: force the probe's answer (`undefined` restores the real one).
 * A keyset parsed under a forced answer stays cached; use a fresh cache.
 */
export function setXwingProbeForTesting(value: boolean | undefined): void {
  forced = value;
}
