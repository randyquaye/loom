import { z } from 'zod'
import type { BackendId } from './models'

export const slashCommand = z.object({
  name: z.string().regex(/^[\w:.-]+$/),
  description: z.string(),
  argumentHint: z.string().optional()
})
export type SlashCommand = z.infer<typeof slashCommand>

export function slashCommandName(text: string): string | undefined {
  return /^\/([\w:.-]+)(?=\s|$)/.exec(text)?.[1]
}

export function supportsSlashCommands(backend: BackendId | undefined): boolean {
  return backend === 'claude' || backend === 'codex'
}

const SESSION_COMMANDS = new Set([
  'exit',
  'quit',
  'clear',
  'new',
  'reset',
  'resume',
  'continue',
  'branch',
  'fork',
  'rename',
  'cd',
  'rewind',
  'checkpoint',
  'undo'
])

export function lifecycleCommandNotice(text: string): string | undefined {
  const name = slashCommandName(text.trimStart())?.toLowerCase()
  if (name === 'login' || name === 'logout') return 'Manage provider sign-in in Loom Settings.'
  if (name !== undefined && SESSION_COMMANDS.has(name)) return 'Use Loom’s chat and workspace controls.'
}
