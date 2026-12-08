# Priority List v2.2 – offline PWA for iPhone / iPad

## What's new in v2.2
- **Day mode uses warm yellow (#FECA7A)** as the main colour: priority badges, selected tabs, primary buttons and the slide card's top edge. Text and outlines use a darker amber (#8A5600) so they stay readable on white. Night mode is unchanged (blue).
- **No coloured left edge** on list rows. Active rows keep a soft tinted background, and disabled rows stay plain grey.
- **Default icon** is now yellow to match. You can still use your own icon with `tools/icon-maker.html`.

## Files
| File | Purpose |
|---|---|
| `index.html`, `styles.css`, `app.js` | The app. Colours are set at the top of `styles.css`. |
| `xlsx-reader.js` | Built-in Excel reader (works offline; iOS 16.4+) |
| `sw.js` | Offline cache. **Bump `VERSION` after every change, including icons.** |
| `manifest.webmanifest`, `icons/` | Install settings and icons |
| `sample-items.xlsx` | Template: label, location, block, layer1, layer2, note |
| `tools/icon-maker.html` | Converts your .ico/.png into the 3 app icons |

## Changing colours later
At the top of `styles.css`, the Day mode block (`:root { … }`) has:
- `--accent` – main fill colour (#feca7a)
- `--accent-ink` – the same hue darkened, used for text and outlines (#8a5600)
- `--on-accent` – text placed on the fill (#3b2600)
- `--accent-soft`, `--row-bg`, `--row-border` – light tints for rows and chips

Night mode has its own block below it. After editing, bump `VERSION` in `sw.js`.

## Deploy this update
1. Upload **all** files to your GitHub repository and commit.
2. On each device, open the app online and tap **Reload** on the update banner. Check that ⋯ shows `App 2.2.0 · cache v2.2.0`.
3. Your data, notes and filters are kept. Nothing needs to be re-imported.

## Excel rules
1. The **first sheet** is read. The header row must contain the column names. Flexible names such as "Item Label" or "Layer 1" are accepted.
2. Each row after the header is one item. Row order sets the priority.
3. `label` is required. Other columns, including `note`, can be blank.
4. Check the preview table in the "Initiate data?" dialog before tapping **Replace data**.

## Your own icon
1. Open `tools/icon-maker.html` in Edge or Chrome, choose your `.ico`, and download the 3 PNGs into `icons/`.
2. Bump `VERSION` in `sw.js` and upload.
3. On each device, **export your data first**. Then remove the Home Screen icon, add the app again from Safari, and restore your data. Removing the icon deletes its data.

## Keeping data safe
- Don't delete the Home Screen icon without exporting first.
- Export regularly with ⋯ → Export current data.
- Each device has its own data, and data belongs to the exact URL.
