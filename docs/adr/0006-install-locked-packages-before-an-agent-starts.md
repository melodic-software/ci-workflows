# Install locked packages before an agent starts

An agent that writes a patch must run the repository's tests, and most tests need packages. Its sandbox reaches only GitHub. So `_execute-agent.yml` installs what the lock file at the repository root names, just before the agent starts and before a step holds the model credential. The command is fixed here: no install scripts, only the public registry, no credential in its environment, and write access only to the checkout and its own temporary folder. npm is the first package manager. Another one is one more branch in `agent-stage-install-packages.sh`: its lock file, a check of that file, the folder it fills, the settings files to hide, and an install command that runs no code from a package.

A pull request under repair writes the files that the install reads, and a package can hold any file. So three limits are not a formality:

- **Where it writes.** A folder in the checkout can be a link, and npm deletes and writes files behind it. Outside the checkout that could plant a program that a later step runs beside the model credential. Inside it could empty the agent's context or delete source files.
- **What it reads.** A `.npmrc` in the checkout can send a scope to another registry, so npm does not see it. Nor does it see `npm-shrinkwrap.json`, which it would prefer to the lock file that is checked. The lock file and `package.json` must pass `package-policy.mjs`, the rules of the static analysis check: an address in the public registry and a sha512 hash for every package.
- **What it leaves behind.** Git runs commands that the configuration of a nested repository names. So a package with its own `.git` fails the install, and the `.git` is deleted before git runs again.

## Considered options

- **Use the installer of the static analysis check too.** `package-deps.mjs` installs what the base branch locks, because it must not trust the pull request. An agent needs what its own checkout locks.
- **Open the package registry to the agent.** Text from outsiders can steer an agent, and a registry also accepts uploads, so this would be one more way out for what the agent read. It could also bring any package, minutes old, into the patch.
- **A setup command in `automation.json`, as mutation tests have.** It would run any shell text outside the sandbox, in the job that later holds the model credential. For a pull request under repair, that text would come from the pull request.
- **Add packages to `checks.tools`.** Those are single tools from a fixed list, installed outside the checkout, and the run goes on when one fails.
- **Keep the npm cache between runs.** A restore took [1.7 seconds](https://github.com/melodic-software/games/actions/runs/51528298708) and saved almost none: the install took 2.5 seconds after it and [2.7 seconds without it](https://github.com/melodic-software/games/actions/runs/51493556229). Every caller of these lanes also sets `cache-mode: none`, and GitHub does not start a called workflow that asks for more.

## Consequences

- An agent cannot add a dependency or repair a lock file. That needs its own pull request from somewhere else.
- When the install fails, the lane stops before it uses the model. `unblock-pull-request` goes on without packages, because the lock file may be what it was called to repair, and lists the problem in its result.
- A lock file that names a Git repository, another host or a private registry fails the install. So does a repository that tracks a link in a `node_modules` folder.
- A package that builds itself in an install script stays unbuilt.
- Lock files in subfolders are not installed.
