import type { MediaApplication } from "../applications.js";

/**
 * A profile member asked for an operation the application is described for
 * but not yet served by.
 *
 * Each operation's support list refuses such an application before anything
 * is read, so reaching one of these means a list and a profile disagree. It is
 * still reported as the unsupported capability it is, rather than answered
 * with a request built from another application's shape.
 */
export class UnservedOperationError extends Error {
  readonly application: MediaApplication;

  constructor(application: MediaApplication, operation: string) {
    super(`${application}: ${operation} is not available on this application`);
    this.name = "UnservedOperationError";
    this.application = application;
  }
}
