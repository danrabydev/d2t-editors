/**
 * Signals that a synchronous compile needs a file the async host has not read yet.
 * The driver reads it and runs the compile again. Desktop compiles never throw this.
 */

export class ReadSuspend {
  readonly resource: string;
  constructor(resource: string) {
    this.resource = resource;
  }
}

export function isReadSuspend(err: unknown): err is ReadSuspend {
  return err instanceof ReadSuspend;
}
