import { existsSync, readdirSync, readFileSync } from "fs";
import { join } from "path";

import type {
  ConfigEnvelope,
  ConfigResponse,
  QuonfigDatadirEnvironments,
  WorkspaceConfigDocument,
} from "./types";

// `schemas/` is intentionally excluded — it holds raw JSON Schema documents
// (no key/type/valueType), not Quonfig configs. See qfg-uzsl / qfg-2inx.
//
// `secrets/` MUST stay last (qf1 spec 13.7): the store is a map by key and
// the last write wins, so a secret shadows a same-key document in `configs/`.
const CONFIG_SUBDIRS = ["configs", "feature-flags", "segments", "log-levels", "secrets"] as const;

/**
 * `warn` receives one line per file in `secrets/` that is skipped (it names the
 * path, never the content); defaults to console.warn.
 */
export function loadEnvelopeFromDatadir(
  datadir: string,
  environment: string,
  warn: (message: string) => void = (message) => console.warn(message)
): ConfigEnvelope {
  const environmentId = resolveEnvironment(join(datadir, "quonfig.json"), environment);
  const configs: ConfigResponse[] = [];

  for (const subdir of CONFIG_SUBDIRS) {
    const dir = join(datadir, subdir);
    if (!existsSync(dir)) {
      continue;
    }

    const filenames = readdirSync(dir)
      .filter((filename) => filename.endsWith(".json"))
      .sort((a, b) => a.localeCompare(b));

    for (const filename of filenames) {
      const path = join(subdir, filename);
      let raw: WorkspaceConfigDocument;
      if (subdir === "secrets") {
        // Old SDKs never open secrets/, so junk there must not start failing
        // startup now: skip it with one line naming the path, never the
        // content (a JSON parse error would quote it). The other directories
        // keep their existing behaviour.
        const doc = readSecretDocument(join(dir, filename));
        if (typeof doc === "string") {
          warn(`[quonfig] skipping ${path}: ${doc}`);
          continue;
        }
        raw = doc;
      } else {
        raw = JSON.parse(readFileSync(join(dir, filename), "utf-8")) as WorkspaceConfigDocument;
      }
      // Config files store int/double values as JSON strings on disk
      // (`{"type":"int","value":"123"}`). Coerce them to real numbers at load
      // time so the loaded envelope matches what api-delivery/sdk-go emit over
      // the wire. See project/plans/datadir-serve-sdk-coerce-consistency.md.
      coerceNumericValues(raw);
      // Defense-in-depth: a doc with no `key` isn't a Quonfig Config (e.g. a
      // misplaced JSON Schema). Reject rather than emit an empty-key stub —
      // matches api-delivery loader.go (qfg-uzsl).
      if (!raw.key) {
        throw new Error(`[quonfig] ${path} has empty key — file is not a Quonfig Config`);
      }
      // The directory, not the document, makes a secret (qf1 spec 10.2, 13.7).
      if (subdir === "secrets") {
        raw.type = "secret";
        raw.sendToClientSdk = false;
      }
      configs.push(toConfigResponse(raw, environmentId));
    }
  }

  return {
    configs,
    meta: {
      version: `datadir:${datadir}`,
      environment: environmentId,
    },
  };
}

function resolveEnvironment(quonfigPath: string, environment: string): string {
  if (!environment) {
    throw new Error(
      "[quonfig] Environment required for datadir mode; set the `environment` option or QUONFIG_ENVIRONMENT env var"
    );
  }

  if (!existsSync(quonfigPath)) {
    throw new Error(`[quonfig] Datadir is missing quonfig.json: ${quonfigPath}`);
  }

  const { environments } = JSON.parse(
    readFileSync(quonfigPath, "utf-8")
  ) as QuonfigDatadirEnvironments;

  // If quonfig.json defines a non-empty list, validate that the requested environment is in it
  if (environments.length > 0 && !environments.includes(environment)) {
    throw new Error(
      `[quonfig] Environment "${environment}" not found in workspace; available environments: ${environments.join(", ")}`
    );
  }

  return environment;
}

/** A document from `secrets/`, or why it is skipped (no content in the reason). */
function readSecretDocument(file: string): WorkspaceConfigDocument | string {
  let text: string;
  try {
    text = readFileSync(file, "utf-8");
  } catch {
    return "not a readable file";
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return "not valid JSON";
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    return "not a JSON object";
  }
  const key = (doc as { key?: unknown }).key;
  if (typeof key !== "string" || key === "") {
    return "has no key, so it is not a Quonfig secret";
  }
  // The shape toConfigResponse relies on: `environments` is absent or a list
  // of objects, and `default` is absent or an object.
  const { environments, default: dflt } = doc as { environments?: unknown; default?: unknown };
  if (
    environments !== undefined &&
    (!Array.isArray(environments) ||
      environments.some((e) => e === null || typeof e !== "object" || Array.isArray(e)))
  ) {
    return "its environments are not a list of objects";
  }
  if (dflt !== undefined && (dflt === null || typeof dflt !== "object" || Array.isArray(dflt))) {
    return "its default is not an object";
  }
  return doc as WorkspaceConfigDocument;
}

function toConfigResponse(raw: WorkspaceConfigDocument, environmentId: string): ConfigResponse {
  const environment = raw.environments?.find((candidate) => candidate.id === environmentId);

  return {
    id: raw.id ?? "",
    key: raw.key,
    type: raw.type,
    valueType: raw.valueType,
    sendToClientSdk: effectiveSendToClientSdk(raw.type, raw.sendToClientSdk),
    default: raw.default ?? { rules: [] },
    environment,
  };
}

/**
 * Recursively walk a raw parsed config document and coerce every int/double
 * Value node from a JSON string to a real number.
 *
 * A Value node is any object carrying a `type` of `"int"` or `"double"` and a
 * string `value`. Walking generically (rather than enumerating known call
 * sites) covers `default.rules[].value`, `environment.rules[].value`,
 * `criteria[].valueToMatch`, `weightedValues[].value`, and `variants[]`
 * uniformly — matching sdk-go's `Value.UnmarshalJSON`.
 *
 * On parse failure (`NaN`), the original string is left untouched —
 * passthrough, never throw. Matches the cli's `coerceNumeric`.
 */
function coerceNumericValues(node: unknown): void {
  if (Array.isArray(node)) {
    for (const item of node) {
      coerceNumericValues(item);
    }
    return;
  }

  if (node === null || typeof node !== "object") {
    return;
  }

  const obj = node as Record<string, unknown>;

  if (typeof obj.value === "string" && (obj.type === "int" || obj.type === "double")) {
    const parsed = obj.type === "int" ? parseInt(obj.value, 10) : parseFloat(obj.value);
    if (!Number.isNaN(parsed)) {
      obj.value = parsed;
    }
  }

  for (const key of Object.keys(obj)) {
    coerceNumericValues(obj[key]);
  }
}

function effectiveSendToClientSdk(
  type: WorkspaceConfigDocument["type"],
  raw: boolean | undefined
): boolean {
  if (type === "feature_flag") {
    return true;
  }
  return raw ?? false;
}
