// Draw the same episode frame as the other cameras, including after a seek.
function createRobotPosePanel(grid, frames) {
  const width = 480, height = 360, perSheet = 16;
  const count = Math.ceil(frames / perSheet);
  const card = document.createElement("figure");
  const title = document.createElement("figcaption");
  const canvas = document.createElement("canvas");
  card.id = "robot-pose";
  card.style.cssText = "border:1px solid #c8ccc4;border-radius:6px;overflow:hidden;background:#fffdf6";
  title.textContent = "Robot pose";
  title.style.cssText = "padding:8px 10px;font-weight:650;background:#fffdf6;color:#152622;text-align:left";
  canvas.width = width;
  canvas.height = height;
  canvas.style.background = "black";
  canvas.setAttribute("aria-label", "Recorded robot pose");
  card.append(title, canvas);
  grid.append(card);

  const ctx = canvas.getContext("2d");
  const cache = new Map();
  let current = 0, drawn = -1;
  function load(sheet) {
    if (sheet >= count || cache.has(sheet)) return;
    const image = new Image();
    cache.set(sheet, image);
    image.onload = () => {
      if (Math.floor(current / perSheet) === sheet) draw(current);
    };
    image.onerror = () => { if (cache.get(sheet) === image) cache.delete(sheet); };
    image.src = "./robot-pose/" + String(sheet).padStart(3, "0") + ".webp";
  }
  function draw(frame) {
    current = frame;
    const sheet = Math.floor(frame / perSheet), tile = frame % perSheet;
    load(sheet);
    const image = cache.get(sheet);
    if (image?.naturalWidth && frame !== drawn) {
      ctx.drawImage(image, (tile % 4) * width, Math.floor(tile / 4) * height,
                    width, height, 0, 0, width, height);
      canvas.dataset.frame = String(frame);
      drawn = frame;
    }
    if (tile >= 4) load(sheet + 1);
    for (const key of cache.keys()) {
      if (Math.abs(key - sheet) > 1) cache.delete(key);
    }
  }
  draw(0);
  return draw;
}
