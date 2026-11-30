import { z } from 'zod'

/** Presentation facts captured by the originating client when a message is submitted. */
export const presentationContext = z.object({
  voiceMode: z.boolean(),
  spokenReplies: z.boolean(),
  inputOrigin: z.enum(['typed', 'speech'])
})

export type PresentationContext = z.infer<typeof presentationContext>
