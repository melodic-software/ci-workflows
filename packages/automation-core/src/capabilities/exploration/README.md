# `exploration`

Zero-I/O single-owner repository exploration and `#1456` `verify-existing-fix` evaluation capability.

## Exports

- `evaluateDeterministicExistingFixPrecheck`: deterministic check against merged default-branch commits before launching LLM exploration.
- `evaluateExistingFixPivot`: requires passing command proof before short-circuiting to close; propagates `disclosedLimits`.
- `planExplorationScope` & `renderExplorationComment`: defines single-owner exploration bounds and `<!-- automation-exploration -->` sticky cards.
