# Reproduction

Find out whether the reported failure happens on demand.

- Use the version, the settings and the steps of the report. Write down each difference that you cannot avoid.
- Look for the failure itself, with the same message or the same wrong value. Another error is not a reproduction.
- Make it small: remove steps and input until every remaining part is needed. A failing test is best.
- Run it at least three times. If it fails only sometimes, give the rate.
- Run a case that has to pass, so that a broken setup does not look like the failure.

Deliver the failing test or the steps, with the output. If it does not fail, deliver "not reproduced" and everything that you tried.
