// src/errors.js
// One error type for everything the API reports to the browser. Services throw
// HttpError; src/app.js turns it into a JSON response. Anything else that is
// thrown is treated as a bug and reported as a generic 500 so internal details
// (SQL, stack traces) never reach the client.

export class HttpError extends Error {
  /**
   * @param {number} status HTTP status code
   * @param {string} code stable machine-readable code the screens can switch on
   * @param {string} [message] plain-language message safe to show a user
   */
  constructor(status, code, message = code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Postgres unique-violation, e.g. a duplicate label or an existing member. */
export const isUniqueViolation = (err) => err?.code === '23505';
