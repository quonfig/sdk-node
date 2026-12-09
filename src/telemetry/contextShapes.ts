import type { ContextShape, Contexts, ContextUploadMode, TelemetryEvent } from "../types";
import { contextTelemetryFastPath } from "./fastPath";

/**
 * Collects context shapes (field names + types) for telemetry reporting.
 * `maxDataSize` caps the distinct (contextName, fieldName) pairs per window;
 * a new pair beyond the cap is dropped, existing pairs are untouched (P6).
 */
export class ContextShapeCollector {
  private enabled: boolean;
  private data: Map<string, Record<string, number>> = new Map();
  private maxDataSize: number;
  private fieldCount = 0;

  constructor(contextUploadMode: ContextUploadMode, maxDataSize: number = 10000) {
    this.enabled = contextUploadMode !== "none";
    this.maxDataSize = maxDataSize;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  push(contexts: Contexts): void {
    if (!this.enabled) return;
    if (!contextTelemetryFastPath.enabled) {
      this.pushOriginal(contexts);
      return;
    }

    // Same records, in the same order, as pushOriginal: walk each named
    // context's own enumerable fields, but look the shape up once per context
    // instead of once per field, and read a field's value only when it is new
    // (the common read repeats fields that are already recorded).
    for (const name of Object.keys(contexts)) {
      const ctx = contexts[name] as Record<string, unknown>;
      let shape = this.data.get(name);
      if (
        ctx !== null &&
        typeof ctx === "object" &&
        Object.getPrototypeOf(ctx) === Object.prototype
      ) {
        for (const key in ctx) {
          if (!Object.prototype.hasOwnProperty.call(ctx, key)) continue;
          if (shape !== undefined && shape[key] !== undefined) continue;
          shape = this.record(name, shape, key, ctx[key]);
        }
      } else {
        // Not a plain object (or null/undefined, which throws here exactly as
        // Object.entries does in pushOriginal): the original walk.
        for (const [key, value] of Object.entries(ctx)) {
          if (shape !== undefined && shape[key] !== undefined) continue;
          shape = this.record(name, shape, key, value);
        }
      }
    }
  }

  private record(
    name: string,
    shape: Record<string, number> | undefined,
    key: string,
    value: unknown
  ): Record<string, number> | undefined {
    if (this.fieldCount >= this.maxDataSize) return shape;
    const next = shape ?? {};
    next[key] = fieldTypeForValue(value);
    this.data.set(name, next);
    this.fieldCount++;
    return next;
  }

  /** The original walk, kept for the differential test (fastPath.ts). */
  private pushOriginal(contexts: Contexts): void {
    for (const [name, ctx] of Object.entries(contexts)) {
      for (const [key, value] of Object.entries(ctx)) {
        const shape = this.data.get(name);
        if (shape !== undefined && shape[key] !== undefined) continue;
        if (this.fieldCount >= this.maxDataSize) continue;

        const next = shape ?? {};
        next[key] = fieldTypeForValue(value);
        this.data.set(name, next);
        this.fieldCount++;
      }
    }
  }

  /**
   * Stop recording for the rest of the process and clear buffered data. Called
   * when telemetry is disabled after a 401/403/404 (P3), so nothing aggregates
   * for a dead endpoint.
   */
  disable(): void {
    this.enabled = false;
    this.data.clear();
    this.fieldCount = 0;
  }

  /**
   * Drain collected shapes into a TelemetryEvent, or return undefined if empty.
   */
  drain(): TelemetryEvent | undefined {
    if (this.data.size === 0) return undefined;

    const shapes: ContextShape[] = [];
    this.data.forEach((shape, name) => {
      shapes.push({ name, fieldTypes: shape });
    });

    // Clear data after drain
    this.data.clear();
    this.fieldCount = 0;

    return {
      contextShapes: { shapes },
    };
  }
}

/**
 * Determine the field type number for a context value.
 * Maps to the same type numbers as the prefab SDK:
 *   1 = int, 2 = string, 4 = double, 5 = bool, 10 = string_list
 */
export function fieldTypeForValue(value: unknown): number {
  if (Number.isInteger(value)) return 1;
  if (typeof value === "number") return 4;
  if (typeof value === "boolean") return 5;
  if (Array.isArray(value)) return 10;
  return 2; // string
}
