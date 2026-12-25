/**
 * The scopes every one of a connection's consents grants.
 *
 * A user can hold more than one consent for the same assistant and project. A
 * connection may do only what all of them allow, so one narrower consent
 * narrows the whole connection. The live grant check answers this to the
 * backend, and Connected assistants labels each connection with it, so the two
 * can't disagree.
 */
export function sharedConsentScopes(consents: readonly { scopes: readonly string[] }[]): string[] {
  const [first, ...rest] = consents;
  if (!first) return [];
  return first.scopes.filter((scope) => rest.every((consent) => consent.scopes.includes(scope)));
}
