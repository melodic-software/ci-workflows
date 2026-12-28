# Install locked packages before an agent starts

Agents writing patches or verifying specs must run tests, while their sandbox blocks package registries. Before the agent starts and before any step holds model credentials, a fixed pre-agent step installs tracked npm, .NET, Python, and Go lock files. Each installer reads lock files as data, fetches hash-verified packages from public registries only, isolates writes, and runs no repository build targets or package scripts.

## Considered options

- **Reuse the base-branch installer.** Locks to the base branch; an agent needs its checkout's lock files.
- **Open registries to the agent.** Prompt injection could exfiltrate data via uploads or pull unvetted packages.
- **Run repository setup hooks.** Pull requests could run arbitrary shell commands outside the sandbox before credentials load.
- **Run native restore under filesystem isolation.** Untrusted build files can still reach network or local sockets.
- **Allow Unix sockets in the sandbox.** `dotnet test` and `dotnet format` need them, but they reach other processes of the same user.
- **Cache packages across runs.** Saved negligible time and conflicts with these lanes' no-cache boundary.

## Consequences

- Agents cannot add dependencies or update lock files without an external session.
- Package code still executes during agent tests and can affect the patch.
- Install failures halt most lanes; unblocking continues without packages to repair broken manifests.
- Lifecycle scripts and private feeds are unsupported; lock-omitted SDK packs skip local hash checks and rely on NuGet's default `signatureValidationMode=accept`.
