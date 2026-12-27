export class SoundnessViolationError extends Error {
  readonly invariant: string;
  readonly exitCode: number;

  constructor(invariant: string, message: string) {
    super(`soundness violation [${invariant}]: ${message}`);
    this.name = "SoundnessViolationError";
    this.invariant = invariant;
    this.exitCode = 2;
  }
}

export class BoundaryParseError extends Error {
  readonly boundary: string;
  readonly field: string;

  constructor(boundaryOrMessage: string, field?: string, message?: string) {
    const resolvedBoundary = field === undefined ? "input" : boundaryOrMessage;
    const resolvedField = field ?? "payload";
    const resolvedMessage = message ?? boundaryOrMessage;
    super(`boundary parse failure [${resolvedBoundary}:${resolvedField}]: ${resolvedMessage}`);
    this.name = "BoundaryParseError";
    this.boundary = resolvedBoundary;
    this.field = resolvedField;
  }
}

export class SecurityGuardError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "SecurityGuardError";
    this.code = code;
  }
}
