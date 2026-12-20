(() => {
  const root = document.documentElement;
  const preference = matchMedia('(prefers-reduced-motion: reduce)');
  const canopy = document.querySelector('[data-canopy-sequence]');
  const scene = canopy?.querySelector('.canopy');
  const story = document.querySelector('[data-settlement-story]');
  const chapters = story ? Array.from(story.querySelectorAll('[data-story-step]')) : [];
  const stageLinks = story ? Array.from(story.querySelectorAll('.protocol-nav a')) : [];
  const stageIndex = story?.querySelector('[data-story-index]');
  const stageLabel = story?.querySelector('[data-story-label]');
  if (!canopy && !story) return;
  const clamp = value => Math.min(1, Math.max(0, value));
  let frame = 0;
  let lastStage = -1;
  let lastTravel = -1;

  function update() {
    frame = 0;
    if (preference.matches) return;
    const viewport = root.clientHeight;
    const fullScroll = Math.max(1, root.scrollHeight - viewport);
    const bounds = canopy?.getBoundingClientRect();
    const travel = bounds ? clamp(-bounds.top / Math.max(1, bounds.height - scene.offsetHeight)) : 0;
    const chapterTops = chapters.map(chapter => chapter.getBoundingClientRect().top);
    const hero = document.querySelector('.arena-feature');
    const heroBounds = hero?.getBoundingClientRect();

    root.style.setProperty('--document-progress', String(clamp(window.scrollY / fullScroll)));
    if (scene && travel !== lastTravel) {
      lastTravel = travel;
      scene.style.setProperty('--canopy-travel', String(travel));
      scene.dispatchEvent(new CustomEvent('relay:travel', { detail: travel }));
    }
    if (heroBounds) {
      const drift = clamp((72 - heroBounds.top) / Math.max(heroBounds.height, 1));
      hero.style.setProperty('--arena-drift', String(drift));
    }
    if (chapterTops.length) {
      const focusLine = viewport * .58;
      const active = Math.max(0, chapterTops.findLastIndex(top => top <= focusLine));
      const next = chapterTops[active + 1];
      const within = next == null ? 0 : clamp((focusLine - chapterTops[active]) / (next - chapterTops[active]));
      story.style.setProperty('--settlement-progress', String((active + within) / (chapters.length - 1)));
      if (active !== lastStage) {
        lastStage = active;
        stageIndex.textContent = String(active + 1).padStart(2, '0');
        stageLabel.textContent = chapters[active].querySelector('h3').textContent;
        for (const [index, link] of stageLinks.entries()) {
          if (index === active) link.setAttribute('aria-current', 'step');
          else link.removeAttribute('aria-current');
        }
      }
    }
  }

  function schedule() {
    if (!frame && !preference.matches) frame = requestAnimationFrame(update);
  }

  function respectPreference() {
    root.toggleAttribute('data-scroll-effects', !preference.matches);
    if (preference.matches) {
      scene?.dispatchEvent(new CustomEvent('relay:travel', { detail: 0 }));
      lastTravel = -1;
      lastStage = -1;
      if (stageLabel) stageLabel.textContent = 'Settlement stages';
      for (const link of stageLinks) link.removeAttribute('aria-current');
    }
    schedule();
  }

  preference.addEventListener('change', respectPreference);
  window.addEventListener('scroll', schedule, { passive: true });
  window.addEventListener('resize', schedule, { passive: true });
  window.addEventListener('pageshow', schedule);
  new ResizeObserver(schedule).observe(document.body);
  respectPreference();
})();
