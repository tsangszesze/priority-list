# Priority Deck – offline PWA for iPhone / iPad

## Files
| File | Purpose |
|---|---|
| `index.html` | App page |
| `styles.css` | Look and feel (light and dark mode) |
| `app.js` | All logic: IndexedDB storage, slide and list modes, drag-and-drop, disable/enable, initiate, backups |
| `sw.js` | Service worker that caches the app for offline use |
| `manifest.webmanifest` | Install settings (name, icon, standalone mode) |
| `icons/` | Home Screen icons |
| `sample-items.txt` | Example input file |

## 1. Test on your computer (optional)
Service workers don't run from `file://`, so don't double-click `index.html`.
```
cd priority-pwa
python -m http.server 8000      # Windows: py -m http.server 8000
```
Open http://localhost:8000 in Edge, Chrome, or Safari.

## 2. Host it over HTTPS (GitHub Pages example)
1. Sign in at github.com and select **New repository**. Name it `priority-deck`, make it **Public**, and select **Create**.
2. Select **Add file → Upload files**. Drag in the *contents* of this folder: `index.html` must be at the top level, and the `icons` folder must be included. Then select **Commit changes**.
3. Go to **Settings → Pages → Build and deployment**. Set Source to **Deploy from a branch**, Branch to `main`, and folder to `/ (root)`. Select **Save**.
4. After about 1–2 minutes, the app is live at `https://<your-username>.github.io/priority-deck/`.

Only the app code is public. Your item data never leaves the device.

## 3. Install on each iPhone/iPad
1. Open the URL in **Safari**.
2. Tap **Share → Add to Home Screen**. Make sure **Open as Web App** is on, then tap **Add**.
3. Open the app **from the Home Screen icon** while online. Wait about 5 seconds, then close it and open it again.
4. Tap **⋯** and check that **Installed app = Yes** and **Offline ready = Yes ✓**.
5. Turn on Airplane mode and open the app again to confirm it works offline.

## 4. Load your data (inside the installed app)
1. Save your `.txt` file (UTF-8) to the **Files** app, for example On My iPhone, iCloud Drive, or OneDrive.
2. In the app, go to **⋯ → Initiate data from .txt…**, pick the file, and confirm.
3. Format: separate items with new lines and/or commas. The first item gets priority 1. Items can't contain commas.

## 5. Keep the data safe
- Never delete the Home Screen icon. Deleting it deletes the app's data.
- Every week, and before any big change, go to **⋯ → Export current data** and choose **Save to Files**.
- To recover, go to **⋯ → Restore from a backup file**. Each Initiate or Restore also keeps an automatic backup inside the app.
- Each device has its own data. There's no sync between your iPhone and iPad, but you can move data with Export → Restore.
- Keep the same URL. Data belongs to the exact web address, so a new host or URL starts with an empty app. Use Export/Restore to move data.

## 6. Updating the app later
1. Edit the files.
2. Change `VERSION` in `sw.js` (for example to `v1.0.1`) and `APP_VERSION` in `app.js`.
3. Upload the changed files to the repository.
4. Open the app online. When the **"A new version is available → Reload"** banner appears, tap it. Your data is not affected.
5. Never rename `DB_NAME`. If you change the data structure, raise `DB_VERSION` and migrate the data in `onupgradeneeded`.

## Data rules implemented
- Enabled items have priority 1..n. A disabled item becomes `-original`, for example 5 → -5, and is listed last.
- Re-enabling an item puts it back at its original number. If that slot is taken, the items from that position onward move down by one.
- Drag-and-drop or typing a priority renumbers the active items 1..n.
- Disabling the item currently shown in slide mode moves straight to the next item.
- Every change is saved to IndexedDB immediately in one transaction, so a change is either fully saved or not saved at all. The "Saved on device ✓" message confirms the save.
