import type { ContextValue, Contexts } from "./types";

/**
 * A property name split at its first dot: [contextName, key]. A name with no
 * dot is looked up in the unnamed ("") context.
 */
type SplitName = readonly [string, string];

// Property names come from installed configs (criteria, hashByPropertyName),
// so the set is small and stable. The split is computed once per name instead
// of slicing two new strings on every criterion of every evaluation. The cap
// only guards against an unbounded stream of distinct names.
const SPLIT_CACHE_MAX = 10_000;
const splitCache = new Map<string, SplitName>();

function splitPropertyName(propertyName: string): SplitName {
  let split = splitCache.get(propertyName);
  if (split === undefined) {
    const dotIndex = propertyName.indexOf(".");
    split =
      dotIndex === -1
        ? ["", propertyName]
        : [propertyName.slice(0, dotIndex), propertyName.slice(dotIndex + 1)];
    if (splitCache.size >= SPLIT_CACHE_MAX) splitCache.clear();
    splitCache.set(propertyName, split);
  }
  return split;
}

/**
 * Look up a property value from contexts using dotted notation.
 * "user.email" -> contexts["user"]["email"]
 * If there is no dot, look up in the unnamed ("") context: "domain" -> contexts[""]["domain"]
 */
export function contextLookup(
  contexts: Contexts,
  propertyName: string | undefined
): ContextValue | undefined {
  if (propertyName === undefined) {
    return undefined;
  }

  const split = splitPropertyName(propertyName);
  const key = split[1];

  const ctx = contexts[split[0]];
  if (ctx === undefined) {
    return undefined;
  }

  return ctx[key];
}

/**
 * Merge multiple context sets, oldest tier first. A named context in a later set
 * REPLACES the whole same-named context from earlier sets: the earlier set's
 * attributes in that context are dropped, not merged property by property.
 * Named contexts a later set does not mention survive unchanged.
 *
 * This is the documented rule (docs: concepts/context, "Adding to and Merging
 * Contexts") and it applies to every tier: dev context + globalContext,
 * globalContext + per-call (JIT) contexts, withContext/inContext, and nesting.
 */
export function mergeContexts(...sets: (Contexts | undefined)[]): Contexts {
  const result: Contexts = {};

  for (const cs of sets) {
    if (cs === undefined) {
      continue;
    }

    for (const [name, ctx] of Object.entries(cs)) {
      result[name] = { ...ctx };
    }
  }

  return result;
}

/**
 * Get context value with support for magic properties.
 * "prefab.current-time" and "quonfig.current-time" return current UTC millis.
 */
export function getContextValue(
  contexts: Contexts,
  propertyName: string
): { value: any; exists: boolean } {
  // Handle magic current-time properties
  if (
    propertyName === "prefab.current-time" ||
    propertyName === "quonfig.current-time" ||
    propertyName === "reforge.current-time"
  ) {
    return { value: Date.now(), exists: true };
  }

  const value = contextLookup(contexts, propertyName);
  return { value, exists: value !== undefined && value !== null };
}
