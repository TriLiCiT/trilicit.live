# Smackdown Smiths (trilicit.live)

A private website for our family: a forum with boards, a shared file area with folders, a live chat with threads and
polls, member profiles, and alerts to phones and browsers.
Every family member has their own account. The admin invites each person with a one-time link,
and they pick their own username and password. Display names are set by the admin and are unique,
so nobody can post as someone else, and every post, upload and message is tied to the account that made it.

## Run it locally

Needs Node.js 22.13 or newer (uses the built-in `node:sqlite`, no database server needed).

```sh
npm install
SETUP_CODE=pick-something DATA_DIR=./trilicit-data npm start
# open http://localhost:3000/setup to create the admin account, then invite everyone from Members
```

## Settings (environment variables)

Secrets (the Discord address, the GIPHY key) are only ever set as environment variables on the host. They are not in
the code, not in this repository, and the site never shows them to anyone.

| Name | What it does |
| --- | --- |
| `SETUP_CODE` | Needed once: the code that lets you create the first admin account at `/setup`. Remove it afterwards. |
| `DATA_DIR` | Folder for `family.db`, `uploads/` and `avatars/`. Keep it outside the deployed folder so redeploys don't erase it. |
| `SITE_NAME` | Name shown at the top. Default "Smackdown Smiths". |
| `SITE_URL` | Optional. The public address, used for links inside Discord posts and the sitemap. Default `https://trilicit.live`. |
| `MAX_UPLOAD_MB` | Largest single upload. Default 500. |
| `DISCORD_ID` | Discord server widget on the home page (from the old site). Set it empty to hide the widget. |
| `DISCORD_WEBHOOK_URL` | Optional. Turns on the Discord feed (see below). The web address Discord gives you for a channel's webhook. Treat it like a password: set it here only. |
| `GIPHY_API_KEY` | Optional. Turns on the GIF search button in chat. Make a free key (type **API**) at developers.giphy.com. It is sent to members' browsers (GIPHY requires that), so use a key made just for this site. Without it, GIFs still work by pasting a GIPHY link or uploading a .gif. |
| `CHAT_FLOOD_MAX` | Optional. Most messages one person can send in 10 seconds. Default 20. |
| `VAPID_SUBJECT` | Optional. An `https:` or `mailto:` address that tells the phone push services who runs the site. Default `https://trilicit.live`. |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | Optional, normally leave unset. The site makes its own alert keys the first time it starts and keeps them in the data folder. If you do set them they must be a matching pair, otherwise they are ignored. |
| `PORT` | Set by the host. |

Only for automatic tests: `POLL_TICK_MS`, `DISCORD_PACE_MS`, `PUSH_ALLOW_HOSTS`.

## Deploying on Hostinger (Node.js web app)

1. In hPanel, set up trilicit.live as a Node.js app (Express, entry file `server.js`, Node 22 or 24).
2. Set the environment variables above. Use `DATA_DIR=/home/<user>/trilicit-data`.
3. Deploy from GitHub (every push to `main` deploys) or upload this folder as a zip.

### Turning on the Discord feed

1. In Discord open the channel's **Edit Channel → Integrations → Webhooks → New Webhook** (or **Server Settings →
   Integrations → Webhooks**), pick the channel and press **Copy Webhook URL**.
2. In hPanel open the site's **Node.js app → Environment variables**, add `DISCORD_WEBHOOK_URL` and paste the address.
   Save and restart the app. Do not paste it anywhere else.
3. Sign in as admin, open **Members → Discord feed** and press **Send a test message**. There you also choose what
   gets posted (new forum threads, @everyone pings, new polls, new files) and whether a short piece of the text is included.
   Anyone who can read that Discord channel sees what is posted, so pick a channel you are happy to share with.
   Private files are never announced.

### Phone and browser alerts

Nothing to set up on the host: the site makes its own alert keys on first start. Each person turns alerts on for
their own device under **Account → Notification settings → Turn on alerts**.

- Android and computers: works in Chrome, Edge, Firefox and Safari 16+ right from the website.
- iPhone and iPad (iOS or iPadOS 16.4 or newer): in Safari press **Share → Add to Home Screen**, open the site from
  the new Home Screen icon, then turn alerts on there. (Apple only allows alerts for Home Screen apps.)
- If someone's device is not set up, alerts still collect in the bell at the top of every page.

## Backups

Everything lives in `DATA_DIR`: copy that folder to back up the whole site. That includes the alert keys: if the data
folder is ever lost, members have to turn alerts on again on each device.

## What it does

- **Forum with boards**: boards (a new site starts with General, Plans & events, Recipes & food, Photos & memories;
  admins add, rename and delete boards right on the Forum pages with the "New board" button and each board's
  "Edit board" panel, and reorder them or pick the main board under Forum → Manage boards; on that page an admin can
  also switch on "Let every member add boards", after which members can add boards and rename or delete only the
  ones they added; deleting a board moves its threads to the main board). Start threads in a board, reply,
  attach any files (they are filed in the "Forum attachments" folder), add a poll, @mention people (type @ for
  suggestions). Admins can pin a thread to the top, lock it (only admins can reply) and move it to another board.
  You can delete your own posts. A site that already had threads keeps them all in General.
- **Photo/Vid & Files**: folders (any member can make them, up to 6 levels deep). Pick a folder when you upload, or
  start a new one on the spot. Every file shows who uploaded it and when (in your own time zone). Photos, videos and
  audio play in the page, other files download. Search, sort, filter by type, grid or list view.
  Starter folders (Photos, Videos, Music, Documents, Family events) are made on a brand-new site.
- **Private files**: tick "Private" when uploading and choose a password. The file is encrypted on the server
  (AES-256-GCM) with a key that is locked by that password, so the password is never stored and nobody can read the
  file without it: not the admin, not someone with a copy of the data folder. The name, caption and uploader stay
  visible, only the contents are locked. After a member types the password the file stays open for 20 minutes
  of activity, or until they sign out. **If the password is forgotten the file cannot be recovered.**
  Only the uploader can change a private file's password; the admin can delete it but not open it.
- **Activity log (admin)**: Members > Activity log lists uploads, deletes, moves, folder changes, private-file opens
  and wrong passwords, with who and when. Uploads per person at the top, filters, and a CSV download.
- **Chat**: live family chat. Replies, **threads** (the 🧵 button keeps a side conversation out of the main chat),
  **polls** (the 📊 button), links, emoji picker and :shortcodes, emoji reactions, GIFs (search with a GIPHY key, or
  paste a link), picture and file attachments (filed in "Chat uploads"), delete your own messages, who is online.
- **Polls** (in chat and in forum threads): 2 to 10 choices, one choice or many, optionally anonymous, optionally
  closing after 1 hour to 1 week. Results update live. The person who made it (or an admin) can close it early.
  When a poll closes, the person who made it and everyone who voted get the result.
- **Pings and mentions**: `@name` pings one person, `@everyone` all members, `@here` whoever is online right now,
  `@admins` the admins, and `@groupname` a group the admin made (Members → Ping groups, e.g. @cousins, @kids).
  Mentioned people get an alert in the bell, and on their phone or browser if they turned alerts on. The **Ping** button
  on the Family page sends one person a quick "pinged you 👋" alert with an optional note (a minute apart per person,
  and anyone can switch it off for their own page).
- **Alerts**: the bell (and Notifications page) collects mentions, replies, polls, new forum threads and, if you want
  them, new files and every chat message. Under Notification settings each person picks which kinds they hear about,
  hides the message text from alerts if their screen can be seen by others, and sets quiet hours for phone and browser
  alerts. While you have the site open you get a small pop-up instead of a phone alert.
- **Family & profiles**: every member can set a profile picture, a name colour (plus a second colour), a name font,
  a name effect (glow, gradient or a moving shimmer), a status (emoji and text) and a short "about me" on the Account
  page. Profile pictures can be **animated** (GIF, animated WebP or PNG, up to 4 MB and 1024 × 1024 px).
  Everyone's page is on Family. Display names stay admin-only so nobody can pretend to be someone else.
  Anyone can pause animated pictures and shimmering names on their own device (Notification settings), and devices that
  ask for reduced motion get that automatically.
- **Members (admin)**: invite people, rename them, make password-reset links, block or unblock an account,
  make someone an admin. Admins can also delete anything for moderation. Also the forum boards, ping groups and
  Discord feed pages.
- **Privacy**: every page and file needs a sign-in; passwords are stored hashed (scrypt); search engines are told
  not to index; 10 wrong passwords from one address or for one username locks it for 15 minutes.
  Name fonts are served from this site, so no outside font service is contacted.

## Notes

- Upgrading is automatic: the database gains the new tables the first time the new version starts. Existing photos
  stay where they were (unsorted) until someone moves them into a folder, and old forum threads go to General.
- Ordinary profile photos are cropped square and shrunk in the browser to at most 512 px before they upload.
  Animated pictures are kept exactly as they are, together with a still copy that is used when animations are paused.
- Chat GIFs and pictures from other sites load from GIPHY or Tenor only. Other image links stay plain links.
- Phone alerts go through the phone makers' own push services (Google, Apple, Mozilla, Microsoft). What they carry is
  encrypted so only the member's device can read it.

## Carried over from the original trilicit.live

The TriLiCiT.Live logo (header, sign-in page, browser tab icon), the space background, the Discord server widget,
the "thanks for dropping by" welcome line, the © footer and drag-and-drop uploads all came from the old
`public_html` site. The old static pages (home, about, upload) are replaced by this app.

## Font licenses

The name fonts in `public/fonts` are free fonts (SIL Open Font License, and Apache 2.0 for Permanent Marker and Special Elite). Each license is in `public/fonts/licenses`.
