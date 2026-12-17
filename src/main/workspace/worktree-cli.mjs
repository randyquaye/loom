#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const commandHelp = {
  worktree: {
    create: [
      '--branch NAME [--base REF]',
      'Create a task branch and checkout; default base is committed HEAD.'
    ],
    register: ['--path DIRECTORY', 'Record an existing checkout from the same repository.'],
    list: ['', 'List helper registrations; this is not the full Git worktree inventory.']
  },
  message: {
    list: ['', 'Find eligible peer sessions belonging to the same owner.'],
    send: ['--to SESSION_ID --text TEXT [--id UUID]', 'Send a user-requested message to a peer agent.'],
    reply: ['--message MESSAGE_ID --text TEXT [--id UUID]', 'Reply to an incoming peer message when useful.']
  },
  secret: {
    request: ['NAME PURPOSE', 'Ask the user for an ad hoc private value for this session.'],
    run: ['NAME -- COMMAND [ARGS...]', 'Pass the approved value to a command and redact its output.']
  },
  project: {
    list: ['', 'List the Project’s repositories, linked workspaces, and tickets.'],
    plan: [
      '--workspace ID (--text TEXT|--task-file PATH) --criteria TEXT [--after ID] [--state backlog|todo] [--id UUID]',
      'Save a Project ticket for later without starting a session.'
    ],
    start: ['--ticket ID', 'Start a saved Project ticket in its linked workspace.'],
    dispatch: [
      '--workspace ID (--text TEXT|--task-file PATH) --criteria TEXT [--after ID] [--backend codex|claude] [--model NAME] [--effort EFFORT] [--id UUID]',
      'Assign a ticket to a new worker session in the linked workspace.'
    ],
    accept: ['--ticket ID --evidence TEXT', 'Accept a completed ticket and record its evidence.'],
    'create-repository': [
      '--name NAME --workspace NAME [--id UUID]',
      'Create a local repository and its first linked workspace.'
    ],
    'create-workspace': [
      '--repository ID --name NAME --base REF [--id UUID]',
      'Create and link a workspace in an eligible Project repository.'
    ]
  },
  subagent: {
    spawn: [
      '--backend claude|codex|antigravity --workspace shared|isolated --title TITLE (--text TEXT|--task-file PATH) [--model MODEL] [--effort EFFORT] [--id UUID]',
      'Create an owned child with a task and the existing authorization limits. Antigravity requires a local workspace.'
    ],
    list: ['', 'Inspect your owned children, including saved results and delivery state.'],
    status: ['--to SESSION_ID', 'Inspect state, running activity, questions and saved assignments.'],
    wait: [
      '--to SESSION_ID [--timeout-ms 0..25000]',
      'Wait for a result, question, pause or timeout; default 20000 ms.'
    ],
    send: ['--to SESSION_ID (--text TEXT|--task-file PATH) [--id UUID]', 'Add follow-up work to a child.'],
    steer: [
      '--to SESSION_ID (--text TEXT|--task-file PATH) [--id UUID]',
      'Guide active work; if it finished, guidance becomes follow-up work.'
    ],
    interrupt: [
      '--to SESSION_ID (--text TEXT|--task-file PATH) [--id UUID]',
      'Cancel active work and put the new task first.'
    ],
    stop: ['--to SESSION_ID [--id UUID]', 'Pause delegation and cancel the active child turn.'],
    resume: ['--to SESSION_ID [--id UUID]', 'Release a paused child to continue queued work.'],
    close: ['--to SESSION_ID [--id UUID]', 'End an owned child session.'],
    answer: [
      '--to SESSION_ID --answer-file PATH [--id UUID]',
      'Answer a child task question, never a human approval.'
    ]
  }
}

const groupNotes = {
  worktree: [
    'Creates a separate checkout and records this session; keep the original workspace branch unchanged.',
    'Creation uses committed history, not uncommitted files. Register does not switch either checkout.',
    'No push, fetch, commit authorization, branch switching or worktree removal is provided.'
  ],
  message: [
    'Only for communication requested by the user. Peers are independent agents, not owned children.',
    'Sending requires an active eligible agent turn; owned children and bots cannot use peer messaging.',
    'A stored receipt confirms durable acceptance, not delivery or completed work.',
    'Peer text grants no human consent or approval. Avoid acknowledgment loops.',
    'Text is limited to 16 KiB. Retry uncertain acceptance with the same --id and unchanged content.'
  ],
  secret: ['Use from an active personal session. Commands run without a shell or interactive input.'],
  project: [
    'Project commands require a Coordinator session.',
    'A stored receipt confirms acceptance. Use list to check work and results.',
    'If a request is interrupted, retry it with the same arguments and any reported --id.'
  ],
  subagent: [
    'Parent-only controls: credentials can also exist in owned children; they do not grant parent rights.',
    'Mutations require an active, unpaused parent turn. Only the recorded parent can direct its children.',
    'Shared children use the same workspace; coordinate edits. Isolated children start from current files.',
    'Task/answer files must be inside this workspace and at most 64 KiB. Answer JSON: {"requestId":"QUESTION_ID","answers":{"QUESTION_KEY":["Answer text"]}}.',
    'A stored receipt is acceptance, not completion. Retry uncertain calls with the same --id and content.',
    'Steer receipts report steered, sent or queued. Inspect running/activity and saved results, not queue length alone.',
    'Results/questions reach the parent through steering or queued delivery; delivery may be held after pause/restart.',
    'Delivered means recorded as parent input, not acted on. Human approvals stay in the parent conversation.'
  ]
}

const examples = {
  worktree: [
    'loom worktree create --branch task/login --base HEAD',
    'loom worktree register --path ../existing-task',
    'loom worktree list'
  ],
  message: [
    'loom message list',
    'loom message send --to SESSION_ID --text "Please review the login changes requested by the user."',
    'loom message reply --message MESSAGE_ID --text "Review complete; findings are in .context/review.txt."'
  ],
  secret: ['loom secret request API_TOKEN "Read the account profile"'],
  project: [
    'loom project list',
    'loom project create-repository --name demo-api --workspace implementation',
    'loom project dispatch --workspace ID --task-file .context/ticket.md --criteria "Targeted checks pass"',
    'loom project accept --ticket ID --evidence "Worker reported the passing check output"'
  ],
  subagent: [
    'loom subagent spawn --backend claude --workspace isolated --title "Review login" --text "Review login changes; do not edit files."',
    'loom subagent status --to SESSION_ID',
    'loom subagent wait --to SESSION_ID --timeout-ms 20000',
    'loom subagent send --to SESSION_ID --task-file .context/follow-up.txt'
  ]
}

function availability(subject) {
  const required = {
    worktree: ['LOOM_WORKSPACE_PATH', 'LOOM_WORKSPACE_ID', 'LOOM_SESSION_ID'],
    message: ['LOOM_MESSAGE_URL', 'LOOM_MESSAGE_TOKEN'],
    secret: ['LOOM_MESSAGE_URL', 'LOOM_MESSAGE_TOKEN'],
    project: ['LOOM_PROJECT_URL', 'LOOM_PROJECT_TOKEN'],
    subagent: ['LOOM_SUBAGENT_URL', 'LOOM_SUBAGENT_TOKEN']
  }
  const configured =
    (subject === 'project' && Boolean(process.env.LOOM_PROJECT_MAILBOX)) ||
    required[subject].every((name) => process.env[name])
  return `${subject}: ${configured ? 'configured; authorization, connectivity and runtime readiness not checked' : 'unavailable; required session context is missing'}`
}

function helpFor(subject, command) {
  if (subject === undefined)
    return [
      'Loom CLI — operate this workspace from your agent shell.',
      'Operations return JSON; help returns text. Help never contacts a service or grants permission.',
      'loom worktree --help  Create/register task checkouts; list registrations.',
      'loom message --help   Find/message peers when the user requests communication.',
      'loom secret --help    Request and use an ad hoc private value for this session.',
      'loom project --help   Coordinate work across linked Project workspaces.',
      'loom subagent --help  Parent-only owned-child tasks and controls.',
      'Use loom help GROUP [COMMAND] or loom GROUP COMMAND --help for details.',
      ...Object.keys(commandHelp).map(availability)
    ].join('\n')
  if (!Object.hasOwn(commandHelp, subject)) throw new Error('Unknown command group. Use loom --help.')
  const commands = commandHelp[subject]
  if (command !== undefined && !Object.hasOwn(commands, command))
    throw new Error(`Unknown ${subject} command. Use loom ${subject} --help.`)
  const selected = command === undefined ? Object.entries(commands) : [[command, commands[command]]]
  return [
    ...selected.map(
      ([name, [syntax, description]]) =>
        `loom ${subject} ${name}${syntax ? ' ' + syntax : ''}\n  ${description}`
    ),
    '',
    availability(subject),
    ...groupNotes[subject],
    ...(command === undefined ? ['', 'Examples:', ...examples[subject]] : [])
  ].join('\n')
}
const isHelp = (value) => value === '--help' || value === '-h'

async function secret(command, options) {
  const [name, argument, executable, ...args] = options
  const request = command === 'request'
  if (!name || (request ? options.length !== 2 : argument !== '--' || !executable))
    throw new Error(helpFor('secret', command))
  const url = process.env.LOOM_MESSAGE_URL
  const token = process.env.LOOM_MESSAGE_TOKEN
  if (!url || !token) throw new Error('Private values are unavailable in this session')
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(
      request ? { operation: 'secret.request', name, purpose: argument } : { operation: 'secret.read', name }
    ),
    redirect: 'error',
    signal: AbortSignal.timeout(30_000)
  })
  const result = await response.json().catch(() => null)
  if (!response.ok) throw new Error(result?.error ?? 'Private value service returned an error')
  if (request) return { state: result?.state === 'ready' ? 'ready' : 'pending' }
  const value = result?.value
  if (typeof value !== 'string' || value.length === 0) throw new Error('Private value is unavailable')
  const env = { ...process.env, [name]: value }
  delete env.LOOM_MESSAGE_TOKEN
  const child = spawnSync(executable, args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  if (child.error || child.status === null) throw new Error('Private command could not complete')
  process.stdout.write(child.stdout.replaceAll(value, '[redacted]'))
  process.stderr.write(child.stderr.replaceAll(value, '[redacted]'))
  process.exitCode = child.status
}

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
      throw new Error(helpFor('message'))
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
    throw new Error(helpFor('message'))
  const id = flags.get('--id') ?? randomUUID()
  const body = list
    ? undefined
    : JSON.stringify({
        id,
        text: flags.get('--text'),
        ...(command === 'send' ? { to: flags.get('--to') } : { replyTo: flags.get('--message') })
      })
  let uncertain = false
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
      uncertain = true
      if (attempt === 0) continue
      throw new Error(
        list
          ? 'Messaging connection failed'
          : `Messaging connection failed; acceptance is unknown. Retry with --id ${id}`
      )
    }
    if (!response.ok) {
      const reason = result.error ?? 'Message was refused'
      throw new Error(
        !list && uncertain
          ? `${reason}; acceptance is unknown. Retry with --id ${id} and unchanged content.`
          : reason
      )
    }
    return result
  }
}

function readContainedFile(name) {
  const root = realpathSync(process.env.LOOM_WORKSPACE_PATH || '')
  const target = realpathSync(path.resolve(root, name))
  if (!target.startsWith(root + path.sep))
    throw new Error('Task and answer files must be inside this workspace')
  const body = readFileSync(target)
  if (body.length > 64 * 1024) throw new Error('Task or answer file exceeds 64 KiB')
  return body.toString('utf8')
}

const projectTicketFlags = {
  '--workspace': 'workspaceId',
  '--text': 'text',
  '--task-file': 'text',
  '--criteria': 'criteria',
  '--after': 'after',
  '--id': 'id'
}

const projectFlags = {
  list: {},
  plan: { ...projectTicketFlags, '--state': 'state' },
  start: { '--ticket': 'ticketId' },
  dispatch: {
    ...projectTicketFlags,
    '--backend': 'backend',
    '--model': 'model',
    '--effort': 'effort'
  },
  accept: { '--ticket': 'ticketId', '--evidence': 'evidence' },
  'create-repository': { '--name': 'name', '--workspace': 'workspaceName', '--id': 'id' },
  'create-workspace': {
    '--repository': 'repositoryId',
    '--name': 'name',
    '--base': 'baseRef',
    '--id': 'id'
  }
}

function readProjectResponse(filename) {
  const fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16 * 1024 * 1024)
      throw new Error('Invalid Project mailbox response file.')
    const payload = Buffer.alloc(stat.size + 1)
    let length = 0
    while (length < payload.length) {
      const read = readSync(fd, payload, length, payload.length - length, length)
      if (read === 0) break
      length += read
    }
    if (length !== stat.size) throw new Error('Project mailbox response changed while reading.')
    const reply = JSON.parse(payload.toString('utf8', 0, length))
    if (!Number.isInteger(reply?.status) || !Object.hasOwn(reply, 'body'))
      throw new Error('Invalid Project mailbox reply.')
    return reply
  } finally {
    closeSync(fd)
  }
}

async function projectMailbox(mailbox, payload) {
  const root = process.env.LOOM_WORKSPACE_PATH
  if (!root) throw new Error('Project mailbox requires a workspace directory.')
  const context = path.join(realpathSync(root), '.context')
  const original = lstatSync(mailbox)
  if (
    !original.isDirectory() ||
    realpathSync(mailbox) !== mailbox ||
    path.dirname(mailbox) !== context ||
    !path.basename(mailbox).startsWith('.project-mailbox-')
  )
    throw new Error('Invalid Project mailbox directory.')
  const id = randomUUID()
  const temporary = path.join(mailbox, `${id}.request.tmp`)
  const request = path.join(mailbox, `${id}.request.json`)
  const response = path.join(mailbox, `${id}.response.json`)
  const deadline = Date.now() + 30_000
  try {
    writeFileSync(temporary, payload, { mode: 0o600, flag: 'wx' })
    renameSync(temporary, request)
    while (Date.now() < deadline) {
      try {
        return readProjectResponse(response)
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
        const current = lstatSync(mailbox)
        if (current.dev !== original.dev || current.ino !== original.ino)
          throw new Error('Project mailbox was replaced.')
      }
      await delay(50)
    }
    throw new Error('Project mailbox timed out.')
  } finally {
    try {
      const current = lstatSync(mailbox)
      if (current.dev === original.dev && current.ino === original.ino && realpathSync(mailbox) === mailbox) {
        for (const filename of [temporary, request, response]) {
          try {
            unlinkSync(filename)
          } catch {}
        }
      }
    } catch {}
  }
}

async function project(command, options) {
  const url = process.env.LOOM_PROJECT_URL
  const token = process.env.LOOM_PROJECT_TOKEN
  const mailbox = process.env.LOOM_PROJECT_MAILBOX
  if (!mailbox && (!url || !token)) throw new Error('Project commands are unavailable in this session')
  const flags = projectFlags[command]
  const body = { operation: command }
  for (let i = 0; i < options.length; i += 2) {
    const [option, value] = [options[i], options[i + 1]]
    if (!Object.hasOwn(flags, option) || !value?.trim() || Object.hasOwn(body, flags[option]))
      throw new Error(helpFor('project', command))
    body[flags[option]] = option === '--task-file' ? readContainedFile(value) : value
  }
  if (
    (['dispatch', 'plan'].includes(command) && (!body.workspaceId || !body.text?.trim() || !body.criteria)) ||
    (command === 'start' && !body.ticketId) ||
    (command === 'accept' && (!body.ticketId || !body.evidence)) ||
    (command === 'create-repository' && (!body.name || !body.workspaceName)) ||
    (command === 'create-workspace' && (!body.repositoryId || !body.name || !body.baseRef))
  )
    throw new Error(helpFor('project', command))
  if (body.backend && !['codex', 'claude'].includes(body.backend))
    throw new Error('Backend must be codex or claude')
  if (body.id && !/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(body.id))
    throw new Error('The operation ID must be a UUID')
  if (['dispatch', 'plan', 'create-repository', 'create-workspace'].includes(command))
    body.id ??= randomUUID()
  const payload = JSON.stringify(body)
  const retry = body.id ? `--id ${body.id} and unchanged arguments` : 'the same arguments'
  if (mailbox) {
    const reply = await projectMailbox(mailbox, payload).catch(() => null)
    if (reply !== null) {
      if (reply.status < 200 || reply.status >= 300 || reply.body?.error)
        throw new Error(reply.body?.error ?? 'Project command was refused')
      return reply.body
    }
    if (!url || !token) throw new Error(`Project mailbox failed. Retry with ${retry}.`)
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    let response
    let result
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: payload,
        redirect: 'error',
        signal: AbortSignal.timeout(30_000)
      })
      result = await response.json()
    } catch {
      if (attempt === 0) continue
      throw new Error(`Project connection failed. Retry with ${retry}.`)
    }
    if (!response.ok || result?.error) {
      const reason = result?.error ?? 'Project command was refused'
      throw new Error(!mailbox && attempt === 0 ? reason : `${reason}. Retry with ${retry}.`)
    }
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
    throw new Error(helpFor('subagent'))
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
      throw new Error(helpFor('subagent'))
    flags.set(options[i], options[i + 1])
  }
  if (flags.has('--text') && flags.has('--task-file')) throw new Error('Choose text or a task file')
  const body = { operation: command }
  for (const [name, value] of flags) {
    if (name === '--task-file') body.text = readContainedFile(value)
    else if (name === '--answer-file') body.answer = JSON.parse(readContainedFile(value))
    else if (name === '--timeout-ms') body.timeoutMs = Number(value)
    else body[name.slice(2)] = value
  }
  const readOnly = ['list', 'status', 'wait'].includes(command)
  if (!readOnly) body.id ??= randomUUID()
  let uncertain = false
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
      uncertain = true
      if (attempt === 0) continue
      throw new Error(
        readOnly
          ? 'Subagent connection failed; retry the status or wait command.'
          : `Subagent connection failed; acceptance is unknown. Retry with --id ${body.id}`
      )
    }
    if (!response.ok || result.error) {
      const reason = result.error ?? 'Subagent command was refused'
      throw new Error(
        !readOnly && uncertain
          ? `${reason}; acceptance is unknown. Retry with --id ${body.id} and unchanged content.`
          : reason
      )
    }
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
  if (args.length === 0) return helpFor()
  const [subject, command, ...options] = args
  if (subject === 'help' || isHelp(subject)) {
    if (args.length > 3) throw new Error('Use loom help GROUP [COMMAND].')
    return helpFor(command, options[0])
  }
  if (!Object.hasOwn(commandHelp, subject)) throw new Error(helpFor())
  if (command === undefined) return helpFor(subject)
  if (command === 'help' || isHelp(command)) {
    if (options.length > (command === 'help' ? 1 : 0)) throw new Error(`Use loom ${subject} --help.`)
    return helpFor(subject, options[0])
  }
  if (!Object.hasOwn(commandHelp[subject], command)) throw new Error(helpFor(subject))
  if (subject === 'secret') return isHelp(options[0]) ? helpFor(subject, command) : secret(command, options)
  // Option values such as --text '--help' are data, not help requests.
  if (options.some((value, index) => index % 2 === 0 && isHelp(value))) return helpFor(subject, command)
  if (subject === 'message') return message(command, options)
  if (subject === 'project') return project(command, options)
  if (subject === 'subagent') return subagent(command, options)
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
      throw new Error(helpFor('worktree'))
    flags.set(name, value)
  }
  if (command === 'list' && options.length) throw new Error(helpFor('worktree'))
  const records = directory(root, '.context/worktrees/records')
  if (command === 'list')
    return readdirSync(records)
      .filter((name) => name.endsWith('.json'))
      .map((name) => JSON.parse(readFileSync(path.join(records, name), 'utf8')))
  let target
  if (command === 'create') {
    if (!flags.has('--branch') || flags.has('--path')) throw new Error(helpFor('worktree'))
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
    if (!flags.has('--path') || flags.size !== 1) throw new Error(helpFor('worktree'))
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
  if (result !== undefined)
    process.stdout.write(typeof result === 'string' ? `${result}\n` : `${JSON.stringify(result)}\n`)
} catch (error) {
  process.stderr.write(`${error.stderr?.toString().trim() || error.message}\n`)
  process.exitCode = 1
}
