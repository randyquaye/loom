import path from 'node:path'
import { version } from '../../../../package.json'
import { MAX_SESSION_INSTRUCTION_CHARS } from '../../../shared/limits'
import type { SessionOpts } from '../../../shared/models'
import type { WorkspaceRuntime } from '../../runtime/types'
import { isRec, list, str, sub, type Rec } from './record'
import { createRpcTransport, type RpcCall } from './rpc'

export const ANTIGRAVITY_BIN = 'agy'
export const ANTIGRAVITY_LOGIN_HINT = 'Run `agy acp --login` in Terminal to sign in with Google.'
const SETUP_TIMEOUT_MS = 20_000

type Rpc = ReturnType<typeof createRpcTransport>

function configOption(result: Rec, id: string): Rec | undefined {
  return list(result, 'configOptions').find((option) => option['id'] === id)
}

function optionValues(option: Rec): Rec[] {
  return list(option, 'options').flatMap((value) => ('options' in value ? list(value, 'options') : [value]))
}

async function setOption(rpc: Rpc, sessionId: string, config: Rec, id: string, value: string): Promise<Rec> {
  const option = configOption(config, id)
  if (option?.['currentValue'] === value) return config
  if (option === undefined || !optionValues(option).some((item) => item['value'] === value)) {
    throw new Error(`Antigravity does not offer ${id} ${value} for this session`)
  }
  const result = await rpc.request('session/set_config_option', { sessionId, configId: id, value })
  if (!isRec(result) || configOption(result, id)?.['currentValue'] !== value) {
    throw new Error(`Antigravity did not select ${id} ${value}`)
  }
  return result
}

/** Opens an ACP session in the workspace and configures it before the first prompt. */
export async function openAntigravitySession(
  opts: SessionOpts,
  runtime: WorkspaceRuntime,
  onCall: (call: RpcCall, rpc: Rpc) => void,
  signal: AbortSignal
) {
  signal.throwIfAborted()
  if (!path.isAbsolute(opts.worktreePath)) throw new Error('Antigravity requires an absolute workspace path')
  if (!/^gemini-[a-z0-9-]+$/.test(opts.model)) throw new Error('Choose a Gemini model from Antigravity')
  if (opts.systemPromptAppend.length > MAX_SESSION_INSTRUCTION_CHARS) {
    throw new Error('Antigravity session instructions exceed the Loom instruction limit')
  }

  const proc = runtime.spawn(ANTIGRAVITY_BIN, ['acp'], { cwd: opts.worktreePath, env: opts.env })
  proc.child.stderr.resume()
  const exited = new Promise<void>((resolve) => {
    proc.child.once('close', () => resolve())
    proc.child.once('error', () => resolve())
  })
  const rpc = createRpcTransport(proc.child, (call) => onCall(call, rpc), '2.0')
  let closing: Promise<void> | undefined
  function close(): Promise<void> {
    if (closing === undefined) {
      closing = exited
      proc.terminate()
    }
    return closing
  }
  void rpc.closed.then(close)
  const setup = AbortSignal.any([signal, AbortSignal.timeout(SETUP_TIMEOUT_MS)])
  const abort = () => {
    void close()
  }
  setup.addEventListener('abort', abort, { once: true })
  try {
    const init = await rpc.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'loom', title: 'Loom', version }
    })
    if (!isRec(init) || init['protocolVersion'] !== 1) {
      throw new Error('Update Antigravity CLI to a version that supports ACP v1')
    }
    const capabilities = sub(init, 'agentCapabilities') ?? {}
    const meta = sub(sub(capabilities, '_meta') ?? {}, 'antigravity') ?? {}
    const append = opts.systemPromptAppend
    if (append !== '' && sub(meta, 'systemPrompt')?.['append'] !== true) {
      throw new Error('Update Antigravity CLI to enable Loom session instructions')
    }
    const sessionId = opts.resumeId
    const params = {
      cwd: opts.worktreePath,
      mcpServers: [],
      ...(append === '' ? {} : { _meta: { antigravity: { systemPrompt: { append } } } })
    }
    const opened =
      sessionId === undefined
        ? await rpc.request('session/new', params)
        : await rpc.request('session/resume', { ...params, sessionId })
    if (!isRec(opened)) throw new Error('Antigravity returned invalid session details')
    const openedId = str(opened, 'sessionId') ?? sessionId
    if (!openedId || (sessionId !== undefined && openedId !== sessionId)) {
      throw new Error('Antigravity returned an unexpected session ID')
    }
    let config = await setOption(rpc, openedId, opened, 'model', opts.model)
    if (configOption(config, 'thought_level') !== undefined || opts.effort !== 'medium') {
      const effort = opts.effort === 'minimal' ? 'none' : opts.effort
      config = await setOption(rpc, openedId, config, 'thought_level', effort)
    }
    const mode = configOption(config, 'mode')
    if (
      sessionId === undefined &&
      mode?.['currentValue'] === 'default' &&
      optionValues(mode).some((option) => option['value'] === 'auto')
    ) {
      await setOption(rpc, openedId, config, 'mode', 'auto')
    }
    setup.throwIfAborted()
    return { rpc, sessionId: openedId, close }
  } catch (error) {
    await close()
    signal.throwIfAborted()
    if (setup.aborted) throw new Error('Antigravity session setup timed out')
    if (isRec(error) && error['code'] === -32000) throw new Error(ANTIGRAVITY_LOGIN_HINT, { cause: error })
    throw error
  } finally {
    setup.removeEventListener('abort', abort)
  }
}
