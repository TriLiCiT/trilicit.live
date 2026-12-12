# Smackdown Smiths (trilicit.live)

A private website for our family: a forum with boards, a shared file area with folders, a live chat with threads and
polls, member profiles, alerts to phones and browsers, and scheduled text messages.
Every family member has their own account. The admin invites each person with a one-time link,
and they pick their own username and password. Display names are set by the admin and are unique,
so nobody can post as someone else, and every post, upload and message is tied to the account that made it.

**Photo/Vid & Files:** folders with an emoji, a one-line description and a cover photo; folders can be moved inside
each other and downloaded as a .zip. Press **☑ Select** to pick many files and folders at once and move, star,
re-caption, download (.zip) or delete them together (Shift + click picks a range). Photos and videos get favorites (★),
emoji reactions, comments with @mentions, a slideshow, arrow-key / swipe browsing and a share button. Uploads show
previews you can remove before sending, take pasted pictures, keep the structure of a whole uploaded folder, and send
big uploads in parts with a progress line, time left and Cancel.

**Photo extras:** small thumbnails and "smaller copy" downloads (made with `sharp`; without it the site shows full-size
photos), a full-screen viewer (swipe, pinch and double-tap zoom), a timeline by month (using the date inside each
photo), a family map (opt-in, places rounded to about 1 km; map tiles from OpenStreetMap), iPhone Live Photos (a
photo + clip with the same name) and Android motion photos, a photo editor (turn, mirror, crop, brightness, contrast,
color, warmth, filters; the original is kept for "Undo all edits"), video trims (only the chosen part plays; the file
is unchanged), and "make big photos smaller" before upload. Locations (GPS) are removed from uploaded photos and videos
by default; an admin can remove them from older files on Photo/Vid & Files. **Event albums** (a photo can be in many),
**guest links** (a time-limited link to one album or folder for someone without an account; files are cleaned of
locations first), **photo of the week** (most reactions, stars and comments that week), **Throwback Thursday** on Home,
**slideshow music** (any audio file on the site) and a **collage maker**.

**Profiles:** a wall people post and comment on (with reactions), a profile song, a Top 8, a page theme (accent color,
background, header and background photos), a status board on Home, and 24-hour stories (photo or video, with who saw
them). **Chat:** voice messages (record in the page), search, and "seen by" (each person's picture sits under the last
message they read). **Family life:** a calendar with events (RSVPs, guests, potluck sign-ups, a linked photo album,
"add to my calendar"), birthdays from account pages and other yearly dates, with reminders on the day; a recipe book
(scaling by servings, tags, favorites, print); and a family tree (parents, partners, children, linked to member pages).

**Watch party** (/watch, watch.js + public/js/watch.js): watch a family video or a YouTube link together. The server
keeps one shared state per party (playing/paused, position, and when it was set); each page polls about once a second
and nudges its player to match (small drift on family videos is fixed by playing 7% faster/slower). Anyone watching can
play, pause or jump. Party chat, floating emoji reactions, who's watching, a Home banner while a party is live, and a
"🍿 Watch together" button on every video. YouTube plays in its privacy-enhanced player, allowed only on /watch pages.
Paid streaming services (Netflix etc.) can't be synced in a website. A party nobody has open for 30 minutes ends itself.

**Chat threads** open as a side panel next to the main chat on wide screens (the one message box moves to where
you're writing; "Write in the main chat" / "Reply in this thread" switch it) and as a full-screen sub-chat on phones.
On touch screens, tapping a message opens a menu (reactions, Reply, Reply in a thread, Copy link, Copy text, Delete).

**Links** (links.js, public/js/links.js): web links work with or without http(s):// and open in a new tab; links to
this site (full or just /forum/12) become a chip with the real name of the thread, photo, person, album, event, recipe
or watch party. "🔗 Share link" buttons copy links to threads, posts, photos, profiles, albums, events and recipes.

**Look and feel** (public/js/fx.js, public/js/starfield.js): buttons and menu items glow on hover (mouse only) and
flash with a ripple when clicked or tapped; the header keeps six places plus a "More" menu and a menu under your
picture; Photo/Vid folders are compact and the site's own folders fold away; a canvas starfield flies forward behind
every page (warp on arrival and when clicking through, still for "pause animations"/reduced motion).

**Safe deploys:** `npm test` (test/smoke.cjs) starts the site the way Hostinger does (with `require()`), makes an account,
opens every page and uploads a photo. GitHub runs it on every push to `main`
(.github/workflows/test-and-release.yml) and only copies code that passes to the `live` branch. **Hostinger deploys
`live`**, so a push that would not start never reaches the site. Add new pages to `MEMBER_PAGES` in the test.

**Forum:** NEW markers and "jump to new", mark everything read, follow or mute a thread, edit posts and rename threads,
quote replies, emoji reactions, view counts, sorting and paging, search across titles and posts, and **☑ Select** on a
board to mark read, follow, mute, pin, lock, move or delete many threads at once. A board can be set so only admins start
threads (an announcements board) while everyone can still reply.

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
| `TWILIO_ACCOUNT_SID` | Optional. Turns on texting (see "Turning on texts" below). Your Twilio Account SID: starts with `AC`, 34 characters. |
| `TWILIO_AUTH_TOKEN` | Texting. Your Twilio Auth Token (32 letters and numbers). Treat it like a password: set it here only. Instead of this you can set `TWILIO_API_KEY` (starts with `SK`) and `TWILIO_API_SECRET`. |
| `TWILIO_FROM` | Texting. The Twilio number the texts come from, like `+18335550123`. Instead of this you can set `TWILIO_MESSAGING_SERVICE_SID` (starts with `MG`). |
| `SITE_TIMEZONE` | Optional. Time zone used when a member has not picked one for texts. Default `America/Chicago`. |
| `SMS_TAG` | Optional. The word in brackets at the start of every text. Default `Smiths`, so a text reads `[Smiths] Uncle Ray: Dinner is at 5`. |
| `CHAT_FLOOD_MAX` | Optional. Most messages one person can send in 10 seconds. Default 20. |
| `VAPID_SUBJECT` | Optional. An `https:` or `mailto:` address that tells the phone push services who runs the site. Default `https://trilicit.live`. |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | Optional, normally leave unset. The site makes its own alert keys the first time it starts and keeps them in the data folder. If you do set them they must be a matching pair, otherwise they are ignored. |
| `GITHUB_TOKEN` | Optional, for **Learn** (below). Only needed if a guide's repository is private: a read-only GitHub token, and the site then reads the guides through the GitHub API. Public guides work without it. Treat it like a password. |
| `GITHUB_WEBHOOK_SECRET` | Optional, for **Learn**. Turns on `/learn/hook`, so a push to a guide's repository appears right away instead of within a few minutes. |
| `PORT` | Set by the host. |

Only for automatic tests: `POLL_TICK_MS`, `DISCORD_PACE_MS`, `PUSH_ALLOW_HOSTS`, `TICK_MS`, `TICK_START_MS`, `BEAT_MIN_MS`, `SMS_PACE_MS`, `SMS_RETRY_SCALE`, `SMS_PROBLEM_MS`, `SMS_CHECK_FIRST_MS`, `SMS_CHECK_EVERY_MS`, `TWILIO_API_BASE`, `LEARN_GITHUB_API`, `LEARN_GITHUB_WEB`, `LEARN_GITHUB_CODELOAD`.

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

### Turning on texts (scheduled text messages)

Texts are sent through **Twilio**, a company that sends them for a small fee (roughly a cent or two per text in the
US, plus about a dollar or two a month for the number; check Twilio's price page). Nothing is sent, and members cannot
add numbers, until you connect it. The step-by-step version is in `HOSTINGER-SETUP.txt`; in short:

1. Make a Twilio account and **upgrade it** (a trial account can only text numbers you have verified one by one).
2. Get a US phone number and get it approved for texting: a **toll-free** number plus Twilio's toll-free verification is
   the simplest for a family site. Without that approval phone companies block the texts (Twilio error 30032, or 30034
   for a local number that is not registered).
3. In hPanel open the site's **Node.js app → Environment variables** and add `TWILIO_ACCOUNT_SID`,
   `TWILIO_AUTH_TOKEN` and `TWILIO_FROM`. Save and restart the app. Do not paste them anywhere else.
4. Open **Members → Texting**. It should say "Connected". Add your own number on the **Texts** page, then press
   **Send me a test text** on the Texting page.
5. In hPanel open **Advanced → Cron Jobs** and add a job that runs **every minute** and opens
   `https://trilicit.live/cron/tick` (command: `curl -fsS -m 60 https://trilicit.live/cron/tick > /dev/null`).
   Hostinger puts a Node.js app to sleep after 5 minutes without a visit, and a sleeping site cannot send a text on
   time. This job wakes it. (If your plan has no cron jobs, a free uptime checker that opens that address every
   5 minutes works too, with texts up to 5 minutes late.) Without either, texts go out when someone next visits, and
   one that is more than an hour late (the admin can change that) is skipped instead of arriving at a bad time.

How it works for the family:

- Each person adds **their own** number on the **Texts** page and confirms it with a 6-digit code, after ticking a box
  that says what they agree to get. Nobody can add a number for someone else. Replying **STOP** to any text stops them
  (Twilio handles that), and each person can pause or remove their number, pick a time zone and set quiet hours.
- Any member (or only admins, the admin's choice) can send a text right now or schedule one: once, daily, weekly (pick
  days), monthly or yearly, to everyone, a group or chosen people, with starters for event reminders, birthdays and
  anniversaries, announcements, and daily or weekly nudges. `{name}` in the message becomes each person's name as the site shows it (like Aunt May), `{first}` just its first word.
  Every text starts with `[Smiths] Their Name:` so people know who sent it. Up to 300 characters.
- The sender sees who got each text (delivered, waiting, or why not), never anyone's number, and gets an alert in the
  bell when a text did not reach someone. Admins see every scheduled text and only the last four digits of numbers.
- People can switch off a repeating text for themselves ("Stop these for me").
- Limits to keep the bill small: a monthly cap for the whole family (default 500 messages), a daily cap per member
  (default 50), 20 waiting or repeating texts per member, and the admin can turn texting off in one click.
- The site does not send the same text twice on its own: each one is claimed before it is handed to Twilio, and one the
  site is unsure about after a crash is marked "may or may not have gone out" and is not resent. (In the rare case the
  connection to Twilio drops just as a text is handed over, the retry could deliver it twice.) A text that missed its
  time by more than the late-send window is skipped, not sent at an odd hour. Quiet hours hold a text until they end
  (or skip it if that means waiting most of a day).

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
- **Texts**: scheduled text messages to family phones through Twilio (see "Turning on texts"). Each member adds and
  confirms their own number; anyone can send or schedule a text (once or repeating) for reminders, birthdays,
  announcements and nudges; members see who got it; admins set limits, see every scheduled text and can switch it all
  off. Texts are only sent to people who opted in, and only the number's owner can change it.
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

## Learn: public command-line guides from GitHub

`/learn` is public (no sign-in) and lists TriLiCiT's guides. Each guide is a GitHub repository, and **every branch is a
version**: push to a branch, or create a new one, and it appears on `/learn` by itself, newest first.

- The repositories are listed at the top of `learn.js` (`LEARN_PROJECTS`). Today: `TriLiCiT/Terminal-Options` and
  `TriLiCiT/Git-Commands`. Add a line there to add a guide.
- Addresses: `/learn/<guide>/` opens the repository's main branch, `/learn/<guide>/<branch>/` a specific version, and
  `/learn/command-galaxy/` is a shortcut to Command Galaxy (Terminal-Options' `command-galaxy` branch, or its main
  branch if there is no such branch).
- The site checks GitHub every 3 minutes at most and downloads a branch only when its newest commit changes. Files are
  kept in `DATA_DIR/learn`, so redeploys and restarts don't download anything again. Old versions are cleaned up
  automatically.
- No token is needed for public repositories. The site reads them the way `git ls-remote` and GitHub's download button
  do, so it doesn't use GitHub's API limit (60 requests an hour, often already used up on shared hosting). With
  `GITHUB_TOKEN` set, it uses the API instead, which private repositories need.
- For instant updates, add a webhook on each guide's repository: GitHub > Settings > Webhooks > Add webhook,
  payload URL `https://trilicit.live/learn/hook`, content type `application/json`, the secret you set as
  `GITHUB_WEBHOOK_SECRET`, "Just the push event". Pushes then show up within seconds.
- Safety: the guides run sealed off from the members area. They are served with a CSP `sandbox`, so the browser treats
  each guide as a separate, anonymous site: it can't read the sign-in cookie or call member pages, even if a branch
  contained a mistake or bad code. The trade-off is that progress a guide saves in the browser (learned commands,
  quiz scores) isn't kept between visits on trilicit.live.
- Each version opens its top-level `index.html`, or the shallowest HTML file if there is none. Guides should load
  their files with relative paths, and fonts only from this site, cdn.jsdelivr.net or Google Fonts.

## Notes

- Upgrading is automatic: the database gains the new tables the first time the new version starts. Existing photos
  stay where they were (unsorted) until someone moves them into a folder, and old forum threads go to General.
- Ordinary profile photos are cropped square and shrunk in the browser to at most 512 px before they upload.
  Animated pictures are kept exactly as they are, together with a still copy that is used when animations are paused.
- Chat GIFs and pictures from other sites load from GIPHY or Tenor only. Other image links stay plain links.
- Text messages are not sent by the site itself: it asks Twilio to send them. Twilio sees the number, the text and the
  time. Phone numbers are stored in the site's database (`DATA_DIR`) and are never shown to other members.
  Twilio's answers about delivery are checked by the site asking Twilio (no address on the site is opened to Twilio).
- Phone alerts go through the phone makers' own push services (Google, Apple, Mozilla, Microsoft). What they carry is
  encrypted so only the member's device can read it.

## Carried over from the original trilicit.live

The TriLiCiT.Live logo (header, sign-in page, browser tab icon), the space background, the Discord server widget,
the "thanks for dropping by" welcome line, the © footer and drag-and-drop uploads all came from the old
`public_html` site. The old static pages (home, about, upload) are replaced by this app.

## Font licenses

The name fonts in `public/fonts` are free fonts (SIL Open Font License, and Apache 2.0 for Permanent Marker and Special Elite). Each license is in `public/fonts/licenses`.
