# Diagnosis

Find out why it fails. Start from a reproduction, or from a log or trace in the issue.

- Write down several possible causes, and for each one what you would see if it were true. Rule them out by experiment.
- Prove the cause in both directions: with it the failure appears, without it the failure goes away. If you cannot run the code, the cause is not proven, and the question is at most `inconclusive`, unless the code leaves no other explanation.
- Stop at the first cause that somebody can remove, not at the line that reports the error.

Deliver the cause with the experiment that shows it, and the causes that you ruled out.
