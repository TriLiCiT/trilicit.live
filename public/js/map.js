// The family map: one pin per place (places are rounded to about 1 km, so several photos often share a pin).
(async () => {
  const el = document.getElementById('family-map');
  if (!el || !window.L) return;
  const map = L.map(el, { worldCopyJump: true }).setView([39.5, -96], 4);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 18, attribution: '&copy; OpenStreetMap contributors', referrerPolicy: 'strict-origin-when-cross-origin',
  }).addTo(map);
  let points = [];
  try { points = await (await fetch(el.dataset.points)).json(); } catch { return; }
  if (!points.length) return;
  const esc = (s) => String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const places = new Map();
  for (const p of points) { const k = `${p.lat},${p.lng}`; places.set(k, [...(places.get(k) || []), p]); }
  const bounds = [];
  for (const list of places.values()) {
    const { lat, lng } = list[0];
    const first = list.find((p) => p.thumb) || list[0];
    const icon = L.divIcon({
      className: 'map-pin',
      html: `<span class="map-pin-img">${first.thumb ? `<img src="${esc(first.thumb)}" alt="">` : '🎬'}</span>${list.length > 1 ? `<b>${list.length}</b>` : ''}`,
      iconSize: [52, 52], iconAnchor: [26, 26],
    });
    const pop = `<div class="map-pop">${list.slice(0, 12).map((p) => `<a href="/media/${p.id}" title="${esc(p.cap)}">${p.thumb ? `<img src="${esc(p.thumb)}" alt="${esc(p.cap)}">` : '<span>🎬</span>'}</a>`).join('')}</div>${list.length > 12 ? `<p>+${list.length - 12} more here</p>` : ''}`;
    L.marker([lat, lng], { icon }).addTo(map).bindPopup(pop, { maxWidth: 320 });
    bounds.push([lat, lng]);
  }
  map.fitBounds(bounds, { padding: [40, 40], maxZoom: 12 });
})();
