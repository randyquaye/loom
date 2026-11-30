import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

const exec = promisify(execFile)
const cli = path.resolve('src/main/workspace/worktree-cli.mjs')
const env = {
  ...process.env,
  LOOM_WORKSPACE_PATH: '',
  LOOM_WORKSPACE_ID: '',
  LOOM_SESSION_ID: '',
  LOOM_MESSAGE_URL: '',
  LOOM_MESSAGE_TOKEN: '',
  LOOM_SUBAGENT_URL: '',
  LOOM_SUBAGENT_TOKEN: ''
}
const run = (args: string[], extra: Record<string, string> = {}) =>
  exec(process.execPath, [cli, ...args], { env: { ...env, ...extra } })

it.each(['worktree', 'message', 'subagent'])('shows scoped %s help without session access', async (group) => {
  for (const args of [[group], [group, '--help'], ['help', group], [group, '-h']]) {
    const { stdout, stderr } = await run(args)
    expect(stderr).toBe('')
    expect(stdout).toContain(`loom ${group} `)
    expect(stdout).toContain('Example')
    for (const other of ['worktree', 'message', 'subagent'].filter((name) => name !== group)) {
      expect(stdout).not.toContain(`loom ${other} `)
    }
  }
})

it.each([
  ['worktree', 'create'],
  ['message', 'send'],
  ['subagent', 'spawn']
])('routes %s %s command help consistently', async (group, command) => {
  const canonical = (await run([group, command, '--help'])).stdout
  expect(canonical).toContain(`loom ${group} ${command} `)
  expect(canonical).not.toContain(`loom ${group} list`)
  for (const args of [
    ['help', group, command],
    [group, 'help', command],
    [group, command, '-h'],
    [group, command, '--title', 'task', '--help']
  ]) {
    expect((await run(args)).stdout).toBe(canonical)
  }
})

it.each([
  ['unknown', '--help'],
  ['help', 'unknown'],
  ['message', 'unknown', '--help']
])('rejects invalid help paths instead of pretending they are valid: %j', async (...args) => {
  await expect(run(args)).rejects.toMatchObject({ code: 1 })
})

it('reports configuration honestly without revealing credentials or claiming authorization', async () => {
  const missing = (await run([])).stdout
  expect(missing).toContain('worktree: unavailable')
  expect(missing).toContain('message: unavailable')
  expect(missing).toContain('subagent: unavailable')
  const configured = (
    await run(['--help'], {
      LOOM_WORKSPACE_PATH: '/not-a-real-workspace',
      LOOM_WORKSPACE_ID: 'w',
      LOOM_SESSION_ID: 's',
      LOOM_MESSAGE_URL: 'http://private-message.invalid',
      LOOM_MESSAGE_TOKEN: 'message-secret-sentinel',
      LOOM_SUBAGENT_URL: 'http://private-subagent.invalid',
      LOOM_SUBAGENT_TOKEN: 'subagent-secret-sentinel'
    })
  ).stdout
  expect(configured).toContain('worktree: configured')
  expect(configured).toContain('message: configured')
  expect(configured).toContain('subagent: configured')
  expect(configured).toContain('not checked')
  expect(configured).not.toMatch(/private-message|private-subagent|secret-sentinel|not-a-real-workspace/)
  expect((await run(['--help'], { LOOM_MESSAGE_TOKEN: 'token-only' })).stdout).toContain(
    'message: unavailable'
  )
})

it('keeps help-looking values as literal text in the request', async () => {
  // Exercise the real executable with only its HTTP boundary replaced; no listening socket required.
  const mockFetch = `
    globalThis.fetch = async (_url, options) => {
      const request = JSON.parse(options.body);
      return new Response(JSON.stringify({
        id: request.id, receipt: 'stored', request,
        authorization: options.headers.Authorization
      }));
    };
    await import(process.argv[1]);
  `
  const id = 'bb49fc39-cf57-49a5-bb0c-c454329557fa'
  for (const group of ['message', 'subagent']) {
    const { stdout } = await exec(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        mockFetch,
        cli,
        group,
        'send',
        '--to',
        'recipient',
        '--text',
        '--help',
        '--id',
        id
      ],
      {
        env: {
          ...env,
          LOOM_MESSAGE_URL: 'http://message.invalid',
          LOOM_MESSAGE_TOKEN: 'test-token',
          LOOM_SUBAGENT_URL: 'http://subagent.invalid',
          LOOM_SUBAGENT_TOKEN: 'test-token'
        }
      }
    )
    expect(JSON.parse(stdout)).toEqual({
      id,
      receipt: 'stored',
      authorization: 'Bearer test-token',
      request: { id, to: 'recipient', text: '--help', ...(group === 'subagent' ? { operation: 'send' } : {}) }
    })
  }
})

async function refusedRetry(group: string, command: string, flags: string[], fault?: string) {
  const mockFetch = `
    const requests = [];
    globalThis.fetch = async (_url, options) => {
      requests.push(options.body === undefined ? null : JSON.parse(options.body));
      if (requests.length === 1 && ${JSON.stringify(fault)} === 'network')
        throw new Error('Response lost after durable acceptance');
      if (requests.length === 1 && ${JSON.stringify(fault)} === 'json')
        return new Response('Truncated response after durable acceptance');
      return new Response(JSON.stringify({ error: 'Active turn ended' }), { status: 403 });
    };
    await import(process.argv[1]);
    process.stdout.write(JSON.stringify(requests));
  `
  const failure = await exec(
    process.execPath,
    ['--input-type=module', '-e', mockFetch, cli, group, command, ...flags],
    {
      env: {
        ...env,
        LOOM_MESSAGE_URL: 'http://message.invalid',
        LOOM_MESSAGE_TOKEN: 'test-token',
        LOOM_SUBAGENT_URL: 'http://subagent.invalid',
        LOOM_SUBAGENT_TOKEN: 'test-token'
      }
    }
  ).then(
    () => {
      throw new Error('Expected a refusal')
    },
    (error: { code: number; stdout: string; stderr: string }) => error
  )
  expect(failure.code).toBe(1)
  return {
    stderr: failure.stderr,
    requests: JSON.parse(failure.stdout) as Array<Record<string, unknown> | null>
  }
}

it.each([
  ['message', 'network'],
  ['message', 'json'],
  ['subagent', 'network'],
  ['subagent', 'json']
])('preserves %s mutation identity after %s uncertainty followed by refusal', async (group, fault) => {
  for (const id of [undefined, 'bb49fc39-cf57-49a5-bb0c-c454329557fa']) {
    const flags = ['--to', 'recipient', '--text', 'Review the task', ...(id ? ['--id', id] : [])]
    const { stderr, requests } = await refusedRetry(group, 'send', flags, fault)
    expect(requests).toHaveLength(2)
    expect(requests[1]).toEqual(requests[0])
    const acceptedId = requests[0]?.id
    expect(acceptedId).toMatch(/^[0-9a-f-]{36}$/i)
    if (id) expect(acceptedId).toBe(id)
    expect(stderr).toContain('Active turn ended')
    expect(stderr).toContain('acceptance is unknown')
    expect(stderr).toContain(`--id ${acceptedId}`)
  }
})

it.each(['message', 'subagent'])(
  'does not claim mutation uncertainty for %s read-only refusal',
  async (group) => {
    for (const fault of [undefined, 'network', 'json']) {
      const { stderr, requests } = await refusedRetry(group, 'list', [], fault)
      expect(requests).toHaveLength(fault ? 2 : 1)
      expect(stderr.trim()).toBe('Active turn ended')
      expect(stderr).not.toMatch(/acceptance is unknown|--id/)
    }
  }
)

it.each(['message', 'subagent'])(
  'retains ordinary %s mutation refusal before any uncertainty',
  async (group) => {
    const { stderr, requests } = await refusedRetry(group, 'send', ['--to', 'recipient', '--text', 'Review'])
    expect(requests).toHaveLength(1)
    expect(stderr.trim()).toBe('Active turn ended')
  }
)
