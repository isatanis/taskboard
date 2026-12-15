import type { ManagedErrorCode } from '../../shared/contracts.js';

/**
 * Shared service-layer error carrying the HTTP status a route should
 * answer with. REST handlers translate `ApiError` to `{ error: message }`
 * bodies (unchanged by the optional code); the MCP layer surfaces the
 * message as agent-correctable text and copies `code` — when the throw
 * site sets one — into tool-error metadata so managed clients branch on
 * a stable machine-readable code instead of parsing English text.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code?: ManagedErrorCode;

  constructor(status: number, message: string, code?: ManagedErrorCode) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}
