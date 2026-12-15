/** Immutable views of append-only JSON records. Strings (including images) stay shared. */
const snapshots = new WeakMap<object, object>();
const generations = new WeakMap<object, object>();

function snapshot<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  const cached = snapshots.get(value);
  if (cached) return cached as T;
  const copy = Array.isArray(value) ? value.map(snapshot)
    : Object.fromEntries(Object.entries(value).map(([key, child]) => [key, snapshot(child)]));
  snapshots.set(value, Object.freeze(copy));
  return copy as T;
}

/** Replacing the transcript invalidates its generation. Appending preserves it. */
export function readonlyView<T, U>(items: T[], tools: U[]) {
  const generation = generations.get(items) ?? Object.freeze({});
  generations.set(items, generation);
  return { generation, items: Object.freeze(items.map(snapshot)), tools: snapshot(tools) };
}
