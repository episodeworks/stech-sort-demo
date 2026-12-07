// Run with an external installation of Playwright. See AGENTS.md.
const fs = require('node:fs/promises');
const path = require('node:path');
const {chromium, webkit, devices} = require('playwright');

async function inspect(page, url, mobile, screenshot) {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const response = await page.goto(url, {waitUntil: 'domcontentloaded'});
  if (response.status() !== 200) throw Error('Page HTTP ' + response.status());
  const play = page.locator('#play');
  const clock = page.locator('#clock, #time');
  if (!(await play.isEnabled())) throw Error('Play unavailable');
  await clock.waitFor({state:'visible', timeout:10000}).catch(() => { throw Error('Clock unavailable: ' + errors.join(', ')); });
  if (mobile) await play.tap(); else await play.click();
  await page.waitForFunction(() => {
    const video = document.querySelector('video');
    return !video.paused && parseFloat(document.querySelector('#time,#clock').value) > 0.3;
  });
  const initial = parseFloat(await clock.textContent());
  await page.waitForFunction(t => parseFloat(document.querySelector('#time,#clock').value) > t + 0.4, initial);
  const panels = page.locator('#film:visible, #gallery canvas:visible, #native-gallery canvas:visible, #cameras canvas:visible, #paths:visible, #path:visible');
  const stats = await panels.evaluateAll(canvases => canvases.map(canvas => {
    const probe = document.createElement('canvas');
    probe.width = 96; probe.height = 72;
    const ctx = probe.getContext('2d');
    ctx.drawImage(canvas, 0, 0, 96, 72);
    const pixels = ctx.getImageData(0, 0, 96, 72).data;
    let lit = 0;
    const shades = new Set();
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i + 3] && Math.max(pixels[i], pixels[i+1], pixels[i+2]) > 37) lit++;
      shades.add((pixels[i] >> 4) * 256 + (pixels[i+1] >> 4) * 16 + (pixels[i+2] >> 4));
    }
    return {view: canvas.getAttribute('aria-label') || canvas.id, lit, colors: shades.size};
  }));
  if (!stats.length || stats.some(s => s.lit < 15 || s.colors < 3)) throw Error('Blank panel ' + JSON.stringify(stats));
  if (new URL(url).pathname.endsWith('/four-way-sort/')) {
    if (stats.length !== 7) throw Error('Expected six video panels and the arm trajectory');
    const chapters = page.locator('#chapters button');
    if (await chapters.count() !== 4) throw Error('Expected four subtasks');
    for (const part of ['nut','bracket','connector','bolt']) {
      const button = chapters.filter({hasText: 'Sort the ' + part});
      if (mobile) await button.tap(); else await button.click();
      await page.waitForFunction(name => {
        const current = document.querySelector('#chapters [aria-current="true"]');
        if (!current?.textContent.includes(name) || document.querySelector('video').seeking) return false;
        const canvas = document.querySelector('#view-seg canvas');
        const px = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
        let target = 0, grippers = 0;
        for (let i = 0; i < px.length; i += 4) {
          if (px[i] > 190 && px[i+1] > 110 && px[i+2] < 95) target++;
          if (px[i] < 125 && px[i+1] > 140 && px[i+2] > 145) grippers++;
        }
        return target > 6 && grippers > 80;
      }, part);
    }
    await page.waitForFunction(() => document.querySelector('video').currentTime > 2);
  }
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({path: screenshot, fullPage: true});
  const problem = await page.locator('[role="alert"]:visible').allTextContents();
  if (errors.length || problem.some(Boolean)) throw Error([...errors, ...problem].join('\n'));
  return {clock: await clock.textContent(), panels: stats.length};
}

async function main() {
  const [base, output, only] = process.argv.slice(2);
  if (!base || !output) throw Error('Usage: node check-playback.cjs BASE_URL SCREENSHOT_DIRECTORY [task-slug]');
  await fs.mkdir(output, {recursive:true});
  let failed = false;
  for (const [engine, type, preset] of [
    ['chromium', chromium, {viewport:{width:1280,height:900}}],
    ['iphone15-webkit', webkit, devices['iPhone 15']]
  ]) {
    if (!preset) throw Error('iPhone 15 device profile missing');
    const browser = await type.launch();
    try {
      const context = await browser.newContext(preset);
      const catalog = await context.newPage();
      const root = await catalog.goto(base);
      if (root.status() !== 200) throw Error('Catalog HTTP ' + root.status());
      const urls = await catalog.locator('a.card').evaluateAll(cards => cards.map(c => c.href));
      const selected = urls.filter(url => !only || new URL(url).pathname.endsWith('/' + only + '/'));
      if (!selected.length) throw Error('No matching catalog entries');
      for (const url of selected) {
        const slug = new URL(url).pathname.split('/').filter(Boolean).pop();
        const page = await context.newPage();
        try {
          console.log(engine, slug, await inspect(page, url, engine === 'iphone15-webkit', path.join(output, engine + '-' + slug + '.png')));
        } catch (error) {
          failed = true;
          console.error(engine, slug, error.message, await page.locator('[role="alert"]:visible').allTextContents().catch(()=>[]));
        } finally { await page.close(); }
      }
    } finally { await browser.close(); }
  }
  if (failed) process.exitCode = 1;
}
main().catch(error=>{console.error(error);process.exitCode=1});
