// Errors whose message and hint are written for the user.

export const UNEXPECTED = 'SubSync hit an unexpected problem.';

export class UserError extends Error {
  /** `status` is the HTTP status, when the error answers a request. */
  constructor(
    readonly code: string,
    message: string,
    readonly hint: string | null = null,
    readonly status?: number,
  ) {
    super(message);
    this.name = new.target.name;
  }
}
