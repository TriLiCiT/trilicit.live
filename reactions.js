// Emoji reactions, shared by photos/videos/files and forum posts. Each table has (<col>, user_id, emoji, created_at).
import { esc } from './views.js';

export const REACTIONS = ['❤️', '👍', '😂', '😮', '😢', '🔥'];
const TABLES = { file: ['file_reactions', 'file_id'], post: ['post_reactions', 'post_id'], wall: ['wall_reactions', 'post_id'] };

// [{ emoji, n, mine, who }] for every reaction, in a fixed order.
export function reactionSummary(q, kind, id, uid) {
  const [table, col] = TABLES[kind];
  const rows = q(`SELECT r.emoji, COUNT(*) AS n, MAX(r.user_id = ?) AS mine, GROUP_CONCAT(u.display_name, ', ') AS who
                  FROM ${table} r JOIN users u ON u.id = r.user_id WHERE r.${col} = ? GROUP BY r.emoji`).all(uid, id);
  return REACTIONS.map((emoji) => {
    const r = rows.find((x) => x.emoji === emoji);
    return { emoji, n: r?.n || 0, mine: !!r?.mine, who: r?.who || '' };
  });
}

// Adds the reaction, or takes it away if this member already gave it. Returns the new summary.
export function toggleReaction(q, kind, id, uid, emoji, now) {
  const [table, col] = TABLES[kind];
  if (!REACTIONS.includes(emoji)) return reactionSummary(q, kind, id, uid);
  const had = q(`DELETE FROM ${table} WHERE ${col} = ? AND user_id = ? AND emoji = ?`).run(id, uid, emoji).changes;
  if (!had) q(`INSERT OR IGNORE INTO ${table} (${col}, user_id, emoji, created_at) VALUES (?,?,?,?)`).run(id, uid, emoji, now);
  return reactionSummary(q, kind, id, uid);
}

// A row of reaction buttons. Works as a plain form; reactions.js in the page swaps it for a quick update.
// Reactions nobody gave yet stay tucked behind "＋" so the row stays short.
export function reactionBar(action, list, csrfInput) {
  const given = list.filter((r) => r.n);
  const rest = list.filter((r) => !r.n);
  const btn = (r) => `<button class="react-btn${r.mine ? ' on' : ''}" name="emoji" value="${esc(r.emoji)}" title="${esc(r.who ? `${r.who}` : 'React')}" aria-pressed="${r.mine}">${esc(r.emoji)}${r.n ? ` <span>${r.n}</span>` : ''}</button>`;
  return `<form method="post" action="${esc(action)}" class="react-bar" data-react>${csrfInput}
    ${given.map(btn).join('')}
    ${rest.length ? `<span class="react-more"><button type="button" class="react-btn add" data-react-more aria-label="Add a reaction" title="Add a reaction">☺＋</button><span class="react-pick" hidden>${rest.map(btn).join('')}</span></span>` : ''}
  </form>`;
}
