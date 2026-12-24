# Fetch NuGet packages without evaluating the repository

An agent that writes a patch for a .NET repository needs the SDK and the packages before it starts ([ADR 0006](0006-install-locked-packages-before-an-agent-starts.md)). `dotnet restore` evaluates project files, so a pull request under repair could run its own MSBuild targets with open network, in the job that later holds the model credential. So the lock files are read as data. A generated project downloads what they name with [`PackageDownload`](https://learn.microsoft.com/en-us/nuget/consume-packages/packagedownload-functionality), which adds nothing from a package to the build, and each hash is compared with the lock file afterwards. The agent's own build then restores offline.

The agent calls `dotnet` through a small script, because its home folder is read-only and its sandbox blocks [Unix sockets](https://code.claude.com/docs/en/settings-reference#sandbox-network-allowallunixsockets), which MSBuild needs between its processes.

## Considered options

- **Run `dotnet restore` on the repository in the isolation that npm gets.** That limits where code writes, not what it sends or which local sockets it reaches.
- **Allow Unix sockets in the sandbox.** `dotnet test` and parallel builds need them, but the agent could then reach other processes of the same user.
- **Set the variables in the agent's harness.** It would know about .NET, and no variable limits a build to one process.

## Consequences

Host and runtime packs that the SDK itself adds are not in a lock file. They have NuGet's signature check, but no hash here.
