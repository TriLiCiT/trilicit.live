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
  migrateExtras(db);
}

// ---- Folder looks, favorites, photo comments and likes, forum reactions, unread markers and follows ----
function migrateExtras(db) {
  // Folders: an emoji, one line about it, and a cover picture
  addColumn(db, 'folders', 'icon', "TEXT NOT NULL DEFAULT ''");
  addColumn(db, 'folders', 'description', "TEXT NOT NULL DEFAULT ''");
  addColumn(db, 'folders', 'cover_id', 'INTEGER REFERENCES files(id) ON DELETE SET NULL');

  // Forum: edited posts, views, and boards where only admins start threads
  addColumn(db, 'posts', 'edited_at', 'INTEGER');
  addColumn(db, 'threads', 'views', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'boards', 'admin_only', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'users', 'forum_seen_at', 'INTEGER NOT NULL DEFAULT 0'); // "mark everything read"

  db.exec(`
    -- Each member's own starred files.
    CREATE TABLE IF NOT EXISTS file_favs (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, file_id)
    );
    CREATE INDEX IF NOT EXISTS file_favs_file ON file_favs(file_id);

    -- Emoji reactions on a photo, video or file.
    CREATE TABLE IF NOT EXISTS file_reactions (
      file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      emoji TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (file_id, user_id, emoji)
    );

    -- Comments under a photo, video or file.
    CREATE TABLE IF NOT EXISTS file_comments (
      id INTEGER PRIMARY KEY,
      file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      edited_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS file_comments_file ON file_comments(file_id, id);

    -- Emoji reactions on forum posts.
    CREATE TABLE IF NOT EXISTS post_reactions (
      post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      emoji TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (post_id, user_id, emoji)
    );

    -- How far each member has read in each forum thread.
    CREATE TABLE IF NOT EXISTS thread_reads (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      last_post_id INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, thread_id)
    );

    -- Threads a member follows (alerts for every reply) or muted (no reply alerts).
    CREATE TABLE IF NOT EXISTS thread_follows (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      mode TEXT NOT NULL,                  -- follow | mute
      PRIMARY KEY (user_id, thread_id)
    );
    CREATE INDEX IF NOT EXISTS thread_follows_thread ON thread_follows(thread_id);
  `);
  // Threads from before "new" markers existed count as read, so nobody opens the forum to a wall of NEW.
  db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('forum_unread_since', ?)").run(Date.now());
  migratePhotos(db);
  migrateFamily(db);
  migrateWatch(db);
}

// ---- Watch parties: one shared play/pause/position per party, with its own chat (watch.js) ----
function migrateWatch(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS watch_parties (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL,                         -- 'file' (a family video) or 'youtube'
      file_id INTEGER REFERENCES files(id) ON DELETE SET NULL,
      yt_id TEXT,
      host_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      playing INTEGER NOT NULL DEFAULT 0,
      pos REAL NOT NULL DEFAULT 0,                -- seconds into the video at pos_at
      pos_at INTEGER NOT NULL,                    -- server time (ms) when pos was set
      version INTEGER NOT NULL DEFAULT 0,         -- goes up on every play, pause, jump or video change
      last_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      last_action TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      last_active INTEGER NOT NULL,
      ended_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS watch_live ON watch_parties(ended_at);
    CREATE TABLE IF NOT EXISTS watch_viewers (
      party_id INTEGER NOT NULL REFERENCES watch_parties(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      seen_at INTEGER NOT NULL,
      PRIMARY KEY (party_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS watch_chat (
      id INTEGER PRIMARY KEY,
      party_id INTEGER NOT NULL REFERENCES watch_parties(id) ON DELETE CASCADE,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      kind TEXT NOT NULL DEFAULT 'msg',           -- 'msg', 'react' (floats over the video) or 'system'
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS watch_chat_party ON watch_chat(party_id, id);
  `);
}

// ---- Profile pages (wall, song, Top 8, theme, stories), chat voice notes, calendar, potlucks, recipes, family tree ----
function migrateFamily(db) {
  addColumn(db, 'users', 'profile_song', 'INTEGER REFERENCES files(id) ON DELETE SET NULL'); // an audio file on the site
  addColumn(db, 'users', 'profile_theme', "TEXT NOT NULL DEFAULT ''");   // JSON: accent, bg, header and background photos
  addColumn(db, 'users', 'top8', "TEXT NOT NULL DEFAULT ''");            // JSON list of member ids, in order
  addColumn(db, 'users', 'status_at', 'INTEGER NOT NULL DEFAULT 0');     // when the status last changed
  addColumn(db, 'users', 'birthday', "TEXT NOT NULL DEFAULT ''");        // MM-DD, or YYYY-MM-DD when they share the year
  addColumn(db, 'chat', 'voice_secs', 'REAL');                           // set for a voice message: how long it is
  db.exec(`
    -- Posts on someone's profile wall. A comment is a post with a parent.
    CREATE TABLE IF NOT EXISTS wall_posts (
      id INTEGER PRIMARY KEY,
      profile_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      parent_id INTEGER REFERENCES wall_posts(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      file_id INTEGER REFERENCES files(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL,
      edited_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS wall_profile ON wall_posts(profile_id, id);
    CREATE INDEX IF NOT EXISTS wall_parent ON wall_posts(parent_id);
    CREATE TABLE IF NOT EXISTS wall_reactions (
      post_id INTEGER NOT NULL REFERENCES wall_posts(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      emoji TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (post_id, user_id, emoji)
    );

    -- 24-hour stories: a photo or video that disappears the next day.
    CREATE TABLE IF NOT EXISTS stories (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      file_id INTEGER REFERENCES files(id) ON DELETE CASCADE,
      caption TEXT NOT NULL DEFAULT '',
      keep INTEGER NOT NULL DEFAULT 0,          -- keep the photo in Photo/Vid & Files after the story ends
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS stories_live ON stories(expires_at);
    CREATE TABLE IF NOT EXISTS story_views (
      story_id INTEGER NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      at INTEGER NOT NULL,
      PRIMARY KEY (story_id, user_id)
    );

    -- Calendar: events (with RSVPs and potluck sign-ups) and dates that come back every year (anniversaries...).
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      location TEXT NOT NULL DEFAULT '',
      start_date TEXT NOT NULL,                 -- YYYY-MM-DD
      start_time TEXT NOT NULL DEFAULT '',      -- HH:MM, empty for all day
      end_date TEXT NOT NULL DEFAULT '',
      end_time TEXT NOT NULL DEFAULT '',
      icon TEXT NOT NULL DEFAULT '',
      potluck INTEGER NOT NULL DEFAULT 0,
      album_id INTEGER REFERENCES albums(id) ON DELETE SET NULL,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS events_date ON events(start_date);
    CREATE TABLE IF NOT EXISTS event_rsvps (
      event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status TEXT NOT NULL,                     -- going | maybe | no
      guests INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT '',
      at INTEGER NOT NULL,
      PRIMARY KEY (event_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS event_items (
      id INTEGER PRIMARY KEY,
      event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      label TEXT NOT NULL,
      claimed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      note TEXT NOT NULL DEFAULT '',
      added_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS family_dates (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL,                      -- e.g. "Mom & Dad's anniversary"
      month INTEGER NOT NULL,
      day INTEGER NOT NULL,
      year INTEGER,                             -- the first year, when known (for "35th")
      kind TEXT NOT NULL DEFAULT 'anniversary', -- anniversary | birthday | other
      icon TEXT NOT NULL DEFAULT '',
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL
    );

    -- Recipe book.
    CREATE TABLE IF NOT EXISTS recipes (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT '',          -- "Grandma Rose", a cookbook, a website
      servings INTEGER NOT NULL DEFAULT 4,
      prep_mins INTEGER NOT NULL DEFAULT 0,
      cook_mins INTEGER NOT NULL DEFAULT 0,
      ingredients TEXT NOT NULL DEFAULT '',     -- one per line
      steps TEXT NOT NULL DEFAULT '',           -- one per line
      notes TEXT NOT NULL DEFAULT '',
      tags TEXT NOT NULL DEFAULT '',            -- comma separated
      photo_id INTEGER REFERENCES files(id) ON DELETE SET NULL,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recipe_favs (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      recipe_id INTEGER NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
      PRIMARY KEY (user_id, recipe_id)
    );

    -- Family tree: people (members or not, living or not), who their parents are, and partners.
    CREATE TABLE IF NOT EXISTS tree_people (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL, -- when they have an account here
      born TEXT NOT NULL DEFAULT '',            -- free text: "1952" or "March 3, 1952"
      died TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      photo_id INTEGER REFERENCES files(id) ON DELETE SET NULL,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tree_parents (
      child_id INTEGER NOT NULL REFERENCES tree_people(id) ON DELETE CASCADE,
      parent_id INTEGER NOT NULL REFERENCES tree_people(id) ON DELETE CASCADE,
      PRIMARY KEY (child_id, parent_id)
    );
    CREATE TABLE IF NOT EXISTS tree_partners (
      a INTEGER NOT NULL REFERENCES tree_people(id) ON DELETE CASCADE,
      b INTEGER NOT NULL REFERENCES tree_people(id) ON DELETE CASCADE,
      PRIMARY KEY (a, b)
    );
  `);
  // Built-in folders for story pictures and recipe photos.
  const sys = db.prepare("SELECT 1 FROM folders WHERE kind = ?");
  for (const [kind, name] of [['stories', 'Stories'], ['recipes', 'Recipe photos']]) {
    if (!sys.get(kind)) {
      let n = name; let i = 2;
      while (db.prepare('SELECT 1 FROM folders WHERE parent_id IS NULL AND name = ?').get(n)) n = `${name} (${i++})`;
      db.prepare("INSERT INTO folders (parent_id, name, kind, created_by, created_at) VALUES (NULL, ?, ?, NULL, ?)").run(n, kind, Date.now());
    }
  }
}

// ---- Photo info, map, edits, video trims, Live photos, event albums, guest links, photo of the week ----
function migratePhotos(db) {
  addColumn(db, 'files', 'taken_at', 'INTEGER');            // when the photo was taken (from the photo itself), else NULL
  addColumn(db, 'files', 'meta_done', 'INTEGER NOT NULL DEFAULT 0'); // the photo's own info has been read
  addColumn(db, 'files', 'lat', 'REAL');                    // rounded to about 1 km, only when the uploader put it on the map
  addColumn(db, 'files', 'lng', 'REAL');
  addColumn(db, 'files', 'loc_clean', 'INTEGER NOT NULL DEFAULT 0'); // the location inside the file has been removed
  addColumn(db, 'files', 'live_of', 'INTEGER REFERENCES files(id) ON DELETE CASCADE'); // the clip of an iPhone Live Photo
  addColumn(db, 'files', 'motion_at', 'INTEGER NOT NULL DEFAULT 0'); // where an Android motion photo's clip starts
  addColumn(db, 'files', 'original_stored', 'TEXT');        // the untouched photo, kept after an edit so it can be undone
  addColumn(db, 'files', 'edited_at', 'INTEGER');
  addColumn(db, 'files', 'trim_start', 'REAL');             // video trims: the part to play, in seconds
  addColumn(db, 'files', 'trim_end', 'REAL');
  db.exec(`
    CREATE INDEX IF NOT EXISTS files_taken ON files(COALESCE(taken_at, created_at));
    CREATE INDEX IF NOT EXISTS files_live ON files(live_of);

    -- Event albums ("Christmas 2026"): a photo can be in any number of albums, wherever its folder is.
    CREATE TABLE IF NOT EXISTS albums (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      icon TEXT NOT NULL DEFAULT '',
      event_date TEXT NOT NULL DEFAULT '',       -- YYYY-MM-DD, optional
      cover_id INTEGER REFERENCES files(id) ON DELETE SET NULL,
      folder_id INTEGER REFERENCES folders(id) ON DELETE SET NULL, -- where photos uploaded straight into it are kept
      open INTEGER NOT NULL DEFAULT 1,           -- everyone can add photos
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS album_items (
      album_id INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
      file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
      added_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      added_at INTEGER NOT NULL,
      PRIMARY KEY (album_id, file_id)
    );
    CREATE INDEX IF NOT EXISTS album_items_file ON album_items(file_id);

    -- Links for people without an account: one album or folder, until a date. Only a hash of the link is kept.
    CREATE TABLE IF NOT EXISTS share_links (
      id INTEGER PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL,                        -- album | folder
      ref_id INTEGER NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      allow_download INTEGER NOT NULL DEFAULT 1,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      views INTEGER NOT NULL DEFAULT 0,
      last_view INTEGER
    );

    -- Photo of the week, decided once the week is over (weeks start on Monday in the site's time zone).
    CREATE TABLE IF NOT EXISTS potw (
      week TEXT PRIMARY KEY,                     -- the Monday, YYYY-MM-DD
      file_id INTEGER REFERENCES files(id) ON DELETE SET NULL,
      score INTEGER NOT NULL DEFAULT 0,
      picked_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      decided_at INTEGER NOT NULL
    );
  `);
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

  migrateTexts(db);
}

// ---- Text messages (SMS): phone numbers, scheduled texts, and everything sent ----
function migrateTexts(db) {
  db.exec(`
    -- A member's confirmed phone number. Only confirmed numbers are ever texted.
    -- status: on | paused (the member paused it) | stopped (they replied STOP) | invalid (the number cannot get texts)
    CREATE TABLE IF NOT EXISTS sms_contacts (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      phone TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'on',
      verified_at INTEGER NOT NULL,
      consent_at INTEGER NOT NULL,
      tz TEXT NOT NULL DEFAULT '',
      quiet_start INTEGER,
      quiet_end INTEGER,
      note TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL
    );

    -- A confirmation code that was texted to a number. Only a salted hash of the code is kept.
    CREATE TABLE IF NOT EXISTS sms_codes (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      phone TEXT NOT NULL,
      salt TEXT NOT NULL,
      hash TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      tz TEXT NOT NULL DEFAULT '',
      consent_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );

    -- A text a member set up to go out later, or on a repeat. Times are kept as a local date and clock time in a
    -- time zone, so "7:00 AM" stays 7:00 AM when the clocks change.
    CREATE TABLE IF NOT EXISTS sms_schedule (
      id INTEGER PRIMARY KEY,
      created_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL,
      aud_kind TEXT NOT NULL,              -- everyone | group | people
      aud_ref TEXT NOT NULL DEFAULT '',    -- a group id, or member ids separated by commas
      include_me INTEGER NOT NULL DEFAULT 0,
      repeat TEXT NOT NULL,                -- once | daily | weekly | monthly | yearly
      tz TEXT NOT NULL,
      local_date TEXT NOT NULL,
      local_time TEXT NOT NULL,
      weekdays INTEGER NOT NULL DEFAULT 0,
      ends_on TEXT,
      next_run_at INTEGER,
      next_local TEXT NOT NULL DEFAULT '',
      last_run_at INTEGER,
      state TEXT NOT NULL DEFAULT 'active', -- active | paused | done
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sms_schedule_due ON sms_schedule(state, next_run_at);
    CREATE INDEX IF NOT EXISTS sms_schedule_owner ON sms_schedule(created_by);

    -- A member can switch off one repeating text without leaving the family.
    CREATE TABLE IF NOT EXISTS sms_mutes (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      schedule_id INTEGER NOT NULL REFERENCES sms_schedule(id) ON DELETE CASCADE,
      PRIMARY KEY (user_id, schedule_id)
    );

    -- One time a text went out (or should have): who made it, what it said, and how it turned out.
    CREATE TABLE IF NOT EXISTS sms_runs (
      id INTEGER PRIMARY KEY,
      schedule_id INTEGER REFERENCES sms_schedule(id) ON DELETE SET NULL,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      kind TEXT NOT NULL,                  -- scheduled | manual
      status TEXT NOT NULL DEFAULT 'queued', -- queued | missed | blocked
      note TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL,
      sender_name TEXT NOT NULL DEFAULT '',
      fire_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      total INTEGER NOT NULL DEFAULT 0,    -- people the text was meant for
      no_number INTEGER NOT NULL DEFAULT 0,
      muted INTEGER NOT NULL DEFAULT 0,
      capped INTEGER NOT NULL DEFAULT 0,
      held INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS sms_runs_schedule ON sms_runs(schedule_id, id DESC);
    CREATE INDEX IF NOT EXISTS sms_runs_owner ON sms_runs(created_by, id DESC);

    -- Every text to one phone: waiting, sent, delivered or failed. Confirmation codes and test texts are here too
    -- (with no run) so the monthly limit counts them.
    CREATE TABLE IF NOT EXISTS sms_outbox (
      id INTEGER PRIMARY KEY,
      run_id INTEGER REFERENCES sms_runs(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,                  -- msg | code | test
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      phone TEXT NOT NULL,
      parts INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL,                -- pending | sending | sent | delivered | undelivered | failed | skipped | cancelled | expired | unknown
      reason TEXT NOT NULL DEFAULT '',
      send_after INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      provider_sid TEXT NOT NULL DEFAULT '',
      provider_status TEXT NOT NULL DEFAULT '',
      error_code INTEGER,
      error_text TEXT NOT NULL DEFAULT '',
      alerted INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      claimed_at INTEGER,
      sent_at INTEGER,
      checked_at INTEGER,
      done_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS sms_outbox_due ON sms_outbox(status, send_after);
    CREATE INDEX IF NOT EXISTS sms_outbox_run ON sms_outbox(run_id);
    CREATE INDEX IF NOT EXISTS sms_outbox_user ON sms_outbox(user_id, created_at);
    CREATE INDEX IF NOT EXISTS sms_outbox_phone ON sms_outbox(phone, created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS sms_outbox_once ON sms_outbox(run_id, user_id) WHERE run_id IS NOT NULL;
  `);
}
