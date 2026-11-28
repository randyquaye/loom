import { z } from 'zod'

export const delegationOrigin = z.object({
  kind: z.enum(['instruction', 'result', 'question']),
  parentSessionId: z.string(),
  childSessionId: z.string(),
  requestId: z.string(),
  rootId: z.string()
})
export type DelegationOrigin = z.infer<typeof delegationOrigin>

export const delegatedQuestion = z.object({
  childSessionId: z.string(),
  requestId: z.string()
})
