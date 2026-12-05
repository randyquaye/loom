import { createReviewService } from '../review/service'
import { busySessionWorkspaces } from '../sessions/service'
import { handle, type IpcDeps } from './registry'

export function registerReviewsIpc({ db }: IpcDeps): void {
  const reviews = createReviewService(db, {
    isWorkspaceBusy: (workspaceId) => busySessionWorkspaces(db).includes(workspaceId)
  })
  handle('reviews:begin', ({ workspaceId, sessionId }) => reviews.begin(workspaceId, sessionId))
  handle('reviews:finish', ({ workspaceId, id }) => reviews.finish(workspaceId, id))
  handle('reviews:list', ({ workspaceId }) => reviews.list(workspaceId))
  handle('reviews:read', ({ workspaceId, id }) => reviews.read(workspaceId, id))
  handle('reviews:remove', ({ workspaceId, id }) => reviews.remove(workspaceId, id))
}
