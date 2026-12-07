// Both windows decode the same atlas tile, using the distances encoded by the builder.
function createHeadDepthPanel(video, canvas, caption, rect, ranges) {
  const ctx = canvas.getContext('2d', {willReadFrequently:true});
  const [near, workNear, workFar, far] = ranges;
  const selector = document.createElement('select');
  selector.setAttribute('aria-label', 'Head depth display range');
  selector.add(new Option(`Work range · ${workNear}–${workFar} cm`, 'work'));
  selector.add(new Option(`Full range · ${near}–${far} cm`, 'full'));
  const controls = document.createElement('div');
  controls.className = 'sensor-controls';
  controls.append(selector, 'Nearer is brighter');
  caption.append(controls);

  const scale = new Uint8ClampedArray(256);
  const codes = [1, 36, 219, 254];
  const distances = [far, workFar, workNear, near];
  function setRange() {
    const [low, high] = selector.value === 'work' ? [workNear, workFar] : [near, far];
    for (let code = 1; code <= 255; code++) {
      const j = code <= 36 ? 0 : code <= 219 ? 1 : 2;
      const fraction = (Math.min(code, 254) - codes[j]) / (codes[j+1] - codes[j]);
      const cm = distances[j] + fraction * (distances[j+1] - distances[j]);
      scale[code] = 255 * (high - cm) / (high - low);
    }
  }
  function draw() {
    if (video.readyState < 2) return;
    ctx.drawImage(video, ...rect, 0, 0, canvas.width, canvas.height);
    const frame = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const pixels = frame.data;
    for (let i = 0; i < pixels.length; i += 4) {
      const gray = scale[pixels[i]];
      pixels[i] = pixels[i+1] = pixels[i+2] = gray;
    }
    ctx.putImageData(frame, 0, 0);
  }
  setRange();
  selector.addEventListener('change', () => { setRange(); draw(); });
  return draw;
}

function addSegmentationLegend(caption, classes) {
  const legend = document.createElement('div');
  legend.className = 'sensor-legend';
  for (const item of classes) {
    const entry = document.createElement('span');
    const swatch = document.createElement('i');
    swatch.style.backgroundColor = '#' + item.color;
    swatch.setAttribute('aria-hidden', 'true');
    entry.append(swatch, item.name);
    legend.append(entry);
  }
  caption.append(legend);
}
