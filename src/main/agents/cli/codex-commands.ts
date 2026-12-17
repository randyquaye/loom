import path from 'node:path'
import { z } from 'zod'
import { lifecycleCommandNotice, slashCommand, type SlashCommand } from '../../../shared/slash-commands'
import { isRec, list, str } from './record'
import type { createRpcTransport } from './rpc'

const COMPACT_COMMAND = {
  name: 'compact',
  description: 'Summarize conversation history to free context space.'
} satisfies SlashCommand

const codexSkill = slashCommand.extend({
  path: z.string().refine(path.isAbsolute),
  enabled: z.literal(true)
})
type CodexSkill = z.infer<typeof codexSkill>
export type CodexRequest = ReturnType<typeof createRpcTransport>['request']

export async function listCodexSkills(request: CodexRequest, cwd: string) {
  const result = await request('skills/list', { cwds: [cwd], forceReload: true })
  const entries = isRec(result) ? list(result, 'data') : []
  const skills = new Map<string, CodexSkill | null>()
  for (const entry of entries) {
    if (str(entry, 'cwd') !== cwd) continue
    for (const item of list(entry, 'skills')) {
      const parsed = codexSkill.safeParse(item)
      if (!parsed.success) continue
      const skill = parsed.data
      if (skill.name === COMPACT_COMMAND.name || lifecycleCommandNotice(`/${skill.name}`)) continue
      const previous = skills.get(skill.name)
      // A slash name cannot select between distinct skills with the same name.
      if (previous === undefined) skills.set(skill.name, skill)
      else if (previous?.path !== skill.path) skills.set(skill.name, null)
    }
  }
  return skills
}

export function codexCommandCatalog(skills: Awaited<ReturnType<typeof listCodexSkills>>): SlashCommand[] {
  const commands: SlashCommand[] = [COMPACT_COMMAND]
  for (const skill of skills.values()) {
    if (skill !== null) commands.push({ name: skill.name, description: skill.description })
  }
  return commands
}
