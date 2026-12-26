// With Playwright and its Chromium + WebKit browsers installed, run
// node tests/subt-browser.cjs from the repository root. No live credentials required.
const { chromium, webkit } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { pathToFileURL } = require('node:url');
const url = pathToFileURL('subt-pace/index.html').href;

async function check(browser, width) {
  const mobile = width < 650;
  const context = await browser.newContext({
    viewport: { width, height: 840 },
    isMobile: mobile,
    hasTouch: mobile,
    acceptDownloads: true
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.setDefaultTimeout(12000);
  const click = (id) => page.click('#' + id);
  const visible = (id) => page.locator('#' + id).isVisible();
  const count = (selector) => page.locator(selector).count();
  async function layout() {
    assert.deepEqual(
      await page.evaluate(() => [
        document.documentElement.scrollWidth <= innerWidth,
        !document.querySelector('#chart')?.innerHTML.match(/NaN|Infinity/),
        [...document.querySelectorAll('.tabs button, .dates input, #metric, #sync')].every(
          (e) => !e.offsetWidth || e.offsetHeight >= 38
        )
      ]),
      [true, true, true]
    );
  }
  try {
    await page.goto(url);
    await layout();
    await click('demo');
    assert.equal(await count('#rows tr'), 54);
    await layout();
    await page.locator('[data-months="3"]').click();
    assert.ok((await count('#rows tr')) < 20);
    await page.locator('[data-months="0"]').click();
    await click('spread');
    assert.equal(await count('.paceRange'), 0);
    await click('overlay');
    assert.equal(await count('#chart polygon'), 6);
    await click('overlay');
    await click('kind0');
    assert.equal(await count('#rows tr'), 36);
    await click('kind0');
    await click('spread');
    await page.selectOption('#metric', 'efficiency');
    assert.equal(await count('.efficiencyRange'), 54);
    await layout();
    const hit = page.locator('#chart circle[aria-label]').first();
    await hit.scrollIntoViewIfNeeded();
    const rect = await hit.boundingBox();
    if (mobile) await page.touchscreen.tap(rect.x + 12, rect.y + 12);
    else await page.mouse.click(rect.x + 12, rect.y + 12);
    assert.ok(await visible('tooltip'));
    assert.match(await page.textContent('#detail'), /HR Efficiency/);
    await click('easyTab');
    assert.equal(await page.inputValue('#window'), '15');
    assert.equal(await count('#rows tr'), 54);
    await click('raceTab');
    assert.equal(await count('#rows tr'), 6);
    await layout();
    await click('predictTab');
    assert.equal(await count('#prediction table'), 3);
    await layout();
    await click('subtTab');
    await page.selectOption('#metric', 'pace');
    await click('source');
    // Mock the REST responses at the browser boundary, including retry and error paths.
    const list = Array.from({ length: 8 }, (_, i) => ({
      id: 'i' + i,
      name: 'subT ' + ((i % 3) + 1) + 'k',
      type: i === 7 ? 'VirtualRun' : 'Run',
      start_date_local: i < 4 ? '2024-02-2' + (6 + i) + 'T23:59:59' : '2024-03-0' + (i - 3) + 'T08:30:00'
    }));
    const intervals = [4, 4.1, 4.2].map((average_speed) => ({
      type: 'WORK',
      average_speed,
      average_heartrate: 148
    }));
    let attempts = 0,
      fail = false,
      partial = false;
    await page.route('https://intervals.icu/**', async (route) => {
      const req = route.request(),
        path = new URL(req.url()).pathname;
      const reply = (json, status = 200) =>
        route.fulfill({ status, json, headers: { 'Access-Control-Allow-Origin': '*' } });
      if (req.method() === 'OPTIONS')
        return route.fulfill({
          status: 204,
          headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization' }
        });
      if (fail) return reply({}, 401);
      if (path.endsWith('/activities')) return reply(list);
      if (path.includes('/activity/')) {
        if (++attempts === 1) return reply({}, 503);
        if (partial && path.endsWith('/i1')) return reply({}, 404);
        return reply({ icu_intervals: intervals });
      }
      return reply({});
    });
    await page.fill('#key', 'private-test-token');
    await page.fill('#start', '2024-02-26');
    await page.fill('#end', '2024-03-04');
    await page.dispatchEvent('#end', 'change');
    async function sync() {
      await click('sync');
      try {
        await page.waitForSelector('#sync:enabled', { state: 'attached' });
      } catch (e) {
        console.error(await page.textContent('#status'), errors, attempts);
        throw e;
      }
    }
    await sync();
    assert.equal(attempts, 9, await page.textContent('#status'));
    assert.equal(await count('#coverageRows tr'), 2);
    assert.equal(await count('#rows tr'), 8);
    await click('tableTitle');
    await page.locator('#rows button').first().click();
    assert.ok(await visible('detail'));
    assert.equal(await count('#detail input[type=checkbox]'), 3);
    await layout();
    const download = async (id) => {
      const [file] = await Promise.all([page.waitForEvent('download'), click(id)]);
      return file.path();
    };
    const csv = await fs.readFile(await download('csv'), 'utf8');
    assert.equal(csv.split('\n').length, 9);
    assert.ok(!csv.includes('private-test-token'));
    const offline = await download('export');
    assert.ok(!(await fs.readFile(offline, 'utf8')).includes('private-test-token'));
    await click('source');
    fail = true;
    await sync();
    assert.match(await page.textContent('#status'), /401.*Previous data kept/);
    assert.equal(await count('#rows tr'), 8);
    fail = false;
    partial = true;
    await sync();
    assert.match(await page.textContent('#status'), /Incomplete/);
    assert.equal(await count('#rows tr'), 7);
    partial = false;
    await sync();
    assert.equal(await count('#rows tr'), 8);
    await page.fill('#start', '2024-04-01');
    await page.dispatchEvent('#start', 'change');
    assert.ok(!(await visible('chart')));
    const snapshot = await page.context().newPage();
    snapshot.on('pageerror', (e) => errors.push(e.message));
    await snapshot.route('https://**', (route) => route.abort());
    await snapshot.setContent(await fs.readFile(offline, 'utf8'));
    assert.equal(await snapshot.locator('#rows tr').count(), 8);
    assert.equal(await snapshot.locator('#key').count(), 0);
    await snapshot.click('#predictTab');
    assert.equal(await snapshot.locator('#prediction table').count(), 3);
    await snapshot.close();
    assert.deepEqual(errors, []);
    console.log('Pass', browser.browserType().name(), width);
  } finally {
    await page.context().close();
  }
}
(async () => {
  for (const engine of [chromium, webkit]) {
    const browser = await engine.launch();
    try {
      for (const width of [320, 390, 768, 1280]) await check(browser, width);
    } finally {
      await browser.close();
    }
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
