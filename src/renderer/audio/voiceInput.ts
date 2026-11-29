/** Small, transient receipt set: origins only, never additional execution requests. */
export class VoiceInputs {
  private pending: { signature: string; at: number }[] = []
  record(text: string, now: number): void {
    this.prune(now)
    this.pending.push({ signature: this.signature(text), at: now })
    this.pending = this.pending.slice(-16)
  }
  consume(text: string, now: number): boolean {
    this.prune(now)
    const index = this.pending.findIndex((item) => item.signature === this.signature(text))
    if (index === -1) return false
    this.pending.splice(index, 1)
    return true
  }
  private signature(text: string): string {
    const value = text.trim().replace(/\s+/g, ' ')
    let hash = 2166136261
    for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619)
    return `${value.length}:${hash >>> 0}`
  }
  private prune(now: number): void {
    this.pending = this.pending.filter((item) => now - item.at <= 300000)
  }
}
