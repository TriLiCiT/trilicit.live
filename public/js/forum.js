// Forum thread page: "↩ Quote" puts the post (or the part of it you highlighted) into the reply box.
(() => {
  const reply = document.querySelector('#reply textarea[name=body]');
  document.querySelectorAll('[data-quote]').forEach((btn) => btn.addEventListener('click', () => {
    if (!reply) return;
    const post = document.querySelector(btn.dataset.quote);
    const body = post?.querySelector('.body');
    // Use the highlighted words if they are inside this post, otherwise the whole post (without the quotes it already had).
    const sel = window.getSelection();
    let text = sel && !sel.isCollapsed && body?.contains(sel.anchorNode) ? sel.toString() : (body?.dataset.raw || '').split('\n').filter((l) => !/^>/.test(l)).join('\n');
    text = text.trim();
    if (text.length > 600) text = `${text.slice(0, 600)}…`;
    const quoted = `> **${btn.dataset.quoteWho} wrote:**\n${text.split('\n').map((l) => `> ${l}`).join('\n')}\n\n`;
    reply.value = reply.value.trim() ? `${reply.value.replace(/\s*$/, '')}\n\n${quoted}` : quoted;
    reply.focus();
    reply.setSelectionRange(reply.value.length, reply.value.length);
    reply.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }));
  // Opening an edit box puts the cursor at the end of the text.
  document.querySelectorAll('form.edit-post').forEach((f) => {
    new MutationObserver(() => { if (!f.hidden) { const t = f.querySelector('textarea'); t.focus(); t.setSelectionRange(t.value.length, t.value.length); } }).observe(f, { attributes: true, attributeFilter: ['hidden'] });
  });
})();
