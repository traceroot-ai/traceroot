/**
 * Whether an SMTP send failed for good: the server answered with a 5xx reply
 * (a rejected recipient or message), so sending the same email again cannot
 * succeed. Anything else (a timeout, a dropped connection, a 4xx) may.
 */
export function isPermanentEmailError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "responseCode" in error &&
    typeof error.responseCode === "number" &&
    error.responseCode >= 500
  );
}
