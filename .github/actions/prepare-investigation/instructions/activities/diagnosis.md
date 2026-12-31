# Diagnosis

Find out why it fails. Start from a reproduction, or from a log or trace in the issue.

- Write down several possible causes, and for each one what you would see if it were true.
- Test the one that a single experiment can rule out most cheaply. Change one thing at a time.
- Follow the wrong value back to the first place where it is wrong. The line that reports an error is often not its cause.
- `git bisect` finds the change, if an older commit works. It gives the commit, not yet the reason.
- Prove the cause in both directions: with it the failure appears, without it the failure goes away. If you cannot run the code, the cause is not proven, and the question is at most `inconclusive`, unless the code leaves no other explanation.
- Ask why the cause could get in. Stop at the first cause that somebody can remove.

Deliver the cause with the experiment that shows it, and the causes that you ruled out.
