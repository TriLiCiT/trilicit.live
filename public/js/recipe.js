// A recipe: change the number of servings and every amount at the start of an ingredient line changes with it
// ("1 1/2 cups flour", "½ tsp salt", "2-3 eggs", "0.5 lb butter"). Lines without an amount stay as they are.
(() => {
  const box = document.querySelector('[data-recipe]');
  if (!box) return;
  const base = Number(box.dataset.servings) || 4;
  let serves = base;
  const FR = { '½': 0.5, '⅓': 1 / 3, '⅔': 2 / 3, '¼': 0.25, '¾': 0.75, '⅛': 0.125, '⅜': 0.375, '⅝': 0.625, '⅞': 0.875, '⅕': 0.2, '⅙': 1 / 6 };
  const NUM = '(?:\\d+\\s+\\d+/\\d+|\\d+/\\d+|\\d+\\s*[½⅓⅔¼¾⅛⅜⅝⅞⅕⅙]|[½⅓⅔¼¾⅛⅜⅝⅞⅕⅙]|\\d+(?:\\.\\d+)?)';
  const LEAD = new RegExp(`^(${NUM})(?:\\s*(?:-|–|to)\\s*(${NUM}))?`);
  const parse = (s) => {
    s = s.trim();
    let m = /^(\d+)\s+(\d+)\/(\d+)$/.exec(s); if (m) return Number(m[1]) + Number(m[2]) / Number(m[3]);
    m = /^(\d+)\/(\d+)$/.exec(s); if (m) return Number(m[1]) / Number(m[2]);
    m = /^(\d+)\s*([½⅓⅔¼¾⅛⅜⅝⅞⅕⅙])$/.exec(s); if (m) return Number(m[1]) + FR[m[2]];
    if (FR[s] != null) return FR[s];
    return Number(s);
  };
  // Friendly amounts: whole numbers and common fractions for small numbers.
  const nice = (v) => {
    if (v >= 20) return String(Math.round(v));
    const whole = Math.floor(v + 1e-9); const rest = v - whole;
    const fr = [[0, ''], [1 / 8, '⅛'], [1 / 4, '¼'], [1 / 3, '⅓'], [3 / 8, '⅜'], [1 / 2, '½'], [5 / 8, '⅝'], [2 / 3, '⅔'], [3 / 4, '¾'], [7 / 8, '⅞'], [1, '']];
    let best = fr[0]; for (const f of fr) if (Math.abs(rest - f[0]) < Math.abs(rest - best[0])) best = f;
    const w = best[0] === 1 ? whole + 1 : whole;
    return w && best[1] ? `${w} ${best[1]}` : w ? String(w) : best[1] || String(Math.round(v * 100) / 100);
  };
  const render = () => {
    const k = serves / base;
    box.querySelector('[data-serves]').textContent = String(serves);
    box.querySelectorAll('.ingredients li').forEach((li) => {
      const line = li.dataset.line;
      const m = LEAD.exec(line);
      if (!m || k === 1) { li.textContent = line; li.classList.remove('scaled'); return; }
      const a = nice(parse(m[1]) * k); const b = m[2] ? `–${nice(parse(m[2]) * k)}` : '';
      li.textContent = `${a}${b}${line.slice(m[0].length)}`;
      li.classList.add('scaled');
    });
  };
  box.querySelectorAll('[data-serve]').forEach((b) => b.addEventListener('click', () => { serves = Math.max(1, Math.min(100, serves + Number(b.dataset.serve))); render(); }));
  box.querySelector('[data-print]')?.addEventListener('click', () => window.print());
})();
