# Install locked packages before an agent starts

An agent that writes a patch must run the repository's tests, and most tests need packages. Its sandbox reaches only GitHub. So `_execute-agent.yml` installs what the lock file at the repository root names, just before the agent starts and before a step holds the model credential. The command is fixed here: no install scripts, only the public registry, no credential in its environment, and write access only to the checkout and its own temporary folder. Each package manager is one script in the `install-agent-packages` action, with a check of its lock file and an install command that runs no code from the checkout or from a package. This record covers npm. .NET is in [ADR 0007](0007-fetch-nuget-packages-without-evaluating-the-repository.md).

A pull request under repair writes the files that the install reads, and a package can hold any file. So three limits are not a formality:

- **Where it writes.** A folder in the checkout can be a link, and npm deletes and writes files behind it. Outside the checkout that could plant a program that a later step runs beside the model credential. Inside it could empty the agent's context or delete source files.
- **What it reads.** A `.npmrc` in the checkout can send a scope to another registry, so npm does not see it. Nor does it see `npm-shrinkwrap.json`, which it would prefer to the lock file that is checked. The lock file and `package.json` must pass `package-policy.mjs`, the rules of the static analysis check: an address in the public registry and a sha512 hash for every package. npm records neither for a bundled package. So it passes only when the package around it has both and lists it in `bundleDependencies`, or when it lies inside such a bundled package: that hash covers it, and npm downloads nothing in its place. npm also treats as bundled what a bundled package needs ([`getBundler` in arborist](https://github.com/npm/cli/blob/v11.21.3/workspaces/arborist/lib/node.js#L517)), but it decides that from the unpacked files, which the lock file does not show. Such an entry is refused, because npm might download it without a hash. The `package.json` of a workspace is not checked: npm's `allow-*` settings refuse a Git repository, an address or a path there. So an npm that does not know these settings is not used.
- **What it leaves behind.** Git runs commands that the configuration of a nested repository names. So a package with its own `.git` fails the install, and the `.git` is deleted before git runs again.

## What a package can still do

The check reads the lock file, not the packages. A locked package can hold the folder of another package that it does not list as bundled, or its own `npm-shrinkwrap.json`. Then npm can ask the public registry for what these name, by name and version and without a hash. The hash of the locked package covers the names, not what the registry sends.

These limits hold for the install. After it, a package's code runs in the agent's shell as soon as the agent runs the tests. It can do there what the agent can do: read and change the checkout, so it can also change the patch, and reach GitHub. The hash only proves that the code is what the lock file names, not that it is harmless.

- The agent's shell does not get the model credential. Code there can write git data that would run commands, so the adapter and the patch export must read the checkout without its git configuration ([#2049](https://github.com/melodic-software/ci-workflows/pull/2049), [#2089](https://github.com/melodic-software/ci-workflows/pull/2089)).
- The patch is untrusted, as it already was: text that the agent reads can steer it too. Another job publishes it, and the checks and reviews of the pull request judge the result. Nothing marks which lines came from a package.

## Considered options

- **Use the installer of the static analysis check too.** `package-deps.mjs` installs what the base branch locks, because it must not trust the pull request. An agent needs what its own checkout locks.
- **Open the package registry to the agent.** Text from outsiders can steer an agent, and a registry also accepts uploads, so this would be one more way out for what the agent read. It could also bring any package, minutes old, into the patch.
- **A setup command in `automation.json`, as mutation tests have.** It would run any shell text outside the sandbox, in the job that later holds the model credential. For a pull request under repair, that text would come from the pull request.
- **Add packages to `checks.tools`.** Those are single tools from a fixed list, installed outside the checkout, and the run goes on when one fails.
- **Keep the npm cache between runs.** A restore took [1.7 seconds](https://github.com/melodic-software/games/actions/runs/51528298708) and saved almost none: the install took 2.5 seconds after it and [2.7 seconds without it](https://github.com/melodic-software/games/actions/runs/51493556229). Every caller of these lanes also sets `cache-mode: none`, and GitHub does not start a called workflow that asks for more.

## Consequences

- An agent cannot add a dependency or let npm write the lock file, because it does not reach the registry. That needs a session or a pull request from somewhere else.
- When the install fails, the lane stops before it uses the model. `unblock-pull-request` goes on without packages and lists the problem in its result, because the lock file may be why the pull request is blocked. There it can still edit by hand, for example settle a merge conflict or take back a wrong change in `package.json`. When npm would have to write the lock file, it answers `needs-session`.
- A lock file with a bundled package that the package around it does not list fails the install. The `npm` package is one that brings such entries, so a repository that depends on it gets no packages here.
- A lock file that names a Git repository, another host or a private registry fails the install. So does a repository that tracks a link in a `node_modules` folder.
- npm makes the `bin` files of a workspace executable and gives their first line an LF end. When that changes a tracked file, the install fails, names the file and restores it. The repository has to commit the file that way once.
- A package that builds itself in an install script stays unbuilt.
- Lock files in subfolders are not installed.
