import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { assertNothingPersonal, blur, demoWindow, launchDemo, SHOTS } from './app'
import { buildFixture, pullRequestFixture } from './fixture'

/** Website captures, not product tests: actual renderer, isolated demo profile, offline fixture data. */
test('capture PR Overview and Diff', async () => {
  test.setTimeout(60_000)
  mkdirSync(SHOTS, { recursive: true })
  const app = await launchDemo(buildFixture())
  try {
    await app.firstWindow()
    const review = pullRequestFixture()
    await app.evaluate(({ ipcMain }, data) => {
      ipcMain.removeHandler('github:workspacePr')
      ipcMain.handle('github:workspacePr', () => ({
        kind: 'ok',
        pullRequest: data,
        pullRequests: [{ ...data, sessionIds: [] }],
        state: 'open'
      }))
      ipcMain.removeHandler('github:review')
      ipcMain.handle('github:review', () => ({ kind: 'ok', review: data }))
      ipcMain.removeHandler('github:overview')
      ipcMain.handle('github:overview', () => ({
        kind: 'ok',
        review: { ...data, changedFiles: data.files.length }
      }))
    }, review)
    const win = await demoWindow(app)
    await win.emulateMedia({ reducedMotion: 'reduce' })
    await win.evaluate(() => {
      localStorage.setItem('loom.panel.right.v2', '330')
      localStorage.setItem('loom.panel.leftHidden.v1', '0')
      localStorage.setItem('loom.panel.rightHidden.v1', '0')
    })
    await win.reload()
    await win.locator('.home-card', { hasText: 'add-project-search' }).click()
    await win.locator('.session-tab', { hasText: 'Add project search' }).click()
    const showSide = win.getByRole('button', { name: 'Show side panel' })
    if (await showSide.isVisible()) await showSide.click()
    await win.getByRole('tab', { name: /Changes/ }).click()
    const collapseTerminal = win.getByRole('button', { name: 'Collapse terminal' })
    if (await collapseTerminal.isVisible()) await collapseTerminal.click()
    const before = await win.evaluate(() => ({
      left: localStorage.getItem('loom.panel.leftHidden.v1'),
      right: localStorage.getItem('loom.panel.rightHidden.v1'),
      hidden: document.querySelector('.app-shell')?.getAttribute('data-left-hidden')
    }))
    await win.getByRole('button', { name: /Open pull request #24/ }).click()
    await expect(win.getByRole('heading', { name: review.title })).toBeVisible()
    await expect(win.locator('.pr-overview-description')).toBeVisible()
    await expect(win.locator('.rightpane .term-panel')).toBeHidden({ timeout: 2000 })
    await expect(win.getByRole('tab', { name: 'Guide', exact: true })).toHaveCount(0)
    await blur(win)
    await assertNothingPersonal(win)
    await win.screenshot({
      path: path.join(SHOTS, 's03-pr-overview.png'),
      animations: 'disabled',
      caret: 'hide'
    })
    await win.screenshot({
      path: path.join(SHOTS, 's03-pr-overview-m.png'),
      clip: { x: 0, y: 0, width: 704, height: 880 },
      animations: 'disabled',
      caret: 'hide'
    })
    await win.getByRole('tab', { name: 'Diff', exact: true }).click()
    await expect(win.getByRole('region', { name: 'src/search.ts', exact: true })).toBeVisible()
    await expect(win.locator('.change-row[title="src/search.ts"]')).toBeVisible()
    await blur(win)
    await assertNothingPersonal(win)
    await win.screenshot({ path: path.join(SHOTS, 's03-pr-diff.png'), animations: 'disabled', caret: 'hide' })
    await win.screenshot({
      path: path.join(SHOTS, 's03-pr-diff-m.png'),
      clip: { x: 0, y: 0, width: 704, height: 880 },
      animations: 'disabled',
      caret: 'hide'
    })
    await win.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(win.locator('.pr-review')).toHaveCount(0)
    expect(
      await win.evaluate(() => ({
        left: localStorage.getItem('loom.panel.leftHidden.v1'),
        right: localStorage.getItem('loom.panel.rightHidden.v1'),
        hidden: document.querySelector('.app-shell')?.getAttribute('data-left-hidden')
      }))
    ).toEqual(before)
  } catch (error) {
    const win = await app.firstWindow()
    await win.screenshot({
      path: path.resolve(__dirname, '../../.context/previews/pr-site-capture-error.png')
    })
    throw error
  } finally {
    await app.close()
  }
})
