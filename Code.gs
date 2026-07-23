/**
 * Bobby's Beans — Google Apps Script backend for the roast log.
 *
 * WHAT'S NEW (country/farm split):
 *  - The sheet gains two columns, "Country" and "Farm" (added automatically on
 *    the first request after you deploy this version — or run ensureHeaders()).
 *  - New saves write country + farm (plus the combined Origin, kept for
 *    backwards compatibility).
 *  - Run migrateOrigins() ONCE (from the Apps Script editor: pick the function
 *    in the toolbar dropdown and press Run) to go back and split every existing
 *    row's Origin into the new Country / Farm columns.
 *
 * HOW TO UPDATE YOUR LIVE SCRIPT:
 *  1. Open your spreadsheet → Extensions → Apps Script.
 *  2. Replace the contents of Code.gs with this file. Save.
 *  3. Run migrateOrigins once (authorize when asked). Check the sheet.
 *  4. Deploy → Manage deployments → ✏️ Edit → Version: "New version" → Deploy.
 *     (The web app URL stays the same, so the app keeps working.)
 */

// Storage order for brand-new sheets; existing sheets keep their own column
// order — columns are matched by header name, and missing ones are appended.
var FIELDS = [
  "savedAt","date","country","farm","origin","process","preheated",
  "green","roasted",
  "p1temp","p1dur","p2temp","p2dur","p3temp","p3dur","p4temp","p4dur",
  "fcMin","scMin","rating","favorite","notes"
];

var HEADER_LABELS = {
  savedAt:"Saved at", date:"Date", country:"Country", farm:"Farm",
  origin:"Origin", process:"Process", preheated:"Preheated",
  green:"Green (g)", roasted:"Roasted (g)",
  p1temp:"P1 Temp", p1dur:"P1 Dur", p2temp:"P2 Temp", p2dur:"P2 Dur",
  p3temp:"P3 Temp", p3dur:"P3 Dur", p4temp:"P4 Temp", p4dur:"P4 Dur",
  fcMin:"FC (min)", scMin:"SC (min)", rating:"Rating", favorite:"Favorite",
  notes:"Notes"
};

// Header text → field key. Headers are normalized (lowercased, non-alphanumerics
// stripped) before lookup, so "Saved at", "saved_at" and "SavedAt" all match.
var HEADER_ALIASES = {
  savedAt:["savedat","timestamp","saved"],
  date:["date","roastdate"],
  country:["country"],
  farm:["farm","farmregion","region","lot","farmlot"],
  origin:["origin","bean","coffee"],
  process:["process"],
  preheated:["preheated","preheatedunit","preheat"],
  green:["green","greeng","greenin","greening","greenweight"],
  roasted:["roasted","roastedg","roastedout","roastedoutg","roastedweight"],
  p1temp:["p1temp","phase1temp","dryingtemp"],
  p1dur:["p1dur","phase1dur","p1duration","dryingdur","dryingduration"],
  p2temp:["p2temp","phase2temp","roastingtemp"],
  p2dur:["p2dur","phase2dur","p2duration","roastingdur","roastingduration"],
  p3temp:["p3temp","phase3temp","developingtemp","developmenttemp"],
  p3dur:["p3dur","phase3dur","p3duration","developingdur","developingduration"],
  p4temp:["p4temp","phase4temp","additionaltemp"],
  p4dur:["p4dur","phase4dur","p4duration","additionaldur","additionalduration"],
  fcMin:["fcmin","firstcrack","firstcrackmin","fc"],
  scMin:["scmin","secondcrack","secondcrackmin","sc"],
  rating:["rating","stars"],
  favorite:["favorite","fav","favourite"],
  notes:["notes","note","tastingnotes"]
};

// Multi-word names first so "Costa Rica Tarrazú" doesn't split after "Costa".
var COUNTRIES = [
  "Costa Rica","El Salvador","Papua New Guinea","Dominican Republic","DR Congo",
  "Democratic Republic of Congo","Ivory Coast","Puerto Rico","East Timor",
  "Ethiopia","Kenya","Colombia","Brazil","Guatemala","Honduras","Nicaragua","Panama",
  "Peru","Bolivia","Ecuador","Mexico","Rwanda","Burundi","Tanzania","Uganda","Malawi",
  "Zambia","Zimbabwe","Cameroon","Yemen","Indonesia","Sumatra","Java","Sulawesi","Bali",
  "India","Vietnam","Myanmar","Thailand","Laos","China","Philippines","Nepal",
  "Hawaii","Jamaica","Cuba","Haiti","Timor"
];

function parseOrigin_(origin) {
  var s = String(origin || "").trim();
  if (!s) return { country: "", farm: "" };
  var lower = s.toLowerCase();
  for (var i = 0; i < COUNTRIES.length; i++) {
    var c = COUNTRIES[i], cl = c.toLowerCase();
    if (lower === cl) return { country: c, farm: "" };
    if (lower.indexOf(cl + " ") === 0) return { country: c, farm: s.slice(c.length).trim() };
  }
  var sp = s.indexOf(" ");
  return sp < 0 ? { country: s, farm: "" } : { country: s.slice(0, sp), farm: s.slice(sp + 1).trim() };
}

function norm_(s) { return String(s || "").toLowerCase().replace(/[^a-z0-9]/g, ""); }

function getSheet_() {
  return SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
}

/**
 * Returns {sheet, cols} where cols maps field key → 1-based column number.
 * Creates the header row on an empty sheet; appends any missing columns
 * (this is what adds Country and Farm to an existing sheet).
 */
function ensureHeaders() {
  var sheet = getSheet_();
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(FIELDS.map(function (f) { return HEADER_LABELS[f]; }));
  }
  var lastCol = sheet.getLastColumn();
  var headers = lastCol > 0 ? sheet.getRange(1, 1, 1, lastCol).getValues()[0] : [];
  var cols = {};
  headers.forEach(function (h, i) {
    var n = norm_(h);
    if (!n) return;
    for (var key in HEADER_ALIASES) {
      if (cols[key]) continue;
      if (norm_(key) === n || HEADER_ALIASES[key].indexOf(n) >= 0) { cols[key] = i + 1; break; }
    }
  });
  // append columns for any fields the sheet doesn't have yet
  FIELDS.forEach(function (key) {
    if (!cols[key]) {
      var col = sheet.getLastColumn() + 1;
      sheet.getRange(1, col).setValue(HEADER_LABELS[key]);
      cols[key] = col;
    }
  });
  // keep savedAt as literal text so it round-trips exactly (it's the row's id)
  sheet.getRange(1, cols.savedAt, sheet.getMaxRows(), 1).setNumberFormat("@");
  return { sheet: sheet, cols: cols };
}

/** ONE-TIME MIGRATION: split legacy combined Origin values into Country + Farm. */
function migrateOrigins() {
  var h = ensureHeaders(), sheet = h.sheet, cols = h.cols;
  var last = sheet.getLastRow();
  var changed = 0;
  for (var row = 2; row <= last; row++) {
    var country = sheet.getRange(row, cols.country).getValue();
    var origin = sheet.getRange(row, cols.origin).getValue();
    if (String(country || "").trim() !== "" || String(origin || "").trim() === "") continue;
    var p = parseOrigin_(origin);
    sheet.getRange(row, cols.country).setValue(p.country);
    sheet.getRange(row, cols.farm).setValue(p.farm);
    changed++;
  }
  Logger.log("migrateOrigins: split " + changed + " row(s). Origin column left untouched.");
}

function findRow_(sheet, cols, savedAt) {
  if (!savedAt) return -1;
  var last = sheet.getLastRow();
  if (last < 2) return -1;
  var vals = sheet.getRange(2, cols.savedAt, last - 1, 1).getValues();
  var want = String(savedAt).slice(0, 19);
  for (var i = 0; i < vals.length; i++) {
    if (String(vals[i][0]).slice(0, 19) === want) return i + 2;
  }
  return -1;
}

function writeRow_(sheet, cols, row, d) {
  FIELDS.forEach(function (key) {
    var v = d[key];
    sheet.getRange(row, cols[key]).setValue(v == null ? "" : v);
  });
}

/* ---------- web app entry points ---------- */

function doPost(e) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var d = JSON.parse(e.postData.contents);
    var h = ensureHeaders(), sheet = h.sheet, cols = h.cols;

    if (d.action === "delete") {
      var row = findRow_(sheet, cols, d.savedAt);
      if (row > 0) sheet.deleteRow(row);
      return ContentService.createTextOutput(JSON.stringify({ status: "ok" }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    if (d.action === "favorite") {
      var row2 = findRow_(sheet, cols, d.savedAt);
      if (row2 > 0) sheet.getRange(row2, cols.favorite).setValue(d.value === true);
      return ContentService.createTextOutput(JSON.stringify({ status: "ok" }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    // fill in country/farm from a combined origin (or vice versa) so the sheet
    // stays consistent whichever version of the app posted the data
    if (!d.country && d.origin) {
      var p = parseOrigin_(d.origin);
      d.country = p.country; d.farm = d.farm || p.farm;
    }
    if (!d.origin) d.origin = [d.country, d.farm].filter(Boolean).join(" ");

    if (d.action === "update") {
      var row3 = findRow_(sheet, cols, d.savedAt);
      if (row3 > 0) {
        var keep = d.savedAt;                      // the row id never changes on update
        d.savedAt = keep;
        writeRow_(sheet, cols, row3, d);
      }
      return ContentService.createTextOutput(JSON.stringify({ status: "ok" }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    // append a new roast; the client's timestamp becomes the row's stable id,
    // which the app reads back to confirm the save actually landed
    d.savedAt = d.timestamp || new Date().toISOString();
    writeRow_(sheet, cols, sheet.getLastRow() + 1, d);
    return ContentService.createTextOutput(JSON.stringify({ status: "ok" }))
      .setMimeType(ContentService.MimeType.JSON);

  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ status: "error", message: String(err) }))
      .setMimeType(ContentService.MimeType.JSON);
  } finally {
    lock.releaseLock();
  }
}

function doGet(e) {
  var payload;
  try {
    var h = ensureHeaders(), sheet = h.sheet, cols = h.cols;
    var last = sheet.getLastRow();
    var roasts = [];
    if (last >= 2) {
      var width = sheet.getLastColumn();
      var vals = sheet.getRange(2, 1, last - 1, width).getValues();
      vals.forEach(function (rowVals) {
        var r = {};
        FIELDS.forEach(function (key) { r[key] = rowVals[cols[key] - 1]; });
        // computed, so old and new rows both get them without extra columns
        var durs = [r.p1dur, r.p2dur, r.p3dur, r.p4dur].filter(function (x) { return x !== "" && x != null; });
        r.totalMin = durs.length
          ? Math.round(durs.reduce(function (a, b) { return a + Number(b); }, 0) * 10) / 10 : null;
        r.loss = (r.green && r.roasted && Number(r.roasted) <= Number(r.green))
          ? Math.round((Number(r.green) - Number(r.roasted)) / Number(r.green) * 1000) / 10 : null;
        roasts.push(r);
      });
    }
    payload = { status: "ok", roasts: roasts };
  } catch (err) {
    payload = { status: "error", message: String(err) };
  }
  var json = JSON.stringify(payload);
  var cb = e && e.parameter && e.parameter.callback;
  if (cb) {
    // JSONP: the app loads this as a <script> because CORS blocks reading a plain fetch
    return ContentService.createTextOutput(cb + "(" + json + ")")
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(json).setMimeType(ContentService.MimeType.JSON);
}
