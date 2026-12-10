// The poll widget used in chat messages and at the top of forum threads. It shows the live result,
// lets you vote (and change your vote), and lets the person who made it close it.
(() => {
  const CSRF = document.querySelector('meta[name=csrf]')?.content || '';
  const ME = Number(document.querySelector('meta[name=me]')?.content || 0);
  const IS_ADMIN = !!document.querySelector('meta[name=admin]');
  const HEAD = { 'Content-Type': 'application/json', 'X-CSRF': CSRF };
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

  function left(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 90) return 'less than a minute';
    const m = Math.round(s / 60); if (m < 90) return `${m} min`;
    const h = Math.round(m / 60); if (h < 48) return `${h} hr`;
    return `${Math.round(h / 24)} days`;
  }

  async function call(path, body) {
    const r = await fetch(path, { method: 'POST', headers: HEAD, body: JSON.stringify(body || {}) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'That did not work. Please try again.');
    return j.poll;
  }

  // Draws the poll into `root`. onUpdate(poll) is called when it changes because of something you did.
  function render(root, poll, onUpdate) {
    root.replaceChildren();
    root.className = `poll-box${poll.closed ? ' closed' : ''}`;
    root.dataset.pollId = String(poll.id);
    const closesIn = poll.closes_at && !poll.closed ? poll.closes_at - Date.now() : 0;
    root.append(el('div', 'poll-q', `📊 ${poll.question}`));
    const bits = [poll.multiple ? 'Choose as many as you like' : 'Choose one'];
    if (poll.anonymous) bits.push('anonymous');
    bits.push(poll.closed ? 'closed' : closesIn > 0 ? `closes in ${left(closesIn)}` : 'open until closed by hand');
    root.append(el('div', 'poll-meta muted small', bits.join(' · ')));

    const err = el('div', 'poll-error error small'); err.hidden = true;
    const list = el('div', 'poll-opts');
    const total = poll.total || 0;
    const top = Math.max(0, ...poll.options.map((o) => o.votes));
    let picks = new Set(poll.mine);
    for (const o of poll.options) {
      const pct = total ? Math.round((o.votes / total) * 100) : 0;
      const b = el('button', `poll-opt${o.mine ? ' mine' : ''}${poll.closed && top && o.votes === top ? ' win' : ''}`);
      b.type = 'button'; b.setAttribute('aria-pressed', o.mine ? 'true' : 'false'); b.disabled = poll.closed;
      if (o.names?.length) b.title = o.names.join(', ');
      const bar = el('span', 'bar'); bar.style.width = `${pct}%`;
      b.append(bar, el('span', 'mark', poll.multiple ? (o.mine ? '☑' : '☐') : (o.mine ? '◉' : '○')), el('span', 'lab', o.label), el('span', 'cnt', `${o.votes}${total ? ` · ${pct}%` : ''}`));
      b.addEventListener('click', async () => {
        const next = new Set(picks);
        if (poll.multiple) { if (next.has(o.id)) next.delete(o.id); else next.add(o.id); } else if (next.has(o.id)) next.clear(); else { next.clear(); next.add(o.id); }
        list.querySelectorAll('button').forEach((x) => { x.disabled = true; });
        try { const p = await call(`/api/polls/${poll.id}/vote`, { options: [...next] }); render(root, p, onUpdate); onUpdate?.(p); }
        catch (e) { err.textContent = e.message; err.hidden = false; list.querySelectorAll('button').forEach((x) => { x.disabled = poll.closed; }); }
      });
      list.append(b);
    }
    root.append(list);
    const foot = el('div', 'poll-foot muted small');
    foot.append(el('span', '', `${total} ${total === 1 ? 'person has' : 'people have'} voted${poll.creator ? ` · by ${poll.creator}` : ''}`));
    if (!poll.closed && (poll.creator_id === ME || IS_ADMIN)) {
      const c = el('button', 'link', 'Close poll'); c.type = 'button';
      c.addEventListener('click', async () => {
        if (!confirm('Close this poll now? Nobody will be able to vote after this.')) return;
        try { const p = await call(`/api/polls/${poll.id}/close`); render(root, p, onUpdate); onUpdate?.(p); }
        catch (e) { err.textContent = e.message; err.hidden = false; }
      });
      foot.append(c);
    }
    root.append(foot, err);
  }
  function build(poll, onUpdate) { const root = el('div'); render(root, poll, onUpdate); return root; }

  // Polls written into a page by the server (forum threads) keep themselves up to date.
  document.querySelectorAll('.poll[data-poll]').forEach((host) => {
    let poll; try { poll = JSON.parse(host.dataset.poll); } catch { return; }
    const box = el('div'); host.replaceChildren(box);
    render(box, poll);
    if (host.dataset.live) {
      setInterval(async () => {
        if (document.hidden) return;
        try { const r = await fetch(`/api/polls/${poll.id}?f=1`, { cache: 'no-store' }); if (r.ok) { poll = (await r.json()).poll; render(box, poll); } } catch { /* try again later */ }
      }, 6000);
    }
  });
  window.SmithsPoll = { render, build };
})();
