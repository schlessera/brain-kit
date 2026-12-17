const UNWRAP = Symbol.for("brain-kit.lazySchema.unwrap");

/** Return the underlying real Zod schema when `value` is a `lazySchema` proxy. */
export function unwrapSchema<T>(value: T): T {
  if (value !== null && (typeof value === "object" || typeof value === "function")) {
    const unwrapped = (value as Record<PropertyKey, unknown>)[UNWRAP];
    if (unwrapped !== undefined) return unwrapped as T;
  }
  return value;
}

const ARRAY_DEF_KEYS = ["options", "items"] as const;
const SINGLE_DEF_KEYS = [
  "element",
  "innerType",
  "valueType",
  "keyType",
  "in",
  "out",
  "left",
  "right",
  "rest",
] as const;

function unwrapChildren(value: unknown, seen = new Set<unknown>()): void {
  if (!value || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  const record = value as Record<string, unknown>;
  const zod = record._zod as { def?: Record<string, unknown> } | undefined;
  const def = zod?.def;
  if (!def) {
    // Plain shape dictionary (e.g. `{ field: schema }`) used in object spreads.
    for (const key of Object.keys(record)) {
      const next = unwrapSchema(record[key]);
      if (next !== record[key]) record[key] = next;
      unwrapChildren(next, seen);
    }
    return;
  }
  if (def.shape && typeof def.shape === "object") {
    const shape = def.shape as Record<string, unknown>;
    for (const key of Object.keys(shape)) {
      const next = unwrapSchema(shape[key]);
      if (next !== shape[key]) shape[key] = next;
      unwrapChildren(next, seen);
    }
  }
  for (const key of ARRAY_DEF_KEYS) {
    const list = def[key];
    if (Array.isArray(list)) {
      for (let i = 0; i < list.length; i++) {
        const next = unwrapSchema(list[i]);
        if (next !== list[i]) list[i] = next;
        unwrapChildren(next, seen);
      }
    }
  }
  for (const key of SINGLE_DEF_KEYS) {
    const child = def[key];
    if (child !== undefined) {
      const next = unwrapSchema(child);
      if (next !== child) def[key] = next;
      unwrapChildren(next, seen);
    }
  }
}

/**
 * Defers Zod schema construction until the schema is first accessed, while
 * keeping its exact static and runtime shape (`.safeParse`, `.shape`,
 * `.options`, `z.toJSONSchema`, `instanceof z.ZodType`, and `~standard`).
 *
 * Call sites annotate `/* @__PURE__ * / lazySchema(() => ...)` so bundlers
 * can also tree-shake unused schemas out of client bundles.
 */
export function lazySchema<T extends object>(build: () => T): T {
  let built: T | undefined;
  const get = (): T => {
    if (built === undefined) {
      built = build();
      unwrapChildren(built);
    }
    return built;
  };
  return new Proxy({} as T, {
    get(_target, prop) {
      if (prop === UNWRAP) return get();
      const real = get();
      const value = Reflect.get(real, prop, real);
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(real)
        : value;
    },
    set(_target, prop, value) {
      const real = get();
      return Reflect.set(real, prop, value, real);
    },
    defineProperty(_target, prop, attributes) {
      return Reflect.defineProperty(get(), prop, attributes);
    },
    deleteProperty(_target, prop) {
      return Reflect.deleteProperty(get(), prop);
    },
    has(_target, prop) {
      return prop === UNWRAP || prop in get();
    },
    ownKeys() {
      return Reflect.ownKeys(get());
    },
    getOwnPropertyDescriptor(_target, prop) {
      const desc = Reflect.getOwnPropertyDescriptor(get(), prop);
      return desc ? { ...desc, configurable: true } : undefined;
    },
    getPrototypeOf() {
      return Reflect.getPrototypeOf(get());
    },
  });
}
