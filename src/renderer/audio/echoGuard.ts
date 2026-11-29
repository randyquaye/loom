/** Conservative transcript guard, not acoustic echo cancellation or speaker identification. */
const WINDOW_MS = 30_000
const normalize = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
export class EchoGuard {
  private output: { text: string; at: number }[] = []
  private adjacent = 0
  enabled = false

  enable(enabled: boolean): void {
    this.enabled = enabled
    this.adjacent = 0
  }

  record(text: string, now: number): void {
    const value = normalize(text).slice(-12000)
    if (!value) return
    this.prune(now)
    if (this.output.at(-1)?.text === value) this.output[this.output.length - 1]!.at = now
    else this.output.push({ text: value, at: now })
    while (this.output.length > 32 || this.output.reduce((n, item) => n + item.text.length, 0) > 12000)
      this.output.shift()
  }

  isEcho(text: string, now: number): boolean {
    this.prune(now)
    const value = normalize(text)
    return value.split(' ').length >= 3 && this.output.some((item) => ` ${item.text} `.includes(` ${value} `))
  }

  accept(text: string, now: number, outputAdjacent = false): { accepted: boolean; disabled: boolean } {
    if (this.enabled && this.isEcho(text, now)) return { accepted: false, disabled: false }
    this.adjacent = outputAdjacent ? this.adjacent + 1 : 0
    if (this.enabled && this.adjacent >= 2) {
      this.enabled = false
      return { accepted: true, disabled: true }
    }
    return { accepted: true, disabled: false }
  }

  private prune(now: number): void {
    this.output = this.output.filter((item) => now - item.at <= WINDOW_MS)
  }
}
