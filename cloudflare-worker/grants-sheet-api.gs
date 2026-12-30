/**
 * NGOHUB — Standalone Google Apps Script for Live Grants Feed
 * ============================================================
 * Deploy this as a STANDALONE script on https://script.google.com
 * using the Google Sheet owner's account (Execute as: Me, Access: Anyone).
 *
 * SECURITY GUARANTEES:
 * 1. Completely separate from the sheet's built-in automation script.
 * 2. Reads ONLY columns A:N (14 safe columns) from the "المنح_المفتوحة" tab.
 * 3. Never accesses "الإعدادات" (GEMINI_API_KEY), "سجل العمليات",
 *    "مصادر المتابعة", Calendar columns, or Hash columns.
 * 4. Protected by GRANTS_API_SECRET stored in Script Properties.
 *
 * SETUP:
 * 1. Create a new project at https://script.google.com
 * 2. Paste this code.
 * 3. Go to Project Settings -> Script Properties -> Add:
 *    - Property: GRANTS_API_SECRET
 *    - Value: <strong random secret, matching Cloudflare Worker secret>
 * 4. Deploy -> New deployment -> Web app -> Execute as: Me -> Who has access: Anyone.
 * 5. Copy the Web App URL into Cloudflare Worker secret GRANTS_SHEET_API_URL.
 */

const SPREADSHEET_ID = '1swntPZiM3Rd5Y9g1g0Xlg9xaKJa42sv-mJHQ3LVzNTk';
const SHEET_NAME = 'المنح_المفتوحة';
const SAFE_COL_COUNT = 14; // Columns A:N only

function doGet(e) {
  try {
    const props = PropertiesService.getScriptProperties();
    const expectedSecret = props.getProperty('GRANTS_API_SECRET');
    const providedToken = (e && e.parameter && e.parameter.token) ? String(e.parameter.token).trim() : '';

    if (!expectedSecret || providedToken !== expectedSecret) {
      return jsonOut({ ok: false, error: 'Unauthorized' });
    }

    const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
    const sheet = ss.getSheetByName(SHEET_NAME);
    if (!sheet) {
      return jsonOut({ ok: false, error: 'Sheet not found: ' + SHEET_NAME });
    }

    const lastRow = sheet.getLastRow();
    if (lastRow < 2) {
      return jsonOut({ ok: true, updatedAt: new Date().toISOString(), rows: [] });
    }

    // Read strictly A1:N{lastRow} as display strings
    const values = sheet.getRange(1, 1, lastRow, SAFE_COL_COUNT).getDisplayValues();
    const headers = values[0].map(function (h, idx) {
      const clean = String(h || '').trim();
      return clean || ('col_' + (idx + 1));
    });

    const rows = [];
    for (var r = 1; r < values.length; r++) {
      var rowArr = values[r];
      var hasAnyValue = rowArr.some(function (cell) {
        return String(cell || '').trim() !== '';
      });
      if (!hasAnyValue) continue;

      var obj = {};
      for (var c = 0; c < SAFE_COL_COUNT; c++) {
        obj[headers[c]] = String(rowArr[c] || '').trim();
      }
      obj._rowNumber = r + 1;
      rows.push(obj);
    }

    return jsonOut({
      ok: true,
      updatedAt: new Date().toISOString(),
      count: rows.length,
      rows: rows
    });
  } catch (err) {
    return jsonOut({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}

function jsonOut(payload) {
  return ContentService
    .createTextOutput(JSON.stringify(payload))
    .setMimeType(ContentService.MimeType.JSON);
}
