import { z } from 'zod'
import type { PullRequestReview, PullRequestFile, PullRequestOverview } from '../../../shared/ipc-contract'
import { parsePrDetailList } from './prs'
import { ghExec, type GhExec } from './gh'
import type { GithubRepoRef } from './repo-ref'

const identity = z.object({ headRefOid: z.string(), baseRefOid: z.string() })
const overview = identity.extend({
  body: z.string(),
  labels: z.array(z.object({ name: z.string() })),
  reviewRequests: z.array(
    z.object({ login: z.string().optional(), name: z.string().optional(), slug: z.string().optional() })
  ),
  headRepository: z.object({ nameWithOwner: z.string() }).nullish(),
  changedFiles: z.number().int().nonnegative(),
  comments: z.array(
    z.object({
      author: z.object({ login: z.string() }).nullish(),
      body: z.string(),
      url: z.string(),
      createdAt: z.string()
    })
  )
})
const file = z.object({
  filename: z.string(),
  previous_filename: z.string().optional(),
  status: z.enum(['added', 'removed', 'modified', 'renamed', 'copied', 'changed', 'unchanged']),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  patch: z.string().optional()
})
const fields =
  'number,title,headRefName,baseRefName,state,isDraft,url,author,updatedAt,reviewDecision,statusCheckRollup,body,headRefOid,baseRefOid,headRepository,comments,changedFiles,labels,reviewRequests'

/** GitHub may omit context without changing the reported addition/deletion totals. */
function hasCompleteHunks(lines: string[]): boolean {
  let oldRemaining = 0
  let newRemaining = 0
  let seenHunk = false
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? ''
    const header = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line)
    if (header) {
      if (oldRemaining !== 0 || newRemaining !== 0) return false
      oldRemaining = Number(header[1] ?? 1)
      newRemaining = Number(header[2] ?? 1)
      seenHunk = true
    } else if (line.startsWith('\\ No newline at end of file')) continue
    else if (line === '' && index === lines.length - 1) continue
    else {
      if (!seenHunk) return false
      if (line.startsWith(' ')) {
        oldRemaining--
        newRemaining--
      } else if (line.startsWith('-')) oldRemaining--
      else if (line.startsWith('+')) newRemaining--
      else return false
      if (oldRemaining < 0 || newRemaining < 0) return false
    }
  }
  return seenHunk && oldRemaining === 0 && newRemaining === 0
}

function toFile(value: z.infer<typeof file>): PullRequestFile {
  const patch = value.patch || null
  const lines = patch?.split('\n') ?? []
  const complete =
    hasCompleteHunks(lines) &&
    lines.filter((line) => line.startsWith('+')).length === value.additions &&
    lines.filter((line) => line.startsWith('-')).length === value.deletions
  return {
    path: value.filename,
    previousPath: value.previous_filename ?? null,
    status:
      value.status === 'removed'
        ? 'deleted'
        : value.status === 'added' || value.status === 'copied'
          ? 'added'
          : value.status === 'renamed'
            ? 'renamed'
            : 'modified',
    additions: value.additions,
    deletions: value.deletions,
    patch,
    patchState: patch === null ? 'unavailable' : complete ? 'available' : 'truncated'
  }
}

/** Overview needs no patch reads, so it can be displayed before the diff finishes. */
export async function readPullRequestOverview(
  ref: GithubRepoRef,
  number: number,
  exec: GhExec = ghExec
): Promise<PullRequestOverview> {
  const repository = `${ref.owner}/${ref.repo}`
  const args = ['pr', 'view', String(number), `--repo=${repository}`, `--json=${fields}`]
  const raw: unknown = JSON.parse(await exec(args))
  const value = overview.parse(raw)
  const detail = parsePrDetailList(JSON.stringify([raw]), args)[0]
  if (!detail || detail.number !== number) throw new Error('GitHub returned a different PR')
  return {
    ...detail,
    labels: value.labels.map((label) => label.name),
    requestedReviewers: value.reviewRequests
      .map((request) => request.login ?? request.name ?? request.slug ?? '')
      .filter(Boolean),
    repository,
    body: value.body,
    headSha: value.headRefOid,
    baseSha: value.baseRefOid,
    headRepository: value.headRepository?.nameWithOwner ?? null,
    changedFiles: value.changedFiles,
    comments: value.comments.map((comment) => ({
      author: comment.author?.login ?? null,
      body: comment.body,
      url: comment.url,
      createdAt: Date.parse(comment.createdAt) || 0
    })),
    activityNotice:
      'Available discussion comments only; review threads and timeline events are unavailable. GitHub may limit comments.'
  }
}

/** Read GitHub's chosen PR without consulting or modifying the worktree. */
export async function readPullRequestReview(
  ref: GithubRepoRef,
  number: number,
  exec: GhExec = ghExec,
  initial?: PullRequestOverview
): Promise<PullRequestReview> {
  const repository = `${ref.owner}/${ref.repo}`
  const value = initial ?? (await readPullRequestOverview(ref, number, exec))
  const files: PullRequestFile[] = []
  let patchBytesRemaining = 2 * 1024 * 1024
  for (let page = 1; page <= 30; page++) {
    const pageFiles = z
      .array(file)
      .max(100)
      .parse(
        JSON.parse(
          await exec([
            'api',
            '--method=GET',
            `repos/${repository}/pulls/${number}/files?per_page=100&page=${page}`
          ])
        )
      )
    for (const item of pageFiles) {
      const entry = toFile(item)
      if (entry.patch !== null) {
        const bytes = Buffer.from(entry.patch)
        if (bytes.length > patchBytesRemaining) {
          const prefix = bytes.subarray(0, patchBytesRemaining).toString('utf8')
          entry.patch = prefix.slice(0, Math.max(0, prefix.lastIndexOf('\n')))
          entry.patchState = 'truncated'
        }
        patchBytesRemaining -= Buffer.byteLength(entry.patch)
      }
      files.push(entry)
    }
    if (pageFiles.length < 100 || files.length >= value.changedFiles) break
  }
  const final = identity.parse(
    JSON.parse(
      await exec(['pr', 'view', String(number), `--repo=${repository}`, '--json=headRefOid,baseRefOid'])
    )
  )
  if (final.headRefOid !== value.headSha || final.baseRefOid !== value.baseSha)
    throw new Error('PR revisions changed while loading; refresh to read a consistent diff')
  return {
    ...value,
    files,
    filesTruncated: files.length !== value.changedFiles
  }
}
