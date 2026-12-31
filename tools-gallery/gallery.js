(() => {
  const feature = document.querySelector('#feature');
  const cards = Array.from(document.querySelectorAll('.tile'));
  const get = id => document.getElementById(id);
  let current = 0;
  const format = n => String(n).padStart(2, '0');

  const video = get('feature-video');
  const rotation = get('rotation');
  const launch = get('feature-action');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  let rotating = !motion.matches;
  let inView = true;
  let timer;
  let generation = 0;

  function schedule() {
    clearTimeout(timer);
    if (!rotating || !inView || document.hidden || launch.matches(':hover, :focus') || get('watch').matches(':hover, :focus')) return;
    const duration = Number.isFinite(video.duration) ? video.duration * 1000 + 500 : 9000;
    timer = setTimeout(() => show(current + 1, false), Math.max(8500, duration));
  }

  function movieUrl(tool) {
    if (tool === 'capturekit') return 'tools-gallery/capturekit.mp4?v=portfolio-b2ac18125a';
    const revision = tool === 'calckit' ? '?v=cafe-f911a09217' : '';
    return 'tools-gallery/' + tool + '.mp4' + revision;
  }

  function playback() {
    const enabled = rotating && inView && !document.hidden;
    rotation.textContent = rotating ? 'Ⅱ 一時停止' : '▶ 自動再生';
    rotation.setAttribute('aria-label', rotating ? '動画と自動切り替えを一時停止' : '動画と自動切り替えを再開');
    if (enabled) {
      if (!video.hasAttribute('src')) video.src = movieUrl(cards[current].dataset.tool);
      const active = generation;
      if (!video.error) video.play().catch(() => {
        if (generation === active && !video.played.length) video.hidden = true;
      });
    } else video.pause();
    schedule();
  }

  function show(index, announce = true) {
    generation++;
    video.hidden = true;
    video.pause();
    video.removeAttribute('src');
    video.load();
    current = (index + cards.length) % cards.length;
    const card = cards[current];
    const name = card.querySelector('h3').textContent;
    const genre = card.querySelector('.genre');
    const source = card.querySelector('img');
    const isRobot = card.dataset.tool === 'cadkit';
    feature.dataset.tool = card.dataset.tool;
    feature.style.setProperty('--paper', card.style.getPropertyValue('--paper'));
    get('feature-title').textContent = name;
    get('feature-genre').textContent = genre.firstChild.textContent;
    get('feature-platform').textContent = genre.querySelector('span').textContent;
    get('feature-summary').textContent = card.querySelector('.summary').textContent;
    get('feature-detail').textContent = card.dataset.detail;
    const action = get('feature-action');
    action.href = card.querySelector('a').href;
    action.querySelector('span').textContent = card.dataset.tool === 'capturekit' ? '制作画像を見る' : card.dataset.platform === 'mac' ? 'Macでの使い方' : name + 'を開く';
    const image = get('feature-image');
    image.src = isRobot ? 'tools-gallery/tin-robot.webp' : source.src;
    image.alt = isRobot ? 'CadKitでモデリングしたブリキのロボット' : source.alt;
    get('position').textContent = format(current + 1);
    video.setAttribute('aria-label', name + 'の操作例');
    get('watch').href = movieUrl(card.dataset.tool);
    get('watch').setAttribute('aria-label', name + 'の操作動画を大きく見る');
    playback();
    if (announce) get('announcement').textContent = name + '、' + cards.length + '件中' + (current + 1) + '件目';
  }

  get('previous').addEventListener('click', () => show(current - 1));
  get('next').addEventListener('click', () => show(current + 1));
  document.querySelector('.selector').hidden = false;
  rotation.hidden = false;
  get('watch').hidden = false;
  rotation.addEventListener('click', () => { rotating = !rotating; playback(); });
  video.addEventListener('playing', () => { if (!video.paused && video.readyState >= 2) video.hidden = false; });
  video.addEventListener('loadedmetadata', schedule);
  video.addEventListener('error', () => { video.hidden = true; schedule(); });
  motion.addEventListener('change', () => { rotating = !motion.matches; playback(); });
  document.addEventListener('visibilitychange', playback);
  for (const link of [launch,get('watch')]) {
    for (const event of ['mouseenter','mouseleave','focus','blur']) link.addEventListener(event, schedule);
  }
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(([entry]) => {
      inView = entry.isIntersecting;
      playback();
    }).observe(feature);
  }
  playback();

  const filters = Array.from(document.querySelectorAll('[data-filter]'));
  for (const control of filters) {
    control.addEventListener('click', () => {
      const platform = control.dataset.filter;
      for (const other of filters) other.setAttribute('aria-pressed', String(other === control));
      for (const card of cards) card.hidden = platform !== 'all' && card.dataset.platform !== platform;
      get('filter-result').textContent = cards.filter(card => !card.hidden).length + '件のツールを表示';
    });
  }
  document.querySelector('.filters').hidden = false;
})();
