// A profile page: the profile song (with an "Autoplay" choice each visitor makes for themselves).
(() => {
  const box = document.querySelector('[data-profile-song]');
  if (!box) return;
  const audio = box.querySelector('audio'); const btn = box.querySelector('.song-play'); const bar = box.querySelector('.song-bar i');
  const auto = box.querySelector('[data-song-auto]');
  let autoOn = true;
  try { autoOn = localStorage.getItem('songAutoplay') !== '0'; } catch { /* private mode */ }
  auto.checked = autoOn;
  auto.addEventListener('change', () => { try { localStorage.setItem('songAutoplay', auto.checked ? '1' : '0'); } catch { /* private mode */ } if (!auto.checked) audio.pause(); });
  const show = () => { btn.textContent = audio.paused ? '▶' : '❚❚'; box.classList.toggle('playing', !audio.paused); };
  btn.addEventListener('click', () => { if (audio.paused) audio.play().catch(() => {}); else audio.pause(); });
  audio.addEventListener('play', show); audio.addEventListener('pause', show);
  audio.addEventListener('timeupdate', () => { if (audio.duration) bar.style.width = `${(audio.currentTime / audio.duration) * 100}%`; });
  // Browsers only allow sound after a tap, so if autoplay is refused the button pulses until someone taps.
  if (autoOn) {
    audio.preload = 'auto';
    audio.play().catch(() => {
      box.classList.add('waiting');
      // The first tap anywhere starts it (a tap on the song's own button already does that by itself).
      const once = (e) => {
        document.removeEventListener('pointerdown', once);
        box.classList.remove('waiting');
        if (e.target.closest('[data-profile-song]')) return;
        if (auto.checked && audio.paused) audio.play().catch(() => {});
      };
      document.addEventListener('pointerdown', once);
    });
  }
})();
