# Smackdown Smiths (trilicit.live)

A private website for our family: a forum, a shared file area with folders, a live chat, and member profiles.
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

| Name | What it does |
| --- | --- |
| `SETUP_CODE` | Needed once: the code that lets you create the first admin account at `/setup`. |
| `DATA_DIR` | Folder for `family.db` and `uploads/`. Keep it outside the deployed folder so redeploys don't erase it. |
| `SITE_NAME` | Name shown at the top. Default "Smackdown Smiths". |
| `MAX_UPLOAD_MB` | Largest single upload. Default 500. |
| `DISCORD_ID` | Discord server widget on the home page (from the old site). Set it empty to hide the widget. |
| `GIPHY_API_KEY` | Optional. Turns on the GIF search button in chat. Make a free key at developers.giphy.com. It is sent to members' browsers (GIPHY requires that), so use a key made just for this site. Without it, GIFs still work by pasting a GIPHY link or uploading a .gif. |
| `CHAT_FLOOD_MAX` | Optional. Most messages one person can send in 10 seconds. Default 20. |

## Deploying on Hostinger (Node.js web app)

1. In hPanel, set up trilicit.live as a Node.js app (Express, entry file `server.js`, Node 22 or 24).
2. Set the environment variables above. Use `DATA_DIR=/home/<user>/trilicit-data`.
3. Deploy from GitHub or upload this folder as a zip.

## Backups

Everything lives in `DATA_DIR`: copy that folder to back up the whole site.

## What it does

- **Forum**: start threads, reply, attach any files (they are filed in the "Forum attachments" folder).
  You can delete your own posts.
- **Photos & files**: folders (any member can make them, up to 6 levels deep). Pick a folder when you upload, or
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
- **Chat**: live family chat. Replies, @name and @everyone mentions (they get a badge in the menu), links,
  emoji picker and :shortcodes, emoji reactions, GIFs (search with a GIPHY key, or paste a link), picture and file
  attachments (filed in "Chat uploads"), delete your own messages, who is online.
- **Family & profiles**: every member can set a profile photo, a name colour, a status (emoji and text) and a short
  "about me" on the Account page. Everyone's page is on Family. Display names stay admin-only so nobody can pretend
  to be someone else.
- **Members (admin)**: invite people, rename them, make password-reset links, block or unblock an account,
  make someone an admin. Admins can also delete anything for moderation.
- **Privacy**: every page and file needs a sign-in; passwords are stored hashed (scrypt); search engines are told
  not to index; 10 wrong passwords from one address or for one username locks it for 15 minutes.

## Notes

- Upgrading is automatic: the database gains the new tables the first time the new version starts. Existing photos
  stay where they were (unsorted) until someone moves them into a folder.
- Profile photos are shrunk in the browser to at most 512 px and become still pictures (animated GIF avatars are not kept).
- Chat GIFs and pictures from other sites load from GIPHY or Tenor only. Other image links stay plain links.

## Carried over from the original trilicit.live

The TriLiCiT.Live logo (header, sign-in page, browser tab icon), the space background, the Discord server widget,
the "thanks for dropping by" welcome line, the © footer and drag-and-drop uploads all came from the old
`public_html` site. The old static pages (home, about, upload) are replaced by this app.
