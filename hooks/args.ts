// What `/diffs` was asked: open or close, whole-window or not, which folders.
export type DiffsRequest = { action: 'open' | 'close'; isFull: boolean; paths: string[] }

// Words of the arguments; a path with spaces goes in quotes.
export function splitArgs(text: string): string[] {
  const words: string[] = []
  for (const match of text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
    const word = match[1] ?? match[2] ?? match[3] ?? ''
    if (word !== '') words.push(word)
  }

  return words
}

export function parseRequest(text: string): DiffsRequest {
  const request: DiffsRequest = { action: 'open', isFull: false, paths: [] }
  splitArgs(text).forEach((word, at) => {
    if (at === 0 && word === 'close') request.action = 'close'
    else if (word === 'full' || word === '--full') request.isFull = true
    else request.paths.push(word)
  })

  return request
}

// An absolute, normalised path: `~` is the home folder, a relative path is
// read from the session's working directory.
export function resolvePath(path: string, cwd: string, home: string): string {
  let full = path
  if (full === '~') full = home
  else if (full.startsWith('~/')) full = home + full.slice(1)
  else if (!full.startsWith('/')) full = `${cwd}/${full}`

  const parts: string[] = []
  for (const part of full.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }

  return `/${parts.join('/')}`
}

// One pane per repo: the folder's name, kept to the id's letters, and a short
// hash of the whole path so two folders of the same name get two panes.
export function paneIdFor(dir: string): string {
  const name = dir.split('/').filter(Boolean).pop() ?? 'root'
  const slug = name.replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 40) || 'repo'
  let hash = 0x811c9dc5
  for (let at = 0; at < dir.length; at++) {
    hash ^= dir.charCodeAt(at)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }

  return `diffs-${slug}-${hash.toString(16).padStart(8, '0').slice(0, 6)}`
}

// The name drawn for a repo: its folder's name when the working directory is
// in it, its path from the working directory when it is inside that, from home
// with `~` when it is there, else the full path.
export function labelFor(dir: string, cwd: string, home: string): string {
  if (cwd === dir || cwd.startsWith(`${dir}/`)) return dir.split('/').filter(Boolean).pop() ?? dir
  if (dir.startsWith(`${cwd}/`)) return dir.slice(cwd.length + 1)
  if (home !== '' && dir.startsWith(`${home}/`)) return `~${dir.slice(home.length)}`

  return dir
}

// The `default_folders` option: folders separated by commas or new lines,
// each either `path` or `Label=path`.
export function parseFolderList(text: string): { label: string | null; path: string }[] {
  return text
    .split(/[,\n]/)
    .map(entry => entry.trim())
    .filter(entry => entry !== '')
    .map(entry => {
      const at = entry.indexOf('=')
      if (at <= 0) return { label: null, path: entry }

      return { label: entry.slice(0, at).trim(), path: entry.slice(at + 1).trim() }
    })
    .filter(entry => entry.path !== '')
}

// Where a `/diffs` argument being typed points: the folder to list, the start
// of the name typed in it, and the text kept ahead of each suggested name.
// Null when the token is not an argument of `/diffs`.
export type CompletionTarget = { listDir: string; namePrefix: string; textBase: string; isFirstArg: boolean }

const COMMAND_RE = /^\s*\/(?:repo-diffs:)?diffs\s/

export function completionTarget(text: string, start: number, token: string, cwd: string, home: string): CompletionTarget | null {
  const command = COMMAND_RE.exec(text)
  if (command === null || start < command[0].length) return null

  const quote = token.startsWith('"') || token.startsWith("'") ? token[0] ?? '' : ''
  const typed = token.slice(quote.length)
  const slash = typed.lastIndexOf('/')
  const dirPart = slash === -1 ? '' : typed.slice(0, slash + 1)
  const namePrefix = typed.slice(slash + 1)
  let listDir = cwd
  if (dirPart !== '') listDir = resolvePath(dirPart, cwd, home)
  else if (typed === '~') return { listDir: home, namePrefix: '', textBase: `${quote}~/`, isFirstArg: false }

  const isFirstArg = text.slice(command[0].length, start).trim() === ''

  return { listDir, namePrefix, textBase: quote + dirPart, isFirstArg }
}
