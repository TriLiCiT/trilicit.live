// Database: one SQLite file in DATA_DIR (outside the deployed app folder, so redeploys keep it).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export function openDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'smiths.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;

    -- Every family member has their own account. Display names are set by the admin
    -- and are unique, so nobody can post as someone else.
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      display_name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      pass_hash TEXT NOT NULL,
      is_admin INTEGER NOT NULL DEFAULT 0,
      disabled INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      last_seen INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      csrf TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );

    -- One-time links: 'invite' creates a new account, 'reset' sets a new password.
    CREATE TABLE IF NOT EXISTS invites (
      token_hash TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      display_name TEXT,
      is_admin INTEGER NOT NULL DEFAULT 0,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      created_by INTEGER NOT NULL REFERENCES users(id),
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS threads (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      user_id INTEGER NOT NULL REFERENCES users(id),
      created_at INTEGER NOT NULL,
      last_activity INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS posts (
      id INTEGER PRIMARY KEY,
      thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id),
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS posts_thread ON posts(thread_id, id);

    CREATE TABLE IF NOT EXISTS files (
      id INTEGER PRIMARY KEY,
      stored_name TEXT NOT NULL UNIQUE,
      original_name TEXT NOT NULL,
      mime TEXT NOT NULL,
      kind TEXT NOT NULL,            -- photo | video | audio | file
      size INTEGER NOT NULL,
      caption TEXT NOT NULL DEFAULT '',
      user_id INTEGER NOT NULL REFERENCES users(id),
      post_id INTEGER REFERENCES posts(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS files_kind ON files(kind, id);

    CREATE TABLE IF NOT EXISTS chat (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS login_attempts (
      key TEXT NOT NULL,
      at INTEGER NOT NULL
    );
  `);
  migrate(db);
  return db;
}

// ---- Upgrades. Safe to run on every start: each step checks before it changes anything,
// so a database made by an older version is brought up to date without losing a thing. ----
const hasColumn = (db, table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some((r) => r.name === col);
function addColumn(db, table, col, def) {
  if (!hasColumn(db, table, col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}

function migrate(db) {
  // Profiles
  addColumn(db, 'users', 'avatar_file', 'TEXT');
  addColumn(db, 'users', 'avatar_ver', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'users', 'name_color', "TEXT NOT NULL DEFAULT ''");
  addColumn(db, 'users', 'bio', "TEXT NOT NULL DEFAULT ''");
  addColumn(db, 'users', 'status_emoji', "TEXT NOT NULL DEFAULT ''");
  addColumn(db, 'users', 'status_text', "TEXT NOT NULL DEFAULT ''");
  addColumn(db, 'users', 'mention_read', 'INTEGER NOT NULL DEFAULT 0');

  db.exec(`
    -- Folders ("categories") for the file area. kind is '' for normal folders and 'forum' / 'chat'
    -- for the two the site fills in by itself.
    CREATE TABLE IF NOT EXISTS folders (
      id INTEGER PRIMARY KEY,
      parent_id INTEGER REFERENCES folders(id) ON DELETE SET NULL,
      name TEXT NOT NULL COLLATE NOCASE,
      kind TEXT NOT NULL DEFAULT '',
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS folders_unique ON folders(COALESCE(parent_id, 0), name);

    -- Who did what and when (uploads, deletes, moves, private-file unlocks...). Kept even after a file is deleted.
    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY,
      at INTEGER NOT NULL,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      action TEXT NOT NULL,
      target_id INTEGER,
      detail TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS audit_at ON audit_log(at DESC);
    CREATE INDEX IF NOT EXISTS audit_user ON audit_log(user_id, at DESC);

    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);

    CREATE TABLE IF NOT EXISTS chat_mentions (
      chat_id INTEGER NOT NULL REFERENCES chat(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY (chat_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS chat_mentions_user ON chat_mentions(user_id, chat_id);

    CREATE TABLE IF NOT EXISTS chat_reactions (
      chat_id INTEGER NOT NULL REFERENCES chat(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      emoji TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (chat_id, user_id, emoji)
    );
  `);

  // Files: folder + password protection
  addColumn(db, 'files', 'folder_id', 'INTEGER REFERENCES folders(id) ON DELETE SET NULL');
  addColumn(db, 'files', 'is_private', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'files', 'enc_meta', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS files_folder ON files(folder_id, id)');

  // Chat: replies, GIFs, attachments, soft delete, and a change counter so every browser can catch up
  addColumn(db, 'chat', 'reply_to', 'INTEGER REFERENCES chat(id) ON DELETE SET NULL');
  addColumn(db, 'chat', 'gif_url', 'TEXT');
  addColumn(db, 'chat', 'file_id', 'INTEGER REFERENCES files(id) ON DELETE SET NULL');
  addColumn(db, 'chat', 'deleted', 'INTEGER NOT NULL DEFAULT 0');
  if (!hasColumn(db, 'chat', 'updated')) {
    db.exec('ALTER TABLE chat ADD COLUMN updated INTEGER NOT NULL DEFAULT 0');
    db.exec('UPDATE chat SET updated = id');
  }
  db.exec('CREATE INDEX IF NOT EXISTS chat_updated ON chat(updated)');
  db.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('chat_rev', (SELECT COALESCE(MAX(updated), 0) FROM chat))");

  // The two folders the site files things into by itself
  const sys = db.prepare("SELECT 1 FROM folders WHERE kind = ?");
  const addSys = db.prepare("INSERT INTO folders (parent_id, name, kind, created_by, created_at) VALUES (NULL, ?, ?, NULL, ?)");
  for (const [kind, name] of [['forum', 'Forum attachments'], ['chat', 'Chat uploads']]) {
    if (!sys.get(kind)) {
      let n = name; let i = 2;
      while (db.prepare('SELECT 1 FROM folders WHERE parent_id IS NULL AND name = ?').get(n)) n = `${name} (${i++})`;
      addSys.run(n, kind, Date.now());
    }
  }
  // Starter categories, only on a brand-new site (nothing ordinary exists yet)
  if (!db.prepare("SELECT 1 FROM folders WHERE kind = ''").get()) {
    const add = db.prepare("INSERT INTO folders (parent_id, name, kind, created_by, created_at) VALUES (NULL, ?, '', NULL, ?)");
    for (const n of ['Photos', 'Videos', 'Music', 'Documents', 'Family events']) add.run(n, Date.now());
  }
  // Files that came from forum posts before folders existed belong in the forum folder
  const forum = db.prepare("SELECT id FROM folders WHERE kind = 'forum'").get();
  if (forum) db.prepare('UPDATE files SET folder_id = ? WHERE folder_id IS NULL AND post_id IS NOT NULL').run(forum.id);

  migrateSocial(db);
}

// ---- Profiles, notifications, forum boards, polls, chat threads and groups ----
function migrateSocial(db) {
  // Profile looks: animated photos (a still copy is kept for "pause animations"), name font and effect
  addColumn(db, 'users', 'avatar_still', 'TEXT');
  addColumn(db, 'users', 'avatar_anim', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'users', 'name_font', "TEXT NOT NULL DEFAULT ''");
  addColumn(db, 'users', 'name_color2', "TEXT NOT NULL DEFAULT ''");
  addColumn(db, 'users', 'name_effect', "TEXT NOT NULL DEFAULT ''");
  addColumn(db, 'users', 'focus_at', 'INTEGER NOT NULL DEFAULT 0'); // last time a visible page of theirs asked for updates

  db.exec(`
    -- Small text settings the site keeps for itself (push keys, Discord feed choices). Never committed to Git.
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

    -- What each member wants to hear about, and when to stay quiet.
    CREATE TABLE IF NOT EXISTS notify_prefs (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      prefs TEXT NOT NULL DEFAULT '{}',
      quiet_start INTEGER,            -- minutes after midnight in the member's own time zone, or NULL for no quiet hours
      quiet_end INTEGER,
      tz TEXT NOT NULL DEFAULT '',
      show_text INTEGER NOT NULL DEFAULT 1,
      allow_pings INTEGER NOT NULL DEFAULT 1
    );

    -- The bell. One row per thing worth knowing about; busy things (chat, replies) are merged into one row.
    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      url TEXT NOT NULL DEFAULT '/',
      ref TEXT NOT NULL DEFAULT '',
      count INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      pushed_at INTEGER NOT NULL DEFAULT 0,
      read_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS notifications_user ON notifications(user_id, id DESC);
    CREATE INDEX IF NOT EXISTS notifications_ref ON notifications(user_id, type, ref, read_at);

    -- Phones and browsers that asked for push alerts. One member can have several devices.
    CREATE TABLE IF NOT EXISTS push_subs (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      ua TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      last_ok INTEGER NOT NULL DEFAULT 0,
      fails INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS push_subs_user ON push_subs(user_id);

    -- Forum boards (General, Plans, Recipes...) hold the threads.
    CREATE TABLE IF NOT EXISTS boards (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      description TEXT NOT NULL DEFAULT '',
      icon TEXT NOT NULL DEFAULT '',
      position INTEGER NOT NULL DEFAULT 0,
      is_default INTEGER NOT NULL DEFAULT 0,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL
    );

    -- Polls live in a chat message (chat.poll_id) or in a forum thread (polls.thread_id).
    CREATE TABLE IF NOT EXISTS polls (
      id INTEGER PRIMARY KEY,
      question TEXT NOT NULL,
      multiple INTEGER NOT NULL DEFAULT 0,
      anonymous INTEGER NOT NULL DEFAULT 0,
      closes_at INTEGER,
      closed_at INTEGER,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL,
      thread_id INTEGER REFERENCES threads(id) ON DELETE CASCADE,
      closed_notified INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS poll_options (
      id INTEGER PRIMARY KEY,
      poll_id INTEGER NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
      label TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS poll_options_poll ON poll_options(poll_id, position);
    CREATE TABLE IF NOT EXISTS poll_votes (
      poll_id INTEGER NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
      option_id INTEGER NOT NULL REFERENCES poll_options(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (option_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS poll_votes_poll ON poll_votes(poll_id, user_id);

    -- Ping groups the admin makes (@cousins, @kids...).
    CREATE TABLE IF NOT EXISTS groups (
      id INTEGER PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE COLLATE NOCASE,
      name TEXT NOT NULL,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS group_members (
      group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY (group_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS group_members_user ON group_members(user_id);

    -- Which chat thread replies each member has already seen.
    CREATE TABLE IF NOT EXISTS chat_thread_reads (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      root_id INTEGER NOT NULL REFERENCES chat(id) ON DELETE CASCADE,
      read_id INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, root_id)
    );
  `);

  // Chat threads and polls
  addColumn(db, 'chat', 'thread_root', 'INTEGER REFERENCES chat(id) ON DELETE CASCADE');
  addColumn(db, 'chat', 'poll_id', 'INTEGER REFERENCES polls(id) ON DELETE SET NULL');
  db.exec('CREATE INDEX IF NOT EXISTS chat_thread ON chat(thread_root, id)');

  // Forum: boards, pinned and locked threads
  const firstRun = !db.prepare("SELECT 1 FROM boards LIMIT 1").get();
  if (firstRun) {
    const freshSite = !db.prepare('SELECT 1 FROM threads LIMIT 1').get() && !db.prepare('SELECT 1 FROM users LIMIT 1').get();
    const add = db.prepare('INSERT INTO boards (name, description, icon, position, is_default, created_at) VALUES (?,?,?,?,?,?)');
    add.run('General', 'Anything and everything', '💬', 0, 1, Date.now());
    if (freshSite) {
      add.run('Plans & events', 'Get-togethers, trips and who is bringing what', '📅', 1, 0, Date.now());
      add.run('Recipes & food', 'What we are cooking and eating', '🍳', 2, 0, Date.now());
      add.run('Photos & memories', 'Stories behind the pictures', '📸', 3, 0, Date.now());
    }
  }
  addColumn(db, 'threads', 'board_id', 'INTEGER REFERENCES boards(id) ON DELETE SET NULL');
  addColumn(db, 'threads', 'pinned', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'threads', 'locked', 'INTEGER NOT NULL DEFAULT 0');
  const def = db.prepare('SELECT id FROM boards WHERE is_default = 1').get() || db.prepare('SELECT id FROM boards ORDER BY position, id LIMIT 1').get();
  db.prepare('UPDATE threads SET board_id = ? WHERE board_id IS NULL').run(def.id);
  db.exec('CREATE INDEX IF NOT EXISTS threads_board ON threads(board_id, pinned DESC, last_activity DESC)');
}
