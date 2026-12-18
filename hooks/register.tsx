import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { FileChange, PaneSpec, RepoSpec, RepoView } from '../types'
import { completionTarget, labelFor, paneIdFor, parseFolderList, parseRequest, resolvePath, splitArgs } from './args'
import { parseDiff, parseStatus } from './git'

// The pane `/diffs` opens with no folders: the `default_folders` option's
// repos side by side, or the session's own repo.
const DEFAULT_PANE = 'diffs'
const MAX_PANES = 8
const POLL_MS = 5000
const TICK_MS = 1000
// A refresh still running after this long is taken as hung: the next starts.
const STUCK_MS = 30000
// Columns each repo needs before a pane puts them side by side.
const COLUMNS_PER_REPO = 60
const UNTRACKED_SHOWN = 30
const SUGGESTIONS_SHOWN = 12

// Tools whose call can change a working tree.
const WRITES = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash'])

// Change a tag when its type changes shape: it declines what an earlier
// version stored, which outlives a reload.
const panesState = atom({ plugin: 'repo-diffs', key: 'panes' } as const, {}, { shape: 'panes-1' })
const reposState = atom({ plugin: 'repo-diffs', key: 'repos' } as const, {}, { shape: 'repos-1' })

// No index.lock: a refresh never collides with a git command of the person's.
const GIT_ENV = { GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' }

type Dollar = EngineInterface

// What one load of the module keeps between refreshes; a reload starts over.
const run = {
  cwd: '',
  // The `default_folders` option, as `register` received it.
  defaultFolders: '',
  // The `reopen_last` option: reopen a folder's last panes as a session starts.
  reopenLast: true,
  isDirty: true,
  // The refresh under way, if any: its number and when it started.
  running: null as { id: number; startedAt: number } | null,
  runs: 0,
  lastRun: 0,
  // The poll timer and when it last fired: one that stopped firing is started again.
  timer: null as Timer | null,
  lastTick: 0,
  // The last refresh failure shown, so the same one is not shown again.
  lastError: '',
  // What each pane shows, mirrored from `panesState`: `/clear` starts the
  // session's state over while the panes stay open, and this copy outlasts it.
  panes: {} as Record<string, PaneSpec>,
  signatures: {} as Record<string, string>,
}

function firstLine(text: string): string {
  return text.trim().split('\n')[0] || 'git failed'
}

function clock(ms: number): string {
  const at = new Date(ms)
  const two = (n: number) => String(n).padStart(2, '0')

  return `${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`
}

function git($: Dollar, dir: string, args: string[]) {
  return $.process.run(['git', '-c', 'core.quotePath=false', ...args], {
    cwd: dir,
    env: GIT_ENV,
    timeoutMs: 15000,
  })
}

// The repo's top-level folder for a path inside it, or why there is none.
async function topLevel($: Dollar, dir: string): Promise<{ dir: string } | { error: string }> {
  try {
    const found = await git($, dir, ['rev-parse', '--show-toplevel'])
    if (found.exitCode !== 0) {
      const reason = firstLine(found.stderr).replace(/^fatal: /, '')

      return { error: reason.startsWith('not a git repository') ? 'not a git repository' : reason }
    }

    return { dir: found.stdout.trim() }
  } catch {
    return { error: 'no such folder' }
  }
}

// The branch a repo's HEAD names, read from its files: `.git` is a folder, or
// in a worktree a file naming the folder. Null when the folder is no repo.
async function headBranch($: Dollar, dir: string): Promise<string | null> {
  try {
    const dotGit = await $.fs.stat(`${dir}/.git`)
    if (dotGit.kind === 'other') return null
    let gitDir = `${dir}/.git`
    if (dotGit.kind === 'file') {
      const pointer = (await $.fs.read(gitDir)).trim().replace(/^gitdir:\s*/, '')
      gitDir = pointer.startsWith('/') ? pointer : resolvePath(pointer, dir, '')
    }
    const head = (await $.fs.read(`${gitDir}/HEAD`)).trim()

    return head.startsWith('ref: refs/heads/') ? head.slice('ref: refs/heads/'.length) : 'detached'
  } catch {
    return null
  }
}

// Typeahead rows for a `/diffs` argument: the keywords, then the folders whose
// name starts with what is typed, git repos first, each with its branch.
async function suggestFolders($: Dollar, text: string, start: number, token: string) {
  const home = (await $.env.get('HOME')) ?? ''
  const target = completionTarget(text, start, token, run.cwd, home)
  if (target === null) return []

  const lower = target.namePrefix.toLowerCase()
  const keywords = target.textBase === ''
    ? (target.isFirstArg ? ['close', 'full'] : ['full']).filter(word => word.startsWith(lower) && word !== lower)
    : []
  const taken = new Set(splitArgs(text.slice(0, start)).slice(1))

  let entries: { name: string; kind: string; isLink: boolean }[] = []
  try {
    entries = await $.fs.list(target.listDir)
  } catch {
    entries = []
  }
  const names = entries
    .filter(entry => entry.kind === 'dir' || entry.isLink)
    .map(entry => entry.name)
    .filter(name => name.toLowerCase().startsWith(lower))
    .filter(name => !name.startsWith('.') || lower.startsWith('.'))
    .filter(name => !taken.has(target.textBase + name))
    .sort((a, b) => a.localeCompare(b))
    .slice(0, 40)

  const dirOf = (name: string) => (target.listDir === '/' ? `/${name}` : `${target.listDir}/${name}`)
  const found = await Promise.all(names.map(async name => {
    const branch = await headBranch($, dirOf(name))
    if (branch !== null) return { name, branch, isDir: true }
    if (entries.find(entry => entry.name === name)?.kind === 'dir') return { name, branch, isDir: true }
    const linked = await $.fs.stat(dirOf(name)).catch(() => null)

    return { name, branch, isDir: linked?.kind === 'dir' }
  }))
  const folders = found
    .filter(folder => folder.isDir)
    .sort((a, b) => Number(b.branch !== null) - Number(a.branch !== null))
    .slice(0, SUGGESTIONS_SHOWN)
    .map(folder => folder.branch !== null
      ? { text: target.textBase + folder.name, label: folder.name, description: `git · ${folder.branch}` }
      : { text: `${target.textBase}${folder.name}/`, label: `${folder.name}/`, description: 'folder' })

  return [
    ...keywords.map(word => ({
      text: word,
      description: word === 'close' ? 'close the named panes, or all' : 'open in the whole window',
    })),
    ...folders,
  ]
}

async function loadRepo($: Dollar, dir: string): Promise<Omit<RepoView, 'changedAt'>> {
  const base = { dir, branch: '?', ahead: 0, behind: 0, files: [], untracked: [], error: null }

  try {
    const status = await git($, dir, ['status', '--porcelain=v1', '--branch', '--untracked-files=all', '-z'])
    if (status.exitCode !== 0) return { ...base, error: firstLine(status.stderr) }
    const summary = parseStatus(status.stdout)

    const diff = await git($, dir, [
      'diff', 'HEAD', '--no-color', '--no-ext-diff', '--find-renames',
      '--src-prefix=a/', '--dst-prefix=b/',
    ])
    if (diff.exitCode !== 0) return { ...base, ...summary, error: firstLine(diff.stderr) }

    return { ...base, ...summary, files: parseDiff(diff.stdout) }
  } catch (error) {
    return { ...base, error: error instanceof Error ? error.message : String(error) }
  }
}

// Says once, by toast, why refreshes fail, until one succeeds again.
function report($: Dollar, error: unknown): void {
  const text = error instanceof Error ? error.message : String(error)
  if (text === run.lastError) return
  run.lastError = text
  $.ui.toast(`/diffs could not refresh: ${text}`, { timeoutMs: 8000 })
}

// Reads each folder again and stores the ones whose changes moved. Only
// folders some pane still names are kept. One refresh runs at a time, unless
// `isForced` (the Refresh button) or the one under way has hung.
async function refresh($: Dollar, dirs: readonly string[], isForced = false): Promise<void> {
  if (dirs.length === 0) return
  const startedAt = await $.clock.now()
  if (run.running !== null && !isForced && startedAt - run.running.startedAt < STUCK_MS) return
  const id = ++run.runs
  run.running = { id, startedAt }
  run.isDirty = false
  try {
    const loaded = await Promise.all([...new Set(dirs)].map(dir => loadRepo($, dir)))
    const now = await $.clock.now()
    const signatures = Object.fromEntries(loaded.map(view => [view.dir, JSON.stringify(view)]))

    const panes = await specs($)
    const named = new Set(Object.values(panes).flatMap(pane => pane.repos.map(repo => repo.dir)))
    await update($, reposState, repos => {
      const kept = Object.fromEntries(Object.entries(repos).filter(([dir]) => named.has(dir)))
      // A view the state no longer holds (after `/clear`) is stored again,
      // changed or not.
      const changed = loaded
        .filter(view => run.signatures[view.dir] !== signatures[view.dir] || repos[view.dir] === undefined)
        .map(view => [view.dir, { ...view, changedAt: now }] as const)

      return { ...kept, ...Object.fromEntries(changed) }
    })
    Object.assign(run.signatures, signatures)
    run.lastRun = now
    run.lastError = ''
  } catch (error) {
    run.isDirty = true
    report($, error)
  } finally {
    if (run.running?.id === id) run.running = null
  }
}

// What each pane shows. `/clear` empties the session's state but leaves the
// panes open: a spec only the module's copy still holds is written back.
async function specs($: Dollar): Promise<Record<string, PaneSpec>> {
  const stored = await read($, panesState)
  const lost = Object.keys(run.panes).filter(id => stored[id] === undefined)
  if (lost.length === 0) return { ...run.panes, ...stored }

  return update($, panesState, panes => ({
    ...Object.fromEntries(lost.map(id => [id, run.panes[id] as PaneSpec])),
    ...panes,
  }))
}

// The folders of the panes that are open now.
async function openDirs($: Dollar): Promise<string[]> {
  const [open, panes] = await Promise.all([$.ui.panes(), specs($)])

  return open.flatMap(pane => panes[pane.id]?.repos.map(repo => repo.dir) ?? [])
}

async function tick($: Dollar): Promise<void> {
  const now = await $.clock.now()
  run.lastTick = now
  if (!run.isDirty && now - run.lastRun < POLL_MS) return
  await refresh($, await openDirs($))
}

// Starts the poll timer, or starts it again when it has stopped firing.
async function ensureTimer($: Dollar): Promise<void> {
  const now = await $.clock.now()
  if (run.timer !== null && now - run.lastTick < 3 * TICK_MS) return
  run.timer?.cancel()
  run.lastTick = now
  run.timer = $.clock.every(TICK_MS, () => {
    void tick($).catch(error => report($, error))
  })
}

// The panes last open in each folder sessions start in, kept across sessions
// under `last:<folder>`, so the next session there opens them again, beside
// the chat: a pane opened full is not given the whole window unasked.
type Remembered = Record<string, { spec: PaneSpec }>

function rememberedKey(): string {
  return `last:${run.cwd}`
}

async function remembered($: Dollar): Promise<Remembered> {
  const value = await $.store.get(rememberedKey())

  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Remembered) : {}
}

// Changes what this folder remembers; a store it cannot write just stays as it was.
async function remember($: Dollar, change: (last: Remembered) => Remembered): Promise<void> {
  try {
    const next = change(await remembered($))
    if (Object.keys(next).length === 0) await $.store.delete(rememberedKey())
    else await $.store.set(rememberedKey(), next)
  } catch {
    // The store is shared by sessions and may be locked: remembering is best effort.
  }
}

// Opens the panes this folder last had, when the session has none of its own
// yet (a reload keeps the ones it has). A repo since removed is left out.
async function reopenLast($: Dollar): Promise<void> {
  if (!run.reopenLast || Object.keys(run.panes).length > 0) return
  const last = await remembered($)
  const open = new Set((await $.ui.panes()).map(pane => pane.id))
  const dirs: string[] = []
  for (const [id, { spec }] of Object.entries(last)) {
    if (open.has(id) || !Array.isArray(spec?.repos) || spec.repos.length === 0) continue
    const present = await Promise.all(spec.repos.map(repo => $.fs.stat(repo.dir).then(found => found.kind === 'dir', () => false)))
    if (present.includes(false)) continue
    await openPane($, id, spec, false)
    dirs.push(...spec.repos.map(repo => repo.dir))
  }
  if (dirs.length === 0) return
  run.isDirty = true
  void refresh($, dirs, true).catch(error => report($, error))
}

async function openPane($: Dollar, id: string, spec: PaneSpec, isFull: boolean) {
  run.panes[id] = spec
  await update($, panesState, panes => ({ ...panes, [id]: spec }))

  return $.ui.open(isFull ? { id, title: spec.title, placement: 'full' } : { id, title: spec.title })
}

// `/diffs [folder ...] [full]` and `/diffs close [folder ...]`.
async function runDiffs($: Dollar, args: string): Promise<string> {
  const request = parseRequest(args)
  const home = (await $.env.get('HOME')) ?? ''
  const notes: string[] = []

  // The panes the request names: the default one, or one per repo.
  const targets: { id: string; spec: PaneSpec }[] = []
  if (request.paths.length === 0 && request.action === 'open') {
    const configured = parseFolderList(run.defaultFolders)
    const entries = configured.length > 0 ? configured : [{ label: null, path: '.' }]
    const repos: RepoSpec[] = []
    for (const entry of entries) {
      const found = await topLevel($, resolvePath(entry.path, run.cwd, home))
      if ('error' in found) {
        notes.push(
          configured.length > 0
            ? `${entry.path}: ${found.error}`
            : 'This folder is not a git repository: name folders, as /diffs <folder> ..., or set the default_folders option.',
        )
        continue
      }
      if (!repos.some(repo => repo.dir === found.dir)) {
        repos.push({ dir: found.dir, label: entry.label ?? labelFor(found.dir, run.cwd, home) })
      }
    }
    if (repos.length > 0) {
      const title = repos.length === 1 ? repos[0]?.label.slice(-40) ?? 'Diffs' : 'Diffs'
      targets.push({ id: DEFAULT_PANE, spec: { title, repos } })
    }
  } else if (request.paths.length > 0) {
    for (const path of request.paths.slice(0, MAX_PANES)) {
      const asked = resolvePath(path, run.cwd, home)
      const found = await topLevel($, asked)
      if ('error' in found) {
        // A pane opened for a folder since removed can still be closed by name.
        if (request.action === 'close') targets.push({ id: paneIdFor(asked), spec: { title: path, repos: [] } })
        else notes.push(`${path}: ${found.error}`)
        continue
      }
      const label = labelFor(found.dir, run.cwd, home)
      const repo: RepoSpec = { dir: found.dir, label }
      if (!targets.some(target => target.id === paneIdFor(found.dir))) {
        targets.push({ id: paneIdFor(found.dir), spec: { title: label.slice(-40), repos: [repo] } })
      }
    }
    if (request.paths.length > MAX_PANES) notes.push(`Only the first ${MAX_PANES} folders were used.`)
  }

  if (request.action === 'close') {
    const open = await $.ui.panes()
    const ids = request.paths.length === 0 ? open.map(pane => pane.id) : targets.map(target => target.id)
    for (const id of ids) {
      await $.ui.close({ id })
      delete run.panes[id]
    }
    await update($, panesState, panes =>
      Object.fromEntries(Object.entries(panes).filter(([id]) => !ids.includes(id))),
    )
    await remember($, last => (request.paths.length === 0
      ? {}
      : Object.fromEntries(Object.entries(last).filter(([id]) => !ids.includes(id)))))

    return [ids.length === 0 ? 'No diffs pane was open.' : `Closed ${ids.length} diffs pane${ids.length > 1 ? 's' : ''}.`, ...notes].join('\n')
  }

  const lines: string[] = []
  for (const target of targets) {
    const opened = await openPane($, target.id, target.spec, request.isFull)
    const names = target.spec.repos.map(repo => repo.label).join(' and ')
    lines.push(opened.isPlaced ? `Opened ${names}.` : `${names}: waiting for room (${opened.reason}).`)
  }
  await remember($, last => ({
    ...last,
    ...Object.fromEntries(targets.map(target => [target.id, { spec: target.spec }])),
  }))
  run.isDirty = true
  await ensureTimer($)
  void refresh($, targets.flatMap(target => target.spec.repos.map(repo => repo.dir)), true).catch(error => report($, error))
  if (targets.length > 1) lines.push('Each folder has its own pane; switch between them on the tabs.')

  return [...lines, ...notes].join('\n') || 'Nothing to open.'
}

export const register: Register = (on, options) => {
  const folders = options.default_folders
  run.defaultFolders = typeof folders === 'string' ? folders : ''
  run.reopenLast = options.reopen_last !== false

  on('session.start', async ($, e, next) => {
    run.cwd = e.cwd
    // A reload starts the module's copy over; the session's state still holds it.
    run.panes = { ...(await read($, panesState)), ...run.panes }
    await $.command.register({
      name: 'diffs',
      description: 'Uncommitted changes in panes: /diffs [folder ...] [full], /diffs close [folder ...]',
      argumentHint: '[folder ...] [full] | close [folder ...]',
    })
    // A reload stops the old copy's timer; this copy starts its own.
    run.timer = null
    await ensureTimer($)
    await reopenLast($).catch(error => report($, error))

    return next(e)
  })

  on('command.run', { command: 'diffs' }, async ($, e) => ({
    text: await runDiffs($, e.args),
    isTextDisplayOnly: true,
  }))

  // Folder names as `/diffs` arguments are typed.
  on('prompt.autocomplete', async ($, e, next) => {
    const mine = await suggestFolders($, e.text, e.start, e.token).catch(() => [])
    if (mine.length === 0) return next(e)

    return { suggestions: [...(await next(e)).suggestions, ...mine] }
  })

  on('tool.call', async ($, e, next) => {
    const result = await next(e)
    if (WRITES.has(e.tool)) {
      run.isDirty = true
      await ensureTimer($).catch(() => undefined)
    }

    return result
  })

  // A pane the person closes is not opened again in the next session.
  on('ui.close', async ($, e, next) => {
    const result = await next(e)
    if (e.origin.kind === 'person') {
      delete run.panes[e.id]
      await remember($, last => Object.fromEntries(Object.entries(last).filter(([id]) => id !== e.id)))
    }

    return result
  })

  // Every pane of this plugin is a diffs pane: its spec says what it shows.
  on('ui.render', { component: 'Pane' }, async ($, e) => {
    const { Box, Button, Code, Text } = $.ui.resolve(e)
    const [panes, repos] = await Promise.all([read($, panesState), read($, reposState)])
    const spec = panes[e.requestId] ?? run.panes[e.requestId]
    if (spec === undefined) {
      return <Text dimColor>This pane lost what it showed. Run /diffs again.</Text>
    }

    const columns = e.props.bodyColumns
    const count = spec.repos.length
    const isSideBySide = count > 1 && columns >= COLUMNS_PER_REPO * count
    const repoWidth = isSideBySide ? Math.floor((columns - 3 * (count - 1)) / count) : columns
    const views = spec.repos.map(repo => ({ repo, view: repos[repo.dir] ?? null }))
    const changedAt = Math.max(0, ...views.map(({ view }) => view?.changedAt ?? 0))

    const statusColor = (status: FileChange['status']) =>
      status === 'A' ? 'success' : status === 'D' ? 'error' : status === 'R' ? 'suggestion' : 'warning'

    const renderFile = (dir: string, file: FileChange) => (
      <Box key={`${dir}:${file.path}`} flexDirection="column" marginTop={1}>
        <Text wrap="truncate-middle">
          <Text color={statusColor(file.status)} bold>{file.status}</Text>
          {' '}{file.path}{' '}
          <Text color="success">+{file.added}</Text>{' '}
          <Text color="error">-{file.removed}</Text>
        </Text>
        {file.hunks !== '' ? (
          <Code source={file.hunks} format="diff" path={file.path} wrap={isSideBySide ? 'truncate-end' : 'wrap'} />
        ) : (
          <Text dimColor>  {file.note ?? ''}</Text>
        )}
      </Box>
    )

    const renderRepo = (repo: RepoSpec, view: RepoView | null) => {
      if (view === null) {
        return (
          <Box key={repo.dir} flexDirection="column" width={repoWidth} flexShrink={0}>
            <Text bold>{repo.label}</Text>
            <Text dimColor>Reading git…</Text>
          </Box>
        )
      }
      const added = view.files.reduce((sum, file) => sum + file.added, 0)
      const removed = view.files.reduce((sum, file) => sum + file.removed, 0)
      const drift = [view.ahead > 0 ? `↑${view.ahead}` : '', view.behind > 0 ? `↓${view.behind}` : '']
        .filter(Boolean)
        .join(' ')
      const isClean = view.files.length === 0 && view.untracked.length === 0

      return (
        <Box key={repo.dir} flexDirection="column" width={repoWidth} flexShrink={0}>
          <Text wrap="truncate-end">
            <Text bold>{repo.label}</Text>
            <Text dimColor> {view.branch}{drift ? ` ${drift}` : ''}</Text>
          </Text>
          {view.error !== null ? (
            <Text color="error">{view.error}</Text>
          ) : isClean ? (
            <Text dimColor>No uncommitted changes.</Text>
          ) : (
            <Text dimColor>
              {view.files.length} changed, +{added} -{removed}
              {view.untracked.length > 0 ? `, ${view.untracked.length} untracked` : ''}
            </Text>
          )}
          {view.files.map(file => renderFile(repo.dir, file))}
          {view.untracked.length > 0 && (
            <Box key={`${repo.dir}:untracked`} flexDirection="column" marginTop={1}>
              <Text dimColor>Untracked</Text>
              {view.untracked.slice(0, UNTRACKED_SHOWN).map(path => (
                <Text color="warning" wrap="truncate-middle">?? {path}</Text>
              ))}
              {view.untracked.length > UNTRACKED_SHOWN && (
                <Text dimColor>and {view.untracked.length - UNTRACKED_SHOWN} more</Text>
              )}
            </Box>
          )}
        </Box>
      )
    }

    return (
      <Box flexDirection="column">
        <Box justifyContent="space-between">
          <Text dimColor wrap="truncate-end">
            {changedAt === 0 ? 'Reading git…' : `Changed ${clock(changedAt)} · checks every 5 s`}
          </Text>
          <Button key="refresh" label="Refresh" hotkey="r" onPress={async () => {
              run.isDirty = true
              run.lastError = ''
              await ensureTimer($)

              return refresh($, spec.repos.map(repo => repo.dir), true)
            }} />
        </Box>
        <Box overflowY="scroll" flexDirection={isSideBySide ? 'row' : 'column'} gap={isSideBySide ? 3 : 1}>
          {views.map(({ repo, view }) => renderRepo(repo, view))}
        </Box>
      </Box>
    )
  })
}
