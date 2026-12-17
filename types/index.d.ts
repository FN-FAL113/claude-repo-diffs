export type FileChange = {
  path: string
  status: 'M' | 'A' | 'D' | 'R'
  added: number
  removed: number
  // Unified-diff hunks only (from the first @@), or '' when not shown.
  hunks: string
  // Why there are no hunks to show: binary, mode change, too long.
  note: string | null
}

// One repo a pane shows: its top-level folder and the name drawn over it.
export type RepoSpec = { dir: string; label: string }

// What a pane shows, kept by pane id so a reload redraws it.
export type PaneSpec = { title: string; repos: RepoSpec[] }

// The last read of one repo, kept by its top-level folder.
export type RepoView = {
  dir: string
  branch: string
  ahead: number
  behind: number
  files: FileChange[]
  untracked: string[]
  error: string | null
  changedAt: number
}

declare module 'claude-code' {
  interface PluginState {
    'repo-diffs': {
      panes: Shaped<Record<string, PaneSpec>>
      repos: Shaped<Record<string, RepoView>>
    }
  }
}
