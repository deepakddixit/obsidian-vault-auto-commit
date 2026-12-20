# Vault Autocommit (Obsidian plugin)

Commits and pushes an Obsidian vault at fixed clock times, credits AI agents as co-authors, and shows an Obsidian notice when a commit is blocked.

## What it does

- **Fixed times.** It commits at the times set in settings (default every 3 hours: 00:00, 03:00, …, 21:00, local time). It checks once a minute, so a time missed while the Mac slept or Obsidian was closed runs on the next check, as one commit. On first install it starts from the current slot instead of committing at once.
- **Commit.** `git add -A` (`.gitignore` applies), then one commit as the vault's git user:
  ```
  vault: 2026-12-20 12:00 (7 files)

  M notes/meeting-notes.md
  A projects/alpha/status.md

  Co-Authored-By: Claude (alpha-session) <noreply@anthropic.com>
  ```
- **Hooks always run.** It never uses `--no-verify`. If the pre-commit secret check blocks the commit, nothing is committed, the changes are unstaged (the working tree is untouched), and a notice stays on screen naming the files.
- **Push** after each commit (setting). A failed push shows a notice and is retried on the next run.
- **Status bar:** `⎇ <last run time> ✓` (pushed), `↑N` (N commits not pushed), `⚠` (blocked or error). Click it for details.
- **Commands:** *Commit now*, *Push now*, *Show last result*.
- It refuses to commit while git is in the middle of a merge, rebase or cherry-pick. A lock in `.git/` stops two runs from overlapping.
- Run state lives in `.git/vault-autocommit-state.json`, so it isn't committed.
- It adds Homebrew paths to `PATH`, because an Obsidian started from the Dock has a minimal `PATH` and the hook needs `gitleaks`.

## Agent co-authors: `.agent-edits`

Agents that write to the vault append their identity to `.agent-edits` at the vault root, **one per line, as `Name <email>`**:

```
Claude (alpha-session) <noreply@anthropic.com>
Codex (beta-session) <noreply@openai.com>
```

- On the next commit each unique identity becomes a `Co-Authored-By:` trailer. Lines starting with `#` and lines that don't match `Name <email>` are skipped.
- After a successful commit, the lines that were read are removed; lines appended during the commit are kept for the next one.
- The file is never committed: it's excluded from staging and listed in the vault's `.gitignore`.

## Requirements

- Obsidian desktop (the plugin is desktop-only: it runs `git`).
- The vault is a git repository with a remote and an upstream branch (`git push -u origin main` once).
- Optional but recommended: a pre-commit secret check. [`examples/pre-commit`](examples/pre-commit) blocks any `tokens/` folder or `tokens.md` file and runs [gitleaks](https://github.com/gitleaks/gitleaks) with [`examples/gitleaks.toml`](examples/gitleaks.toml). To use it, copy them into the vault as `.githooks/pre-commit` and `.gitleaks.toml`, `brew install gitleaks`, and add `tokens/`, `tokens.md` and `.agent-edits` to the vault's `.gitignore`.

## Build and install

```sh
npm install
npm run build            # tsc check + esbuild -> main.js
npm test                 # unit + integration tests in a temp dir with a local bare remote (needs gitleaks)
VAULT=~/notes/my-vault npm run install-vault
                         # copies main.js + manifest.json to $VAULT/.obsidian/plugins/vault-autocommit
```

Then, in Obsidian: Settings → Community plugins → turn off Restricted mode → enable **Vault Autocommit** (reload Obsidian if it doesn't show up). If you commit `.obsidian/plugins/vault-autocommit/` with the vault, a new machine gets the plugin with `git clone`.

## Per clone of the vault

Git doesn't turn hooks on by itself. After every clone, run:

```sh
git config core.hooksPath .githooks
```
