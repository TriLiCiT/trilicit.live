// Runs first on every page (it sits in <head>). Applies this device's "pause animated pictures" choice
// (or the device's own "reduce motion" setting) before anything is drawn.
(() => {
  const root = document.documentElement;
  let pause = false;
  try { pause = localStorage.getItem('pauseAnim') === '1'; } catch { /* no storage: keep animations */ }
  const reduce = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const still = pause || reduce;
  if (still) root.classList.add('still');
  // Animated profile pictures have a still copy (data-still). Swap it in when animations are paused.
  const swap = (scope) => {
    if (!still) return;
    (scope || document).querySelectorAll('img[data-still]').forEach((img) => {
      if (img.dataset.stillDone) return;
      img.dataset.stillDone = '1';
      img.src = img.dataset.still;
    });
  };
  window.SmithsPrefs = {
    still, swap,
    setPause(on) { try { localStorage.setItem('pauseAnim', on ? '1' : '0'); } catch { /* ignore */ } },
    isPaused: () => pause,
  };
  document.addEventListener('DOMContentLoaded', () => swap());
})();
