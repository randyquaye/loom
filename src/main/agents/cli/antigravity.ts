import { execFile, type ExecFileException } from 'node:child_process'
import { promisify } from 'node:util'
import { EFFORTS, type AuthStatus, type ModelDescriptor } from '../../../shared/models'
import { machineRuntime } from '../../runtime'
import type { AgentBackend } from '../types'
import { ANTIGRAVITY_BIN, ANTIGRAVITY_LOGIN_HINT } from './antigravity-acp'
import { startAntigravitySession } from './antigravity-session'

const exec = promisify(execFile)
const INSTALL_HINT = 'Install Antigravity CLI and make sure `agy` is on your PATH.'
const CHECK_ERROR = 'Could not load Antigravity models. Check your CLI sign-in or update the CLI.'
const SIGNED_OUT = /authentication required|not (?:logged|signed) in|sign.in required|no cached credentials/i
const LABELED_EFFORT = /\s+\((?:none|minimal|low|medium|high|xhigh|extra(?: high)?|max)\)$/i

export function parseAntigravityModels(stdout: string): ModelDescriptor[] {
  const models = new Map<string, ModelDescriptor>()
  for (const line of stdout.split(/\r?\n/)) {
    const [wireId, rawLabel] = line.split('\t')
    if (wireId === undefined || !/^gemini-[a-z0-9-]+$/.test(wireId) || !rawLabel?.trim()) continue
    const label = rawLabel.trim()
    const suffix = /-(none|minimal|low|medium|high|xhigh|max)$/.exec(wireId)?.[1]
    const effort = suffix === 'none' ? 'minimal' : EFFORTS.find((value) => value === suffix)
    const id = suffix === undefined ? wireId : wireId.slice(0, -suffix.length - 1)
    const model = models.get(id) ?? {
      id,
      label: effort === undefined ? label : label.replace(LABELED_EFFORT, ''),
      efforts: [],
      supportsImages: true
    }
    if (effort !== undefined && !model.efforts.includes(effort)) model.efforts.push(effort)
    models.set(id, model)
  }
  return Array.from(models.values(), (model) => ({
    ...model,
    efforts:
      model.efforts.length === 0 ? ['medium'] : EFFORTS.filter((effort) => model.efforts.includes(effort))
  }))
}

type CatalogResult = { status: AuthStatus; models: ModelDescriptor[] }

export function createAntigravityBackend(): AgentBackend {
  let inFlight: Promise<CatalogResult> | undefined

  async function probe(): Promise<CatalogResult> {
    try {
      const listing = exec(ANTIGRAVITY_BIN, ['models'], { timeout: 10_000, maxBuffer: 256 * 1024 })
      listing.child.stdin?.end()
      const { stdout } = await listing
      const models = parseAntigravityModels(stdout)
      if (models.length > 0) return { status: { state: 'ready' }, models }
      if (!SIGNED_OUT.test(stdout)) return { status: { state: 'error', message: CHECK_ERROR }, models: [] }
    } catch (error) {
      const failure = error as ExecFileException
      if (failure.code === 'ENOENT')
        return { status: { state: 'not-installed', hint: INSTALL_HINT }, models: [] }
      if (!SIGNED_OUT.test(`${failure.stdout ?? ''}\n${failure.stderr ?? ''}`)) {
        return { status: { state: 'error', message: CHECK_ERROR }, models: [] }
      }
    }
    return { status: { state: 'needs-login', hint: ANTIGRAVITY_LOGIN_HINT }, models: [] }
  }

  function catalog(): Promise<CatalogResult> {
    inFlight ??= probe().finally(() => {
      inFlight = undefined
    })
    return inFlight
  }

  return {
    id: 'antigravity',
    kind: 'cli',
    async authStatus() {
      return (await catalog()).status
    },
    async listModels() {
      const { models, status } = await catalog()
      if (status.state === 'error') throw new Error(status.message)
      return models
    },
    async startSession(opts, runtime = machineRuntime) {
      if (runtime !== machineRuntime) throw new Error('Antigravity requires a local workspace')
      return startAntigravitySession(opts, runtime)
    }
  }
}
