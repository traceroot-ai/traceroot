/**
 * The one error type for "the attempt is blocked, with this reason". Each step
 * of preparing an attempt (source, install, start checks) throws a subclass with
 * its own reason codes, and callers map any of them to a blocked outcome
 * without knowing which step failed.
 */
export class RepairBlocked<R extends string = string> extends Error {
  constructor(
    readonly reason: R,
    message: string,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/**
 * An unchecked JSON value, named for an error message: a number or string as
 * written (shortened), anything else by its type. Writing out a deeply nested
 * value would overflow the stack.
 */
export function describeJson(value: unknown): string {
  if (typeof value === "number" || typeof value === "string") {
    return JSON.stringify(value).slice(0, 40);
  }
  return value === null ? "null" : typeof value;
}
