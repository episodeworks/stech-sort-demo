// Run with an external installation of Playwright. See AGENTS.md.
const fs = require('node:fs/promises');
const path = require('node:path');
const {chromium, webkit, devices} = require('playwright');

// Source capture probes are [frame, x, y, optical-axis distance in cm] on the 480x360 preview.
const workcellProbes = {
  'moving-carton-order-check': [166, 250, 144, 82.29],
  'seat-back-frame-transfer': [295, 448, 68, 30.79],
  'seat-recliner-motor-wiring': [211, 214, 182, 64.97],
  'two-hole-bracket-inspection': [280, 226, 120, 45.60]
};

async function checkWorkcellSensors(page, probe) {
  const [frame, x, y, cm] = probe;
  await page.evaluate(n => {
    const video = document.querySelector('video');
    video.pause();
    const markPresented = () => video.dataset.probeFrame = String(n);
    if (video.requestVideoFrameCallback) {
      const presented = (_, metadata) => {
        if (Math.abs(metadata.mediaTime * 30 - n) < 0.6) markPresented();
        else video.requestVideoFrameCallback(presented);
      };
      video.requestVideoFrameCallback(presented);
    } else {
      video.addEventListener('seeked', () => requestAnimationFrame(markPresented), {once:true});
    }
    const seek = document.getElementById('seek');
    seek.value = n;
    seek.dispatchEvent(new Event('input'));
  }, frame);
  await page.waitForFunction(n => {
    const video = document.querySelector('video');
    return video.dataset.probeFrame === String(n) && !video.seeking && video.readyState >= 2;
  }, frame);
  const config = await page.locator('#sensor-profile').evaluate(el => JSON.parse(el.textContent));
  const legend = await page.locator('.sensor-legend span').allTextContents();
  if (legend.join('|') !== config.classes.map(c => c.name).join('|')) throw Error('Incomplete segmentation legend');
  const [near, workNear, workFar, far] = config.rangeCm;
  for (const [mode, low, high] of [['full', near, far], ['work', workNear, workFar]]) {
    await page.getByLabel('Head depth display range').selectOption(mode);
    const value = await page.locator('canvas[aria-label="Head depth"]').evaluate((canvas, [x,y]) =>
      Array.from(canvas.getContext('2d').getImageData(x, y, 1, 1).data).slice(0, 3), [x,y]);
    const expected = Math.max(0, Math.min(255, 255 * (high - cm) / (high - low)));
    if (value.some(v => Math.abs(v - expected) > 15)) throw Error('Depth probe ' + mode + ': ' + value);
  }
}

// Boundaries independently checked against the 30 Hz recordings and fixture readouts.
const timelineChecks = {
  'moving-carton-order-check': {
    chapters: [0,142,192,329], events: [156,178,289], sample: 178,
    readouts: {}, held: [false,true], leftPhases: 0
  },
  'seat-back-frame-transfer': {
    chapters: [0,76,277,379], events: [68,83,354,391], sample: 354,
    readouts: {saddles:'2 / 2', forks:'0 / 2', pads:'4 / 4'}, held: [true,true]
  },
  'seat-recliner-motor-wiring': {
    chapters: [0,175,298,371], events: [103,241,256,365,371], sample: 365,
    readouts: {depth:'14.0 mm',clip:'Seated'}, held: [true,false]
  },
  'two-hole-bracket-inspection': {
    chapters: [0,285,437,709,984,1136], events: [137,226,299,359,433,505,608,836,925,998,1058,1132,1204,1307], sample: 1058,
    readouts: {fit:'REVIEW',clamp:'Closed'}, held: [false,false]
  }
};

async function inspectTimeline(page, spec, screenshot) {
  const frameAt = async frame => {
    await page.waitForFunction(i => {
      const get = id => document.getElementById(id);
      const video = document.querySelector('video'), seek = get('seek');
      return !video.seeking && video.readyState >= 2 && video.paused &&
        Math.abs(video.currentTime * 30 - i) < 1 && +seek.value === i &&
        +get('timeline-seek').value === i && get('robot-pose').querySelector('canvas').dataset.frame === String(i) &&
        Math.abs(parseFloat(get('timeline-cursor').style.left) - i * 100 / (+seek.max + 1)) < .001;
    }, frame, {timeout:15000});
  };
  const play = page.locator('#timeline-play');
  if (!(await page.locator('video').evaluate(v => v.paused))) await play.click();
  await page.waitForFunction(() => document.querySelector('video').paused);
  const chapters = page.locator('#chapters button'), events = page.locator('#timeline-events button');
  if (await chapters.count() !== spec.chapters.length || await events.count() !== spec.events.length)
    throw Error('Timeline annotations missing');
  for (const [i,frame] of spec.chapters.entries()) {
    await chapters.nth(i).click();
    await frameAt(frame);
    if (await chapters.nth(i).getAttribute('aria-current') !== 'true') throw Error('Inactive chapter at ' + frame);
  }
  for (const [i,frame] of spec.events.entries()) {
    await page.locator('#event-select').selectOption('Events-' + frame);
    await frameAt(frame);
    if (+(await events.nth(i).getAttribute('data-frame')) !== frame) throw Error('Event drift at ' + frame);
  }
  for (const side of ['left','right']) {
    const phases = page.locator('#' + side + '-phases button');
    if (side === 'left' && spec.leftPhases === 0) {
      if (await phases.count()) throw Error('Unexpected left arm action');
      continue;
    }
    const phase = phases.first(), frame = +(await phase.getAttribute('data-frame'));
    await phase.click();
    await frameAt(frame);
  }
  const jump = new URL(page.url());
  jump.searchParams.set('frame', String(spec.sample));
  jump.hash = 'timeline';
  await page.goto(jump.href, {waitUntil:'domcontentloaded'});
  await frameAt(spec.sample);
  await page.locator('#timeline-seek').press('ArrowRight');
  await frameAt(spec.sample + 1);
  await events.nth(spec.events.indexOf(spec.sample)).click();
  await frameAt(spec.sample);
  for (const [id, expected] of Object.entries(spec.readouts)) {
    if (await page.locator('[data-readout="' + id + '"]').textContent() !== expected) throw Error('Wrong ' + id + ' at ' + spec.sample);
  }
  const detail = await page.evaluate(() => {
    const captions = [...document.querySelectorAll('#cameras figcaption')].map(n => n.textContent);
    const hands = ['Left wrist','Right wrist'].map(name => captions.some(t => t.startsWith(name + ' ·')));
    // Compare the actual painted camera pixels to the same cropped source frame.
    const video = document.querySelector('video'), probe = document.createElement('canvas');
    probe.width = 480; probe.height = 360;
    const ctx = probe.getContext('2d', {willReadFrequently:true});
    // Metric depth has its own source-distance probes in checkWorkcellSensors.
    const differences = data.views.filter(view => view.key !== 'depth').map(view => {
      ctx.drawImage(video,...view.rect,0,0,480,360);
      const ref = ctx.getImageData(0,0,480,360).data;
      const camera = [...document.querySelectorAll('#cameras canvas')].find(c => c.getAttribute('aria-label') === view.title);
      const shown = camera.getContext('2d').getImageData(0,0,480,360).data;
      let error = 0, count = 0;
      for (let p = 0; p < ref.length; p += 116) {
        for (let c = 0; c < 3; c++) error += Math.abs(ref[p + c] - shown[p + c]);
        count += 3;
      }
      return error / count;
    });
    return {hands, maxError:Math.max(...differences), overflow:document.documentElement.scrollWidth > innerWidth,
            action:document.querySelector('#state').textContent, next:document.querySelector('#next-action').textContent};
  });
  if (String(detail.hands) !== String(spec.held) || detail.maxError > 2 || detail.overflow || !detail.next.startsWith('Next in '))
    throw Error('Timeline state at ' + spec.sample + ' ' + JSON.stringify(detail));
  await page.locator('#timeline').screenshot({path:screenshot.replace(/\.png$/, '-timeline.png')});
  await play.click();
  await page.waitForFunction(i => !document.querySelector('video').paused && +document.querySelector('#seek').value > i + 3, spec.sample);
}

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
  const slug = new URL(url).pathname.split('/').filter(Boolean).pop();
  if (workcellProbes[slug]) await checkWorkcellSensors(page, workcellProbes[slug]);
  if (slug === 'four-way-sort') {
    if (stats.length !== 7) throw Error('Expected six video panels and the arm trajectory');
    const chapters = page.locator('#chapters button');
    if (await chapters.count() !== 4) throw Error('Expected four subtasks');
    for (const part of ['nut','bracket','connector','bolt']) {
      const button = page.getByRole('button', {name: new RegExp('^Sort the ' + part + ' at ')});
      if (mobile) await button.tap(); else await button.click();
      await page.waitForFunction(name => {
        const current = document.querySelector('#chapters [aria-current="true"]');
        if (!current?.textContent.toLowerCase().includes(name) || document.querySelector('video').seeking) return false;
        return true;
      }, part);
    }
    await play.click();
    await chapters.first().click();
    await page.waitForFunction(() => {
      const video = document.querySelector('video');
      return video.paused && !video.seeking && video.readyState >= 2 && +document.querySelector('#seek').value === 0;
    });
    const masks = await page.evaluate(() => {
      const read = id => document.querySelector(id + ' canvas').getContext('2d').getImageData(0,0,640,480).data;
      const overlay = read('#view-seg'), head = read('#view-head');
      const counts = [[284,266,[255,166,43]], [338,285,[204,112,255]], [287,220,[76,223,122]], [349,240,[255,92,120]]].map(([x,y,color]) => {
        let count=0;
        for(let row=y-21;row<=y+21;row++) for(let col=x-26;col<=x+26;col++){
          const i=(row*640+col)*4;
          if(color.every((c,j)=>Math.abs(c-overlay[i+j]) < 45)) count++;
        }
        return count;
      });
      const k=(100*640+30)*4;
      return {counts, dim:overlay[k]/head[k]};
    });
    if(masks.counts.some(n=>n<10) || masks.dim<0.34 || masks.dim>0.54) throw Error('Opening overlay: '+JSON.stringify(masks));
    const range = page.locator('#depth-range');
    for(const [mode,near,far] of [['full',30,165],['tray',77,85]]){
      await range.selectOption(mode);
      const levels=await page.locator('#view-depth canvas').evaluate(canvas=>{
        const c=canvas.getContext('2d');
        return [[284,266],[320,220]].map(([x,y])=>Array.from(c.getImageData(x,y,1,1).data).slice(0,3));
      });
      // Raw frame zero: bolt surface 78.924 cm, adjacent tray 83.021 cm.
      [78.924,83.021].forEach((cm,i)=>{
        const expected=255*(far-cm)/(far-near);
        if(levels[i].some(g=>Math.abs(g-expected)>14)) throw Error('Depth window '+mode+': '+JSON.stringify(levels));
      });
    }
    const events = page.locator('#grip-events button');
    const expectedFrames = [165,294,588,719,1012,1136,1438,1554];
    if (await events.count() !== expectedFrames.length) throw Error('Expected eight recorded grip events');
    async function expectFrame(frame) {
      await page.waitForFunction(target => {
        const v = document.querySelector('video');
        const slider = document.querySelector('#seek');
        const cursor = document.querySelector('#timeline-cursor');
        const progress = parseFloat(cursor.style.left);
        return v.paused && !v.seeking && +slider.value === target &&
          Math.abs(v.currentTime * 30 - target) < 1 &&
          Math.abs(progress - 100 * target / (+slider.max + 1)) < .001;
      }, frame);
    }
    for (const [i, frame] of expectedFrames.entries()) {
      if (mobile) await page.locator('#event-select').selectOption(String(frame));
      else await events.nth(i).click();
      await expectFrame(frame);
    }
    for (const [side,part,frame] of [['Left','bolt',183],['Right','nut',603]]) {
      await page.getByRole('button', {name:new RegExp('^' + side + ' arm · Carry the ' + part + ' to its bin')}).click();
      await expectFrame(frame);
    }
    await page.locator('#event-select').selectOption('588');
    await expectFrame(588);
    if (!(await page.locator('#state').innerText()).includes('Right arm · Grip the nut') ||
        !(await page.locator('#next-action').innerText()).includes('Next in 0.5 s · Carry the nut')) throw Error('Timeline action mismatch');
    await page.locator('#timeline').screenshot({path:screenshot.replace(/\.png$/, '-timeline.png')});
    if (mobile) await play.tap(); else await play.click();
    await page.waitForFunction(() => !document.querySelector('video').paused && +document.querySelector('#seek').value >= 603);
  }
  const spec = timelineChecks[new URL(url).pathname.split('/').filter(Boolean).pop()];
  if (spec) {
    if (stats.length !== 11) throw Error('Expected the film, eight camera views, pose and trajectory');
    await inspectTimeline(page, spec, screenshot);
  }
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({path: screenshot, fullPage: true});
  const problem = await page.locator('[role="alert"]:visible').allTextContents();
  if (errors.length || problem.some(Boolean)) throw Error([...errors, ...problem].join('\n'));
  return {clock: await clock.textContent(), panels: stats.length};
}

async function main() {
  const [base, output, ...only] = process.argv.slice(2);
  if (!base || !output) throw Error('Usage: node check-playback.cjs BASE_URL SCREENSHOT_DIRECTORY [task-slug ...]');
  await fs.mkdir(output, {recursive:true});
  let failed = false;
  for (const [engine, type, preset] of [
    ['chromium', chromium, {viewport:{width:1280,height:900}}],
    ['iphone15-webkit', webkit, devices['iPhone 15']]
  ]) {
    if (process.env.PLAYBACK_ENGINE && process.env.PLAYBACK_ENGINE !== engine) continue;
    if (!preset) throw Error('iPhone 15 device profile missing');
    const browser = await type.launch();
    try {
      const context = await browser.newContext(preset);
      const catalog = await context.newPage();
      const root = await catalog.goto(base);
      if (root.status() !== 200) throw Error('Catalog HTTP ' + root.status());
      const urls = await catalog.locator('a.card').evaluateAll(cards => cards.map(c => c.href));
      const selected = urls.filter(url => !only.length || only.some(slug => new URL(url).pathname.endsWith('/' + slug + '/')));
      if (!selected.length || (only.length && selected.length !== only.length)) throw Error('No matching catalog entries');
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
