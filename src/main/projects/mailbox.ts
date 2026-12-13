import type { Stats } from 'node:fs'
import { constants } from 'node:fs'
import { lstat, mkdtemp, open, opendir, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Hono } from 'hono'

const REQUEST = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.request\.json$/
const RESPONSE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.response\.json$/
const MAX_REQUEST_BYTES = 512 * 1024
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024
const POLL_INTERVAL = 100
const RESPONSE_LIFETIME = 2 * 60_000

interface Directory {
  pathname: string
  stats: Stats
}

interface Mailbox {
  token: string
  directory?: Directory
  timer?: ReturnType<typeof setInterval>
  busy: boolean
  active: boolean
}

async function sameDirectory({ pathname, stats }: Directory): Promise<boolean> {
  try {
    const current = await lstat(pathname)
    return (
      current.isDirectory() &&
      current.dev === stats.dev &&
      current.ino === stats.ino &&
      (await realpath(pathname)) === pathname
    )
  } catch {
    return false
  }
}

async function readRequest(pathname: string): Promise<string> {
  const handle = await open(pathname, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_REQUEST_BYTES)
      throw new Error('Invalid Project mailbox request file.')
    const payload = Buffer.alloc(stat.size + 1)
    let length = 0
    while (length < payload.length) {
      const { bytesRead } = await handle.read(payload, length, payload.length - length, length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    if (length !== stat.size) throw new Error('Project mailbox request changed while reading.')
    return payload.toString('utf8', 0, length)
  } finally {
    await handle.close()
  }
}

const errorReply = (status: number, error: string) => JSON.stringify({ status, body: { error } })

export function createProjectMailbox(routes: Pick<Hono, 'request'>) {
  const mailboxes = new Map<string, Mailbox>()
  let closed = false

  async function answer(mailbox: Mailbox, directory: Directory, id: string) {
    const request = path.join(directory.pathname, `${id}.request.json`)
    const response = path.join(directory.pathname, `${id}.response.json`)
    const temporary = path.join(directory.pathname, `${id}.response.tmp`)
    let payload: string | undefined
    try {
      payload = await readRequest(request)
    } catch {
      // Only well-formed mailbox files may cross the Project IPC boundary.
    }
    if (!(await sameDirectory(directory)) || !mailbox.active) return
    try {
      await unlink(request)
    } catch {
      return
    }
    let reply = errorReply(400, 'Invalid Project mailbox request.')
    if (payload !== undefined && mailbox.active) {
      try {
        const result = await routes.request('/project', {
          method: 'POST',
          headers: { Authorization: `Bearer ${mailbox.token}`, 'Content-Type': 'application/json' },
          body: payload
        })
        reply = JSON.stringify({ status: result.status, body: await result.json() })
        if (Buffer.byteLength(reply) > MAX_RESPONSE_BYTES)
          reply = errorReply(413, 'Project mailbox response is too large.')
      } catch {
        reply = errorReply(500, 'Project mailbox request failed.')
      }
    }
    if (!(await sameDirectory(directory)) || !mailbox.active) return
    try {
      await writeFile(temporary, reply, { mode: 0o600, flag: 'wx' })
      if ((await sameDirectory(directory)) && mailbox.active) await rename(temporary, response)
    } finally {
      if (await sameDirectory(directory)) await unlink(temporary).catch(() => {})
    }
  }

  async function poll(mailbox: Mailbox): Promise<void> {
    const directory = mailbox.directory
    if (!directory || !mailbox.active || mailbox.busy) return
    mailbox.busy = true
    try {
      if (!(await sameDirectory(directory))) return
      const entries = await opendir(directory.pathname)
      let count = 0
      for await (const entry of entries) {
        if (!mailbox.active || ++count > 64) break
        const request = REQUEST.exec(entry.name)
        if (request && (await sameDirectory(directory))) {
          await answer(mailbox, directory, request[1]!)
          break
        }
        if (!entry.isFile() || !RESPONSE.test(entry.name)) continue
        const target = path.join(directory.pathname, entry.name)
        const stat = await lstat(target).catch(() => null)
        if (stat && Date.now() - stat.mtimeMs > RESPONSE_LIFETIME && (await sameDirectory(directory))) {
          await unlink(target).catch(() => {})
        }
      }
    } finally {
      mailbox.busy = false
    }
  }

  async function remove(directory: Directory): Promise<void> {
    if (await sameDirectory(directory)) await rm(directory.pathname, { recursive: true, force: true })
  }

  function revoke(sessionId: string): void {
    const mailbox = mailboxes.get(sessionId)
    if (!mailbox) return
    mailboxes.delete(sessionId)
    mailbox.active = false
    clearInterval(mailbox.timer)
    if (mailbox.directory) void remove(mailbox.directory).catch(() => {})
  }

  async function prepare(
    sessionId: string,
    workspacePath: string,
    token: string
  ): Promise<{ LOOM_PROJECT_MAILBOX: string }> {
    if (closed) throw new Error('Project mailbox is closed.')
    revoke(sessionId)
    const mailbox: Mailbox = { token, busy: false, active: true }
    mailboxes.set(sessionId, mailbox)
    try {
      const root = await realpath(workspacePath)
      const context = path.join(root, '.context')
      if (!(await lstat(context)).isDirectory() || (await realpath(context)) !== context)
        throw new Error('Project context must be a directory without symlinks.')
      const pathname = await mkdtemp(path.join(context, '.project-mailbox-'))
      mailbox.directory = { pathname, stats: await lstat(pathname) }
      if (!(await sameDirectory(mailbox.directory)) || !mailbox.active) {
        await remove(mailbox.directory)
        throw new Error('Project mailbox is unavailable.')
      }
      mailbox.timer = setInterval(() => {
        void poll(mailbox).catch(() => {})
      }, POLL_INTERVAL)
      mailbox.timer.unref()
      return { LOOM_PROJECT_MAILBOX: pathname }
    } catch (error) {
      if (mailboxes.get(sessionId) === mailbox) revoke(sessionId)
      throw error
    }
  }

  return {
    prepare,
    revoke,
    close() {
      closed = true
      for (const sessionId of mailboxes.keys()) revoke(sessionId)
    }
  }
}
