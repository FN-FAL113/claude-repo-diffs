# repo-diffs

A [Claude Code](https://github.com/anthropics/claude-code) mod that shows the uncommitted changes of your git repositories in panes beside the chat. Type `/diffs` and each repository gets a pane with its branch, its changed files with coloured diffs, and its untracked files. The panes refresh every 5 seconds and after each edit Claude makes, so you can watch your working trees while you work.

Claude Code's own `/diff` reads only the repository a session started in. `repo-diffs` is for sessions that span several repositories: a folder holding a backend and a frontend side by side, or a repository and its worktrees.

![repo-diffs demo: folder names autocomplete after /diffs, which opens a pane per repository beside the chat; after a restart in the same folder the panes reopen by themselves](demo/diffs-demo.gif)

The demo is also in [`demo/diffs-demo.mp4`](demo/diffs-demo.mp4).

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install repo-diffs --marketplace FN-FAL113/claude-repo-diffs
```

Answer `y` to add the marketplace, then choose a scope (the user scope makes it load in every session).

From a shell:

```
claude plugin install repo-diffs --marketplace FN-FAL113/claude-repo-diffs
```

In the desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with `FN-FAL113/claude-repo-diffs`, then Add plugin.

## Use

| Command | What it does |
|---|---|
| `/diffs` | Opens one pane with the folders of the `default_folders` option side by side, or, with none set, the repository the session runs in. |
| `/diffs <folder> [<folder> ...]` | Opens one pane per git repository, up to 8. Any folder inside a repository opens that repository; a worktree is a repository of its own. A folder that is not in one is named in the reply. |
| `/diffs full ...` | The same, with the pane taking the whole window. Esc puts it back beside the chat. |
| `/diffs close` | Closes every diffs pane. |
| `/diffs close <folder> ...` | Closes those folders' panes. |

Folders are relative to the session's folder, start with `~/`, or are absolute; quote a path that holds spaces. As you type a folder, the typeahead suggests the folders whose name starts with what you typed, git repositories first with their branch; Tab takes one, and a folder that is not a repository ends in `/` so you can go on into it. `close` and `full` are suggested too. In the terminal, several panes show as tabs: click a tab to switch. Press `r` (or click Refresh) in a pane to read git again at once.

Each pane shows, per repository:

- the branch and how far it is ahead of or behind its upstream (`↑2 ↓1`);
- each changed file against the last commit, staged or not, with its status (`M`, `A`, `D`, `R`), its added and removed line counts, and its diff;
- untracked files, by name.

A file whose diff is very long shows its counts and a note in place of the diff, so a large lock-file change does not crowd out the rest.

The panes are remembered per folder: a new session started in the same folder opens the panes that were open when you left, and reads git into them at once. `/diffs close`, or closing a pane yourself, stops a pane coming back; the `reopen_last` option turns this off.

## Options

| Option | Default | What it does |
|---|---|---|
| `default_folders` | empty | What `/diffs` with no folders shows, side by side in one pane: folders separated by commas, each optionally named as `Label=path`. Empty: the repository the session runs in. |
| `reopen_last` | on | As a session starts, open again the panes that were open when the last session in the same folder ended. |

For example, a workspace holding an API and a web app:

```
API=~/work/shop/shop-api, Web=~/work/shop/shop-web
```

Set it when you install, or later in `/config`. With the mod loaded from a folder (`--plugin-dir` or `CLAUDE_CODE_PLUGIN_DIRS`), set it in `~/.claude/settings.json`:

```json
{
  "pluginConfigs": {
    "repo-diffs": {
      "options": { "default_folders": "API=~/work/shop/shop-api, Web=~/work/shop/shop-web" }
    }
  }
}
```

## How it reads git

Only while a pane is open, and only for the repositories open panes show, the mod runs two read-only commands per repository: `git status --porcelain=v1 --branch --untracked-files=all -z` and `git diff HEAD`. It runs them with `GIT_OPTIONAL_LOCKS=0`, so it never takes the index lock and never collides with a git command of yours. Nothing leaves your machine.

## Develop

The mod is a hooks module: `hooks/register.tsx` registers the command and draws the panes, `hooks/git.ts` parses git's output, `hooks/args.ts` reads the command's arguments and the option, and `types/index.d.ts` declares the state the panes keep.

```
claude plugin validate .
claude plugin test .
claude --plugin-dir .
```

## License

[MIT](LICENSE)
