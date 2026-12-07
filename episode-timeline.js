// All chapter, action and event boundaries use inclusive, zero-based episode frames.
function createEpisodeTimeline({chapters, actions, events}, episode, player) {
  const root = document.getElementById('timeline');
  root.innerHTML = `
    <div class="timeline-heading"><h2 id="subtasks">Subtask timeline</h2>
      <select id="event-select" aria-label="Jump to a subtask, event or step"><option value="">Jump to…</option></select></div>
    <div class="timeline-summary"><div><p id="chapter-label"></p><p id="state"></p></div><p id="next-action"></p></div>
    <div class="timeline-controls"><button type="button" id="timeline-play">Play</button>
      <input id="timeline-seek" type="range" min="0" value="0" step="1" aria-label="Scrub the subtask timeline">
      <output id="timeline-time" aria-label="Episode time"></output></div>
    <div class="track-grid">
      <span class="track-name">Time (s)</span><div class="track ruler" id="ruler"></div>
      <span class="track-name">Subtasks</span><div class="track chapters" id="chapters" role="group" aria-label="Subtasks"></div>
      <span class="track-name">Left arm</span><div class="track phase-track" id="left-phases" role="group" aria-label="Left arm phases"></div>
      <span class="track-name">Right arm</span><div class="track phase-track" id="right-phases" role="group" aria-label="Right arm phases"></div>
      <span class="track-name">Events</span><div class="track event-track" id="timeline-events" role="group" aria-label="Recorded events"></div>
      <div class="cursor-track" aria-hidden="true"><i id="timeline-cursor"></i></div>
    </div><ul class="phase-key" id="phase-key" aria-label="Timeline legend"></ul>`;
  const get = id => root.querySelector('#' + id);
  const {frames, fps} = episode;
  const controls = get('timeline-play'), slider = get('timeline-seek'), time = get('timeline-time');
  const menu = get('event-select'), cursor = get('timeline-cursor'), summary = get('state');
  const label = get('chapter-label'), nextAction = get('next-action');
  const seconds = frame => (frame / fps).toFixed(2);
  const percent = frame => (100 * frame / frames) + '%';
  const skip = frame => player.seek(frame);
  controls.onclick = player.toggle;
  slider.max = frames - 1;
  slider.oninput = () => skip(Number(slider.value));
  function setPlaying() {
    controls.textContent = player.video.paused ? 'Play' : 'Pause';
    controls.setAttribute('aria-label', controls.textContent + ' episode from timeline');
  }
  for (const event of ['play','pause','ended']) player.video.addEventListener(event, setPlaying);
  setPlaying();

  function addButton(track, frame, name) {
    const button = document.createElement('button');
    button.type = 'button';
    button.title = name + ' · ' + seconds(frame) + ' s';
    button.setAttribute('aria-label', button.title);
    button.dataset.frame = frame;
    button.style.left = percent(frame);
    button.onclick = () => skip(frame);
    track.append(button);
    return button;
  }
  function addGroup(title, entries) {
    const group = document.createElement('optgroup');
    group.label = title;
    for (const [frame, name] of entries) group.append(new Option(seconds(frame) + ' s · ' + name, title + '-' + frame));
    menu.append(group);
  }
  addGroup('Subtasks', chapters.map(([frame, short, name]) => [frame, name]));
  addGroup('Events', events.map(([frame, kind, name]) => [frame, name]));
  addGroup('Steps', episode.stages.map(s => [s.frame, s.title]));
  menu.onchange = () => {
    if (menu.value) skip(Number(menu.value.split('-')[1]));
    menu.selectedIndex = 0;
  };

  const duration = frames / fps;
  const tickStep = duration >= 30 ? 10 : duration >= 15 ? 3 : 2;
  const ticks = [];
  for (let t = 0; t < duration - tickStep * 0.65; t += tickStep) ticks.push(t);
  ticks.push(duration);
  for (const t of ticks) {
    const tick = document.createElement('time');
    tick.textContent = t === duration ? t.toFixed(1) : String(t);
    tick.style.left = percent(t * fps);
    get('ruler').append(tick);
  }
  const chapterButtons = chapters.map(([start, short, title], index) => {
    const button = addButton(get('chapters'), start, title);
    button.style.width = percent((chapters[index + 1]?.[0] ?? frames) - start);
    for (const [cls, text] of [['chapter-short', short], ['chapter-number', index + 1]]) {
      const span = document.createElement('span');
      span.className = cls;
      span.textContent = text;
      button.append(span);
    }
    return button;
  });
  const phaseNames = new Set();
  for (const [column, hand] of [[2, 'Left'], [3, 'Right']]) {
    const track = get(hand.toLowerCase() + '-phases');
    for (let i = 0; i < actions.length;) {
      const [start] = actions[i], phase = actions[i][column];
      let end = i + 1;
      while (end < actions.length && actions[end][column] === phase) end++;
      phaseNames.add(phase);
      if (phase !== 'Standby') {
        const button = addButton(track, start, hand + ' arm · ' + phase + ' · ' + actions[i][1]);
        button.style.width = percent((actions[end]?.[0] ?? frames) - start);
        button.style.setProperty('--phase-color', 'var(--' + phase.toLowerCase() + ')');
      }
      i = end;
    }
  }
  const symbols = {on:'◆', off:'◇', station:'●'};
  for (const [frame, kind, name] of events) {
    addButton(get('timeline-events'), frame, name).textContent = symbols[kind];
  }
  const legend = get('phase-key');
  for (const phase of ['Approach','Grasp','Support','Carry','Place','Retract','Standby'].filter(p => phaseNames.has(p))) {
    const item = document.createElement('li'), swatch = document.createElement('i');
    swatch.style.setProperty('--phase-color', 'var(--' + phase.toLowerCase() + ')');
    item.append(swatch, phase);
    legend.append(item);
  }
  for (const [kind, title] of [['on','Grip on'],['off','Grip off'],['station','Workcell event']]) {
    if (!events.some(e => e[1] === kind)) continue;
    const item = document.createElement('li');
    item.textContent = symbols[kind] + ' ' + title;
    legend.append(item);
  }

  let previousAction, previousChapter;
  function update(frame) {
    const c = chapters.findLastIndex(row => row[0] <= frame);
    const a = actions.findLastIndex(row => row[0] <= frame);
    if (previousChapter !== c) {
      label.textContent = 'Subtask ' + (c + 1) + ' of ' + chapters.length + ' · ' + chapters[c][2];
      chapterButtons.forEach((b, i) => b.setAttribute('aria-current', String(i === c)));
      previousChapter = c;
    }
    if (previousAction !== a) {
      summary.textContent = actions[a][1];
      previousAction = a;
    }
    const next = actions[a + 1];
    nextAction.textContent = next ? 'Next in ' + ((next[0] - frame) / fps).toFixed(1) + ' s · ' + next[1] : 'End of episode';
    cursor.style.left = percent(frame);
    slider.value = frame;
    time.value = seconds(frame) + ' / ' + duration.toFixed(2) + ' s';
  }
  update(0);
  return update;
}
