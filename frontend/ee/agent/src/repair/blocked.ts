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
