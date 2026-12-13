/**
 * Shared service-layer error carrying the HTTP status a route should answer
 * with. REST handlers translate `ApiError` to `{ error: message }` bodies;
 * the MCP layer (later tasks) surfaces the same message to agents so it
 * stays agent-correctable in both transports.
 */
export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}
