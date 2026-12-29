// Run against a disposable local dashboard with a mixed-scope run and a single-project run.
// The mixed run has only project proposals left. The single-project run has only stale proposals.
export async function checkMaintenanceReview(page, projectURL) {
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
  const button = name => page.getByRole('button', { name, exact: true })
  const checks = []
  const check = (condition, description) => {
    if (!condition) throw Error(description)
    checks.push(description)
  }
  const layout = async () => {
    const metrics = await page.evaluate(() => ({
      overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
      styles: document.querySelectorAll('[style]').length,
      images: document.querySelectorAll('img[src=x]').length,
      wrapped: [...document.querySelectorAll('button')].filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1).length,
    }))
    check(Object.values(metrics).every(value => value === 0), 'No overflow, inline styles, injected images or wrapped buttons ' + JSON.stringify(metrics))
  }
  await page.goto(projectURL)
  await button('项目整理').click()
  const selector = page.getByLabel('待裁决运行')
  await selector.waitFor()
  const runs = await page.evaluate(async () => (await (await fetch('/api/maintenance/runs')).json()).runs)
  const mixed = runs.find(run => run.scopes.length > 1 && run.pendingCount && !run.stalePendingCount)
  const stale = runs.find(run => run.scopes.length === 1 && run.pendingCount && run.pendingCount === run.stalePendingCount)
  await selector.selectOption(mixed.id)
  await page.getByText('切换全部范围后可整轮忽略', { exact: true }).waitFor()
  check(await page.locator('.maintenance-record').count() === mixed.pendingCount, 'Only project proposals remain in the mixed run')
  check(await page.getByRole('button', { name: /全部忽略/ }).count() === 0, 'Mixed run cannot be bulk ignored in project focus')
  await layout()
  await selector.selectOption(stale.id)
  const cleanup = button('全部忽略（清理本轮）')
  await cleanup.waitFor()
  check(await page.locator('.maintenance-record').count() === 0, 'No valid proposals in the stale run')
  check((await page.locator('.maintenance-summary').innerText()).includes('有 ' + stale.pendingCount + ' 条建议因目标变动或不可见已失效'),
    'Stale count is visible')
  await layout()
  await cleanup.click()
  const confirm = button('确认全部忽略')
  await confirm.waitFor()
  await layout()
  const response = page.waitForResponse(res => res.url().endsWith('/ignore-all'))
  await confirm.click()
  const result = await response
  const body = result.request().postDataJSON()
  check(body.expectedRunVersion === stale.version && body.expectedPendingCount === stale.pendingCount &&
    body.expectedPendingDigest === stale.pendingDigest && !('proposals' in body), 'Uses the complete server digest')
  check(result.ok() && (await result.json()).ignoredCount === stale.pendingCount, 'Cleanup closes the stale run')
  await page.getByText('切换全部范围后可整轮忽略', { exact: true }).waitFor()
  await button('切换全部范围').click()
  await button('全部忽略（' + mixed.pendingCount + ' 条）').waitFor()
  await layout()
  check(errors.length === 0, 'No browser errors')
  return { checks, errors, viewport: page.viewportSize() }
}
