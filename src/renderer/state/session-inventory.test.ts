import { afterEach, expect, it, vi } from 'vitest'
import type { SessionRow } from '../../shared/ipc-contract'

afterEach(() => vi.unstubAllGlobals())

it('keeps the latest session inventory when an older refresh finishes loading history late', async () => {
  let finishHistory!: (value: []) => void
  const history = new Promise<[]>((resolve) => {
    finishHistory = resolve
  })
  const child: SessionRow = {
    id: 'child',
    workspaceId: 'workspace',
    backend: 'codex',
    model: 'test',
    effort: 'high',
    title: 'Review',
    createdAt: 0,
    closedAt: null,
    forkedFrom: null,
    providerSessionId: null,
    parentSessionId: 'parent'
  }
  const list = vi.fn().mockResolvedValueOnce([child]).mockResolvedValueOnce([])
  const eventsAfter = vi.fn().mockReturnValue(history)
  vi.stubGlobal('window', { loom: { sessions: { list, eventsAfter } } })
  const { useSessions } = await import('./sessions')
  useSessions.setState({
    sessionsByWorkspace: { workspace: [child] },
    unreadBySession: { child: { workspaceId: 'workspace', seq: 1, eventId: 1 } }
  })
  const older = useSessions.getState().load('workspace')
  await vi.waitFor(() => expect(eventsAfter).toHaveBeenCalledOnce())
  await useSessions.getState().load('workspace')
  finishHistory([])
  await older
  expect(useSessions.getState().sessionsByWorkspace.workspace).toEqual([])
  expect(useSessions.getState().activeSessionByWorkspace.workspace).toBeNull()
  expect(useSessions.getState().unreadBySession.child?.seq).toBe(0)
})
