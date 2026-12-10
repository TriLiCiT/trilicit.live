// Polls: a question with 2 to 10 choices, in a chat message or at the top of a forum thread.
// Votes are live (everyone's page refreshes), a poll can have a deadline, allow several choices, or be anonymous.
import { snippet } from './notify.js';

const MAX_Q = 200; const MAX_OPT = 80; const MIN_OPTIONS = 2; const MAX_OPTIONS = 10;
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

export function createPolls(ctx) {
  const { q, now, tx } = ctx;
  const hooks = { change: [], closed: [] }; // chat and the forum register here

  const isClosed = (p) => !!p.closed_at || !!(p.closes_at && p.closes_at <= now());

  // Cleans what the form sent. Returns { poll } or { error }.
  function parseInput(src) {
    const question = clean(src.question, MAX_Q);
    const raw = Array.isArray(src.options) ? src.options : String(src.options || '').split('\n');
    const seen = new Set(); const options = [];
    for (const r of raw) {
      const label = clean(r, MAX_OPT);
      if (!label || seen.has(label.toLowerCase())) continue;
      seen.add(label.toLowerCase()); options.push(label);
    }
    if (!question) return { error: 'A poll needs a question.' };
    if (options.length < MIN_OPTIONS) return { error: 'A poll needs at least two different choices.' };
    if (options.length > MAX_OPTIONS) return { error: `A poll can have at most ${MAX_OPTIONS} choices.` };
    const hours = Number(src.hours || 0);
    const closesAt = hours > 0 && hours <= 24 * 60 ? now() + Math.round(hours * 3600_000) : null;
    return { poll: { question, options, multiple: src.multiple === true || src.multiple === '1' || src.multiple === 1, anonymous: src.anonymous === true || src.anonymous === '1' || src.anonymous === 1, closesAt } };
  }

  function create({ question, options, multiple, anonymous, closesAt }, createdBy, threadId = null) {
    return tx(() => {
      const id = Number(q('INSERT INTO polls (question, multiple, anonymous, closes_at, created_by, created_at, thread_id) VALUES (?,?,?,?,?,?,?)')
        .run(question, multiple ? 1 : 0, anonymous ? 1 : 0, closesAt, createdBy, now(), threadId).lastInsertRowid);
      options.forEach((label, i) => q('INSERT INTO poll_options (poll_id, label, position) VALUES (?,?,?)').run(id, label, i));
      return id;
    });
  }

  // What a browser receives for a poll.
  function shapeMany(ids, me) {
    if (!ids.length) return new Map();
    const marks = ids.map(() => '?').join(',');
    const polls = q(`SELECT p.*, u.display_name AS creator FROM polls p LEFT JOIN users u ON u.id = p.created_by WHERE p.id IN (${marks})`).all(...ids);
    const opts = q(`SELECT * FROM poll_options WHERE poll_id IN (${marks}) ORDER BY position, id`).all(...ids);
    const votes = q(`SELECT v.poll_id, v.option_id, v.user_id, u.display_name FROM poll_votes v JOIN users u ON u.id = v.user_id WHERE v.poll_id IN (${marks}) ORDER BY v.created_at, v.user_id`).all(...ids);
    const out = new Map();
    for (const p of polls) {
      const mine = votes.filter((v) => v.poll_id === p.id && v.user_id === me).map((v) => v.option_id);
      const voters = new Set(votes.filter((v) => v.poll_id === p.id).map((v) => v.user_id));
      out.set(p.id, {
        id: p.id, question: p.question, multiple: !!p.multiple, anonymous: !!p.anonymous,
        closed: isClosed(p), closes_at: p.closes_at || 0, creator: p.creator || '', creator_id: p.created_by || 0, total: voters.size,
        mine,
        options: opts.filter((o) => o.poll_id === p.id).map((o) => {
          const vs = votes.filter((v) => v.option_id === o.id);
          return { id: o.id, label: o.label, votes: vs.length, mine: mine.includes(o.id), names: p.anonymous ? [] : vs.slice(0, 12).map((v) => v.display_name) };
        }),
      });
    }
    return out;
  }
  const shape = (id, me) => shapeMany([id], me).get(id) || null;

  function vote(pollId, userId, optionIds) {
    const p = q('SELECT * FROM polls WHERE id = ?').get(pollId);
    if (!p) return { status: 404, error: 'That poll is gone.' };
    if (isClosed(p)) return { status: 409, error: 'This poll is closed.' };
    const valid = new Set(q('SELECT id FROM poll_options WHERE poll_id = ?').all(pollId).map((o) => o.id));
    const picks = [...new Set((Array.isArray(optionIds) ? optionIds : []).map(Number))];
    if (picks.some((id) => !valid.has(id))) return { status: 400, error: 'That choice is not part of this poll.' };
    if (!p.multiple && picks.length > 1) return { status: 400, error: 'Pick one choice.' };
    tx(() => {
      q('DELETE FROM poll_votes WHERE poll_id = ? AND user_id = ?').run(pollId, userId);
      for (const id of picks) q('INSERT INTO poll_votes (poll_id, option_id, user_id, created_at) VALUES (?,?,?,?)').run(pollId, id, userId, now());
    });
    hooks.change.forEach((fn) => fn(pollId));
    return { poll: shape(pollId, userId) };
  }

  const resultText = (s) => {
    if (!s.total) return 'Nobody voted.';
    const top = Math.max(...s.options.map((o) => o.votes));
    const winners = s.options.filter((o) => o.votes === top);
    return winners.length === 1 ? `Winner: ${winners[0].label} (${top} of ${s.total} vote${s.total === 1 ? 'r' : 'rs'})` : `A tie: ${winners.map((o) => o.label).join(' and ')} (${top} each)`;
  };

  function close(pollId, at = null) {
    const p = q('SELECT * FROM polls WHERE id = ? AND closed_at IS NULL').get(pollId);
    if (!p) return false;
    q('UPDATE polls SET closed_at = ?, closed_notified = 1 WHERE id = ?').run(at || now(), pollId);
    hooks.change.forEach((fn) => fn(pollId));
    hooks.closed.forEach((fn) => fn(pollId));
    return true;
  }
  // Called every half minute: closes polls whose deadline passed.
  function closeDue() {
    for (const p of q('SELECT id, closes_at FROM polls WHERE closed_at IS NULL AND closes_at IS NOT NULL AND closes_at <= ?').all(now())) close(p.id, p.closes_at);
  }

  return { hooks, parseInput, create, shape, shapeMany, vote, close, closeDue, resultText, isClosed, snippet };
}

export function mountPolls(app, ctx, polls) {
  const { q, canDelete } = ctx;
  const flood = new Map();
  app.get('/api/polls/:id(\\d+)', (req, res) => {
    const s = polls.shape(Number(req.params.id), req.user.id);
    if (!s) return res.status(404).json({ error: 'gone' });
    res.json({ poll: s });
  });
  app.post('/api/polls/:id(\\d+)/vote', (req, res) => {
    const t = Date.now(); const list = (flood.get(req.user.id) || []).filter((x) => t - x < 10_000);
    if (list.length >= 20) return res.status(429).json({ error: 'You are voting very fast. Wait a few seconds.' });
    list.push(t); flood.set(req.user.id, list);
    const r = polls.vote(Number(req.params.id), req.user.id, req.body?.options);
    if (r.error) return res.status(r.status).json({ error: r.error });
    res.json({ poll: r.poll });
  });
  app.post('/api/polls/:id(\\d+)/close', (req, res) => {
    const p = q('SELECT * FROM polls WHERE id = ?').get(Number(req.params.id));
    if (!p) return res.status(404).json({ error: 'gone' });
    if (!canDelete(req, p.created_by)) return res.status(403).json({ error: 'Only the person who made the poll (or an admin) can close it.' });
    polls.close(p.id);
    res.json({ poll: polls.shape(p.id, req.user.id) });
  });
}
