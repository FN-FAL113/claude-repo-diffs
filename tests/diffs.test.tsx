import { expect, mock, test } from 'claude-code/testing'
import type { On, PromptAutocompleteInput, PromptAutocompleteResult } from 'claude-code'

import { completionTarget, labelFor, paneIdFor, parseFolderList, parseRequest, resolvePath } from '../hooks/args'
import { parseDiff, parseStatus } from '../hooks/git'

const API_DIFF = [
  'diff --git a/app/Foo.php b/app/Foo.php',
  'index 1111111..2222222 100644',
  '--- a/app/Foo.php',
  '+++ b/app/Foo.php',
  '@@ -1,3 +1,3 @@',
  ' <?php',
  "-echo 'old';",
  "+echo 'new';",
  ' // end',
  'diff --git a/old/Name.php b/new/Name.php',
  'similarity index 100%',
  'rename from old/Name.php',
  'rename to new/Name.php',
  'diff --git a/public/logo.png b/public/logo.png',
  'index 3333333..4444444 100644',
  'Binary files a/public/logo.png and b/public/logo.png differ',
  'diff --git a/gone.txt b/gone.txt',
  'deleted file mode 100644',
  'index 5555555..0000000',
  '--- a/gone.txt',
  '+++ /dev/null',
  '@@ -1 +0,0 @@',
  '-bye',
  '',
].join('\n')

const WEB_DIFF = [
  'diff --git a/src/page.tsx b/src/page.tsx',
  'new file mode 100644',
  'index 0000000..6666666',
  '--- /dev/null',
  '+++ b/src/page.tsx',
  '@@ -0,0 +1,2 @@',
  '+export default function Page() {',
  '+}',
  '',
].join('\n')

test('a diff splits per file, with its status, counts and hunks', () => {
  const files = parseDiff(API_DIFF)

  expect(files.map(file => [file.status, file.path, file.added, file.removed])).toEqual([
    ['M', 'app/Foo.php', 1, 1],
    ['R', 'old/Name.php → new/Name.php', 0, 0],
    ['M', 'public/logo.png', 0, 0],
    ['D', 'gone.txt', 0, 1],
  ])
  expect(files[0]?.hunks.startsWith('@@ -1,3 +1,3 @@')).toBe(true)
  expect(files[1]?.note).toBe('renamed, no content change')
  expect(files[2]?.note).toBe('binary file')
})

test('a file past the budget keeps its counts and drops its hunks', () => {
  const [file] = parseDiff(API_DIFF, 10)

  expect(file?.hunks).toBe('')
  expect(file?.note).toBe('2 changed lines, too long to show here')
})

test('status reads the branch, its drift and untracked files', () => {
  const status = parseStatus(
    '## feature/checkout...origin/feature/checkout [ahead 2, behind 1]\0R  new.ts\0old.ts\0?? notes.txt\0 M a.ts\0',
  )

  expect(status).toEqual({ branch: 'feature/checkout', ahead: 2, behind: 1, untracked: ['notes.txt'] })
  expect(parseStatus('## No commits yet on main\0').branch).toBe('main')
})

test('the default_folders option lists folders, each with an optional label', () => {
  expect(parseFolderList('')).toEqual([])
  expect(parseFolderList('API=shop-api, shop-web\n~/tools,')).toEqual([
    { label: 'API', path: 'shop-api' },
    { label: null, path: 'shop-web' },
    { label: null, path: '~/tools' },
  ])
})

test('the arguments name folders, full and close', () => {
  expect(parseRequest('')).toEqual({ action: 'open', isFull: false, paths: [] })
  expect(parseRequest('full a "b c"')).toEqual({ action: 'open', isFull: true, paths: ['a', 'b c'] })
  expect(parseRequest('close a')).toEqual({ action: 'close', isFull: false, paths: ['a'] })
  expect(resolvePath('../x/./y', '/ws/a', '/home/u')).toBe('/ws/x/y')
  expect(resolvePath('~/p', '/ws', '/home/u')).toBe('/home/u/p')
  expect(labelFor('/ws/a/b', '/ws', '/home/u')).toBe('a/b')
  expect(labelFor('/home/u/r', '/ws', '/home/u')).toBe('~/r')
  expect(labelFor('/ws/repo', '/ws/repo/src', '/home/u')).toBe('repo')
})

test('a pane id is per folder, even for two folders of one name', () => {
  const one = paneIdFor('/ws/a/repo')
  expect(one).toMatch(/^diffs-repo-[0-9a-f]{6}$/)
  expect(paneIdFor('/ws/b/repo')).not.toBe(one)
  expect(paneIdFor('/ws/a/repo')).toBe(one)
})

const API = '/ws/shop-api'
const WEB = '/ws/shop-web'

// The world beneath the mod: three repos under /ws, panes kept in a list.
function world(on: On) {
  const clock = mock.clock(on)
  mock.env(on, { HOME: '/home/u' })
  const open: string[] = []
  // While `hangs`, a git status never ends, as a stuck call would.
  const control = { hangs: false }
  // How each pane was last asked to open: `full`, or `dock` beside the chat.
  const placements: Record<string, string> = {}
  on('command.register', () => ({ value: { command: 'diffs' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('ui.open', (_, e) => {
    if (!open.includes(e.id)) open.push(e.id)
    placements[e.id] = e.placement ?? 'dock'

    return { value: { isPlaced: true } }
  })
  on('ui.close', (_, e) => {
    open.splice(open.indexOf(e.id), 1)

    return { value: undefined }
  })
  on('ui.panes', () => ({
    value: open.map(id => ({ id, title: id, isShown: true, isFocused: false, isPlaced: true })),
  }))
  on('process.run', (_, e) => {
    if (control.hangs && e.argv.includes('status')) return new Promise<never>(() => undefined)
    const cwd = e.init?.cwd ?? ''
    const ok = (stdout: string) => ({
      value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
    })
    const repo = [API, WEB, '/home/u/tools'].find(dir => cwd === dir || cwd.startsWith(`${dir}/`))
    if (repo === undefined) {
      return {
        value: { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository\n', isStdoutTruncated: false, isStderrTruncated: false },
      }
    }
    if (e.argv.includes('rev-parse')) return ok(`${repo}\n`)
    if (e.argv.includes('status')) {
      return ok(repo === API ? '## main...origin/main [ahead 1]\0 M app/Foo.php\0?? notes.txt\0' : '## feature/x\0')
    }

    return ok(repo === API ? API_DIFF : repo === WEB ? WEB_DIFF : '')
  })

  return { open, clock, control, placements }
}

const diffs = (args: string) => ({
  command: 'diffs',
  args,
  origin: { kind: 'composer' as const },
  presentation: { isFullscreen: true, columns: 200 },
})

function pane(requestId: string, bodyColumns: number) {
  return {
    plugin: 'repo-diffs',
    component: 'Pane',
    requestId,
    surface: 'terminal',
    props: {
      title: requestId,
      isFocused: false,
      bodyColumns,
      placement: 'dock',
      scroll: { offset: 0, bodyRows: 40 },
      view: {},
    },
  } as const
}

const BOTH = { options: { default_folders: 'API=shop-api, Web app=shop-web' } }

test('/diffs alone opens the default_folders side by side, wide or narrow', BOTH, async ($, on) => {
  const { open } = world(on)
  await $.session.start({ cwd: '/ws', surface: 'terminal', isInteractive: true })

  const ran = await $.command.run(diffs(''))
  expect(ran.text).toBe('Opened API and Web app.')
  expect(open).toEqual(['diffs'])

  for (const bodyColumns of [160, 60]) {
    const ui = await $.ui.mount(pane('diffs', bodyColumns))
    await ui.press({ key: 'refresh' })

    expect(await ui.find({ type: 'Text', text: /^API main/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^Web app feature\/x/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /app\/Foo\.php/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /src\/page\.tsx/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /\?\? notes\.txt/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /binary file/ })).toBeDefined()
    expect(await ui.find({ type: 'Code' })).toBeDefined()
    await ui.unmount()
  }
})

test('/diffs with folders opens a pane per repo and says which are not repos', async ($, on) => {
  const { open } = world(on)
  await $.session.start({ cwd: '/ws', surface: 'terminal', isInteractive: true })

  const ran = await $.command.run(
    diffs('shop-api/app ~/tools nowhere shop-api'),
  )
  expect(ran.text).toBe(
    [
      'Opened shop-api.',
      'Opened ~/tools.',
      'Each folder has its own pane; switch between them on the tabs.',
      'nowhere: not a git repository',
    ].join('\n'),
  )
  expect(open).toEqual([paneIdFor(API), paneIdFor('/home/u/tools')])

  const ui = await $.ui.mount(pane(paneIdFor(API), 120))
  await ui.press({ key: 'refresh' })
  expect(await ui.find({ type: 'Text', text: /^shop-api main/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /app\/Foo\.php/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /src\/page\.tsx/ })).toBeUndefined()
  await ui.unmount()

  const tools = await $.ui.mount(pane(paneIdFor('/home/u/tools'), 120))
  await tools.press({ key: 'refresh' })
  expect(await tools.find({ type: 'Text', text: /No uncommitted changes/ })).toBeDefined()
  await tools.unmount()
})

test('/diffs close closes one folder\'s pane, or all of them', BOTH, async ($, on) => {
  const { open } = world(on)
  await $.session.start({ cwd: '/ws', surface: 'terminal', isInteractive: true })
  await $.command.run(diffs(''))
  await $.command.run(diffs(`${WEB} ~/tools`))
  expect(open).toHaveLength(3)

  expect((await $.command.run(diffs('close ~/tools'))).text).toBe('Closed 1 diffs pane.')
  expect(open).toEqual(['diffs', paneIdFor(WEB)])

  expect((await $.command.run(diffs('close'))).text).toBe('Closed 2 diffs panes.')
  expect(open).toEqual([])
})

test('/diffs alone, with no default_folders, shows the repo the session runs in', async ($, on) => {
  const { open } = world(on)
  await $.session.start({ cwd: `${WEB}/src`, surface: 'terminal', isInteractive: true })

  expect((await $.command.run(diffs(''))).text).toBe('Opened shop-web.')
  expect(open).toEqual(['diffs'])
})

test('/diffs alone, outside a repo and with no default_folders, says what to do', async ($, on) => {
  const { open } = world(on)
  await $.session.start({ cwd: '/ws', surface: 'terminal', isInteractive: true })

  expect((await $.command.run(diffs(''))).text).toBe(
    'This folder is not a git repository: name folders, as /diffs <folder> ..., or set the default_folders option.',
  )
  expect(open).toEqual([])
})

test('a /diffs argument being typed names the folder to list and the name begun', () => {
  const at = (text: string) => {
    const token = text.split(' ').pop() ?? ''

    return completionTarget(text, text.length - token.length, token, '/ws', '/home/u')
  }

  expect(at('/diffs sh')).toEqual({ listDir: '/ws', namePrefix: 'sh', textBase: '', isFirstArg: true })
  expect(at('/diffs a ../x/sh')).toEqual({ listDir: '/x', namePrefix: 'sh', textBase: '../x/', isFirstArg: false })
  expect(at('/diffs ~/to')).toEqual({ listDir: '/home/u', namePrefix: 'to', textBase: '~/', isFirstArg: true })
  expect(at('/diffs "sh')).toEqual({ listDir: '/ws', namePrefix: 'sh', textBase: '"', isFirstArg: true })
  expect(at('/diffs /')).toEqual({ listDir: '/', namePrefix: '', textBase: '/', isFirstArg: true })
  expect(at('/diffsx sh')).toBeNull()
  expect(at('look at sh')).toBeNull()
  expect(completionTarget('/diffs', 0, '/diffs', '/ws', '/home/u')).toBeNull()
})

// Folders under /ws: a repo, a worktree of it, a plain folder, a file and a
// hidden folder.
function folders(on: On) {
  const dirs: Record<string, { name: string; kind: 'file' | 'dir' }[]> = {
    '/ws': [
      { name: 'shop-api', kind: 'dir' },
      { name: 'shop-web', kind: 'dir' },
      { name: 'shop-docs', kind: 'dir' },
      { name: 'shop-notes.txt', kind: 'file' },
      { name: '.shop-cache', kind: 'dir' },
    ],
  }
  const files: Record<string, string> = {
    '/ws/shop-api/.git/HEAD': 'ref: refs/heads/main\n',
    '/ws/shop-web/.git': 'gitdir: /ws/shop-api/.git/worktrees/shop-web\n',
    '/ws/shop-api/.git/worktrees/shop-web/HEAD': 'ref: refs/heads/feature/x\n',
  }
  const kinds: Record<string, 'file' | 'dir'> = {
    '/ws/shop-api': 'dir', '/ws/shop-web': 'dir', '/ws/shop-docs': 'dir', '/ws/shop-api/.git': 'dir', '/ws/shop-web/.git': 'file',
  }
  on('fs.list', (_, e) => ({
    value: (dirs[e.path] ?? []).map(entry => ({ ...entry, size: 0, mtimeMs: 0, isLink: false })),
  }))
  on('fs.stat', (_, e) => {
    // What a missing path stands as here; the engine's own call rejects.
    const kind = kinds[e.path] ?? 'other'

    return { value: { kind, size: 0, mtimeMs: 0, isLink: false } as never }
  })
  on('fs.read', (_, e) => ({ value: files[e.path] ?? '' }))
  on('prompt.autocomplete', () => ({ suggestions: [] }))
}

const typing = (text: string) => {
  const token = text.split(' ').pop() ?? ''

  return { text, cursor: text.length, token, start: text.length - token.length }
}

test('/diffs suggests folders as they are typed, repos first with their branch', async ($, on) => {
  // The test engine runs this event; its typings leave it out.
  type Autocomplete = { autocomplete: (e: PromptAutocompleteInput) => Promise<PromptAutocompleteResult> }
  const prompt = $.prompt as unknown as Autocomplete
  world(on)
  folders(on)
  await $.session.start({ cwd: '/ws', surface: 'terminal', isInteractive: true })

  const shop = await prompt.autocomplete(typing('/diffs sho'))
  expect(shop.suggestions).toEqual([
    { text: 'shop-api', label: 'shop-api', description: 'git · main' },
    { text: 'shop-web', label: 'shop-web', description: 'git · feature/x' },
    { text: 'shop-docs/', label: 'shop-docs/', description: 'folder' },
  ])

  const after = await prompt.autocomplete(typing('/diffs shop-api shop'))
  expect(after.suggestions.map(row => row.text)).toEqual(['shop-web', 'shop-docs/'])

  const keyword = await prompt.autocomplete(typing('/diffs cl'))
  expect(keyword.suggestions).toEqual([{ text: 'close', description: 'close the named panes, or all' }])

  const hidden = await prompt.autocomplete(typing('/diffs .sh'))
  expect(hidden.suggestions).toEqual([{ text: '.shop-cache/', label: '.shop-cache/', description: 'folder' }])

  expect((await prompt.autocomplete(typing('fix the sho'))).suggestions).toEqual([])
})

// The session's state, held here so a test can start it over as /clear does.
function sessionState(on: On) {
  const values = new Map<string, { value: unknown; version: number }>()
  on('state.get', (_, e) => ({ value: values.get(e.key) ?? { value: undefined, version: 0 } }))
  on('state.set', (_, e) => {
    const version = values.get(e.key)?.version ?? 0
    if (e.ifVersion !== undefined && e.ifVersion !== version) return { value: { isSet: false, version } }
    values.set(e.key, { value: e.value, version: version + 1 })

    return { value: { isSet: true, version: version + 1 } }
  })

  // An atom stores its value wrapped with its shape tag.
  const keys = (key: string) => Object.keys((values.get(key)?.value as { value?: object } | undefined)?.value ?? {})

  return { clear: () => values.clear(), keys }
}

test('after /clear empties the state, open panes keep their repos and keep refreshing', BOTH, async ($, on) => {
  const { open, clock } = world(on)
  const state = sessionState(on)
  await $.session.start({ cwd: '/ws', surface: 'terminal', isInteractive: true })
  await $.command.run(diffs(''))
  await $.command.run(diffs(WEB))
  await clock.advance(0)
  expect(open).toEqual(['diffs', paneIdFor(WEB)])

  // What /clear does: the session's state starts over, the panes stay open.
  state.clear()

  const early = await $.ui.mount(pane(paneIdFor(WEB), 120))
  expect(await early.find({ type: 'Text', text: /lost what it showed/ })).toBeUndefined()
  expect(await early.find({ type: 'Text', text: /^shop-web$/ })).toBeDefined()
  await early.unmount()

  // The timer's next check reads git again, with no press of Refresh.
  await clock.advance(6000)
  expect(state.keys('panes').sort()).toEqual(['diffs', paneIdFor(WEB)].sort())

  const web = await $.ui.mount(pane(paneIdFor(WEB), 120))
  expect(await web.find({ type: 'Text', text: /^shop-web feature\/x/ })).toBeDefined()
  expect(await web.find({ type: 'Text', text: /src\/page\.tsx/ })).toBeDefined()
  await web.unmount()

  const both = await $.ui.mount(pane('diffs', 160))
  expect(await both.find({ type: 'Text', text: /^API main/ })).toBeDefined()
  await both.unmount()
})

test('a refresh that hangs is passed by the next after 30 s, and Refresh never waits on it', async ($, on) => {
  const { clock, control } = world(on)
  control.hangs = true
  await $.session.start({ cwd: '/ws', surface: 'terminal', isInteractive: true })
  await $.command.run(diffs(WEB))
  await clock.advance(10000)

  const ui = await $.ui.mount(pane(paneIdFor(WEB), 120))
  expect(await ui.find({ type: 'Text', text: /^Reading git/ })).toBeDefined()
  await ui.unmount()

  control.hangs = false
  await clock.advance(25000)
  const after = await $.ui.mount(pane(paneIdFor(WEB), 120))
  expect(await after.find({ type: 'Text', text: /^shop-web feature\/x/ })).toBeDefined()
  await after.unmount()
})

test('Refresh reads git even while a hung refresh holds the poll', async ($, on) => {
  const { clock, control } = world(on)
  control.hangs = true
  await $.session.start({ cwd: '/ws', surface: 'terminal', isInteractive: true })
  await $.command.run(diffs(WEB))
  await clock.advance(2000)
  control.hangs = false

  const ui = await $.ui.mount(pane(paneIdFor(WEB), 120))
  await ui.press({ key: 'refresh' })
  expect(await ui.find({ type: 'Text', text: /^shop-web feature\/x/ })).toBeDefined()
  await ui.unmount()
})

// The store sessions share, held here so a test can look in it and carry it
// from one session to the next.
function sharedStore(on: On, held: Map<string, unknown>) {
  on('store.get', (_, e) => ({ value: held.get(e.key) }))
  on('store.set', (_, e) => {
    held.set(e.key, JSON.parse(JSON.stringify(e.value)))

    return { value: undefined }
  })
  on('store.delete', (_, e) => {
    held.delete(e.key)

    return { value: undefined }
  })
}

// Which folders exist, for the reopen's check that a repo is still there.
function existing(on: On, dirs: readonly string[]) {
  on('fs.stat', (_, e) => ({
    value: { kind: dirs.includes(e.path) ? 'dir' : 'other', size: 0, mtimeMs: 0, isLink: false } as never,
  }))
}

const lastPanes = (held: Map<string, unknown>) => Object.keys((held.get('last:/ws') ?? {}) as object).sort()

test('the panes /diffs opens are remembered for the folder, and /diffs close forgets them', BOTH, async ($, on) => {
  const held = new Map<string, unknown>()
  world(on)
  sharedStore(on, held)
  await $.session.start({ cwd: '/ws', surface: 'terminal', isInteractive: true })

  await $.command.run(diffs(''))
  await $.command.run(diffs(`${WEB} ~/tools`))
  expect(lastPanes(held)).toEqual(['diffs', paneIdFor(WEB), paneIdFor('/home/u/tools')].sort())

  await $.command.run(diffs('close ~/tools'))
  expect(lastPanes(held)).toEqual(['diffs', paneIdFor(WEB)].sort())

  await $.command.run(diffs('close'))
  expect(held.has('last:/ws')).toBe(false)
})

test('a new session in the folder opens its last panes and reads git into them', async ($, on) => {
  const held = new Map<string, unknown>([[
    'last:/ws',
    {
      [paneIdFor(WEB)]: { spec: { title: 'shop-web', repos: [{ dir: WEB, label: 'shop-web' }] } },
      // A repo removed since: its pane is left out.
      [paneIdFor('/ws/gone')]: { spec: { title: 'gone', repos: [{ dir: '/ws/gone', label: 'gone' }] } },
    },
  ]])
  const { open, clock } = world(on)
  sharedStore(on, held)
  existing(on, [API, WEB])
  await $.session.start({ cwd: '/ws', surface: 'terminal', isInteractive: true })
  await clock.advance(0)

  expect(open).toEqual([paneIdFor(WEB)])
  const ui = await $.ui.mount(pane(paneIdFor(WEB), 120))
  expect(await ui.find({ type: 'Text', text: /^shop-web feature\/x/ })).toBeDefined()
  await ui.unmount()
})

test('a session in another folder opens nothing', async ($, on) => {
  const held = new Map<string, unknown>([[
    'last:/ws',
    { [paneIdFor(WEB)]: { spec: { title: 'shop-web', repos: [{ dir: WEB, label: 'shop-web' }] } } },
  ]])
  const { open } = world(on)
  sharedStore(on, held)
  existing(on, [API, WEB])
  await $.session.start({ cwd: API, surface: 'terminal', isInteractive: true })

  expect(open).toEqual([])
})

test('with reopen_last off, a new session opens nothing', { options: { reopen_last: false } }, async ($, on) => {
  const held = new Map<string, unknown>([[
    'last:/ws',
    { [paneIdFor(WEB)]: { spec: { title: 'shop-web', repos: [{ dir: WEB, label: 'shop-web' }] } } },
  ]])
  const { open } = world(on)
  sharedStore(on, held)
  existing(on, [API, WEB])
  await $.session.start({ cwd: '/ws', surface: 'terminal', isInteractive: true })

  expect(open).toEqual([])
})

test('a pane opened full comes back beside the chat', async ($, on) => {
  const held = new Map<string, unknown>()
  const { placements } = world(on)
  sharedStore(on, held)
  existing(on, [API, WEB])
  await $.session.start({ cwd: '/ws', surface: 'terminal', isInteractive: true })
  await $.command.run(diffs(`full ${API}`))
  expect(placements[paneIdFor(API)]).toBe('full')
  expect(held.get('last:/ws')).toEqual({
    [paneIdFor(API)]: { spec: { title: 'shop-api', repos: [{ dir: API, label: 'shop-api' }] } },
  })
})

test('a remembered pane reopens beside the chat', async ($, on) => {
  const held = new Map<string, unknown>([[
    'last:/ws',
    // What 0.5.0 stored for a pane opened full.
    { [paneIdFor(API)]: { spec: { title: 'shop-api', repos: [{ dir: API, label: 'shop-api' }] }, isFull: true } },
  ]])
  const { open, placements } = world(on)
  sharedStore(on, held)
  existing(on, [API, WEB])
  await $.session.start({ cwd: '/ws', surface: 'terminal', isInteractive: true })

  expect(open).toEqual([paneIdFor(API)])
  expect(placements[paneIdFor(API)]).toBe('dock')
})
