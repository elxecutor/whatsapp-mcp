import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { errorPayload } from "../core/errors";
import { safeStringify } from "../core/serialize";

export interface JsonResultOptions {
  readonly isError?: boolean;
}

/**
 * JSON tool result. Callers must apply their own output bounds before calling
 * this helper. MCP text content is the interoperable baseline.
 */
export function jsonResult(payload: unknown, options: JsonResultOptions = {}): CallToolResult {
  const result: CallToolResult = {
    content: [{ type: "text", text: safeStringify(payload) }],
  };
  if (options.isError === true) {
    result.isError = true;
  }
  return result;
}

export function okResult(data: unknown): CallToolResult {
  return jsonResult({ ok: true, data });
}

export function errorResult(error: unknown): CallToolResult {
  return jsonResult({ ok: false, error: errorPayload(error) }, { isError: true });
}
