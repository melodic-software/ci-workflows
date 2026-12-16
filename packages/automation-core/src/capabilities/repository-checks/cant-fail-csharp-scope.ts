/**
 * The scopes `cant-fail-csharp.ts` reads a C# test method into, and how an
 * assertion or a jump in one affects the scopes around it.
 * Zero filesystem, process, or network imports.
 */

export type ScopeKind =
  | "block"
  | "catch"
  | "else"
  | "finally"
  | "fn"
  | "if"
  | "loop"
  | "switch"
  | "try";

/** A block, or the body of an `if` or `else` that has no braces. */
export class Scope {
  readonly kind: ScopeKind;
  readonly parent: Scope | null;
  readonly braced: boolean;
  /** Its closing brace ends a statement, unlike a lambda or an initializer. */
  readonly isStatement: boolean;
  /** For an `else`: every earlier branch of the chain asserts. */
  readonly earlierAssert: boolean;
  /** Assertions read before this scope opened. */
  readonly assertionsBefore: number;
  /** What `return`, `continue` and `break` leave; null when nothing tracked. */
  fn: Scope | null;
  loop: Scope | null;
  breaks: Scope | null;
  /** An assertion runs whenever this scope runs to its end. */
  asserts = false;
  /** A jump may skip the rest of this scope. */
  skipped = false;
  /** Labels of forward `goto`s out of this scope; the scope runs again from the label. */
  readonly pendingLabels = new Set<string>();
  /** For a `try`, `catch` or `finally`: which `try` statement it belongs to. */
  tryIndex: number | null = null;
  /** The last `try` statement read in this scope, which a `catch` or `finally` continues. */
  lastTry: number | null = null;
  /** A `try` or `catch` whose `finally` asserts: every way out of it asserts. */
  exitAsserts = false;
  /** The current statement, without the contents of its parentheses. */
  text = "";
  line = 0;
  parens = 0;
  isDelegate = false;
  /** The last statement head tested as a local function, and the result. */
  testedHead = "";
  isLocalFunction = false;
  /** The kind of body that the statement's header announced. */
  body: ScopeKind | null = null;
  /** Set right after an `if` branch, while an `else` may follow. */
  branchAsserts: boolean | null = null;
  /** A body without braces is complete, unless an `else` follows. */
  ended = false;

  constructor(
    kind: ScopeKind,
    parent: Scope | null,
    assertionsBefore: number,
    braced = true,
    isStatement = true,
  ) {
    const outer = kind === "fn" ? null : parent;
    this.kind = kind;
    this.parent = parent;
    this.braced = braced;
    this.isStatement = isStatement;
    this.earlierAssert = parent?.branchAsserts ?? false;
    this.assertionsBefore = assertionsBefore;
    this.fn = outer?.fn ?? null;
    this.loop = outer?.loop ?? null;
    this.breaks = kind === "switch" ? null : (outer?.breaks ?? null);
    if (outer === null) this.fn = this;
    if (kind === "loop") {
      this.loop = this;
      this.breaks = this;
    }
  }
}

/** Bodies that run only on some paths: a branch, or a `catch` that runs on a throw. */
const CONDITIONAL_KINDS: ReadonlySet<ScopeKind> = new Set([
  "catch",
  "else",
  "if",
]);

/** An assertion also always runs in the scopes around it, up to a conditional body. */
export function markAsserts(from: Scope): void {
  for (let scope: Scope | null = from; scope !== null; scope = scope.parent) {
    if (scope.asserts || isSkipped(scope)) return;
    scope.asserts = true;
    if (CONDITIONAL_KINDS.has(scope.kind)) return;
  }
}

/**
 * Ends the current statement of `scope`; `inner` is the block that ended it.
 * A block that hasn't asserted hands its unreached `goto` labels outward; a function never does.
 */
export function endStatement(scope: Scope, inner: Scope | null): void {
  if (inner?.kind === "try") scope.lastTry = inner.tryIndex;
  if (
    inner !== null &&
    inner.kind !== "fn" &&
    !inner.asserts &&
    !inner.exitAsserts
  ) {
    for (const label of inner.pendingLabels) scope.pendingLabels.add(label);
  }
  if (inner?.kind === "else" && inner.earlierAssert && inner.asserts) {
    markAsserts(scope);
  }
  scope.branchAsserts = inner?.kind === "if" ? inner.asserts : null;
  scope.text = "";
  scope.body = null;
  scope.isDelegate = false;
  scope.ended = !scope.braced;
}

function isSkipped(scope: Scope): boolean {
  return scope.skipped || scope.pendingLabels.size > 0;
}

/**
 * The scope a forward `goto` skips the rest of: its loop or function, or a
 * `finally` around it, which a `goto` can't leave, so the label lies inside.
 */
function gotoTarget(scope: Scope): Scope | null {
  for (let s: Scope | null = scope; s !== null; s = s.parent) {
    if (s.kind === "finally" || s === s.loop || s === s.fn) return s;
  }
  return null;
}

/** The scope that a jump statement leaves, or null for any other statement. */
export function jumpTarget(
  scope: Scope,
  text: string,
  isForwardGoto: boolean,
): Scope | null {
  if (/^return\b/u.test(text)) return scope.fn;
  if (isForwardGoto) return gotoTarget(scope);
  if (text === "continue") return scope.loop;
  return text === "break" ? scope.breaks : null;
}

/**
 * Whether an assertion always runs on the way from `from` to a jump out of
 * `target`: one already read, or a `finally` the jump leaves through.
 */
export function assertsOnPath(from: Scope, target: Scope): boolean {
  for (let scope: Scope | null = from; scope !== null; scope = scope.parent) {
    if (scope.asserts || scope.exitAsserts) return true;
    if (scope === target) return false;
  }
  return false;
}
