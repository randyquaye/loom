import { useId, useState } from 'react'
import type { IntegrationBlocker, PullRequestFile } from '../../../shared/ipc-contract'
import { useFiles, type PullRequestTab } from '../../state/files'
import { DiffContent, type DiffLayout } from '../viewer/DiffView'
import { PullRequestOverview } from './PullRequestOverview'
import './pr-review.css'

const TABS: { id: PullRequestTab; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'diff', label: 'Diff' }
]

function blockerMessage(result: IntegrationBlocker): string {
  switch (result.kind) {
    case 'no-remote':
      return 'This workspace has no GitHub repository.'
    case 'not-installed':
    case 'not-authenticated':
      return result.hint
    case 'failed':
      return result.message
  }
}

/** GitHub supplies hunk bodies. Headers retain exact old/new paths, including quoted filenames. */
function fileDiff(file: PullRequestFile): string {
  const quote = (path: string) =>
    `"${path.replace(/[\u0000-\u001f\u007f"\\]/g, (char) =>
      char === '"' || char === '\\' ? `\\${char}` : `\\${char.charCodeAt(0).toString(8).padStart(3, '0')}`
    )}"`
  const oldPath = file.previousPath ?? file.path
  const oldSide = file.status === 'added' ? '/dev/null' : quote(`a/${oldPath}`)
  const newSide = file.status === 'deleted' ? '/dev/null' : quote(`b/${file.path}`)
  return `diff --git ${quote(`a/${oldPath}`)} ${quote(`b/${file.path}`)}\n--- ${oldSide}\n+++ ${newSide}\n${file.patch ?? ''}\n`
}

export function PullRequestView({ workspaceId }: { workspaceId: string }) {
  const view = useFiles((state) => state.pullRequestByWorkspace[workspaceId])
  const setTab = useFiles((state) => state.setPullRequestTab)
  const selectFile = useFiles((state) => state.selectPullRequestFile)
  const reload = useFiles((state) => state.loadPullRequest)
  const [layout, setLayout] = useState<DiffLayout>('unified')
  const id = useId()

  if (!view) return <div className="viewer-empty">Choose a pull request.</div>
  const complete = view.result?.kind === 'ok' ? view.result.review : null
  const review = complete ?? view.overview
  const files = complete?.files ?? []
  const fileIndex = files.findIndex((file) => file.path === view.selectedPath)
  const file = files[fileIndex]

  return (
    <section className="pr-review" aria-label={`Pull request #${view.number}`}>
      <header className="pr-review-head">
        <div className="pr-review-title">
          <h1>{review?.title ?? `Pull request #${view.number}`}</h1>
          <span className="muted">#{view.number}</span>
        </div>
        <div className="pr-review-meta">
          {review && (
            <>
              <span className="badge pr-review-state" data-state={review.isDraft ? 'draft' : review.state}>
                {review.isDraft
                  ? 'Draft'
                  : review.state === 'open'
                    ? 'Open'
                    : review.state === 'merged'
                      ? 'Merged'
                      : 'Closed'}
              </span>
              <span>
                {review.author ?? 'Unknown author'} · {review.headRefName} → {review.baseRefName}
              </span>
            </>
          )}
          <span className="grow" />
          {review?.url.startsWith('https://') && (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => void window.loom.shell.openExternal(review.url)}
            >
              Open on GitHub ↗
            </button>
          )}
          <button
            type="button"
            className="btn btn-ghost"
            disabled={view.loading}
            onClick={() => void reload(workspaceId, true)}
          >
            {view.loading ? 'Loading…' : 'Refresh'}
          </button>
        </div>
      </header>
      <div className="pr-review-tabs" role="tablist" aria-label="Pull request views">
        {TABS.map((tab, index) => (
          <button
            key={tab.id}
            id={`${id}-tab-${tab.id}`}
            type="button"
            role="tab"
            className={`tab${view.tab === tab.id ? ' tab-on' : ''}`}
            aria-selected={view.tab === tab.id}
            aria-controls={`${id}-${tab.id === 'overview' ? 'overview' : 'code'}`}
            tabIndex={view.tab === tab.id ? 0 : -1}
            onClick={() => setTab(workspaceId, tab.id)}
            onKeyDown={(event) => {
              const next =
                event.key === 'ArrowRight'
                  ? (index + 1) % TABS.length
                  : event.key === 'ArrowLeft'
                    ? (index + TABS.length - 1) % TABS.length
                    : event.key === 'Home'
                      ? 0
                      : event.key === 'End'
                        ? TABS.length - 1
                        : null
              if (next === null) return
              event.preventDefault()
              const target = TABS[next]!
              setTab(workspaceId, target.id)
              document.getElementById(`${id}-tab-${target.id}`)?.focus()
            }}
          >
            {tab.label}
          </button>
        ))}
      </div>
      {review === null ? (
        <div className="pr-review-empty" role={view.loading ? 'status' : 'alert'}>
          {view.result && view.result.kind !== 'ok' ? blockerMessage(view.result) : 'Loading pull request…'}
        </div>
      ) : (
        <>
          <div
            id={`${id}-overview`}
            role="tabpanel"
            aria-labelledby={`${id}-tab-overview`}
            className="pr-overview-pane"
            hidden={view.tab !== 'overview'}
          >
            <PullRequestOverview
              review={review}
              onDiff={() => {
                setTab(workspaceId, 'diff')
                requestAnimationFrame(() => document.getElementById(`${id}-tab-diff`)?.focus())
              }}
            />
          </div>
          <div
            id={`${id}-code`}
            role="tabpanel"
            aria-labelledby={`${id}-tab-${view.tab}`}
            className="pr-code-layout"
            hidden={view.tab === 'overview'}
          >
            <section className="pr-code-pane" aria-label="Pull request diff">
              <div className="pr-diff-toolbar">
                <span className="pr-diff-refs" title={`${review.baseSha} → ${review.headSha}`}>
                  {review.baseRefName} → {review.headRefName}
                </span>
                <span className="muted">
                  {complete ? files.length : view.overview?.changedFiles} files
                  {complete?.filesTruncated ? ' shown' : ''}
                </span>
                <div className="segmented" role="group" aria-label="Diff layout">
                  {(['unified', 'split'] as const).map((value) => (
                    <button
                      key={value}
                      type="button"
                      data-on={layout === value}
                      aria-pressed={layout === value}
                      onClick={() => setLayout(value)}
                    >
                      {value === 'unified' ? 'Unified' : 'Split'}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Previous file"
                  disabled={fileIndex <= 0}
                  onClick={() => selectFile(workspaceId, files[fileIndex - 1]!.path)}
                >
                  ←
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Next file"
                  disabled={fileIndex < 0 || fileIndex >= files.length - 1}
                  onClick={() => selectFile(workspaceId, files[fileIndex + 1]!.path)}
                >
                  →
                </button>
              </div>
              {complete?.filesTruncated && (
                <p className="pr-review-notice" role="status">
                  GitHub returned a partial file list. Open on GitHub for the remaining changes.
                </p>
              )}
              {file?.previousPath && <p className="pr-review-notice">Renamed from {file.previousPath}</p>}
              {file?.patchState === 'truncated' && (
                <p className="pr-review-notice" role="status">
                  This patch is incomplete. Line counts below describe the displayed portion.
                </p>
              )}
              <div className="pr-diff-scroll" key={file?.path}>
                {!complete ? (
                  <p className="pr-review-empty" role="status">
                    Loading changed files…
                  </p>
                ) : !file ? (
                  <p className="pr-review-empty">No changed files reported.</p>
                ) : file.patch === null ? (
                  <p className="pr-review-empty">
                    {file.path}: GitHub did not provide a textual patch. Open on GitHub to inspect this file.
                  </p>
                ) : view.tab === 'diff' ? (
                  <DiffContent diff={fileDiff(file)} layout={layout} path={file.path} />
                ) : null}
              </div>
            </section>
          </div>
        </>
      )}
    </section>
  )
}
