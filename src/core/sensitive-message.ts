/**
 * Known cryptographic fields are never useful to MCP message readers. This is
 * intentionally conservative; unknown protocol structures still need review
 * before the corresponding feature is considered live-verified.
 */
const SENSITIVE_KEYS = new Set([
  "messagesecret",
  "messagecontextinfo",
  "messageaddoncontextinfo",
  "mediakey",
  "ephemeralsharedsecret",
  "senderkeydistributionmessage",
  "privatekey",
  "signingkey",
  "auth",
  "credentials",
  "password",
  "token",
  "secret",
  "sessionkey",
  "senderkey",
]);

function sensitiveKey(key: string): boolean {
  return SENSITIVE_KEYS.has(key.replace(/[_-]/g, "").toLowerCase());
}

function binaryValue(value: unknown): boolean {
  if (value instanceof Uint8Array) return true;
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    value.type === "Buffer" &&
    "data" in value
  );
}

/** True when a snapshot contains protocol secrets or raw binary data. */
export function containsSensitiveMessageFields(value: unknown): boolean {
  const pending: unknown[] = [value];
  const visited = new WeakSet<object>();
  while (pending.length > 0) {
    const item = pending.pop();
    if (!item || typeof item !== "object") continue;
    if (binaryValue(item)) return true;
    if (visited.has(item)) return true;
    visited.add(item);
    for (const [key, child] of Object.entries(item)) {
      if ((sensitiveKey(key) && child !== null && child !== undefined) || binaryValue(child))
        return true;
      if (child && typeof child === "object") pending.push(child);
    }
  }
  return false;
}

/** Redact known secret-bearing fields in a freshly parsed JSON object. */
export function redactSensitiveMessageFields(value: unknown): boolean {
  const pending: unknown[] = [value];
  let redacted = false;
  while (pending.length > 0) {
    const item = pending.pop();
    if (!item || typeof item !== "object") continue;
    for (const [key, child] of Object.entries(item)) {
      if ((sensitiveKey(key) && child !== null && child !== undefined) || binaryValue(child)) {
        Object.defineProperty(item, key, {
          value: "[REDACTED]",
          writable: true,
          enumerable: true,
          configurable: true,
        });
        redacted = true;
      } else if (child && typeof child === "object") {
        pending.push(child);
      }
    }
  }
  return redacted;
}
