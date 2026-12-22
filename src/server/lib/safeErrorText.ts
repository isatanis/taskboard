/**
 * A log-safe description of a failure. Query errors embed their parameters in
 * the message, so only the underlying driver message or the error name is used.
 */
export function safeErrorText(err: unknown): string {
  if (!(err instanceof Error)) return 'unknown error';
  const cause = err.cause instanceof Error ? err.cause.message : null;
  return cause === null ? err.name : `${err.name}: ${cause}`;
}
