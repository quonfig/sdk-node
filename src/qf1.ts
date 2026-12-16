/**
 * qf1 secrets: the READ side (decrypt, private key entries, keyset env vars),
 * and the machinery qf2 shares with it (errors, base64url, HKDF, AES-GCM, the
 * keyset env var, which holds entries of both formats). The qf2 path itself
 * is src/qf2.ts; the key agreement primitives are src/xwing.ts.
 *
 * Normative spec: project/plans/secrets-qf1-spec.md (approved 2026-11-24),
 * and for qf2 project/plans/secrets-qf2-spec.md (a delta on it).
 *
 *   qf1:<KEYSET>:<FINGERPRINT>:<base64url-no-pad(E || C || T)>
 *
 * X25519 (RFC 7748) + HKDF-SHA256 (RFC 5869, written out from HMAC) +
 * AES-256-GCM, with the header `qf1:<KEYSET>:<FINGERPRINT>:` as AAD. The
 * private key is found by (keyset name, fingerprint), never by trying keys.
 * `node:crypto` only. The SDK never encrypts qf1; writers live in the CLI.
 *
 * Error text (spec 9.2): every message is `qf1 <class>: ...` (`qf2 ...` on the
 * qf2 path) and names
 * keysets, fingerprints and entry positions only, never a key entry, any part
 * of an env var value, the payload, the plaintext or any derived secret.
 */

import { createDecipheriv, createHash, createHmac, getFips } from "crypto";

import {
  isAllZero,
  x25519PublicRaw,
  x25519Raw,
  xwingAvailable,
  xwingKeyFromSeed,
  type XwingKey,
} from "./xwing";

// ---- Constants (spec 5.1, 6.1) ----------------------------------------------

const HKDF_INFO = Buffer.from("quonfig.com/qf1/X25519", "ascii");
const OKM_LENGTH = 44;
const TAG_LENGTH = 16;
const MIN_PAYLOAD = 32 + TAG_LENGTH;
const PRIVATE_KEY_PREFIX = "qf1-priv-";
const QF2_PRIVATE_KEY_PREFIX = "qf2-priv-";
const ENTRY_BODY_CHARS = 43;

/** Spec 2, a full-string match (JS `$` without the m flag is end of input). */
export const KEYSET_NAME_RE = /^QUONFIG_KEYSET(?:_[A-Z0-9]+)*$/;
export const FINGERPRINT_RE = /^[0-9a-f]{8}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
export const OTHER_VERSION_RE = /^qf[1-9][0-9]*:/;

// ---- Errors (spec 9) ---------------------------------------------------------

export type Qf1ErrorCode =
  | "malformed"
  | "unsupported_version"
  | "invalid_keyset_name"
  | "keyset_missing"
  | "keyset_invalid"
  | "key_not_held"
  | "invalid_ephemeral_key"
  | "decrypt_failed"
  | "invalid_key_entry"
  | "unsupported_runtime";

/** The secret format whose reader raised an error: its message prefix. */
export type SecretFormat = "qf1" | "qf2";

/** Public facts an error may carry (spec 9.2): names, fingerprints, positions. */
export interface Qf1ErrorFields {
  keyset?: string;
  fingerprint?: string;
  held?: string[];
  entry?: number;
}

/** The `name` of every secret read failure. */
export const DECRYPTION_ERROR_NAME = "QuonfigDecryptionError";

/**
 * sdk-node's unable-to-decrypt error. Detect it with
 * `err.name === "QuonfigDecryptionError"` and branch on `err.code`, a qf1 or
 * qf2 class (qf1 spec 9.1, qf2 spec 9.1). Own enumerable fields are `code` plus whichever of `keyset`,
 * `fingerprint`, `held`, `entry` apply; none is ever `undefined`.
 */
export class QuonfigDecryptionError extends Error {
  declare readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    Object.defineProperty(this, "name", {
      value: DECRYPTION_ERROR_NAME,
      enumerable: false,
      configurable: true,
      writable: true,
    });
    (this as { code: string }).code = code;
  }
}

/**
 * A secret reader failure: `qf1 <code>: <detail>`, or `qf2 <code>: <detail>`
 * for a failure on the qf2 path (`format`). One class for both formats: they
 * share every error class (qf2 spec 9.1).
 */
export class Qf1Error extends QuonfigDecryptionError {
  declare readonly code: Qf1ErrorCode;
  declare readonly keyset?: string;
  declare readonly fingerprint?: string;
  declare readonly held?: string[];
  declare readonly entry?: number;
  /** The message after `qf1 <code>: ` (non-enumerable), so a failure can be rethrown with a config key. */
  declare readonly detail: string;
  /** Which path failed, `qf1` or `qf2` (non-enumerable). */
  declare readonly format: SecretFormat;

  constructor(
    code: Qf1ErrorCode,
    detail: string,
    fields: Qf1ErrorFields = {},
    format: SecretFormat = "qf1"
  ) {
    super(code, `${format} ${code}: ${detail}`);
    Object.defineProperty(this, "detail", { value: detail, enumerable: false });
    Object.defineProperty(this, "format", { value: format, enumerable: false });
    const self = this as Qf1ErrorFields;
    if (fields.keyset !== undefined) self.keyset = fields.keyset;
    if (fields.fingerprint !== undefined) self.fingerprint = fields.fingerprint;
    if (fields.held !== undefined) self.held = fields.held;
    if (fields.entry !== undefined) self.entry = fields.entry;
  }

  fields(): Qf1ErrorFields {
    return {
      keyset: this.keyset,
      fingerprint: this.fingerprint,
      held: this.held,
      entry: this.entry,
    };
  }

  /** The same failure with ` (config "<key>")` appended. */
  forConfig(configKey: string): Qf1Error {
    return new Qf1Error(
      this.code,
      `${this.detail} (config "${configKey}")`,
      this.fields(),
      this.format
    );
  }
}

function fail(code: Qf1ErrorCode, detail: string, fields?: Qf1ErrorFields): never {
  throw new Qf1Error(code, detail, fields);
}

/**
 * Quote a short writer-controlled token for an error (spec 9.2): at most 64
 * characters, anything outside printable ASCII escaped.
 */
export function quoteName(name: string): string {
  const cut = name.length > 64 ? name.slice(0, 64) : name;
  let out = "";
  for (const ch of cut) {
    const c = ch.codePointAt(0)!;
    if (ch === '"' || ch === "\\") out += `\\${ch}`;
    else if (c >= 0x20 && c < 0x7f) out += ch;
    else out += `\\u{${c.toString(16)}}`;
  }
  return `"${out}"${name.length > 64 ? "..." : ""}`;
}

/**
 * A VALID keyset name as echoed in errors and error fields: at most 64
 * characters. (A valid name is plain ASCII, so nothing needs escaping. An
 * invalid name is never echoed: it may be a pasted key or plaintext.)
 */
export function shown(keyset: string): string {
  return keyset.length > 64 ? `${keyset.slice(0, 64)}...` : keyset;
}

export const KEYSET_NAME_PATTERN_TEXT = "^QUONFIG_KEYSET(_[A-Z0-9]+)*$";

/** A library error named by its code or class only, never its text. */
function errorTag(err: unknown): string {
  const code = (err as { code?: unknown })?.code;
  const name = (err as { name?: unknown })?.name;
  return typeof code === "string" && /^[A-Z0-9_]{1,64}$/.test(code)
    ? code
    : typeof name === "string" && /^[A-Za-z]{1,64}$/.test(name)
      ? name
      : "unknown";
}

/** A library failure we did not expect. */
export function unexpected(err: unknown, format: SecretFormat = "qf1"): Qf1Error {
  return new Qf1Error(
    "decrypt_failed",
    `unexpected error from the crypto library (${errorTag(err)})`,
    {},
    format
  );
}

// ---- base64url (spec 3.4) ----------------------------------------------------

/** Strict canonical unpadded base64url, or undefined. */
export function decodeBase64Url(text: string): Buffer | undefined {
  if (text.length === 0 || text.length % 4 === 1 || !BASE64URL_RE.test(text)) return undefined;
  const bytes = Buffer.from(text, "base64url");
  // Canonical: the unused trailing bits are zero, so re-encoding gives the input.
  if (bytes.toString("base64url") !== text) return undefined;
  return bytes;
}

// ---- HKDF-SHA256 from HMAC (RFC 5869; spec 5.3) -----------------------------

function hmacSha256(key: Uint8Array, data: Uint8Array): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

/** RFC 5869 2.2: PRK = HMAC-SHA256(salt, IKM). */
export function hkdfExtract(salt: Uint8Array, ikm: Uint8Array): Buffer {
  return hmacSha256(salt, ikm);
}

/** RFC 5869 2.3: T(i) = HMAC(PRK, T(i-1) || info || i); OKM = first `length` bytes. */
export function hkdfExpand(prk: Uint8Array, info: Uint8Array, length: number): Buffer {
  const blocks: Buffer[] = [];
  let t: Buffer = Buffer.alloc(0);
  for (let i = 1, filled = 0; filled < length; i++) {
    t = hmacSha256(prk, Buffer.concat([t, info, Buffer.of(i)]));
    blocks.push(t);
    filled += t.length;
  }
  return Buffer.concat(blocks).subarray(0, length);
}

export interface DerivedKey {
  salt: Buffer;
  prk: Buffer;
  okm: Buffer;
  key: Buffer;
  nonce: Buffer;
}

/** salt = E || pub_r (E as transmitted); K = OKM[0:32], N = OKM[32:44]. */
export function deriveKeyAndNonce(
  sharedSecret: Uint8Array,
  ephemeralPublicKey: Uint8Array,
  recipientPublicKey: Uint8Array
): DerivedKey {
  return deriveWith(
    HKDF_INFO,
    sharedSecret,
    Buffer.concat([ephemeralPublicKey, recipientPublicKey])
  );
}

/** HKDF-SHA256(salt, ss, info) to 44 bytes; K = OKM[0:32], N = OKM[32:44]. Shared by qf1 and qf2. */
export function deriveWith(info: Uint8Array, sharedSecret: Uint8Array, salt: Buffer): DerivedKey {
  const prk = hkdfExtract(salt, sharedSecret);
  const okm = hkdfExpand(prk, info, OKM_LENGTH);
  return { salt, prk, okm, key: okm.subarray(0, 32), nonce: okm.subarray(32, 44) };
}

// ---- X25519 (RFC 7748; spec 5.2) --------------------------------------------

/**
 * X25519(scalar, u), as src/xwing.ts x25519Raw (an all-zero result comes back
 * as 32 zero bytes), with the runtime's refusal of the algorithm reported as
 * such; any other error propagates and becomes unexpected() in decryptQf1.
 */
export function x25519(scalar: Uint8Array, u: Uint8Array): Buffer {
  return withRuntimeRefusal(() => x25519Raw(scalar, u));
}

/**
 * Error codes that mean "this crypto runtime does not offer or allow the
 * algorithm". OpenSSL 3 raises `unsupported` from EVP or from the key decoder
 * when a provider (the FIPS provider, say) lacks X25519; Node raises its own
 * codes when the build or platform lacks the operation.
 */
const RUNTIME_REFUSAL_CODES = new Set([
  "ERR_OSSL_EVP_UNSUPPORTED",
  "ERR_OSSL_UNSUPPORTED",
  "ERR_OSSL_DECODER_UNSUPPORTED",
  "ERR_OSSL_EVP_UNSUPPORTED_ALGORITHM",
  "ERR_OSSL_EVP_UNSUPPORTED_PRIVATE_KEY_ALGORITHM",
  "ERR_CRYPTO_UNSUPPORTED_OPERATION",
  "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
]);

/**
 * Run a key agreement step; an unsupported or disallowed algorithm (a
 * FIPS-restricted OpenSSL, for example) is the runtime's refusal and is
 * never reported as a bad entry or value.
 */
export function withRuntimeRefusal<T>(fn: () => T, format: SecretFormat = "qf1"): T {
  try {
    return fn();
  } catch (err) {
    if (RUNTIME_REFUSAL_CODES.has(String((err as { code?: unknown })?.code))) {
      throw runtimeRefused(err, format);
    }
    throw err;
  }
}

function runtimeRefused(err: unknown, format: SecretFormat): Qf1Error {
  let fips = false;
  try {
    fips = getFips() === 1;
  } catch {
    // getFips itself unavailable: say nothing about FIPS.
  }
  const what = format === "qf1" ? "X25519" : "X25519 or ML-KEM-768";
  return new Qf1Error(
    "decrypt_failed",
    `this runtime's crypto library refused ${what} (${errorTag(err)})${
      fips ? `; FIPS mode is on, and ${format} secrets need ${what}` : ""
    }`,
    {},
    format
  );
}

export function publicKeyFromPrivate(privateKey: Uint8Array): Buffer {
  return withRuntimeRefusal(() => x25519PublicRaw(privateKey));
}

// ---- Fingerprint and key entries (spec 4, 6.1) ------------------------------

/** lowercase-hex(SHA-256(pub)[0:4]) over the raw 32-byte public key. */
export function fingerprint(publicKey: Uint8Array): string {
  return createHash("sha256").update(publicKey).digest("hex").slice(0, 8);
}

/** `qf1-priv-` + exactly 43 canonical base64url characters (32 raw bytes, unclamped). */
export function parsePrivateKeyEntry(entry: string): Buffer {
  return parseThirtyTwoByteEntry(entry, PRIVATE_KEY_PREFIX, "qf1");
}

/** qf2 spec 6.1: `qf2-priv-` + exactly 43 canonical base64url characters (the 32-byte seed). */
export function parseQf2PrivateKeyEntry(entry: string): Buffer {
  return parseThirtyTwoByteEntry(entry, QF2_PRIVATE_KEY_PREFIX, "qf2");
}

function parseThirtyTwoByteEntry(entry: string, prefix: string, format: SecretFormat): Buffer {
  const body = entry.startsWith(prefix) ? entry.slice(prefix.length) : undefined;
  const bytes =
    body !== undefined && body.length === ENTRY_BODY_CHARS ? decodeBase64Url(body) : undefined;
  if (bytes === undefined || bytes.length !== 32) {
    throw new Qf1Error(
      "invalid_key_entry",
      `a private key entry is "${prefix}" followed by ${ENTRY_BODY_CHARS} canonical base64url characters`,
      {},
      format
    );
  }
  return bytes;
}

// ---- The keyset env var (spec 6.2) ------------------------------------------

/**
 * A usable key of either format, found by (keyset, format, fingerprint): a
 * reader never tries a key of the other format (qf2 spec 8 step 4).
 */
export type HeldKey =
  | { format: "qf1"; privateKey: Buffer; publicKey: Buffer }
  /** `publicKey` is the 1216-byte X-Wing public key; `xwing` the expanded key. */
  | { format: "qf2"; xwing: XwingKey; publicKey: Buffer };

/** ONLY space, tab, CR and LF; never the platform trim (it also strips VT, FF, NBSP, U+2028...). */
const ENV_STRIP_RE = /^[ \t\r\n]+|[ \t\r\n]+$/g;

/**
 * qf2 spec 6.2 step 4: a private entry of a FUTURE qf version (qf3, ...,
 * qf10, ...; qf2 is no longer future). Such an entry is skipped, not parsed
 * and not counted, so a keyset can hold a newer key next to its keys before
 * this SDK reads that format. `qf1-priv-` and `qf2-priv-` entries are parsed;
 * anything else (qf0, qf01, upper case, a public entry, a bad character,
 * whitespace inside, a malformed qf1 or qf2 entry) is keyset_invalid.
 */
const FUTURE_PRIVATE_ENTRY_RE = /^(qf(?:[3-9]|[1-9][0-9]+))-priv-[A-Za-z0-9_-]+$/;

/** A skipped future-version entry: its 1-based position and version prefix (`qf3`). Never its body. */
export interface SkippedKeyEntry {
  entry: number;
  version: string;
}

export interface ParsedKeysetEnv {
  held: Map<string, HeldKey>;
  skipped: SkippedKeyEntry[];
  /**
   * 1-based positions of well-formed `qf2-priv-` entries this runtime cannot
   * use (no X-Wing, qf2 spec 6.2): held, not usable, no fingerprint, left out
   * of the collision check, and never warned about.
   */
  unusable: number[];
}

/** The one warning for a parse that skipped entries. Names the keyset, positions and versions only. */
export function skippedEntriesWarning(keyset: string, skipped: readonly SkippedKeyEntry[]): string {
  const where = skipped.map((s) => `entry ${s.entry} (${s.version})`).join(", ");
  const one = skipped.length === 1;
  return (
    `[quonfig] ${shown(keyset)} ${where} ${one ? "is a private key" : "are private keys"} of a newer ` +
    `secret format than this SDK reads; ${one ? "it is" : "they are"} ignored`
  );
}

/**
 * Parse a keyset env var value (`undefined` = unset) into fingerprint -> key.
 * Entries with the same public key collapse; two different public keys with
 * one fingerprint make the whole keyset invalid. A future-version entry is
 * skipped (see parseKeysetEnvDetailed); this function does not warn about it.
 */
export function parseKeysetEnv(keyset: string, raw: string | undefined): Map<string, HeldKey> {
  return parseKeysetEnvDetailed(keyset, raw).held;
}

/** parseKeysetEnv plus the skipped future-version entries (position and version only). */
export function parseKeysetEnvDetailed(keyset: string, raw: string | undefined): ParsedKeysetEnv {
  const ks = shown(keyset);
  if (raw === undefined) {
    return fail("keyset_missing", `this runtime has no ${ks}`, { keyset });
  }
  const entries = raw
    .split(",")
    .map((piece) => piece.replace(ENV_STRIP_RE, ""))
    .filter((piece) => piece.length > 0);
  if (entries.length === 0) {
    return fail("keyset_missing", `${ks} is set but holds no keys`, { keyset });
  }

  const held = new Map<string, HeldKey>();
  const skipped: SkippedKeyEntry[] = [];
  const unusable: number[] = [];
  entries.forEach((entry, index) => {
    const position = index + 1;
    const future = FUTURE_PRIVATE_ENTRY_RE.exec(entry);
    if (future !== null) {
      skipped.push({ entry: position, version: future[1] });
      return;
    }
    const isQf2 = entry.startsWith(QF2_PRIVATE_KEY_PREFIX);
    let bytes: Buffer;
    try {
      bytes = isQf2 ? parseQf2PrivateKeyEntry(entry) : parsePrivateKeyEntry(entry);
    } catch (err) {
      if (!(err instanceof Qf1Error)) throw err;
      const what = isQf2
        ? "a valid qf2 private key"
        : entry.startsWith(PRIVATE_KEY_PREFIX)
          ? "a valid qf1 private key"
          : "a qf1 or qf2 private key";
      return fail("keyset_invalid", `${ks} entry ${position} is not ${what}`, {
        keyset: ks,
        entry: position,
      });
    }
    let key: HeldKey;
    if (isQf2) {
      if (!xwingAvailable()) {
        unusable.push(position);
        return;
      }
      const xwing = withRuntimeRefusal(() => xwingKeyFromSeed(bytes), "qf2");
      key = { format: "qf2", xwing, publicKey: xwing.publicKey };
    } else {
      key = { format: "qf1", privateKey: bytes, publicKey: publicKeyFromPrivate(bytes) };
    }
    // One fingerprint space across both formats (qf2 spec 4): a qf1 and a qf2
    // key with one fingerprint are a collision like any other.
    const fp = fingerprint(key.publicKey);
    const existing = held.get(fp);
    if (existing !== undefined) {
      if (existing.publicKey.equals(key.publicKey)) return; // one key, written twice or clamp-equivalent
      return fail("keyset_invalid", `${ks} holds two different keys with fingerprint ${fp}`, {
        keyset: ks,
        fingerprint: fp,
      });
    }
    held.set(fp, key);
  });
  return { held, skipped, unusable };
}

/** At most this many keysets are kept; the oldest goes first. */
const KEYSET_CACHE_LIMIT = 64;

/**
 * Process-wide cache of parsed keysets (spec 6.2, decision 33), keyed by the
 * env var's name and current value: a keyset is parsed (one X25519 per key)
 * once per distinct value, and a changed value is re-parsed. A failure is
 * cached the same way and rethrown fresh. A name whose env var is unset is
 * never cached, and at most KEYSET_CACHE_LIMIT names are kept (keyset names
 * are writer-controlled, so the cache must not grow with them).
 *
 * A parse that skipped future-version entries calls `warn` once with
 * skippedEntriesWarning: once per distinct env value, not once per read.
 */
export class KeysetCache {
  private entries = new Map<
    string,
    { raw: string; held?: Map<string, HeldKey>; error?: Qf1Error }
  >();

  get size(): number {
    return this.entries.size;
  }

  has(keyset: string): boolean {
    return this.entries.has(keyset);
  }

  get(
    keyset: string,
    raw: string | undefined,
    warn?: (message: string) => void
  ): Map<string, HeldKey> {
    if (raw === undefined) {
      this.entries.delete(keyset);
      return parseKeysetEnv(keyset, raw); // throws keyset_missing
    }
    let entry = this.entries.get(keyset);
    if (entry === undefined || entry.raw !== raw) {
      try {
        const parsed = parseKeysetEnvDetailed(keyset, raw);
        entry = { raw, held: parsed.held };
        if (parsed.skipped.length > 0 && warn !== undefined) {
          warn(skippedEntriesWarning(keyset, parsed.skipped));
        }
      } catch (err) {
        // Cache only what the env value itself decides; a runtime refusal
        // (decrypt_failed) is retried on the next read.
        if (!(err instanceof Qf1Error) || err.code !== "keyset_invalid") throw err;
        entry = { raw, error: err };
      }
      this.entries.delete(keyset);
      this.entries.set(keyset, entry);
      while (this.entries.size > KEYSET_CACHE_LIMIT) {
        this.entries.delete(this.entries.keys().next().value!);
      }
    }
    if (entry.error !== undefined) {
      throw new Qf1Error(entry.error.code, entry.error.detail, entry.error.fields());
    }
    return entry.held!;
  }
}

// ---- The ciphertext string (spec 3) -----------------------------------------

export interface Qf1Parsed {
  keyset: string;
  fingerprint: string;
  ephemeralPublicKey: Buffer;
  ciphertextAndTag: Buffer;
  aad: Buffer;
}

/** AAD = ASCII `qf1:<KEYSET>:<FINGERPRINT>:` (spec 5.4). */
export function aadFor(keyset: string, fp: string): Buffer {
  return Buffer.from(`qf1:${keyset}:${fp}:`, "latin1");
}

/** Spec 3.5, in order; the first failing step decides the class. */
export function parseQf1(value: unknown): Qf1Parsed {
  if (typeof value !== "string") {
    return fail("malformed", "the stored value is not a string");
  }
  if (!value.startsWith("qf1:")) {
    const version = OTHER_VERSION_RE.exec(value);
    if (version !== null) {
      return fail(
        "unsupported_version",
        `the value uses format ${quoteName(version[0].slice(0, -1))}; this SDK reads qf1 and qf2`
      );
    }
    return fail("malformed", 'the value does not start with "qf1:"');
  }

  const fields = value.split(":");
  if (fields.length !== 4) {
    return fail(
      "malformed",
      `a qf1 value has 4 colon-separated fields, this one has ${fields.length}`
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
  if (!FINGERPRINT_RE.test(fp)) {
    return fail(
      "malformed",
      `the fingerprint field is not 8 lowercase hex characters (keyset ${shown(keyset)})`
    );
  }
  const payload = decodeBase64Url(payloadText);
  if (payload === undefined) {
    return fail(
      "malformed",
      `the payload is not canonical unpadded base64url (keyset ${shown(keyset)} fingerprint ${fp})`
    );
  }
  if (payload.length < MIN_PAYLOAD) {
    return fail(
      "malformed",
      `the payload is ${payload.length} bytes, below the ${MIN_PAYLOAD}-byte minimum (keyset ${shown(keyset)} fingerprint ${fp})`
    );
  }
  const ephemeralPublicKey = payload.subarray(0, 32);
  if ((ephemeralPublicKey[31]! & 0x80) !== 0) {
    return fail(
      "malformed",
      `the ephemeral key has its top bit set (keyset ${shown(keyset)} fingerprint ${fp})`
    );
  }
  return {
    keyset,
    fingerprint: fp,
    ephemeralPublicKey,
    ciphertextAndTag: payload.subarray(32),
    aad: aadFor(keyset, fp),
  };
}

// ---- Decrypt (spec 8) ---------------------------------------------------------

/**
 * Read and parse the env var named by a value's header (qf1 spec 8 step 2,
 * qf2 spec 8 step 3): one parse serves both formats. A failure is reported on
 * the path (`format`) that asked.
 */
export function readKeyset(
  keyset: string,
  fp: string,
  lookupEnv: (name: string) => string | undefined,
  cache: KeysetCache | undefined,
  warn: ((message: string) => void) | undefined,
  format: SecretFormat
): Map<string, HeldKey> {
  const ks = shown(keyset);
  const raw = lookupEnv(keyset);
  try {
    if (cache !== undefined) return cache.get(keyset, raw, warn);
    const parsed = parseKeysetEnvDetailed(keyset, raw);
    if (parsed.skipped.length > 0 && warn !== undefined) {
      warn(skippedEntriesWarning(keyset, parsed.skipped));
    }
    return parsed.held;
  } catch (err) {
    if (!(err instanceof Qf1Error)) throw err;
    if (err.code === "keyset_missing") {
      throw new Qf1Error(
        "keyset_missing",
        `value is encrypted to ${ks} fingerprint ${fp}; ${err.detail}`,
        { keyset: ks, fingerprint: fp },
        format
      );
    }
    throw err.format === format ? err : new Qf1Error(err.code, err.detail, err.fields(), format);
  }
}

const GCM_AUTH_FAILED = "Unsupported state or unable to authenticate data";
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface DecryptOptions {
  /** Appended to every error as ` (config "<key>")`. */
  configKey?: string;
  /** Reuse parsed keysets; without one each call parses its keyset afresh. */
  cache?: KeysetCache;
  /** Receives the one warning about skipped future-version keyset entries. */
  warn?: (message: string) => void;
}

/**
 * Decrypt a stored qf1 value. `lookupEnv` is asked for exactly one name, the
 * keyset in the header, and only after that name passed spec 2.
 */
export function decryptQf1(
  value: unknown,
  lookupEnv: (name: string) => string | undefined,
  options: DecryptOptions = {}
): string {
  try {
    return decryptInner(value, lookupEnv, options.cache, options.warn);
  } catch (caught) {
    // Anything that is not one of our classified failures still fails the
    // read as a qf1 error, named by its code or class only (never its text).
    const err = caught instanceof Qf1Error ? caught : unexpected(caught);
    throw options.configKey !== undefined ? err.forConfig(options.configKey) : err;
  }
}

function decryptInner(
  value: unknown,
  lookupEnv: (name: string) => string | undefined,
  cache: KeysetCache | undefined,
  warn: ((message: string) => void) | undefined
): string {
  const parsed = parseQf1(value);
  const { keyset, fingerprint: fp } = parsed;
  const ks = shown(keyset);

  const held = readKeyset(keyset, fp, lookupEnv, cache, warn, "qf1");
  const key = held.get(fp);
  if (key === undefined || key.format !== "qf1") {
    throw keyNotHeld(keyset, fp, held, "qf1");
  }

  const shared = x25519(key.privateKey, parsed.ephemeralPublicKey);
  if (isAllZero(shared)) {
    return fail(
      "invalid_ephemeral_key",
      `the value's ephemeral key gives an all-zero shared secret (${ks} fingerprint ${fp})`,
      { keyset: ks, fingerprint: fp }
    );
  }

  const { key: aesKey, nonce } = deriveKeyAndNonce(
    shared,
    parsed.ephemeralPublicKey,
    key.publicKey
  );
  return openSealed(aesKey, nonce, parsed.aad, parsed.ciphertextAndTag, keyset, fp, "qf1");
}

/**
 * key_not_held (qf1 spec 9.2, qf2 spec 9.2): lists the fingerprints held in
 * either format. Each is marked with its format once the keyset holds a qf2
 * key; a qf1-only keyset's message is exactly what it was before qf2.
 */
export function keyNotHeld(
  keyset: string,
  fp: string,
  held: Map<string, HeldKey>,
  format: SecretFormat
): Qf1Error {
  const ks = shown(keyset);
  const heldFps = [...held.keys()].sort();
  const marked = [...held.values()].some((k) => k.format !== "qf1");
  const list = heldFps.map((f) => (marked ? `${f} (${held.get(f)!.format})` : f)).join(", ");
  return new Qf1Error(
    "key_not_held",
    `value is encrypted to ${ks} fingerprint ${fp}; this runtime holds ${ks} fingerprints [${list}]`,
    { keyset: ks, fingerprint: fp, held: heldFps },
    format
  );
}

/**
 * AES-256-GCM-Decrypt then strict UTF-8 (qf1 spec 8 steps 6 and 7; qf2 spec 8
 * step 7). `body` is C || T. Nothing is released until the tag verified.
 */
export function openSealed(
  aesKey: Uint8Array,
  nonce: Uint8Array,
  aad: Uint8Array,
  body: Buffer,
  keyset: string,
  fp: string,
  format: SecretFormat
): string {
  const ks = shown(keyset);
  const fields = { keyset: ks, fingerprint: fp };
  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv("aes-256-gcm", aesKey, nonce, { authTagLength: TAG_LENGTH });
    decipher.setAAD(aad);
    decipher.setAuthTag(body.subarray(body.length - TAG_LENGTH));
    // Nothing is released until final() has verified the tag.
    plaintext = Buffer.concat([
      decipher.update(body.subarray(0, body.length - TAG_LENGTH)),
      decipher.final(),
    ]);
  } catch (err) {
    // OpenSSL's GCM tag mismatch; any other failure is unexpected().
    if ((err as Error)?.message !== GCM_AUTH_FAILED) throw err;
    throw new Qf1Error(
      "decrypt_failed",
      `authentication failed for a value encrypted to ${ks} fingerprint ${fp}`,
      fields,
      format
    );
  }

  try {
    return STRICT_UTF8.decode(plaintext);
  } catch (err) {
    if ((err as { code?: unknown })?.code !== "ERR_ENCODING_INVALID_ENCODED_DATA") throw err;
    throw new Qf1Error(
      "decrypt_failed",
      `the decrypted value is not valid UTF-8 (${ks} fingerprint ${fp})`,
      fields,
      format
    );
  } finally {
    plaintext.fill(0);
  }
}
