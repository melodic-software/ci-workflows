# Codebase exploration

Find out how the system works, and why it is so.

- Start where the behavior enters: a command, a route, an event or a test. Follow it to the place that decides.
- Read the whole function before you make a claim about it, and also its callers and tests.
- Ask the history why: `git log -S'<text>'`, `git log -L :<function>:<file>` and `git blame`. The message of a commit gives the intent, the code gives the fact.
- Look for a second place that does the same, and for a setting that changes the behavior.
- A name or a comment is a hint, not evidence. Where it is cheap, run the code to confirm what you read.

Deliver findings with file and line. Say what you searched for and did not find.
