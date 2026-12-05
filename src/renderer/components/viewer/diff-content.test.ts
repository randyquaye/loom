import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { DiffContent } from './DiffContent'

const DIFF = '--- a/a\n+++ b/a\n@@ -1,3 +1,2 @@\n-a\n-b\n+c\n d'

// Split rows must keep each side's own line number after unequal runs, and comment anchors on the new side.
describe('DiffContent split layout', () => {
  it('renders context with old and new numbers on separate sides and the new-side comment action', () => {
    const html = renderToStaticMarkup(
      createElement(DiffContent, {
        diff: DIFF,
        layout: 'split',
        annotate: (_file, row) => ({ action: createElement('i', null, `anchor:${row.newLine}`) })
      })
    )
    const context = html.split('class="diff-split-row"').find((chunk) => chunk.includes('>d</span>')) ?? ''
    const sides = context.split('<div class="diff-side"').slice(1)
    expect(sides).toHaveLength(2)
    expect(sides[0]).toMatch(/diff-line-number[^>]*>3</)
    expect(sides[1]).toMatch(/diff-line-number[^>]*>2</)
    expect(sides[1]).toContain('anchor:2')
    expect(sides[0]).not.toContain('anchor:')
  })
})
