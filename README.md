# UHC Claim PDF Runner

This unpacked Chrome extension automates the UHC claims results page.

It does the following:

1. Reads the visible claims table.
2. Tracks total results from text like `Showing 1 - 10 of 53 results`.
3. Opens claim-number links when the claim number is clickable.
4. Skips rows where the claim number is plain text.
5. Clicks `Print / Generate a Reference Number`.
6. Clicks `Save as PDF`.
7. Renames the PDF download to `UHC Claims/Claim<claim number>.pdf`.
8. Goes back to the results table and continues through later pages.

The extension can also take an optional CSV export. If you pick a CSV file in the popup, it looks for a `Claim number` column and only processes those claim numbers. If no CSV is selected, it processes every result row it can reach from the current table and skips rows without a link.

## Load In Chrome

1. Open `chrome://extensions`.
2. Turn on `Developer mode`.
3. Click `Load unpacked`.
4. Select the cloned or extracted `UHC-Remit-Portal-Extension` folder that contains `manifest.json`.

## Run

1. Open the UHC claims results tab.
2. Make sure the table is showing the results you want.
3. Click the extension icon.
4. Leave the CSV field empty to process all table results.
5. Click `Start`.

The popup delay fields are real waits:

- `Wait after claim opens, ms` runs after the claim detail page and print button are detected.
- `Wait after PDF click, ms` runs after clicking UHC's `Save as PDF` button.
- `Wait after results return, ms` runs after the extension is back on the results page and the original page number is restored.

Each delay defaults to `10000` ms.

Downloads should appear in Chrome's downloads folder under:

```text
UHC Claims/ClaimRC3002471700.pdf
```

## Notes

- Chrome extensions cannot control the macOS print dialog. This extension assumes UHC's own `Save as PDF` button creates a normal browser download.
- Keep the UHC tab open and active while the run is working.
- If UHC changes button labels or table structure, the selectors in `content.js` are the first place to update.
- After changing extension files, reload the extension in `chrome://extensions` and refresh the UHC claims results tab before running again. Chrome can keep an older injected copy alive inside an already-open tab.
