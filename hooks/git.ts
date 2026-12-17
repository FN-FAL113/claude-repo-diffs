import type { FileChange } from '../types'

// A Code element draws at most 100000 characters, and both repos share one
// drawing: each repo gets this much diff text, a single file at most a third.
export const REPO_BUDGET = 45000
const FILE_BUDGET = 15000

export type StatusSummary = {
  branch: string
  ahead: number
  behind: number
  untracked: string[]
}

// `git status --porcelain=v1 --branch --untracked-files=all -z`
export function parseStatus(z: string): StatusSummary {
  const fields = z.split('\0')
  let branch = '?'
  let ahead = 0
  let behind = 0
  const untracked: string[] = []

  for (let i = 0; i < fields.length; i++) {
    const field = fields[i] ?? ''
    if (field === '') continue

    if (field.startsWith('## ')) {
      const head = field.slice(3)
      const noCommits = head.match(/^No commits yet on (.+)$/)
      branch = noCommits?.[1] ?? head.split('...')[0]?.split(' ')[0] ?? '?'
      if (head.startsWith('HEAD (no branch)')) branch = 'detached HEAD'
      ahead = Number(head.match(/ahead (\d+)/)?.[1] ?? 0)
      behind = Number(head.match(/behind (\d+)/)?.[1] ?? 0)
      continue
    }

    const code = field.slice(0, 2)
    if (code === '??') untracked.push(field.slice(3))
    // A rename or copy carries its source path as the next field.
    if (code[0] === 'R' || code[0] === 'C') i++
  }

  return { branch, ahead, behind, untracked }
}

function unquote(path: string): string {
  return path.startsWith('"') && path.endsWith('"') ? path.slice(1, -1) : path
}

function pathAfterPrefix(line: string): string | null {
  const raw = unquote(line.slice(4).replace(/\t$/, ''))
  if (raw === '/dev/null') return null

  return raw.replace(/^[ab]\//, '')
}

// `git diff HEAD --src-prefix=a/ --dst-prefix=b/`, split per file. Each file
// keeps its hunks whole, or none when they would pass the budgets.
export function parseDiff(text: string, budget = REPO_BUDGET): FileChange[] {
  const files: FileChange[] = []
  let file: (FileChange & { lines: string[]; renamedFrom?: string }) | null = null
  let isInHunks = false

  const close = () => {
    if (file === null) return
    const { lines, renamedFrom, ...change } = file
    change.hunks = lines.join('\n')
    if (renamedFrom !== undefined) change.path = `${renamedFrom} → ${change.path}`
    files.push(change)
  }

  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) {
      close()
      const header = line.slice('diff --git '.length)
      const split = header.lastIndexOf(' b/')
      const path = split >= 0 ? header.slice(split + 3) : header
      file = { path: unquote(path), status: 'M', added: 0, removed: 0, hunks: '', note: null, lines: [] }
      isInHunks = false
      continue
    }
    if (file === null) continue

    if (!isInHunks) {
      if (line.startsWith('@@')) {
        isInHunks = true
      } else {
        if (line.startsWith('new file mode')) file.status = 'A'
        else if (line.startsWith('deleted file mode')) file.status = 'D'
        else if (line.startsWith('rename from ')) {
          file.status = 'R'
          file.renamedFrom = unquote(line.slice('rename from '.length))
        } else if (line.startsWith('rename to ')) file.path = unquote(line.slice('rename to '.length))
        else if (line.startsWith('Binary files ')) file.note = 'binary file'
        else if (line.startsWith('old mode ')) file.note = 'file mode changed'
        else if (line.startsWith('+++ ')) file.path = pathAfterPrefix(line) ?? file.path
        else if (line.startsWith('--- ') && file.status === 'D') file.path = pathAfterPrefix(line) ?? file.path
        continue
      }
    }

    if (line === '' ) continue
    file.lines.push(line)
    if (line[0] === '+') file.added++
    else if (line[0] === '-') file.removed++
  }
  close()

  let left = budget
  for (const change of files) {
    if (change.hunks === '') {
      if (change.note === null && change.status === 'R') change.note = 'renamed, no content change'
      else if (change.note === null) change.note = 'no content change'
      continue
    }
    if (change.hunks.length > FILE_BUDGET || change.hunks.length > left) {
      const lineCount = change.added + change.removed
      change.note = `${lineCount} changed lines, too long to show here`
      change.hunks = ''
      continue
    }
    left -= change.hunks.length
  }

  return files
}
