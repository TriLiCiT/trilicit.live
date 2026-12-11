// The family tree: draws the lines between partners (side by side) and from parents down to their children.
(() => {
  const wrap = document.querySelector('[data-tree]');
  if (!wrap) return;
  const svg = wrap.querySelector('.tree-lines');
  function draw() {
    const box = wrap.getBoundingClientRect();
    svg.setAttribute('width', wrap.scrollWidth); svg.setAttribute('height', wrap.scrollHeight);
    const at = new Map();
    wrap.querySelectorAll('.tree-card').forEach((c) => {
      const r = c.getBoundingClientRect();
      at.set(c.dataset.id, { x: r.left - box.left + wrap.scrollLeft + r.width / 2, top: r.top - box.top + wrap.scrollTop, bottom: r.bottom - box.top + wrap.scrollTop, left: r.left - box.left + wrap.scrollLeft, right: r.right - box.left + wrap.scrollLeft, mid: r.top - box.top + wrap.scrollTop + r.height / 2 });
    });
    const parts = [];
    const done = new Set();
    wrap.querySelectorAll('.tree-card').forEach((c) => {
      const me = at.get(c.dataset.id);
      for (const p of (c.dataset.partners || '').split(',').filter(Boolean)) {
        const key = [c.dataset.id, p].sort().join('-'); const o = at.get(p);
        if (done.has(key) || !o) continue; done.add(key);
        const [a, b] = me.x < o.x ? [me, o] : [o, me];
        if (Math.abs(a.mid - b.mid) < 5) parts.push(`<line x1="${a.right}" y1="${a.mid}" x2="${b.left}" y2="${b.mid}" class="partner"/>`);
      }
      const parents = (c.dataset.parents || '').split(',').filter(Boolean).map((p) => at.get(p)).filter(Boolean);
      if (!parents.length) return;
      const px = parents.reduce((s, p) => s + p.x, 0) / parents.length;
      const py = Math.max(...parents.map((p) => (parents.length > 1 ? p.mid : p.bottom)));
      const midY = (Math.max(...parents.map((p) => p.bottom)) + me.top) / 2;
      parts.push(`<path d="M${px},${py} V${midY} H${me.x} V${me.top}" class="child"/>`);
    });
    svg.innerHTML = parts.join('');
  }
  draw();
  window.addEventListener('resize', draw);
  wrap.querySelectorAll('img').forEach((i) => i.addEventListener('load', draw));
})();
