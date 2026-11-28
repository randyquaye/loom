#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  writeFileSync
} from 'node:fs'
import path from 'node:path'

const help =
  'loom worktree create --branch NAME [--base REF]\nloom worktree register --path DIRECTORY\nloom worktree list\n' +
  'loom message list\nloom message send --to SESSION_ID --text TEXT [--id UUID]\nloom message reply --message MESSAGE_ID --text TEXT [--id UUID]\n' +
  'loom subagent spawn --backend PROVIDER --workspace shared|isolated --title TITLE (--text TEXT|--task-file PATH) [--model MODEL] [--effort EFFORT] [--id UUID]\n' +
  'loom subagent list\nloom subagent status --to SESSION_ID\n' +
  'loom subagent wait --to SESSION_ID [--timeout-ms 0..25000]\n' +
  'loom subagent send|steer|interrupt --to SESSION_ID (--text TEXT|--task-file PATH) [--id UUID]\n' +
  'loom subagent stop|resume|close --to SESSION_ID [--id UUID]\nloom subagent answer --to SESSION_ID --answer-file PATH [--id UUID]\n' +
  'Returns JSON. Creation keeps the original checkout unchanged and never pushes or fetches.'

async function message(command, options) {
  const url = process.env.LOOM_MESSAGE_URL
  const token = process.env.LOOM_MESSAGE_TOKEN
  if (!url || !token) throw new Error('Session messaging is unavailable in this session')
  const flags = new Map()
  for (let i = 0; i < options.length; i += 2) {
    if (
      !['--to', '--message', '--text', '--id'].includes(options[i]) ||
      options[i + 1] === undefined ||
      flags.has(options[i])
    )
      throw new Error(help)
    flags.set(options[i], options[i + 1])
  }
  const list = command === 'list'
  if (
    list
      ? flags.size !== 0
      : !['send', 'reply'].includes(command) ||
        !flags.has('--text') ||
        (command === 'send'
          ? !flags.has('--to') || flags.has('--message')
          : !flags.has('--message') || flags.has('--to'))
  )
    throw new Error(help)
  const id = flags.get('--id') ?? randomUUID()
  const body = list
    ? undefined
    : JSON.stringify({
        id,
        text: flags.get('--text'),
        ...(command === 'send' ? { to: flags.get('--to') } : { replyTo: flags.get('--message') })
      })
  for (let attempt = 0; attempt < 2; attempt++) {
    let response
    let result
    try {
      response = await fetch(url, {
        method: list ? 'GET' : 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body }),
        redirect: 'error',
        signal: AbortSignal.timeout(30_000)
      })
      result = await response.json()
    } catch {
      if (attempt === 0) continue
      throw new Error(
        list
          ? 'Messaging connection failed'
          : `Messaging connection failed; acceptance is unknown. Retry with --id ${id}`
      )
    }
    if (!response.ok) throw new Error(result.error ?? 'Message was refused')
    return result
  }
}

async function subagent(command, options) {
  const url = process.env.LOOM_SUBAGENT_URL
  const token = process.env.LOOM_SUBAGENT_TOKEN
  if (!url || !token) throw new Error('Subagent control is unavailable in this session')
  if (
    ![
      'spawn',
      'list',
      'status',
      'wait',
      'send',
      'steer',
      'interrupt',
      'stop',
      'resume',
      'answer',
      'close'
    ].includes(command)
  )
    throw new Error(help)
  const flags = new Map()
  const allowed = [
    '--to',
    '--backend',
    '--model',
    '--effort',
    '--title',
    '--workspace',
    '--text',
    '--task-file',
    '--answer-file',
    '--timeout-ms',
    '--id'
  ]
  for (let i = 0; i < options.length; i += 2) {
    if (!allowed.includes(options[i]) || options[i + 1] === undefined || flags.has(options[i]))
      throw new Error(help)
    flags.set(options[i], options[i + 1])
  }
  if (flags.has('--text') && flags.has('--task-file')) throw new Error('Choose text or a task file')
  function readContainedFile(name) {
    const root = realpathSync(process.env.LOOM_WORKSPACE_PATH || '')
    const target = realpathSync(path.resolve(root, name))
    if (!target.startsWith(root + path.sep))
      throw new Error('Task and answer files must be inside this workspace')
    const body = readFileSync(target)
    if (body.length > 64 * 1024) throw new Error('Task or answer file exceeds 64 KiB')
    return body.toString('utf8')
  }
  const body = { operation: command }
  for (const [name, value] of flags) {
    if (name === '--task-file') body.text = readContainedFile(value)
    else if (name === '--answer-file') body.answer = JSON.parse(readContainedFile(value))
    else if (name === '--timeout-ms') body.timeoutMs = Number(value)
    else body[name.slice(2)] = value
  }
  const readOnly = ['list', 'status', 'wait'].includes(command)
  if (!readOnly) body.id ??= randomUUID()
  for (let attempt = 0; attempt < 2; attempt++) {
    let response
    let result
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(30_000)
      })
      result = await response.json()
    } catch {
      if (attempt === 0) continue
      throw new Error(
        readOnly
          ? 'Subagent connection failed; retry the status or wait command.'
          : `Subagent connection failed; acceptance is unknown. Retry with --id ${body.id}`
      )
    }
    if (!response.ok || result.error) throw new Error(result.error ?? 'Subagent command was refused')
    return result
  }
}
const hardening = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.attributesFile=/dev/null',
  '-c',
  'protocol.ext.allow=never',
  '-c',
  'protocol.file.allow=never'
]
const git = (cwd, args) =>
  execFileSync('git', [...hardening, '-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  }).trim()

function directory(root, relative) {
  let current = root
  for (const part of relative.split('/')) {
    current = path.join(current, part)
    try {
      mkdirSync(current)
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
    const stat = lstatSync(current)
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new Error('Worktree storage must contain ordinary directories, without symlinks')
  }
  return current
}

function main(args) {
  if (args.includes('--help') || args.length === 0) return help
  const [subject, command, ...options] = args
  if (subject === 'message') return message(command, options)
  if (subject === 'subagent') return subagent(command, options)
  if (subject !== 'worktree' || !['create', 'register', 'list'].includes(command)) throw new Error(help)
  const root = realpathSync(process.env.LOOM_WORKSPACE_PATH || '')
  const workspaceId = process.env.LOOM_WORKSPACE_ID
  const sessionId = process.env.LOOM_SESSION_ID
  if (!workspaceId || !sessionId || !process.env.LOOM_WORKSPACE_PATH)
    throw new Error('Run loom inside an agent session; workspace and session identity are required')
  const flags = new Map()
  for (let i = 0; i < options.length; i += 2) {
    const name = options[i]
    const value = options[i + 1]
    if (
      !['--branch', '--base', '--path'].includes(name) ||
      !value ||
      value.startsWith('-') ||
      flags.has(name)
    )
      throw new Error(help)
    flags.set(name, value)
  }
  if (command === 'list' && options.length) throw new Error(help)
  const records = directory(root, '.context/worktrees/records')
  if (command === 'list')
    return readdirSync(records)
      .filter((name) => name.endsWith('.json'))
      .map((name) => JSON.parse(readFileSync(path.join(records, name), 'utf8')))
  let target
  if (command === 'create') {
    if (!flags.has('--branch') || flags.has('--path')) throw new Error(help)
    const branch = flags.get('--branch')
    git(root, ['check-ref-format', `refs/heads/${branch}`])
    const base = flags.get('--base') || 'HEAD'
    if (base.startsWith('-') || /\s|:/.test(base)) throw new Error('Invalid base ref')
    const commit = git(root, ['rev-parse', '--verify', `${base}^{commit}`])
    const checkouts = directory(root, '.context/worktrees/checkouts')
    const name = createHash('sha256').update(branch).digest('hex').slice(0, 20)
    target = path.join(checkouts, name)
    git(root, ['worktree', 'add', '--no-track', '-b', branch, '--', target, commit])
  } else {
    if (!flags.has('--path') || flags.size !== 1) throw new Error(help)
    target = realpathSync(flags.get('--path'))
    const common = (cwd) => realpathSync(path.resolve(cwd, git(cwd, ['rev-parse', '--git-common-dir'])))
    if (common(target) !== common(root))
      throw new Error('The worktree must belong to this workspace repository')
  }
  const branch = git(target, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  const record = { workspaceId, sessionId, branch, path: realpathSync(target), recordedAt: Date.now() }
  const key = createHash('sha256').update(`${sessionId}\0${record.path}\0${branch}`).digest('hex')
  const temporary = path.join(records, `${randomUUID()}.tmp`)
  writeFileSync(temporary, JSON.stringify(record), { flag: 'wx', mode: 0o600 })
  renameSync(temporary, path.join(records, `${key}.json`))
  return record
}

try {
  const result = await main(process.argv.slice(2))
  process.stdout.write(typeof result === 'string' ? `${result}\n` : `${JSON.stringify(result)}\n`)
} catch (error) {
  process.stderr.write(`${error.stderr?.toString().trim() || error.message}\n`)
  process.exitCode = 1
}
