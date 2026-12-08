# Priority Deck v2 – offline PWA for iPhone / iPad

## What's new in v2
- **Day / Night mode**: use the ☀︎ / ☾ button in the top bar, or choose **⋯ → Appearance → Day / Night / Auto** (Auto follows the device).
- **Excel input**: **Initiate data** now reads an `.xlsx` file with the columns `label, location, block, layer1, layer2`.
- **Label only**: only the label is shown in Slides and List.
- **Filter (List mode)**: tap **Filter** to open a pop-up with one dropdown per column (Location, Block, Layer 1, Layer 2). Each dropdown lists that column's distinct values and their counts. Use one filter or several together. Remove a filter with the ✕ on its chip.
- **Notes**: every item has a `note` that starts empty. In List mode it appears next to the label; in Slides it appears under the label in lighter text. Edit it with ✎ in either mode. Notes are saved on the device immediately.
- **Updating from v1**: data from v1 (plain-text items) is converted automatically the first time v2 opens. The old text becomes the label.

## Files
| File | Purpose |
|---|---|
| `index.html` | App page |
| `styles.css` | Look and feel (Day and Night themes) |
| `app.js` | All logic: storage, modes, drag-and-drop, filter, notes, backups |
| `xlsx-reader.js` | Built-in Excel reader (no internet needed, iOS 16.4+) |
| `sw.js` | Offline cache. **Bump `VERSION` after every change.** |
| `manifest.webmanifest`, `icons/` | Install settings and icons |
| `sample-items.xlsx` | Template with example rows and a "How to use" sheet |

## Excel file rules
1. The **first sheet** is read. Its header row must contain `label`. Variations such as "Layer 1", "Layer_1", or "LAYER1" are recognised.
2. Each row after the header is one item. Row order sets the priority, so the first data row is priority 1.
3. Rows without a label are skipped. Other columns can be blank and show as "(blank)" in the filter.
4. Save as `.xlsx`. Old `.xls` and `.csv` files are not supported.
5. Notes are not imported. Every Initiate starts with empty notes, but the previous data, notes included, is backed up first.

## Behaviour notes
- The filter only affects List mode. Slides always show every active item.
- While a filter is on, dragging reorders the visible items among themselves. Hidden items keep their positions.
- Typing a priority number always means the position in the **full** list.

## Test locally
```
cd priority-pwa
python -m http.server 8000      # Windows: py -m http.server 8000
```
Open http://localhost:8000. Don't open `index.html` directly from the folder.

## Deploy the update (if v1 is already on GitHub Pages)
1. In the repository, select **Add file → Upload files** and upload **all** files from this folder, including the new `xlsx-reader.js` and `sample-items.xlsx`. You can delete the old `sample-items.txt`. Select **Commit changes**.
2. Wait 1–2 minutes. On each device, open the app **while online**, wait for **"A new version is available"**, and tap **Reload**. If the banner doesn't appear, close the app completely and open it again.
3. Check **⋯** shows `App 2.0.0 · cache v2.0.0`.
4. **Before** loading Excel data, export your v1 data from **⋯ → Export current data** if you want to keep it.

## First-time install
Host the files over HTTPS (for example GitHub Pages: **Settings → Pages → Deploy from branch `main` / root**). Then on each device:
1. Open the URL in Safari and tap **Share → Add to Home Screen**.
2. Open the app from the icon once while online. Close it and open it again.
3. Tap **⋯** and check that **Offline ready ✓** is shown.
4. Load data **inside the installed app**.

## Keeping data safe
- Don't delete the Home Screen icon. Deleting it deletes the app's data.
- Export regularly with **⋯ → Export current data → Save to Files**. The JSON export includes notes.
- Restore with **⋯ → Restore from a backup file**.
- Each device has its own data, and data belongs to the exact URL.
