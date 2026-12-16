/**
 * qf2 secrets: the READ side (bead qfg-71so0.4).
 *
 * Normative spec: project/plans/secrets-qf2-spec.md, a delta on the qf1 spec.
 *
 *   qf2:<KEYSET>:<FINGERPRINT>:<base64url-no-pad(CT || C || T)>
 *
 * qf1 with the X25519 agreement swapped for the X-Wing KEM (src/xwing.ts):
 * the 32-byte X-Wing shared secret goes through the same HKDF-SHA256 and
 * AES-256-GCM as qf1, with this format's INFO, salt and AAD. Everything else
 * (errors, base64url, HKDF, AES-GCM, the keyset env var and its cache) is the
 * qf1 machinery in src/qf1.ts, shared, not copied. The SDK never encrypts.
 *
 * A runtime without X-Wing (Node before 24.7) fails each qf2 value with
 * `unsupported_runtime` (spec 9.4) and keeps reading qf1 values.
 */

import {
  type DecryptOptions,
  FINGERPRINT_RE,
  KEYSET_NAME_PATTERN_TEXT,
  KEYSET_NAME_RE,
  OTHER_VERSION_RE,
  Qf1Error,
  decodeBase64Url,
  decryptQf1,
  deriveWith,
  keyNotHeld,
  openSealed,
  quoteName,
  readKeyset,
  shown,
  unexpected,
  withRuntimeRefusal,
  type DerivedKey,
  type Qf1ErrorCode,
  type Qf1ErrorFields,
} from "./qf1";
import { XWING_CIPHERTEXT_LENGTH, isAllZero, xwingDecapsulate, xwingMissing } from "./xwing";

export { parseQf2PrivateKeyEntry } from "./qf1";

// ---- Constants (spec 5.1, 3.2) ----------------------------------------------

const HKDF_INFO = Buffer.from("quonfig.com/qf2/X-Wing", "ascii");
const TAG_LENGTH = 16;
const MIN_PAYLOAD = XWING_CIPHERTEXT_LENGTH + TAG_LENGTH; // 1136

/** The release that has every X-Wing primitive this SDK probes for (spec 5.2 table). */
const NODE_WITH_XWING = "Node 24.7";

function fail(code: Qf1ErrorCode, detail: string, fields?: Qf1ErrorFields): never {
  throw new Qf1Error(code, detail, fields, "qf2");
}

// ---- The ciphertext string (spec 3) -----------------------------------------

export interface Qf2Parsed {
  keyset: string;
  fingerprint: string;
  /** CT = ct_M (1088) || ct_X (32), as transmitted. */
  kemCiphertext: Buffer;
  ciphertextAndTag: Buffer;
  aad: Buffer;
}

/** AAD = ASCII `qf2:<KEYSET>:<FINGERPRINT>:` (spec 5.4). */
export function aadForQf2(keyset: string, fp: string): Buffer {
  return Buffer.from(`qf2:${keyset}:${fp}:`, "latin1");
}

/** Spec 3.5, in order; the first failing step decides the class. */
export function parseQf2(value: unknown): Qf2Parsed {
  if (typeof value !== "string") {
    return fail("malformed", "the stored value is not a string");
  }
  if (!value.startsWith("qf2:")) {
    const version = OTHER_VERSION_RE.exec(value);
    if (version !== null) {
      return fail(
        "unsupported_version",
        `the value uses format ${quoteName(version[0].slice(0, -1))}; this parser reads qf2`
      );
    }
    return fail("malformed", 'the value does not start with "qf2:"');
  }

  const fields = value.split(":");
  if (fields.length !== 4) {
    return fail(
      "malformed",
      `a qf2 value has 4 colon-separated fields, this one has ${fields.length}`
    );
  }
  const [, keyset, fp, payloadText] = fields as [string, string, string, string];

  if (!KEYSET_NAME_RE.test(keyset)) {
    return fail(
      "invalid_keyset_name",
      // Never echo it: an invalid field may be a pasted key or plaintext.
      `the keyset name (${keyset.length} characters) does not match ${KEYSET_NAME_PATTERN_TEXT}`
    );
  }
  const ks = shown(keyset);
  if (!FINGERPRINT_RE.test(fp)) {
    return fail(
      "malformed",
      `the fingerprint field is not 8 lowercase hex characters (keyset ${ks})`
    );
  }
  const payload = decodeBase64Url(payloadText);
  if (payload === undefined) {
    return fail(
      "malformed",
      `the payload is not canonical unpadded base64url (keyset ${ks} fingerprint ${fp})`
    );
  }
  if (payload.length < MIN_PAYLOAD) {
    return fail(
      "malformed",
      `the payload is ${payload.length} bytes, below the ${MIN_PAYLOAD}-byte minimum (keyset ${ks} fingerprint ${fp})`
    );
  }
  const kemCiphertext = payload.subarray(0, XWING_CIPHERTEXT_LENGTH);
  // ct_X[31], byte 1119 of the payload: the same top-bit rule as qf1's E.
  if ((kemCiphertext[XWING_CIPHERTEXT_LENGTH - 1]! & 0x80) !== 0) {
    return fail(
      "malformed",
      `the X25519 part of the KEM ciphertext has its top bit set (keyset ${ks} fingerprint ${fp})`
    );
  }
  return {
    keyset,
    fingerprint: fp,
    kemCiphertext,
    ciphertextAndTag: payload.subarray(XWING_CIPHERTEXT_LENGTH),
    aad: aadForQf2(keyset, fp),
  };
}

// ---- Key derivation (spec 5.3) ------------------------------------------------

/** salt = CT || pub (2336 bytes, CT as transmitted); K = OKM[0:32], N = OKM[32:44]. */
export function deriveQf2KeyAndNonce(
  sharedSecret: Uint8Array,
  kemCiphertext: Uint8Array,
  recipientPublicKey: Uint8Array
): DerivedKey {
  return deriveWith(HKDF_INFO, sharedSecret, Buffer.concat([kemCiphertext, recipientPublicKey]));
}

// ---- Decrypt (spec 8) ---------------------------------------------------------

/**
 * Decrypt a stored qf2 value. `lookupEnv` is asked for exactly one name, the
 * keyset in the header, and only after the value parsed and this runtime
 * passed the X-Wing probe.
 */
export function decryptQf2(
  value: unknown,
  lookupEnv: (name: string) => string | undefined,
  options: DecryptOptions = {}
): string {
  try {
    return decryptInner(value, lookupEnv, options);
  } catch (caught) {
    const err = caught instanceof Qf1Error ? caught : unexpected(caught, "qf2");
    throw options.configKey !== undefined ? err.forConfig(options.configKey) : err;
  }
}

function decryptInner(
  value: unknown,
  lookupEnv: (name: string) => string | undefined,
  options: DecryptOptions
): string {
  // 1. Parse.
  const parsed = parseQf2(value);
  const { keyset, fingerprint: fp } = parsed;
  const ks = shown(keyset);
  const fields = { keyset: ks, fingerprint: fp };

  // 2. Capability, before any env var is read (spec 8 step 2, decision 10).
  const missing = xwingMissing();
  if (missing !== undefined) {
    return fail(
      "unsupported_runtime",
      `value is encrypted to ${ks} fingerprint ${fp} with a post-quantum key; this runtime has no ${missing}, which needs ${NODE_WITH_XWING} or later (running ${process.versions.node})`,
      fields
    );
  }

  // 3, 4. The shared keyset parse; lookup by keyset, format and fingerprint.
  const held = readKeyset(keyset, fp, lookupEnv, options.cache, options.warn, "qf2");
  const key = held.get(fp);
  if (key === undefined || key.format !== "qf2") {
    throw keyNotHeld(keyset, fp, held, "qf2");
  }

  // 5. Decapsulate; an all-zero ss_X is the small-order ct_X rule.
  const kem = withRuntimeRefusal(() => xwingDecapsulate(key.xwing, parsed.kemCiphertext), "qf2");
  if (isAllZero(kem.ssX)) {
    return fail(
      "invalid_ephemeral_key",
      `the X25519 part of the value's KEM ciphertext gives an all-zero shared secret (${ks} fingerprint ${fp})`,
      fields
    );
  }

  // 6, 7. Derive, open, strict UTF-8.
  const { key: aesKey, nonce } = deriveQf2KeyAndNonce(kem.ss, parsed.kemCiphertext, key.publicKey);
  return openSealed(aesKey, nonce, parsed.aad, parsed.ciphertextAndTag, keyset, fp, "qf2");
}

// ---- Either format (spec 8) ---------------------------------------------------

/**
 * Decrypt a stored secret value of either format, dispatching on its prefix:
 * `qf2:` to the qf2 path, anything else to the qf1 path (which reads `qf1:`
 * and reports any other `qf<N>:` as unsupported_version and the rest as
 * malformed). Both paths share one parse of the keyset env var.
 */
export function decryptSecret(
  value: unknown,
  lookupEnv: (name: string) => string | undefined,
  options: DecryptOptions = {}
): string {
  if (typeof value === "string" && value.startsWith("qf2:")) {
    return decryptQf2(value, lookupEnv, options);
  }
  return decryptQf1(value, lookupEnv, options);
}
