import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test, expect, _electron } from '@playwright/test'
import { openDb } from '../../src/main/db'
import type { AgentEvent } from '../../src/shared/events'

type Calls = { answers: unknown[]; cancelled: string[]; tokens: number; captures: number }

/** Synthetic events exercise the real renderer without a worker, provider, or microphone. */
test('voice keeps work, approval drafts, and separate output/task controls usable', async () => {
  const profile = mkdtempSync(path.join(tmpdir(), 'loom-voice-ui-'))
  const worktree = mkdtempSync(path.join(tmpdir(), 'loom-voice-ui-wt-'))
  const sessionId = 'voice-simulation'
  const db = openDb(path.join(profile, 'loom.db'))
  db.prepare('INSERT INTO projects(id,name,repo_path,created_at) VALUES (?,?,?,?)').run(
    'voice-project',
    'Voice simulation',
    worktree,
    1
  )
  db.prepare(
    "INSERT INTO workspaces(id,project_id,name,branch,worktree_path,created_at,state) VALUES (?,'voice-project',?,?,?,1,'ready')"
  ).run('voice-workspace', 'voice-simulation', 'loom/voice-simulation', worktree)
  db.prepare(
    "INSERT INTO sessions(id,workspace_id,backend,model,effort,title,created_at) VALUES (?,'voice-workspace','qwen','qwen3-max','medium',?,1)"
  ).run(sessionId, 'Synthetic voice acceptance')
  const initial: AgentEvent[] = [
    { type: 'user.text', turnId: 'history', text: 'Synthetic completed history' },
    { type: 'turn.started', turnId: 'history', at: 1 },
    { type: 'text.done', turnId: 'history', text: 'Simulation ready.' },
    { type: 'turn.done', turnId: 'history', stopReason: 'end', at: 2 }
  ]
  initial.forEach((event, index) => {
    db.prepare('INSERT INTO events(session_id,seq,ts,type,payload) VALUES (?,?,?,?,?)').run(
      sessionId,
      index + 1,
      index + 1,
      event.type,
      JSON.stringify(event)
    )
  })
  db.close()
  const env: Record<string, string> = { ...process.env, LOOM_DATA_DIR: profile }
  delete env.LOOM_RUNNER_URL
  delete env.LOOM_RUNNER_TOKEN
  const app = await _electron.launch({
    args: [path.join(__dirname, '../../out/main/index.js'), `--user-data-dir=${profile}`],
    env
  })
  try {
    const win = await app.firstWindow()
    await app.evaluate(({ ipcMain }) => {
      const calls: Calls = { answers: [], cancelled: [], tokens: 0, captures: 0 }
      ;(globalThis as unknown as { voiceCalls: Calls }).voiceCalls = calls
      for (const channel of [
        'elevenlabs:ttsToken',
        'elevenlabs:sttToken',
        'sessions:answerQuestion',
        'sessions:cancel'
      ]) {
        ipcMain.removeHandler(channel)
      }
      ipcMain.handle('elevenlabs:ttsToken', () => {
        calls.tokens++
        return { kind: 'needs-key' }
      })
      ipcMain.handle('elevenlabs:sttToken', () => {
        calls.captures++
        return { kind: 'needs-key' }
      })
      ipcMain.handle('sessions:answerQuestion', (_event, input) => {
        calls.answers.push(input)
        throw new Error('Synthetic answer failure: retry is safe')
      })
      ipcMain.handle('sessions:cancel', (_event, input: { sessionId: string }) => {
        calls.cancelled.push(input.sessionId)
      })
    })
    await win.evaluate(() => {
      const state = { spoken: [] as string[], cancellations: 0, micRequests: 0 }
      const browser = globalThis as unknown as {
        voiceAudio: typeof state
        speechSynthesis: object
        navigator: { mediaDevices: object }
      }
      browser.voiceAudio = state
      Object.defineProperty(browser.speechSynthesis, 'speak', {
        configurable: true,
        value: (utterance: { text: string; onstart?: ((event: Event) => void) | null }) => {
          state.spoken.push(utterance.text)
          utterance.onstart?.call(utterance, new Event('start'))
          // Deliberately remain active until Stop speaking; no physical audio is produced.
        }
      })
      Object.defineProperty(browser.speechSynthesis, 'cancel', {
        configurable: true,
        value: () => {
          state.cancellations++
        }
      })
      Object.defineProperty(browser.navigator.mediaDevices, 'getUserMedia', {
        configurable: true,
        value: () => {
          state.micRequests++
          return Promise.reject(new Error('Microphone forbidden in synthetic acceptance'))
        }
      })
    })
    await win.locator('.home-card', { hasText: 'voice-simulation' }).click()
    await expect(win.getByText('Simulation ready.', { exact: true })).toBeVisible()
    await win.getByRole('button', { name: 'Voice mode', exact: true }).click()
    const voiceMode = win.getByRole('button', { name: 'Leave voice mode', exact: true })
    await expect(voiceMode).toBeVisible()
    const chat = win.locator('.chat-list')
    await expect(chat.getByText('Simulation ready.', { exact: true })).toBeVisible()
    await expect(chat.getByText('Synthetic completed history', { exact: true })).toBeVisible()
    await expect(win.getByRole('button', { name: /^(?:Show|Hide) transcript$/i })).toHaveCount(0)

    const push = async (events: AgentEvent[]) => {
      await app.evaluate(
        ({ BrowserWindow }, payload) => {
          const window = BrowserWindow.getAllWindows()[0]!
          for (const event of payload.events) {
            window.webContents.send('session:event', { sessionId: payload.sessionId, event })
          }
        },
        { sessionId, events }
      )
    }
    const calls = () => app.evaluate(() => (globalThis as unknown as { voiceCalls: Calls }).voiceCalls)
    const caption = 'Synthetic inspection is running alongside independent background work. '.repeat(8).trim()
    await push([
      { type: 'user.text', turnId: 'current', text: 'Synthetic inspection, no execution' },
      { type: 'turn.started', turnId: 'current', at: Date.now() },
      {
        type: 'tool.call',
        turnId: 'current',
        callId: 'read',
        name: 'Read',
        args: { file_path: 'synthetic-a.txt' }
      },
      {
        type: 'tool.call',
        turnId: 'current',
        callId: 'search',
        name: 'Grep',
        args: { pattern: 'synthetic' }
      },
      {
        type: 'subagent.start',
        turnId: 'current',
        callId: 'child-a',
        description: 'Synthetic accessibility review'
      },
      {
        type: 'subagent.start',
        turnId: 'current',
        callId: 'child-b',
        description: 'Synthetic lifecycle review'
      },
      { type: 'text.delta', turnId: 'current', text: `${caption} ` },
      { type: 'text.done', turnId: 'current', text: caption }
    ])
    await expect
      .poll(() =>
        win.evaluate(
          () => (globalThis as unknown as { voiceAudio: { spoken: string[] } }).voiceAudio.spoken.length
        )
      )
      .toBeGreaterThan(0)
    const stage = win.locator('.voice-stage')
    const workDescription = stage.getByRole('status')
    await expect(workDescription).toContainText(/2 tools/i)
    await expect(workDescription).toContainText(/2 (?:child agents|agents|subagents|children)/i)
    await expect(chat.getByText(caption, { exact: true })).toBeVisible()
    await expect(chat.getByText('Synthetic inspection, no execution', { exact: true })).toBeVisible()
    // Chat is authoritative; the orb region must not duplicate captions or visible status rows.
    await expect(stage.locator('.voice-caption, .voice-heard, .voice-last, .voice-summary')).toHaveCount(0)
    await expect(stage.getByText(caption, { exact: true })).toHaveCount(0)
    expect(
      await stage.evaluate((element) => {
        const region = element as unknown as {
          querySelectorAll(selector: string): ArrayLike<{
            closest(selector: string): unknown
            getBoundingClientRect(): { width: number; height: number }
            textContent: string | null
          }>
        }
        return Array.from(region.querySelectorAll('p, [role="status"]'))
          .filter((row) => {
            const rect = row.getBoundingClientRect()
            return !row.closest('.sr-only') && rect.width > 1 && rect.height > 1 && !!row.textContent?.trim()
          })
          .map((row) => row.textContent)
      })
    ).toEqual([])
    await expect(win.getByRole('button', { name: 'Stop speaking', exact: true })).toBeVisible()
    await expect(win.getByRole('button', { name: 'Stop task', exact: true })).toBeVisible()

    await push([
      {
        type: 'question.requested',
        requestId: 'approval-one',
        turnId: 'current',
        purpose: 'approval',
        blocking: true,
        questions: [
          {
            id: 'choice',
            header: 'Synthetic approval',
            question: 'Choose the simulated action?',
            options: [
              { label: 'Inspect only', description: 'Synthetic option' },
              { label: 'Decline', description: 'Do nothing' }
            ],
            isOther: false,
            isSecret: false
          },
          {
            id: 'note',
            header: 'Note',
            question: 'Explain your simulated choice?',
            isOther: true,
            isSecret: false
          }
        ]
      }
    ])
    const card = win.locator('form.chat-question')
    await expect(card).toHaveCount(1)
    // Visibility alone misses content clipped by a scrolling stage or covered by its footer.
    // Observe the hit target without clicking/focusing/scrolling the output control into view.
    for (const [width, height] of [
      [1280, 800],
      [900, 700]
    ]) {
      await app.evaluate(
        ({ BrowserWindow }, size) => {
          BrowserWindow.getAllWindows()[0]!.setContentSize(size.width!, size.height!)
        },
        { width, height }
      )
      await expect
        .poll(
          () =>
            win.getByRole('button', { name: 'Stop speaking', exact: true }).evaluate((element) => {
              const button = element as unknown as {
                getBoundingClientRect(): {
                  left: number
                  top: number
                  right: number
                  bottom: number
                  width: number
                  height: number
                }
                contains(node: unknown): boolean
              }
              const browser = globalThis as unknown as {
                innerWidth: number
                innerHeight: number
                document: { elementFromPoint(x: number, y: number): unknown }
              }
              const rect = button.getBoundingClientRect()
              const target = browser.document.elementFromPoint(
                rect.left + rect.width / 2,
                rect.top + rect.height / 2
              )
              return {
                fullyInViewport:
                  rect.width > 0 &&
                  rect.height > 0 &&
                  rect.left >= 0 &&
                  rect.top >= 0 &&
                  rect.right <= browser.innerWidth &&
                  rect.bottom <= browser.innerHeight,
                centerTargetsButton: target !== null && button.contains(target)
              }
            }),
          { message: `Stop speaking stays reachable with approval and long caption at ${width}×${height}` }
        )
        .toEqual({ fullyInViewport: true, centerTargetsButton: true })
    }
    const radio = card.getByRole('radio', { name: /Inspect only/ })
    await radio.focus()
    await win.keyboard.press('Space')
    await expect(radio).toBeChecked()
    const note = card.getByRole('textbox', { name: 'Explain your simulated choice?' })
    await note.fill('Keep this synthetic draft')
    await voiceMode.click()
    await expect(card).toHaveCount(1)
    await expect(note).toHaveValue('Keep this synthetic draft')
    await expect(radio).toBeChecked()
    await win.getByRole('button', { name: 'Voice mode', exact: true }).click()
    await expect(card).toHaveCount(1)
    await expect(note).toHaveValue('Keep this synthetic draft')
    await expect(radio).toBeChecked()
    await expect(voiceMode).toBeVisible()
    await expect(chat.getByText(caption, { exact: true })).toBeVisible()
    // Re-entering voice mode does not replay history; new live content can speak again.
    await push([
      { type: 'text.delta', turnId: 'current', text: 'Synthetic follow-up remains in ordinary chat. ' },
      { type: 'text.done', turnId: 'current', text: 'Synthetic follow-up remains in ordinary chat.' }
    ])
    await expect(win.getByRole('button', { name: 'Stop speaking', exact: true })).toBeVisible()
    const submit = card.getByRole('button', { name: 'Submit approval', exact: true })
    await submit.focus()
    await win.keyboard.press('Space')
    await expect(card).toContainText('Synthetic answer failure')
    await expect(submit).toBeEnabled()
    expect((await calls()).answers).toEqual([
      {
        sessionId,
        answer: {
          requestId: 'approval-one',
          answers: { choice: ['Inspect only'], note: ['Keep this synthetic draft'] }
        }
      }
    ])
    expect((await calls()).captures).toBe(0)
    expect(
      await win.evaluate(
        () => (globalThis as unknown as { voiceAudio: { micRequests: number } }).voiceAudio.micRequests
      )
    ).toBe(0)

    const cancellationsBefore = await win.evaluate(
      () => (globalThis as unknown as { voiceAudio: { cancellations: number } }).voiceAudio.cancellations
    )
    await win.getByRole('button', { name: 'Stop speaking', exact: true }).click()
    await expect
      .poll(() =>
        win.evaluate(
          () => (globalThis as unknown as { voiceAudio: { cancellations: number } }).voiceAudio.cancellations
        )
      )
      .toBeGreaterThan(cancellationsBefore)
    expect((await calls()).cancelled).toEqual([])
    await expect(workDescription).toContainText(/2 tools/i)
    await expect(card).toHaveCount(1)
    await push([
      { type: 'tool.result', turnId: 'current', callId: 'search', ok: true, output: 'Synthetic result' }
    ])
    await expect(workDescription).toContainText(/1 tool/i)
    await expect(workDescription).toContainText(/2 (?:child agents|agents|subagents|children)/i)
    await win.getByRole('button', { name: 'Stop task', exact: true }).click()
    await expect.poll(async () => (await calls()).cancelled).toEqual([sessionId])
    await push([
      {
        type: 'error',
        turnId: 'current',
        code: 'synthetic',
        message: 'Synthetic worker failure',
        retryable: false
      }
    ])
    await expect(card).toHaveCount(1)
    await expect(submit).toBeEnabled()
    await expect(voiceMode).toBeVisible()
    await expect(chat.getByText('Synthetic worker failure', { exact: true })).toBeVisible()

    // Releasing the physical control revokes capture, including setup awaiting its token.
    // The delayed successful token is synthetic; no websocket or microphone may start.
    await app.evaluate(({ ipcMain }) => {
      const pending = { requests: 0, resolve: null as null | ((token: unknown) => void) }
      ;(globalThis as unknown as { voicePendingCapture: typeof pending }).voicePendingCapture = pending
      ipcMain.removeHandler('elevenlabs:sttToken')
      ipcMain.handle('elevenlabs:sttToken', () => {
        pending.requests++
        return new Promise((resolve) => {
          pending.resolve = resolve
        })
      })
    })
    await win.evaluate(() => {
      const browser = globalThis as unknown as { WebSocket: unknown; voiceSocketAttempts: number }
      browser.voiceSocketAttempts = 0
      browser.WebSocket = class {
        constructor() {
          browser.voiceSocketAttempts++
          throw new Error('Synthetic websocket: network forbidden')
        }
      }
    })
    const pendingRequests = () =>
      app.evaluate(
        () =>
          (globalThis as unknown as { voicePendingCapture: { requests: number } }).voicePendingCapture
            .requests
      )
    const resolveReleasedToken = async () => {
      await app.evaluate(() => {
        const pending = (
          globalThis as unknown as {
            voicePendingCapture: { resolve: null | ((token: unknown) => void) }
          }
        ).voicePendingCapture
        if (!pending.resolve) throw new Error('Expected pending synthetic STT token')
        pending.resolve({ kind: 'ok', token: 'synthetic-never-connect' })
        pending.resolve = null
      })
      // IPC resolution crosses processes. Give its promise continuation and React effects
      // an explicit bounded settling window before asserting absence of recording setup.
      return win.evaluate(async () => {
        await new Promise((resolve) => setTimeout(resolve, 250))
        const browser = globalThis as unknown as {
          voiceSocketAttempts: number
          voiceAudio: { micRequests: number }
        }
        return { sockets: browser.voiceSocketAttempts, microphones: browser.voiceAudio.micRequests }
      })
    }
    const orb = stage.getByRole('button', { name: 'Start talking', exact: true })
    await orb.hover()
    await win.mouse.down()
    await expect.poll(pendingRequests).toBe(1)
    await win.mouse.up()
    expect(await resolveReleasedToken()).toEqual({ sockets: 0, microphones: 0 })

    // Pointer and keyboard activation during one pending setup must stay single-flight.
    await orb.hover()
    await win.mouse.down()
    await expect.poll(pendingRequests).toBe(2)
    await orb.dispatchEvent('click', { detail: 0 })
    await win.mouse.up()
    await win.evaluate(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100))
    })
    expect(await pendingRequests()).toBe(2)
    expect(await resolveReleasedToken()).toEqual({ sockets: 0, microphones: 0 })
  } finally {
    await app.close()
    rmSync(profile, { recursive: true, force: true })
    rmSync(worktree, { recursive: true, force: true })
  }
})
