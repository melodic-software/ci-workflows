# `architecture-scanning`

Zero-I/O vertical-slice isolation and module boundary validator.

## Exports

- `evaluateArchitectureBoundaries`: verifies zero cross-slice capability imports, zero deep parent-directory traversals, zero `factory-core` imports, and `<= 400 LOC` module budgets.
