import { version } from '../../../../package.json'
import type { CodexMode, SessionOpts } from '../../../shared/models'
import { assertSessionOpts } from './args'
import { codexCommandCatalog, listCodexSkills, type CodexRequest } from './codex-commands'
import { isRec, str, sub } from './record'
import { createRpcTransport, type RpcCall } from './rpc'
import { machineRuntime, type WorkspaceRuntime } from '../../runtime'
import { captureStderr } from './spawn'

/** Codex's own sandbox and approval settings for each mode Loom stamps on a cloud workspace. */
const CODEX_SECURITY: Record<CodexMode, { sandbox: string; approvalPolicy: string }> = {
  sandbox: { sandbox: 'workspace-write', approvalPolicy: 'on-request' },
  bypass: { sandbox: 'danger-full-access', approvalPolicy: 'never' }
}

/** Codex's built-in prompt reserves request_user_input for optional questions; Loom renders every question natively. */
const CODEX_QUESTION_INSTRUCTION =
  'When you need to ask the user anything, including blocking questions, call the `request_user_input` tool when it is available instead of writing the question in a message.'

async function openCodexAppServer<T>(
  opts: SessionOpts,
  onCall: (call: RpcCall, rpc: ReturnType<typeof createRpcTransport>) => void,
  signal: AbortSignal | undefined,
  runtime: WorkspaceRuntime,
  initialize: (request: CodexRequest) => Promise<T>
) {
  assertSessionOpts('codex', opts)
  signal?.throwIfAborted()
  // Enable native questions for ordinary turns without changing the user's config file.
  const proc = runtime.spawn(
    'codex',
    ['--config', 'features.default_mode_request_user_input=true', 'app-server', '--listen', 'stdio://'],
    { cwd: opts.worktreePath, env: opts.env }
  )
  const child = proc.child
  const stderr = captureStderr(child)
  const exited = new Promise<void>((resolve) => {
    child.once('close', () => resolve())
    child.once('error', () => resolve())
  })
  const rpc = createRpcTransport(child, (call) => onCall(call, rpc))
  const abort = (): void => proc.terminate()
  signal?.addEventListener('abort', abort, { once: true })

  async function close(): Promise<void> {
    proc.terminate()
    await exited
  }

  function diagnosticError(error: unknown): Error {
    const detail = stderr()
    if (detail !== '') return new Error(detail, { cause: error })
    return error instanceof Error ? error : new Error(String(error))
  }

  const closed = rpc.closed.then(async (error) => {
    await close()
    return diagnosticError(error)
  })

  async function request(method: string, params?: unknown): Promise<unknown> {
    try {
      return await rpc.request(method, params)
    } catch (error) {
      // A transport failure must reap the process before collecting its final stderr.
      if (error === rpc.failure) throw await closed
      throw error
    }
  }

  try {
    await rpc.request('initialize', { clientInfo: { name: 'loom', title: 'Loom', version } })
    await rpc.notify('initialized')
    const initialized = await initialize(request)
    signal?.throwIfAborted()
    return {
      rpc: { closed, request, notify: rpc.notify, respond: rpc.respond, reject: rpc.reject },
      initialized,
      close
    }
  } catch (error) {
    await close()
    signal?.throwIfAborted()
    throw error === rpc.failure ? diagnosticError(error) : error
  } finally {
    signal?.removeEventListener('abort', abort)
  }
}

export async function discoverCodexCommands(
  opts: SessionOpts,
  signal: AbortSignal,
  runtime: WorkspaceRuntime = machineRuntime
) {
  const { initialized, close } = await openCodexAppServer(
    opts,
    () => {},
    signal,
    runtime,
    (request) => listCodexSkills(request, opts.worktreePath)
  )
  await close()
  return codexCommandCatalog(initialized)
}

/** Opens a persistent connection without starting a turn; the owner must close it. */
export async function openCodexThread(
  opts: SessionOpts,
  onCall: (call: RpcCall, rpc: ReturnType<typeof createRpcTransport>) => void,
  signal?: AbortSignal,
  runtime: WorkspaceRuntime = machineRuntime
) {
  const { initialized: threadId, ...connection } = await openCodexAppServer(
    opts,
    onCall,
    signal,
    runtime,
    async (request) => {
      // Without a stamped mode, security settings continue to come from the user's Codex config.
      const params = {
        cwd: opts.worktreePath,
        model: opts.model,
        developerInstructions: [opts.systemPromptAppend, CODEX_QUESTION_INSTRUCTION]
          .filter(Boolean)
          .join('\n\n'),
        config: { model_reasoning_effort: opts.effort },
        ...(opts.modes === undefined ? {} : CODEX_SECURITY[opts.modes.codex])
      }
      const result =
        opts.resumeId === undefined
          ? await request('thread/start', params)
          : await request('thread/resume', { ...params, threadId: opts.resumeId, excludeTurns: true })
      const thread = isRec(result) ? sub(result, 'thread') : undefined
      const threadId = thread === undefined ? undefined : str(thread, 'id')
      if (threadId === undefined || threadId === '') throw new Error('Codex returned no thread ID')
      return threadId
    }
  )
  return { ...connection, threadId }
}
