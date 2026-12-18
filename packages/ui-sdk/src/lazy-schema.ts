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
  let wrappedZod: object | undefined;
  const get = (): T => {
    if (built === undefined) {
      built = build();
      unwrapChildren(built);
    }
    return built;
  };
  const proxy: T = new Proxy({} as T, {
    get(_target, prop) {
      if (prop === UNWRAP) return get();
      const real = get();
      if (prop === "_zod") {
        const realZod = Reflect.get(real, "_zod", real) as
          | {
              def?: { type?: string };
              processJSONSchema?: (
                ctx: {
                  processors?: Record<
                    string,
                    (
                      schema: unknown,
                      ctx: unknown,
                      json: Record<string, unknown>,
                      params: unknown,
                    ) => void
                  >;
                  seen?: Map<unknown, unknown>;
                  metadataRegistry?: {
                    get?: (k: unknown) => Record<string, unknown> | undefined;
                  };
                },
                json: Record<string, unknown>,
                params: unknown,
              ) => void;
            }
          | undefined;
        if (!realZod || typeof realZod !== "object") return realZod;
        if (!wrappedZod) {
          wrappedZod = new Proxy(realZod, {
            get(target, zProp) {
              if (zProp === "processJSONSchema" && typeof target.processJSONSchema === "function") {
                const orig = target.processJSONSchema;
                return (
                  ctx: {
                    processors?: Record<
                      string,
                      (
                        schema: unknown,
                        ctx: unknown,
                        json: Record<string, unknown>,
                        params: unknown,
                      ) => void
                    >;
                    seen?: Map<unknown, unknown>;
                    metadataRegistry?: {
                      get?: (k: unknown) => Record<string, unknown> | undefined;
                    };
                  },
                  json: Record<string, unknown>,
                  params: unknown,
                ) => {
                  // Run Zod's processor with `proxy` as schema identity so
                  // `ctx.seen.get(schema)` (optional/default/catch/readonly/pipe/
                  // record) matches the key registered by `processSchema`.
                  const type = target.def?.type;
                  const processor = type ? ctx?.processors?.[type] : undefined;
                  if (processor) {
                    processor(proxy, ctx, json, params);
                  } else {
                    const seen = ctx?.seen;
                    const proxyEntry = seen?.get(proxy);
                    const hadReal = seen?.has(real) ?? false;
                    const prevReal = seen?.get(real);
                    if (seen && proxyEntry !== undefined && !hadReal) {
                      seen.set(real, proxyEntry);
                    }
                    try {
                      orig.call(target, ctx, json, params);
                    } finally {
                      if (seen && proxyEntry !== undefined && !hadReal) {
                        const updated = seen.get(real);
                        if (updated !== undefined && updated !== proxyEntry) {
                          seen.set(proxy, updated);
                        }
                        seen.delete(real);
                      } else if (seen && hadReal && prevReal !== undefined) {
                        seen.set(real, prevReal);
                      }
                    }
                  }
                  const realMeta = ctx?.metadataRegistry?.get?.(real);
                  if (realMeta && !ctx?.metadataRegistry?.get?.(proxy)) {
                    Object.assign(json, realMeta);
                  }
                };
              }
              const val = Reflect.get(target, zProp, target);
              return typeof val === "function"
                ? (val as (...args: unknown[]) => unknown).bind(target)
                : val;
            },
          });
        }
        return wrappedZod;
      }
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
  return proxy;
}
