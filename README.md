# mmco

Check out the GitHub branch you are looking at, in your local clone, from a button in Chrome. Or have Claude start a seeded local stack for a pull request and hand you the address to test it.

Three pieces, one flow:

| Piece | Path | Role |
| --- | --- | --- |
| CLI | `bin/mmco` | Does everything: fetch, cleanup, checkout, open the folder, run the post-checkout block, and the whole life of a "Claude it locally" stack. Usable from a terminal on its own. |
| macOS app | `app/` | Faceless `mmco://` URL handler and Chrome native-messaging host. Starts CLI runs, reports their state to the extension, hosts the Settings window. |
| Chrome extension | `extension/` | Injects **Checkout locally** on GitHub PR and branch pages, with a spinner while the run goes on, and **Approve** on pull request lists; popup with the run state, Go, Stop and Settings. |

## Install

Requirements: macOS 14+, Command Line Tools (`xcode-select --install`), `jq`, `gh` logged in (`gh auth login`), VS Code with the `code` command. "Claude it locally" also needs the `claude` CLI, logged in.

```sh
git clone git@github.com:dt-alexandre-weisser/mmco.git ~/tools/mmco
cd ~/tools/mmco
./install.sh              # builds ~/Applications/mmco.app, links bin/mmco, registers the native host, loads the stack reaper
```

Then load the extension once: `chrome://extensions` → Developer mode → **Load unpacked** → pick `~/tools/mmco/extension`.

`install.sh` computes the extension id from that path and allows it in the native-host manifest. If the popup reports "host unreachable", the id differs: re-run `./install.sh --extension-id <id>` with the id the popup shows. Without the host the button still works through the `mmco://` URL (Chrome asks "Open mmco?" once, tick **Always allow**), but shows no progress.

Re-run `./install.sh` after pulling changes, then reload the extension in `chrome://extensions`.

## Use

- On a GitHub PR: click **Checkout locally** next to the head branch. It spins through the checkout, reads **Post-checkout…** while the block runs, then **Checked out** or **Failed** (hover for the reason).
- On a GitHub PR: **Claude it locally**, next to it, starts a local stack for the pull request. See [Claude it locally](#claude-it-locally).
- On a GitHub PR: **Slack it** copies a review request for it to the clipboard. See [Slack it](#slack-it).
- On `/branches`: each row has a small **mmco** button with the same states.
- On a repo's `/pulls` list and on the `/issues/<view>` dashboard: each pull request row has a blue **Approve** button after its title, except on your own pull requests. One click submits an approving review, with no confirmation and no comment. It turns into a small green checkmark, or red **Failed** (hover for GitHub's reason, click to retry). A pull request you have already approved shows the checkmark instead of the button. Your own pull requests get a small **Slack it** button there instead, the same as on the pull request page.
- Anywhere on GitHub: the toolbar popup shows the detected repo and branch, the current run (phase, last log lines), lets you type another branch, and holds **Stop**, **Settings…**, **Config file** and **Log**.
- Terminal: `mmco DiliTrust/module-mm feat/MM-1234`, `mmco DiliTrust/module-mm` (default branch), `mmco --path ~/dev/foo some-branch`. `--in vscode` / `--in terminal` before the other arguments overrides the row's choice. `mmco --state DiliTrust/module-mm` prints the last run's state.

The first time a repo is seen, a folder picker asks where its clone lives. The answer is saved as a mapping row.

## What a run does

1. Resolve the mapping row for `owner/repo`.
2. Uncommitted **tracked** changes in the folder: dialog **Overwrite / Abort**. Overwrite is `git reset --hard`; untracked files are kept. Abort stops before anything is fetched.
3. `git fetch --all --prune`.
4. Run the row's **pre-checkout** block (default below).
5. Check out the branch, **always hard-reset to `origin/<branch>`**. Unknown branch, or none given: detached on `origin/<default>` (`develop` for module-mm, `main` for Design_System). Branch already checked out in another worktree: warning dialog naming it, then `--ignore-other-worktrees`.
6. Open the folder where the row says: **VS Code** (`code <folder>`, default) or a **Terminal.app** window in the folder. `MMCO_NO_OPEN=1` skips this.
7. Run the row's **post-checkout** block (default: install for the detected package manager) inside mmco. A copy with the `MMCO_*` variables baked in is written to `<folder>/.git/mmco/post-checkout.sh` to rerun by hand. A block that never exits (a dev server) keeps the run alive: the extension shows **Post-checkout…** and its popup can **Stop** it. Checking out another branch of the same repo stops the previous run first.
8. Post a notification with the result and any warnings.

Everything is logged to `~/Library/Logs/mmco.log` (`mmco --log`).

### Run state

Each run writes `~/Library/Application Support/mmco/runs/<owner__repo>/state.json` (repo, branch, phase, status `running|done|failed|stopped`, pid, warnings) and `run.log`. The CLI rewrites `state.json` at every phase. The native host polls both, adds whether the pid is still alive, and streams the result to the extension. A run whose process died while the file still says `running` is reported as failed.

## Claude it locally

One click on a pull request gives you a running local stack, filled with data for that pull request, and the address to open.

1. mmco creates the worktree `<folder>/.claude/worktrees/mmco-pr-<n>`, detached on the pull request's head (`pull/<n>/head`, so a fork works too), and installs its dependencies.
2. mmco starts the row's **stack-up** block in the background. The servers are children of the mmco run, never of the agent.
3. mmco runs `claude -p` in the worktree, with a session id it picked. The agent gets the row's **prompt**, then a fixed contract: wait for the stack, never start or stop a server, seed data with the repository's own skills, write `result.json` (`url`, `summary`, `howToTest`).
4. The button turns green: **Ready to test · localhost:<port>**. A click opens the address. Only a `http://localhost` or `127.0.0.1` address is accepted.

The caret next to the button holds the rest:

| Entry | What it does |
| --- | --- |
| How to test | Shows the agent's explanation: the steps, the data it created, the flags to enable. |
| Discuss with the agent | Opens a Warp tab in the worktree on `claude --resume <session id>`. `"discussIn": "terminal"` in the config uses Terminal.app. |
| Start again | Tears the stack down and starts a new one. |
| Open the log | The run's `run.log`. The servers' output is in `stack.log`, next to it. |
| Stop & clean | Tears the stack down. |

The toolbar popup's **Stacks** tab lists every stack, whatever the page, with the same actions and **Stop & clean all**.

### No zombie stack

Everything a stack owns is recorded in `~/Library/Application Support/mmco/stacks/<owner__repo>__pr-<n>/` (`state.json`, `run.log`, `stack.log`, `prompt.txt`, `result.json`, `guide.md`), and there is one teardown path, `mmco --stack-down <owner/repo> <pr>`:

1. `SIGTERM` to the run's process group, `SIGKILL` five seconds later.
2. Kill every process whose working directory is still inside the worktree. That catches a server that left the group.
3. Run the row's **stack-down** block with `MMCO_STACK_PHASE=before-remove`, inside the worktree. This is for what a kill does not stop: containers.
4. Remove the worktree, then run the block again with `after-remove`, inside the main folder.

A stack is torn down:

- from **Stop & clean**, in the page or in the popup;
- when the same pull request is started again;
- when a stack more than `maxStacks` (2) starts: the oldest goes;
- by the reaper. `install.sh` loads a launchd agent (`com.aweisser.mmco.reaper`) that runs `mmco --reap` every 15 minutes. It stops a stack whose process died, one older than `stackTtlHours` (12), one whose pull request is merged or closed, and any `mmco-pr-<n>` worktree no stack knows.

A worktree is never removed with work in it. When the stack is ready, mmco records a fingerprint of the worktree (HEAD, tracked edits, untracked files). If it differs at teardown, because you or the agent edited or committed there, the processes and containers are stopped but the worktree stays, and the button reads **Stopped**. **Discard the kept worktree**, or `mmco --stack-down <owner/repo> <pr> --force`, removes it.

### Settings of a stack

Per row, in the Settings window. Empty means the default, resolved at each run.

| Field | Default |
| --- | --- |
| Prompt | `mmco --default-claude-prompt`. `{pr}`, `{repo}`, `{branch}`, `{prUrl}` and `{worktree}` are replaced. |
| Stack up | The folder's `start-all`, `dev` or `start` script (`mmco --default-stack-up <folder>`). It must stay in the foreground. |
| Stack down | The folder's `db:stop` (before-remove) and `db:stop:dead` (after-remove) scripts when it has them (`mmco --default-stack-down <folder>`). |

Both blocks get `MMCO_REPO`, `MMCO_PATH` (the worktree), `MMCO_MAIN_PATH`, `MMCO_BRANCH`, `MMCO_PR` and `MMCO_STACK_DIR`.

Global keys, in `~/.config/mmco/config.json` only:

| Key | Default | Meaning |
| --- | --- | --- |
| `stackTtlHours` | `12` | Age at which the reaper stops a stack. |
| `maxStacks` | `2` | Stacks running at once. |
| `claudePermissionMode` | `auto` | `--permission-mode` of the agent. |
| `claudeAllowedTools` | read and search tools, `Write`, `Edit`, `Skill`, and `Bash` limited to the package manager, `node`, `curl`, read-only `git` and `gh pr` | `--allowedTools` of the agent, as an array. |
| `discussIn` | `warp` | `warp` or `terminal`. |

The agent runs unattended on the code of the pull request, with your account. Use it on pull requests you would check out anyway.

## Slack it

**Slack it** copies the message set in the popup's **Slack it message** field (default `:approved_stamp: {url} plz`) to the clipboard, to paste in Slack. `{url}` becomes the pull request link. Each `{rdm}` becomes its own random emoji, drawn again on every copy.

The draw is uniform over one pool: 32 built-in Unicode emojis and the custom emojis of the Slack workspace. A custom emoji is written as its shortcode, `:name:`, which Slack turns into the emoji on send.

The custom names are edited in the popup, one per line, under **Custom emojis for {rdm}**. They are kept in `chrome.storage.local`, because the list is over the 8 KB per item of `chrome.storage.sync`, so they stay on this Chrome profile. An empty field, or **Reset to snapshot**, goes back to the snapshot bundled in `extension/slack-emojis.js`.

That snapshot is refreshed by a Claude session with the Slack MCP connected: it sweeps `slack_search_emojis` over the workspace, keeps the custom emoji names, and regenerates `extension/slack-emojis.js` (one quoted name per line, no colons). Reload the extension afterwards. A list edited in the popup takes precedence until it is reset.

## Settings

`mmco --settings` (or the popup link) opens the mapping table. One row per repo:

| Field | Meaning |
| --- | --- |
| Repository | `owner/repo`, as in the GitHub URL, case-insensitive |
| Local folder | the clone to operate on |
| Pre-checkout | shell run after the fetch, before the switch. Non-zero exit aborts the run. |
| Post-checkout | shell run after the switch, in mmco. Output in the log and the extension. |
| Open a Terminal window instead of VS Code | checkbox. Off: `code <folder>`. On: Terminal.app window in the folder. |

Both blocks are full shell (zsh), run inside the folder with `MMCO_REPO`, `MMCO_PATH`, `MMCO_BRANCH`, `MMCO_DEFAULT_BRANCH` set. Each has a **Reset to default** button. The config is plain JSON at `~/.config/mmco/config.json` (`mmco --config` opens it).

The block editors highlight zsh (comments, strings, `$VAR`, keywords, commands, options), show line numbers, and follow the light or dark appearance. Shortcuts: the standard Edit menu (⌘Z ⇧⌘Z ⌘X ⌘C ⌘V ⌘A, ⌘F find bar), Tab / ⇧Tab indent by two spaces (a multi-line selection shifts every line), ⌘] / ⌘[ shift, ⌘/ toggles `#` comments, Return keeps the indentation. Paste is plain text and smart quotes are off.

### Default pre-checkout block

Deletes local branches whose upstream is gone (remote branch deleted) and local branches whose PR GitHub reports as merged. The second rule exists because rebase- and squash-merges rewrite SHAs, so `git branch --merged` sees nothing. Never deletes the branch being checked out nor the default branch. Print it with `mmco --default-pre`.

### Default post-checkout block

`pnpm install --config.confirmModulesPurge=false` for a `pnpm-lock.yaml`, `yarn install` for a `yarn.lock`, `npm install` for a `package-lock.json`, empty otherwise. Print it with `mmco --default-post <folder>`.

## How the extension talks to the app

The extension's background worker opens a `chrome.runtime.connectNative("com.aweisser.mmco")` port. Chrome starts `mmco.app`'s binary with the extension origin as argument, which puts it in host mode (`NativeHost.swift`). The host spawns the CLI in its own session with its streams on `/dev/null`, because Chrome kills the host a couple of seconds after the port closes and the run must outlive it. State flows through the run folder, never through pipes. **Stop** is `SIGTERM` to the run's process group, `SIGKILL` five seconds later.

### Approve

The extension holds no GitHub token. A click sends `approve` with `owner/repo` and the PR number to the host, which runs `gh api --method POST repos/<owner>/<repo>/pulls/<n>/reviews -f event=APPROVE` (`Approver.swift`): one REST call under the account `gh` is logged in with on this Mac. There is no `mmco://` fallback: without the host the button reports **Failed**. What a row shows comes from a second message, `approval-states`: the rows found on the page go to the host once, which asks GitHub in one GraphQL call for each pull request's author and `latestOpinionatedReviews`, and answers with `own` (written by the `gh` user: no button) and `approved` (checkmark). The page's markup is only a shortcut: a row whose author link names the signed-in user is skipped without asking, but the dashboard views do not always expose it. Until the answer lands, about a second, the button is hidden; after five seconds without one it shows anyway, and a click reports the reason. A dismissed approval, or one followed by your own request for changes, counts as not approved.

## Known limits

- **Claude it locally** depends on the repository for isolation between stacks. module-mm derives its ports and its database container from the worktree name. A repository that binds fixed ports can run one stack at a time: set `"maxStacks": 1`.
- A stack-up block that starts its servers in the background and exits ends the stack: mmco reports **Claude failed** and stops what it started.

- **Approve** acts as the `gh` account, which may differ from the account signed in to GitHub in Chrome. Without the host every row shows **Approve** after five seconds, approved or not.

- PRs from a fork: the branch lives on the fork, not on `origin`; the run lands on the default branch with a warning.
- The app is built for the machine's CPU architecture. `install.sh` rebuilds it locally, so nothing is signed or notarised.
- Chrome only in practice. `install.sh` also writes the host manifest for other Chromium browsers it finds installed, untested.
- The native-host manifest allows the extension ids computed from the extension folder path. An extension loaded from another path has another id: `./install.sh --extension-id <id>`. Chrome's error for a mismatch is "Access to the specified native messaging host is forbidden".
- A post-checkout block that starts a dev server never exits, so the run stays `running` until stopped from the popup, or replaced by the next checkout of the same repo.

## Layout

```
bin/mmco                  the CLI
app/Sources/*.swift       AppKit shell, SwiftUI settings, NativeHost + RunLauncher + Approver + Stacks (Chrome host)
app/Info.plist            LSUIElement, mmco:// scheme
app/build.sh              swiftc build, --install copies to ~/Applications
extension/                manifest.json, background.js, content.js, popup.*, slack-emojis.js (Slack it snapshot), icons/ (gen-icons.py regenerates them)
install.sh                one-shot install, writes the native-messaging host manifest and the reaper's launchd agent
```
