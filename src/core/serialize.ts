/**
 * JSON serialization that cannot throw on cycles, bigints, or exotic values.
 */
export function safeStringify(value: unknown): string {
  const seen = new WeakSet<object>();
  try {
    return JSON.stringify(value, (_key, entry: unknown) => {
      if (typeof entry === "bigint") {
        return entry.toString();
      }
      if (typeof entry === "object" && entry !== null) {
        if (seen.has(entry)) {
          return "[Circular]";
        }
        seen.add(entry);
      }
      return entry;
    });
  } catch {
    return JSON.stringify({ serializationError: true });
  }
}
