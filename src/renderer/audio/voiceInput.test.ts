import { expect, it } from 'vitest'
import { VoiceInputs } from './voiceInput'
it('matches each pending voice receipt once, expires markers, and bounds queue length', () => {
  const inputs = new VoiceInputs()
  inputs.record('Queued request', 0)
  expect(inputs.consume('Queued request', 100)).toBe(true)
  expect(inputs.consume('Queued request', 101)).toBe(false)
  inputs.record('Expired', 0)
  expect(inputs.consume('Expired', 300001)).toBe(false)
  for (let i = 0; i < 30; i++) inputs.record(`Request ${i}`, 0)
  expect(inputs.consume('Request 0', 1)).toBe(false)
  expect(inputs.consume('Request 29', 1)).toBe(true)
})
