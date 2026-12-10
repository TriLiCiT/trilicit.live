# Smackdown Smiths (trilicit.live)

A private website for our family: a forum, shared photos/videos/audio/files, and a live chat.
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

## Deploying on Hostinger (Node.js web app)

1. In hPanel, set up trilicit.live as a Node.js app (Express, entry file `server.js`, Node 22 or 24).
2. Set the environment variables above. Use `DATA_DIR=/home/<user>/trilicit-data`.
3. Deploy from GitHub or upload this folder as a zip.

## Backups

Everything lives in `DATA_DIR`: copy that folder to back up the whole site.

## What it does

- **Forum**: start threads, reply, attach any files. You can delete your own posts.
- **Photos & files**: upload many files at once with a progress bar; photos, videos and audio play in the page,
  other files download. Filter by type, flip through with Newer/Older. You can delete what you uploaded.
- **Chat**: live family chat (refreshes every 2 seconds), shows who's online, a red dot on "Chat" when there are unread messages.
- **Members (admin)**: invite people, rename them, make password-reset links, block or unblock an account,
  make someone an admin. Admins can also delete anything for moderation.
- **Privacy**: every page and file needs a sign-in; passwords are stored hashed (scrypt); search engines are told
  not to index; 10 wrong passwords from one address or for one username locks it for 15 minutes.

## Carried over from the original trilicit.live

The TriLiCiT.Live logo (header, sign-in page, browser tab icon), the space background, the Discord server widget,
the "thanks for dropping by" welcome line, the © footer and drag-and-drop uploads all came from the old
`public_html` site. The old static pages (home, about, upload) are replaced by this app.
