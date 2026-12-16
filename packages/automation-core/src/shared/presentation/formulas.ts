const FORMULA_COMMANDS = new Set(
  "alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa lambda mu nu xi pi rho sigma tau upsilon phi varphi chi psi omega Gamma Delta Theta Lambda Xi Pi Sigma Phi Psi Omega frac dfrac tfrac sqrt sum prod int lim log ln exp sin cos tan min max arg det gcd mod bmod pmod cdot times div pm mp le leq ge geq lt gt ne neq approx equiv sim propto to mapsto rightarrow leftarrow Rightarrow Leftarrow iff implies infty partial nabla binom over LaTeX TeX in notin subset subseteq cup cap emptyset forall exists neg land lor text mathrm mathbf mathbb mathcal mathit operatorname left right lfloor rfloor lceil rceil langle rangle mid hat bar vec tilde overline underline ldots cdots dots quad begin end".split(
    " ",
  ),
);

const CHARACTER_REFERENCE = /&(?!(?:lt|gt|amp);)(?:#|[a-z][a-z0-9]{0,30};)/iu;

/** Whether a formula may hide text with a command that is not listed, a character reference or a comment. */
const mayHideText = (formula: string): boolean => {
  const rest = formula.replace(
    /\\(?:([a-z]+)|\\(?!\*?[ \t\n]*\[)|[{}_%$&#|,;: ])/giu,
    (command, name) =>
      name === undefined || FORMULA_COMMANDS.has(name) ? " " : command,
  );
  return /[\\%]/u.test(rest) || CHARACTER_REFERENCE.test(formula);
};

/**
 * GitHub's plain text has every formula between dollar signs, whatever its
 * Markdown was. Other text between dollar signs counts too: nothing in the
 * plain text tells it apart for certain.
 */
export const hasHidingFormula = (shown: string): boolean =>
  shown.split("$$").slice(1, -1).some(mayHideText) ||
  shown
    .split("$")
    .slice(1, -1)
    .some((part) => !/\n[ \t]*\n/u.test(part) && mayHideText(part));
