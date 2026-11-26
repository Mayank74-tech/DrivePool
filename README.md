# DrivePool

One web app over several Google accounts. Connect each Gmail account once and you get:

- one total ("37 GB free of 75 GB") and one file list across all accounts
- uploads that go automatically to the account with the most free space
- folders with the same name in different accounts shown as a single folder
- search, preview, download, rename, move and delete from any phone or laptop browser

It runs on Cloudflare's free plan, so it is online all the time without your PC being on.
Your files stay in your own Google Drives. DrivePool stores only the sign-in tokens for each account.

## Setup

You need Node.js (already installed), a Google account and a free Cloudflare account.

### 1. Create your Google sign-in keys (once, about 10 minutes)

1. Open <https://console.cloud.google.com>, sign in with any one of your accounts and create a new project (any name).
2. Search for **Google Drive API** in the top bar, open it and click **Enable**.
3. Open **Google Auth Platform** (search for it) and click **Get started**. Enter an app name such as `DrivePool` and your email, choose **External**, and finish.
4. In **Audience**, click **Publish app** so the status is **In production**.
   If you leave it on "Testing", Google signs every account out after 7 days.
5. In **Clients**, click **Create client** and choose **Web application**. Under **Authorized redirect URIs** add:
   - `http://localhost:8787/api/oauth/callback`
6. Click **Create** and copy the **Client ID** and **Client secret**.

### 2. Try it on your PC

1. Copy `.dev.vars.example` to `.dev.vars` and fill in a password plus the two values from Google.
2. In this folder run:

   ```
   npm install
   npm run dev
   ```

3. Open <http://localhost:8787>, sign in with your password and click **Add Google account**.

When you connect an account, Google shows "Google hasn't verified this app". That is expected for an app you made yourself: click **Advanced**, then **Go to DrivePool**, and tick the Google Drive permission box.

### 3. Put it online

1. Sign in to Cloudflare (creates the free account if you do not have one):

   ```
   npx wrangler login
   ```

2. Publish. The first run asks you to pick a `workers.dev` name and creates the small database for you:

   ```
   npm run deploy
   ```

   It prints your address, like `https://drivepool.yourname.workers.dev`.

3. Store your three settings. Each command asks you to paste the value:

   ```
   npx wrangler secret put APP_PASSWORD
   npx wrangler secret put GOOGLE_CLIENT_ID
   npx wrangler secret put GOOGLE_CLIENT_SECRET
   ```

4. Back in Google Cloud Console, open your client and add a second redirect URI using your own address:
   - `https://drivepool.yourname.workers.dev/api/oauth/callback`

5. Open your address, sign in and connect each Google account. Accounts connected while testing on your PC are separate, so connect them again here.

On your phone, open the address in Chrome or Safari and choose **Add to Home screen** to get it as an app icon.

If `npm run deploy` complains that the KV namespace has no id, run `npx wrangler kv namespace create KV`, copy the id it prints into `wrangler.jsonc` as `"id": "..."` next to `"binding": "KV"`, and deploy again.

## Using it

Files open in a thumbnail view that works like a desktop file manager. The buttons above the list switch between thumbnails and a details list, change the sort order, and set the thumbnail size.

| On a computer | What it does |
| --- | --- |
| Click, or Enter | Open the folder or file |
| Tick box, Ctrl + click, Shift + click | Select (Shift selects a range); while anything is selected, clicks add or remove items |
| Right-click | Menu for the item, or for everything selected |
| Ctrl + mouse wheel, or the slider | Make thumbnails bigger or smaller |
| Arrow keys | Move the selection |
| Ctrl + A / Esc | Select everything / clear the selection |
| F2 / Delete / Backspace | Rename / delete / go up one folder |

To see one account on its own, click it in the storage panel (or choose **Show only this account** from its menu). While it is chosen, uploads and new folders go to that account. Click it again, or **Show all accounts**, to go back.

To choose where new files go, use the **To: Automatic** button next to Upload. **Automatic** picks the account with the most free space; choosing an account sends every new upload, drag-and-drop and new folder there until you change it back. The choice is remembered on each device.

To hide an account's files, open its menu and choose **Hide from file list**. Its files and folders then stay out of All files, search, Trash and Duplicates, and new uploads skip it; its storage still counts in the total. Click the account in the storage panel to see its files on their own. **Show in file list** brings them back. Nothing in the Google account itself changes.

To keep an account out of new uploads (for example one you want to keep free for Gmail), open its menu and choose **Stop uploads to this account**. Its files stay visible and usable; new files and folders just go to the other accounts. **Allow uploads to this account** turns it back on.

On a phone, tap to open. Tick a box (or long-press on Android) to start selecting; after that, taps add to the selection.

In the photo viewer: scroll or pinch to zoom, drag to move around, double-click to zoom in and back out, and use the arrows (or swipe) for the next and previous picture.

## Tools

- **Almost-full warnings.** An account over 90% full gets a warning, because a full account stops receiving Gmail. At 95% DrivePool stops putting new uploads there.
- **Trash** (storage panel). Everything you deleted, from every account. Restore it, delete it for good, or empty all trashes at once.
- **Share link** (file or folder menu). A link anyone can open without signing in, to download the file or the files in the folder. Choose 1, 7 or 30 days, or no expiry. **Shared links** in the storage panel lists them and removes them.
- **Move to another account** (file or folder menu, or for a selection). Each file is copied inside Google, checked, and then deleted from the old account so its space is freed. Google Docs/Sheets/Slides cannot be moved this way (they use no space).
- **Upload a folder.** Drag a folder in, or choose **Upload → Folder** on a computer. Subfolders are kept.
- **Very large files.** If a file is bigger than any single account's free space, DrivePool offers to split it into pieces across accounts. It still shows, plays and downloads as one file. Pieces live in a hidden `.drivepool-parts` folder in each account; do not delete that folder in Google Drive.
- **Duplicates** (storage panel). Finds files that are byte-for-byte identical across all accounts, shows how much space they waste, and deletes extra copies (to the trash).

## Phone backup (iPhone)

Back up new photos and videos from your iPhone gallery with one tap. In the storage panel choose **Phone backup**, then **Create a key for this phone**. Copy the addresses and the key, and follow the steps shown to build a **DrivePool backup** shortcut and add it to your Home Screen.

- Each tap asks DrivePool when your last backup was, then uploads every photo and video taken since then (the first time: the last 30 days).
- Files go to **Phone backup / year-month** (by the date taken), spread across your accounts like any upload. Anything already backed up is skipped.
- The key can only add files to Phone backup; it cannot see, download or delete anything. Remove it from the same box if the phone is lost.
- Videos over 95 MB are refused (Cloudflare's free plan limit); upload those in DrivePool.
- If you later want it to run by itself, add an Automation in the Shortcuts app that runs the shortcut.

## Face ID lock

In the storage panel, choose **Face ID lock** (it says Touch ID, fingerprint or Windows Hello on other devices), then **Set up … on this device**. From then on that device:

- unlocks DrivePool with Face ID instead of the password (the password always works too);
- locks itself after 5 minutes without use, and asks again when you come back.

Devices that only use the password keep working as before. A device can be removed from the same box, for example if a phone is lost.

## Google Photos

Google does not let outside apps browse a whole Google Photos library, so DrivePool offers two ways in (the **Google Photos** button in the storage panel, or the menu next to each account):

- **Open Google Photos** opens photos.google.com for that account in a new tab.
- **View here** opens Google's photo picker. The photos and videos you choose appear in DrivePool with thumbnails, zoom and download. Google only allows this for about an hour; after that, pick them again. Nothing is copied, so no extra space is used.

One-time setup for **View here**:

1. In Google Cloud Console, search for **Google Photos Picker API** and click **Enable**.
2. Deploy the new version (`npm run deploy`).
3. In DrivePool, choose **View here** for each account. The first time, it sends you to Google: pick the same account and tick the Google Photos box.

## Things to know

- **A file has to fit inside one account.** With 15 GB accounts no single file can be larger than the free space of your emptiest account. Files are not split across accounts.
- **Usable space is less than 15 GB each.** Every account shares its space with its own Gmail and Google Photos.
- **Deleting moves to trash.** Space comes back after you empty that account's trash (the menu next to each account).
- **Google Docs, Sheets and Slides** take no space and open in Google instead of downloading.
- **"Shared with me" files** are not listed, only each account's own My Drive.
- **Keep another copy of anything important.** Google's terms discourage using several free accounts to get around storage limits, and could restrict an account.
- **Use a long password.** It is the only thing between the internet and all connected Drives. Sign-in attempts are limited to 10 a minute, and changing the password signs every device out.

## How it is built

| Part | What it does |
| --- | --- |
| `src/index.js` | Cloudflare Worker: password session, Google sign-in for each account, merged listing, folders, rename, move, trash, download streaming |
| `public/` | The interface (plain HTML, CSS and JavaScript, no build step) |
| `wrangler.jsonc` | Cloudflare settings: the KV store for account tokens and the sign-in rate limit |

Uploads go directly from your browser to Google in 16 MB pieces and resume after a dropped connection, so large files do not pass through Cloudflare. Downloads are streamed through the Worker so they work as ordinary links.
