// The moving starfield behind every page: you are always flying forward through space.
// Stars stream out from a vanishing point and streak as they pass; a few twinkle, a few are the site's green
// and gold, and now and then a shooting star crosses. Each page arrives out of a short warp and settles to a
// cruise; clicking through to another page jumps back to warp. The vanishing point leans toward the mouse,
// and scrolling adds a little speed.
// Light on purpose: it stops when the tab is hidden, uses fewer stars on small or slow devices, and draws one
// still frame for people who chose "pause animations" (or whose device asks for reduced motion).
(() => {
  if (window.__starfield) return;
  window.__starfield = true;
  const root = document.documentElement;
  const still = root.classList.contains('still');

  const canvas = document.createElement('canvas');
  canvas.className = 'starfield';
  canvas.setAttribute('aria-hidden', 'true');
  document.body.prepend(canvas);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const CRUISE = 0.11; // how far (of the whole depth) a star travels per second at cruising speed
  const WARP = 1.35;
  let W = 0; let H = 0; let DPR = 1; let fov = 300;
  let cx = 0; let cy = 0; let aimX = 0; let aimY = 0; // vanishing point, and where it is drifting to
  let speed = still ? 0 : 0.9; // arrive out of a warp
  let target = CRUISE;
  let stars = [];
  let shooting = null; let nextShot = 4000 + Math.random() * 8000;
  let last = 0; let running = false; let slowFrames = 0;

  const COLORS = [[255, 255, 255], [205, 225, 255], [255, 255, 255], [190, 255, 220], [255, 214, 140]];
  function newStar(z) {
    const r = Math.random();
    return {
      x: (Math.random() * 2 - 1) * 1.4,
      y: (Math.random() * 2 - 1) * 1.4,
      z: z ?? 0.05 + Math.random() * 0.95,
      c: r < 0.08 ? COLORS[3] : r < 0.13 ? COLORS[4] : COLORS[Math.floor(Math.random() * 3)],
      tw: Math.random() < 0.25 ? Math.random() * Math.PI * 2 : -1, // some stars twinkle
      size: 0.6 + Math.random() * 1.1,
    };
  }
  function countFor() {
    const area = W * H;
    let n = Math.round(area / 5200);
    if (W < 700) n = Math.round(n * 0.8);
    if ((navigator.hardwareConcurrency || 4) <= 2) n = Math.round(n * 0.6);
    return Math.max(70, Math.min(n, 340));
  }
  function resize() {
    W = window.innerWidth; H = window.innerHeight;
    DPR = Math.min(window.devicePixelRatio || 1, W < 700 ? 1.5 : 1.75);
    canvas.width = Math.round(W * DPR); canvas.height = Math.round(H * DPR);
    canvas.style.width = `${W}px`; canvas.style.height = `${H}px`;
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    fov = Math.max(W, H) * 0.42;
    aimX = W * 0.5; aimY = H * 0.42;
    if (!cx) { cx = aimX; cy = aimY; }
    const n = countFor();
    while (stars.length < n) stars.push(newStar());
    stars.length = n;
    if (still) drawStill();
  }

  function project(s, z) { return [cx + (s.x / z) * fov, cy + (s.y / z) * fov]; }

  function draw(dt) {
    ctx.clearRect(0, 0, W, H);
    // ease the speed toward its target and the vanishing point toward the mouse
    speed += (target - speed) * Math.min(1, dt * (target > speed ? 3.2 : 1.1));
    cx += (aimX - cx) * Math.min(1, dt * 1.5);
    cy += (aimY - cy) * Math.min(1, dt * 1.5);
    const move = speed * dt;
    const streak = Math.min(0.09, speed * 0.05 + 0.004); // longer trails when fast
    const t = performance.now() / 1000;
    ctx.lineCap = 'round';
    for (let i = 0; i < stars.length; i++) {
      const s = stars[i];
      s.z -= move;
      if (s.z <= 0.03) { stars[i] = newStar(1); continue; }
      const [x, y] = project(s, s.z);
      if (x < -60 || x > W + 60 || y < -60 || y > H + 60) { stars[i] = newStar(0.85 + Math.random() * 0.15); continue; }
      const near = 1 - s.z; // 0 far away, 1 right in front of you
      let a = Math.min(1, 0.15 + near * 1.25);
      if (s.tw >= 0) a *= 0.65 + 0.35 * Math.sin(t * 2.2 + s.tw);
      const w = s.size * (0.35 + near * 1.9);
      const [r, g, b] = s.c;
      const [px, py] = project(s, Math.min(1.2, s.z + streak));
      if (Math.hypot(x - px, y - py) > 1.2) {
        ctx.strokeStyle = `rgba(${r},${g},${b},${a})`;
        ctx.lineWidth = w;
        ctx.beginPath(); ctx.moveTo(px, py); ctx.lineTo(x, y); ctx.stroke();
      } else {
        ctx.fillStyle = `rgba(${r},${g},${b},${a})`;
        ctx.beginPath(); ctx.arc(x, y, w * 0.6, 0, Math.PI * 2); ctx.fill();
      }
      // a soft halo on the closest, brightest stars
      if (near > 0.82) {
        ctx.fillStyle = `rgba(${r},${g},${b},${(near - 0.82) * 0.5})`;
        ctx.beginPath(); ctx.arc(x, y, w * 2.4, 0, Math.PI * 2); ctx.fill();
      }
    }
    drawShootingStar(dt);
  }

  function drawShootingStar(dt) {
    nextShot -= dt * 1000;
    if (!shooting && nextShot <= 0) {
      const fromLeft = Math.random() < 0.5;
      shooting = { x: fromLeft ? Math.random() * W * 0.4 : W - Math.random() * W * 0.4, y: Math.random() * H * 0.35, vx: (fromLeft ? 1 : -1) * (500 + Math.random() * 300), vy: 160 + Math.random() * 140, life: 0, max: 0.9 + Math.random() * 0.5 };
      nextShot = 9000 + Math.random() * 14000;
    }
    if (!shooting) return;
    const s = shooting;
    s.life += dt; s.x += s.vx * dt; s.y += s.vy * dt;
    const fade = Math.sin(Math.min(1, s.life / s.max) * Math.PI);
    const tail = 0.16;
    const grad = ctx.createLinearGradient(s.x, s.y, s.x - s.vx * tail, s.y - s.vy * tail);
    grad.addColorStop(0, `rgba(255,255,255,${0.95 * fade})`);
    grad.addColorStop(0.3, `rgba(190,255,220,${0.5 * fade})`);
    grad.addColorStop(1, 'rgba(190,255,220,0)');
    ctx.strokeStyle = grad; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(s.x, s.y); ctx.lineTo(s.x - s.vx * tail, s.y - s.vy * tail); ctx.stroke();
    if (s.life >= s.max) shooting = null;
  }

  function drawStill() {
    ctx.clearRect(0, 0, W, H);
    for (const s of stars) {
      const [x, y] = project(s, s.z);
      if (x < 0 || x > W || y < 0 || y > H) continue;
      const near = 1 - s.z;
      const [r, g, b] = s.c;
      ctx.fillStyle = `rgba(${r},${g},${b},${Math.min(1, 0.2 + near)})`;
      ctx.beginPath(); ctx.arc(x, y, s.size * (0.3 + near * 1.1), 0, Math.PI * 2); ctx.fill();
    }
  }

  function frame(now) {
    if (!running) return;
    const dt = Math.min(0.05, (now - (last || now)) / 1000);
    last = now;
    draw(dt);
    // A device that can't keep up gets fewer stars.
    if (dt > 0.03) { if (++slowFrames > 45 && stars.length > 70) { stars.length = Math.round(stars.length * 0.75); slowFrames = 0; } } else slowFrames = Math.max(0, slowFrames - 1);
    requestAnimationFrame(frame);
  }
  function start() { if (running || still || document.hidden) return; running = true; last = 0; requestAnimationFrame(frame); }
  function stop() { running = false; }

  resize();
  window.addEventListener('resize', resize, { passive: true });
  if (still) return;
  document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); else start(); });
  start();

  // Lean toward the mouse, a little.
  window.addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'mouse') return;
    aimX = W * 0.5 + (e.clientX - W * 0.5) * 0.08;
    aimY = H * 0.42 + (e.clientY - H * 0.42) * 0.08;
  }, { passive: true });
  // Scrolling pushes you forward a bit.
  let lastY = window.scrollY;
  window.addEventListener('scroll', () => {
    const d = Math.abs(window.scrollY - lastY); lastY = window.scrollY;
    speed = Math.max(speed, Math.min(0.6, speed + d * 0.0009));
  }, { passive: true });
  // Leaving for another page: punch it.
  document.addEventListener('click', (e) => {
    const a = e.target.closest?.('a[href]');
    if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (a.target && a.target !== '_self') return;
    const href = a.getAttribute('href') || '';
    if (href.startsWith('#') || a.hasAttribute('download')) return;
    try { if (new URL(a.href).origin !== location.origin) return; } catch { return; }
    target = WARP; setTimeout(() => { target = CRUISE; }, 1500);
  });
  window.addEventListener('pageshow', (e) => { if (e.persisted) { target = CRUISE; start(); } });
  window.Starfield = { warp(ms = 1200) { target = WARP; setTimeout(() => { target = CRUISE; }, ms); } };
})();
