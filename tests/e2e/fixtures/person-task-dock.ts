import { expect, type Locator, type Page } from '@playwright/test'

export async function dragTaskToEdge(source: Locator) {
  const page = source.page()
  const layout = (await page.locator('.person-chat-layout').boundingBox())!
  // An expanding activity list or drawer can still clip the row after it becomes visible.
  await expect(source).toBeVisible()
  await source.evaluate(async element => {
    const animations: Animation[] = []
    for (let node: Element | null = element; node; node = node.parentElement) {
      animations.push(...node.getAnimations())
    }
    await Promise.allSettled(animations.filter(a => a.effect?.getTiming().iterations !== Infinity).map(a => a.finished))
  })
  await source.hover()
  await expect.poll(() => source.evaluate(element => element.matches(':hover'))).toBe(true)
  await page.mouse.down()
  await page.mouse.move(layout.x + layout.width - 12, layout.y + layout.height / 2, { steps: 12 })
  await expect(page.locator('.person-task-drop.task-drag-over')).toBeVisible()
}

export async function hoverShortcut(page: Page, bot: string, title: string, logo = /codex-openai\.png$/) {
  const icon = page.locator('.person-task-dock').getByRole('button', { name: bot + ' · ' + title, exact: true })
  await expect(icon).toBeVisible()
  await expect(icon).toHaveText('')
  const image = icon.locator('img')
  await expect(image).toHaveAttribute('src', logo)
  await expect(image).toBeVisible()
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0)
  await icon.hover()
  const tip = page.locator('.task-shortcut-info').filter({ visible: true })
  await expect(tip.locator('span').first()).toHaveText(bot)
  await expect(tip.locator('strong')).toHaveText(title)
  await expect(page.locator('.person-task-chat')).toBeHidden()
  return icon
}
