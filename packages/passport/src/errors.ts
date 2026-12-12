import type { PassportCode } from "./types.js";

export class PassportError extends Error {
  constructor(public readonly code: PassportCode, message: string) {
    super(message);
    this.name = "PassportError";
  }
}

/** A response was accepted (its status and headers arrived) but its body could not be read to the end. */
export class ResponseBodyError extends PassportError {
  readonly afterResponse = true;
  constructor(message: string) {
    super("NETWORK_ERROR", message);
    this.name = "ResponseBodyError";
  }
}
