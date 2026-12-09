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
 * Context sets the SDK made and keeps to itself: `ownedContexts` output (the
 * client's globalContext, a withContext binding) and `layerContexts` output.
 * Every named context in one of them is a spread copy, so it holds only
 * enumerable data fields, and no caller holds a reference to it. Reading it
 * directly is the same as reading another spread copy of it.
 */
const ownedSets = new WeakSet<Contexts>();

/** `mergeContexts`, marked as SDK-owned for `layerContexts`. Only for a merge
 *  the SDK stores and never hands out. */
export function ownedContexts(...sets: (Contexts | undefined)[]): Contexts {
  const result = mergeContexts(...sets);
  ownedSets.add(result);
  return result;
}

/**
 * The per-read form of `mergeContexts(base, top)`: the same named contexts,
 * in the same key order, with the same "a later named context replaces the
 * whole earlier one" rule, and the same values seen by every lookup.
 *
 * A named context from a set the SDK owns (see `ownedSets`) is used as is:
 * it is already a spread copy nobody else can change. Any other named
 * context (the caller's own objects) is spread-copied exactly as
 * `mergeContexts` does, so getters run once per read, a throwing getter
 * fails the read, and non-enumerable fields stay invisible.
 *
 * Only for a merge that lives for one read (evaluation and the telemetry
 * collectors never write to it or keep it: example contexts are snapshotted).
 * `passOn` marks the result as SDK-owned, for a BoundQuonfig read that hands
 * it straight to the client, which layers the globalContext under it.
 */
export function layerContexts(base: Contexts, top: Contexts | undefined, passOn = false): Contexts {
  const baseOwned = ownedSets.has(base);
  if (top === undefined && baseOwned) return base;

  const result: Contexts = {};
  copyInto(result, base, baseOwned);
  if (top !== undefined) copyInto(result, top, ownedSets.has(top));
  if (passOn) ownedSets.add(result);
  return result;
}

function copyInto(result: Contexts, cs: Contexts, owned: boolean): void {
  for (const name in cs) {
    if (!Object.prototype.hasOwnProperty.call(cs, name)) continue;
    result[name] = owned ? cs[name]! : { ...cs[name] };
  }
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
