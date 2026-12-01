# Easy Push

Review changes and push them without the terminal.

Easy Push shows the files that changed, lets you choose what to push, creates a commit, and sends it to your Git remote.

It is intentionally small:

- review changed files with a read-only diff preview
- push the current file, selected files, or all changes
- select all changes or clear the selection, with a selected count
- see push progress and the last successful push time
- use a custom commit message or an automatic local backup timestamp
- edit the commit message before pushing
- choose the branch to push to
- push pending local commits
- see file status markers in the file explorer
- set up a remote from inside Obsidian

No accounts, sync service, telemetry, backend, or GitHub-specific API. It only runs local `git` commands in your vault.

Set up the git remote:
![](assets/1.png)

Just provide git clone link:
![](assets/2.png)

Review status on the right and left sidebars:
![](assets/3.png)

## Setup

Create an empty repository on GitHub, GitLab, Bitbucket, Gitea, Forgejo, or any normal Git host.

In Obsidian, run:

```text
Easy Push: Set up Easy Push
```

Paste the remote URL, then push from the ribbon icon, sidebar view, command palette, or file context menu.

If your vault is already a Git repository, Easy Push uses it. If not, it initializes one for you.

## Status Colors

In the file explorer:

- a slim green marker means the file is already pushed
- a slim red marker means the file has local changes or belongs to an unpushed commit

Markers are shown on files by default. A setting can add red dots to folders that contain files ready to push.

Easy Push hides the vault's configured Obsidian settings folder, common local files such as `.trash/`, `.DS_Store`, `.git/`, and `.vscode/`, and files ignored by Git.

## Notes

Easy Push is desktop-only. Obsidian mobile does not expose the local shell environment needed to run Git.

The plugin works with any Git remote that your local `git` command can push to.

When pushing to a non-default branch that already exists locally, Easy Push warns before continuing and recommends a fresh branch name. It does not fetch, merge, delete branches, or resolve conflicts for you.

## Commit messages

In settings, choose **Custom message** to keep a fixed default or **Backup timestamp** for messages such as `vault backup: 2026-01-31 17:25:29`. Edit the **Date format** field to choose how the timestamp looks; its live preview sits beneath the message selector. The default is `YYYY-MM-DD HH:mm:ss`; for example, `DD.MM.YYYY HH:mm` produces `31.01.2026 17:25`. Standard Moment date tokens and bracketed literal text are supported. Timestamps use local time when you confirm each push. You can edit either message in the push dialog without changing the saved default. Switching modes preserves your custom message.

## Reviewing changes

Hover over a changed file and click the diff icon, or click a filename in the push confirmation dialog. The preview compares the current file with the latest local commit, including staged and unstaged changes. New files appear as additions. It never stages or edits files. Binary files show a summary, and large previews are shortened.

Push controls and selection are disabled while a push is running. The sidebar keeps showing progress during background refreshes and records the last successful push made through Easy Push. Older pushes made before this feature or outside Easy Push are not included.

## When Git is busy

Easy Push prevents overlapping push/setup operations and runs background status checks without taking optional Git locks. If another operation temporarily locks the index, the blocked command retries automatically for about six seconds.

If the lock persists, Easy Push pauses with **Retry** and **Cancel push**. On macOS and Linux, an old lock can also be removed from this dialog after checking for running Git operations and open file handles. Removal requires your click and rechecks that the file is unchanged. If these checks cannot run, removal stays unavailable. Close Git operations on other devices syncing the vault before removing a leftover lock.

Recovery continues the blocked command; it does not repeat the entire push or create another commit. Cancelling keeps your files and any commit already created locally.

## Security

Easy Push is desktop-only because it launches your installed Git executable using Node.js `execFile()` and `spawn()`. It passes arguments directly to Git without a shell and uses the detected repository as the working directory. Inherited overrides for the repository, worktree, index, and command-line Git configuration are cleared. File selections use literal Git paths.

Node.js filesystem access is used to verify local directories and Git installations, read new files for the diff preview, and inspect Git's index lock. Removing a verified stale lock requires an explicit click. Linked Git worktrees may store their lock outside the vault, in their own Git metadata directory.

Use repositories, Git executables, and remotes you trust. Git still uses your normal authentication and repository configuration, including configured hooks and helpers. Git handles all remote traffic.

## Manual Installation

Copy these files into:

```text
VaultFolder/.obsidian/plugins/easy-push/
```

Files:

```text
main.js
manifest.json
styles.css
```

Then enable **Easy Push** in Obsidian’s Community Plugins settings.

## Development

```sh
npm ci
npm run build
npm test
npm run validate:release
```

For watch mode:

```sh
npm run dev
```

## Releasing a version

1. Start with a clean working tree on `main`. Update `minAppVersion` in `manifest.json` first if compatibility changes, and commit that change. Run `npm version patch --tag-version-prefix=""` for a patch release. npm updates the package and lockfile, the version script updates the Obsidian manifest and compatibility map, and npm creates the version commit and a local tag.
2. Push `main` and the specific version tag. Keep the tag in plain `x.y.z` format, such as `1.0.1`, to match the Obsidian manifest.
3. Open the draft in GitHub Releases, review its notes and the three attachments, then publish it. Obsidian Community Plugins uses the matching version tag and the assets `main.js`, `manifest.json`, and `styles.css`.

GitHub Actions runs the version checks, tests, TypeScript validation, build, and asset validation on pull requests and pushes to `main`. A new numeric version tag runs the same checks and must match the manifest. A separate job attests the three validated assets and attaches them to a draft release. A failed check or attestation prevents draft creation. If GitHub interrupts an asset upload and leaves an incomplete draft, delete the incomplete draft before rerunning the workflow.

## Support

If Easy Push saves you time, you can support development through [GitHub Sponsors](https://github.com/sponsors/artursbridaks) or [Buy Me a Coffee](https://buymeacoffee.com/artursbridaks).
