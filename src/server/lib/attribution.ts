/**
 * Calling MCP token identity for audit attribution (TB-9 v1).
 *
 * Carries ONLY the token's public `id`/`name` — the narrowed identity
 * `requireMcpToken` sets on the request context. The token hash and
 * plaintext must never be placed on an actor or an activity payload.
 */
export interface AgentTokenActor {
  tokenId: number;
  tokenName: string;
}

/**
 * Activity-payload fragment recording who performed a mutation. Flat
 * `agentTokenId`/`agentTokenName` keys sit alongside each activity kind's
 * own fields (jsonb payload — no schema change); callers without a token
 * actor (REST session auth, webhooks) omit the keys entirely, so their
 * payloads stay exactly as before.
 */
export function agentTokenAttribution(
  actor: AgentTokenActor | undefined,
): Record<string, unknown> {
  return actor ? { agentTokenId: actor.tokenId, agentTokenName: actor.tokenName } : {};
}
