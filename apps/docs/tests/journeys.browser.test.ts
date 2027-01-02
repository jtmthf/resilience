import AxeBuilder from '@axe-core/playwright'
import { chromium, type Browser, type BrowserContextOptions, type Page } from 'playwright'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { serveBuild, type Site } from './serve.ts'

let site: Site
let browser: Browser

beforeAll(async () => {
  ;[site, browser] = await Promise.all([serveBuild(), chromium.launch()])
})
afterAll(() => Promise.all([browser?.close(), site?.stop()]))

const desktop = { width: 1280, height: 900 }
const phone = { width: 390, height: 844 }

async function open(path: string, options: BrowserContextOptions = {}): Promise<Page> {
  const context = await browser.newContext({ baseURL: site.origin, viewport: desktop, ...options })
  context.setDefaultTimeout(5_000)
  const page = await context.newPage()
  await page.goto(path, { waitUntil: 'load' })
  return page
}

it('takes a new reader from the homepage to the guide and back', async () => {
  const page = await open('/')
  await page.locator('.actions').getByRole('link', { name: 'Get started' }).click()
  await page.getByRole('heading', { level: 1, name: 'Get started' }).waitFor()
  await page.getByRole('link', { name: 'Resilience', exact: true }).first().click()
  await page
    .getByRole('heading', { level: 1, name: 'Handle slow, failing and overloaded services' })
    .waitFor()
})

it('puts the introduction beside the example on a desktop, and before it on a phone', async () => {
  const boxes = async (page: Page) => {
    const intro = await page.locator('.home > section').boundingBox()
    const code = await page.locator('.example pre').boundingBox()
    const trace = await page.locator('.example .recorded').boundingBox()
    if (!intro || !code || !trace) throw new Error('The homepage lacks a part')
    return { intro, code, trace }
  }
  const wide = await boxes(await open('/'))
  expect(wide.code.x).toBeGreaterThan(wide.intro.x + wide.intro.width)
  expect(wide.trace.y).toBeGreaterThanOrEqual(wide.code.y + wide.code.height)
  const narrow = await boxes(await open('/', { viewport: phone }))
  expect(narrow.code.y).toBeGreaterThan(narrow.intro.y + narrow.intro.height)
})

it('finds a section with the keyboard alone, and returns the focus', async () => {
  const page = await open('/reference/singleflight')
  const trigger = page.getByRole('button', { name: /search/i }).first()
  await trigger.focus()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog')
  await dialog.waitFor()
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  await expect.poll(() => trigger.evaluate((node) => node === document.activeElement)).toBe(true)

  await page.keyboard.press('ControlOrMeta+k')
  await page.keyboard.type('zzqqxx')
  await dialog.getByText('No results found').waitFor()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('plain numbers are refused')
  await dialog.getByText('Plain numbers are refused').first().waitFor()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await page.waitForURL('**/reference/timeout*')
})

it('lets a phone search and use the menu', async () => {
  const page = await open('/reference/timeout', { viewport: phone, hasTouch: true })
  await page
    .getByRole('button', { name: /search/i })
    .first()
    .tap()
  await page.getByRole('dialog').locator('input').fill('cache stampede')
  await page.getByRole('dialog').getByText('Refresh a cache once').first().tap()
  await page.waitForURL('**/guides/refresh-a-cache-once*')
  await page
    .getByRole('button', { name: /sidebar/i })
    .first()
    .tap()
  await page.getByRole('link', { name: 'Releases' }).tap()
  await page.waitForURL('**/resources/releases')
})

it('copies a page as Markdown', async () => {
  const page = await open('/reference/timeout', {
    permissions: ['clipboard-read', 'clipboard-write'],
  })
  await page.getByRole('button', { name: 'Copy Markdown' }).click()
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toMatch(/^# timeout\n/)
})

it('can be read and followed without JavaScript', async () => {
  const page = await open('/', { javaScriptEnabled: false })
  await page.getByText('The caller gets Ada.').waitFor()
  await page.getByRole('link', { name: 'Limit the wait' }).click()
  await page.getByRole('heading', { level: 1, name: 'timeout' }).waitFor()
  await page.getByRole('link', { name: 'Refresh a cache once' }).first().click()
  await page.getByRole('heading', { level: 1, name: 'Refresh a cache once' }).waitFor()
})

it('follows the theme of the system until the reader picks one', async () => {
  const page = await open('/', { colorScheme: 'dark' })
  const isDark = () => page.evaluate(() => document.documentElement.classList.contains('dark'))
  expect(await isDark()).toBe(true)
  await page.emulateMedia({ colorScheme: 'light' })
  await expect.poll(isDark).toBe(false)
})

it('shows a readable type when the reader points at a name', async () => {
  const page = await open('/reference/timeout', { colorScheme: 'light', reducedMotion: 'reduce' })
  await page.locator('.twoslash-hover').first().hover()
  await page.locator('.fd-twoslash-popover').getByText('TimeoutLimit').first().waitFor()
  const { violations, passes } = await new AxeBuilder({ page })
    .include('.fd-twoslash-popover')
    .withRules(['color-contrast'])
    .analyze()
  expect(violations).toEqual([])
  expect(passes).toHaveLength(1)
})

const paths = [
  '/',
  '/get-started',
  '/guides/refresh-a-cache-once',
  '/reference/policy',
  '/reference/timeout',
  '/resources/releases',
  '/missing',
]
it.concurrent.each(paths)(
  'has no detectable WCAG 2.2 AA problem and fits a phone: %s',
  async (path) => {
    const check = async (colorScheme: 'light' | 'dark', viewport: typeof phone) => {
      const page = await open(path, { colorScheme, viewport, reducedMotion: 'reduce' })
      const { violations } = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
        .analyze()
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      )
      return {
        overflow,
        problems: violations.map(
          ({ id, nodes }) =>
            `${id} in ${nodes.length} places, such as ${nodes[0]?.target.join(' ')}: ${nodes[0]?.failureSummary}`,
        ),
      }
    }
    const results = await Promise.all([check('light', desktop), check('dark', phone)])
    for (const { problems, overflow } of results) {
      expect(problems).toEqual([])
      expect(overflow).toBeLessThanOrEqual(0)
    }
  },
)
