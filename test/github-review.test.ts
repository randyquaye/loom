import { describe, expect, it, vi } from 'vitest'
import { readPullRequestReview } from '../src/main/integrations/github/review'

const detail = {
  number: 7,
  title: 'PR',
  headRefName: 'feature',
  baseRefName: 'main',
  state: 'OPEN',
  isDraft: false,
  url: 'https://github.com/o/r/pull/7',
  author: null,
  updatedAt: '',
  reviewDecision: '',
  statusCheckRollup: [],
  body: 'Description',
  headRefOid: 'a',
  baseRefOid: 'b',
  headRepository: { nameWithOwner: 'fork/r' },
  comments: [],
  changedFiles: 2,
  labels: [{ name: 'bug' }],
  reviewRequests: [{ login: 'reviewer' }, { name: 'Core team', slug: 'core' }]
}
function executor(moved = false) {
  return vi.fn(async (args: readonly string[]) => {
    if (args[0] === 'api')
      return JSON.stringify([
        {
          filename: 'a.txt',
          status: 'modified',
          additions: 2,
          deletions: 1,
          patch: '@@ -1 +1,2 @@\n-old\n+new'
        },
        { filename: 'image.png', status: 'modified', additions: 0, deletions: 0 }
      ])
    if (args.some((a) => a === '--json=headRefOid,baseRefOid'))
      return JSON.stringify({ headRefOid: moved ? 'changed' : 'a', baseRefOid: 'b' })
    return JSON.stringify(detail)
  })
}
describe('read-only PR review', () => {
  it('preserves revision identity and distinguishes incomplete and unavailable patches', async () => {
    const exec = executor()
    const review = await readPullRequestReview({ owner: 'o', repo: 'r' }, 7, exec)
    expect(review).toMatchObject({
      headSha: 'a',
      baseSha: 'b',
      headRepository: 'fork/r',
      labels: ['bug'],
      requestedReviewers: ['reviewer', 'Core team'],
      filesTruncated: false,
      files: [
        { path: 'a.txt', patchState: 'truncated' },
        { path: 'image.png', patch: null, patchState: 'unavailable' }
      ]
    })
    expect(
      exec.mock.calls.every(
        ([args]) => args[0] === 'pr' || (args[0] === 'api' && args.includes('--method=GET'))
      )
    ).toBe(true)
  })
  it('rejects files observed across changing PR revisions', async () => {
    await expect(readPullRequestReview({ owner: 'o', repo: 'r' }, 7, executor(true))).rejects.toThrow(
      /changed/
    )
  })
})

it('bounds retained patch content while preserving file counts and explicit truncation', async () => {
  const exec = executor()
  const read = async (args: readonly string[]) =>
    args[0] === 'api'
      ? JSON.stringify([
          {
            filename: 'large.txt',
            status: 'added',
            additions: 1,
            deletions: 0,
            patch: '@@ -0,0 +1 @@\n+' + 'x'.repeat(3 * 1024 * 1024)
          }
        ])
      : exec(args)
  const review = await readPullRequestReview({ owner: 'o', repo: 'r' }, 7, read)
  expect(review.files[0]).toMatchObject({ additions: 1, patchState: 'truncated' })
  expect(Buffer.byteLength(review.files[0]?.patch ?? '')).toBeLessThan(3 * 1024 * 1024)
  expect(review.filesTruncated).toBe(true)
})

it('marks missing hunk context truncated even when addition/deletion totals match', async () => {
  const exec = executor()
  const read = async (args: readonly string[]) =>
    args[0] === 'api'
      ? JSON.stringify([
          {
            filename: 'deleted.txt',
            status: 'removed',
            additions: 0,
            deletions: 1,
            patch: '@@ -1,4 +1,3 @@\n-old'
          }
        ])
      : exec(args)
  const review = await readPullRequestReview({ owner: 'o', repo: 'r' }, 7, read)
  expect(review.files[0]).toMatchObject({ status: 'deleted', patchState: 'truncated' })
})
