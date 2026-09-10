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
 * This version matches columns by HEADER NAME (not fixed position), so it works
 * no matter what order your existing sheet's columns are in, and it appends any
 * columns it's missing. That's what makes adding Country/Farm to an existing
 * sheet safe. Removed roast phases arrive as the string "N/A" and are stored
 * verbatim so a skipped step stays distinguishable from a blank one.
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
// Aliases also cover the older sheet's labels ("P1 Min", "Loss %", etc.).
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
  p1dur:["p1dur","p1min","phase1dur","dryingdur","dryingduration"],
  p2temp:["p2temp","phase2temp","roastingtemp"],
  p2dur:["p2dur","p2min","phase2dur","roastingdur","roastingduration"],
  p3temp:["p3temp","phase3temp","developingtemp","developmenttemp"],
  p3dur:["p3dur","p3min","phase3dur","developingdur","developingduration"],
  p4temp:["p4temp","phase4temp","additionaltemp"],
  p4dur:["p4dur","p4min","phase4dur","additionaldur","additionalduration"],
  fcMin:["fcmin","firstcrack","firstcrackmin","fc"],
  scMin:["scmin","secondcrack","secondcrackmin","sc"],
  rating:["rating","stars"],
  favorite:["favorite","fav","favourite","favorited","favourited"],
  notes:["notes","note","tastingnotes"]
};

// Derived columns the OLD backend maintained, and that we write again on every
// save/update (see writeDerived_) so the sheet reads correctly on its own.
// Reading prefers the stored value over recomputing — so times/loss keep
// showing even when a per-phase cell isn't a clean number. Mapped by header
// name only: these are never appended, so a sheet without them just skips them.
var EXTRA_ALIASES = {
  totalMin:["totalmin","total","totalminutes","totaltime"],
  loss:["loss","lossp","losspct","weightloss","weightlosspct"],
  dtr:["dtr","dtrp","developmentratio","devratio"]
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
function isNum_(x) { return typeof x === "number" && isFinite(x); }
// numeric value of a cell, or NaN — treats blank as absent (Number("") is 0, not NaN)
function numCell_(v) { if (v === "" || v == null) return NaN; var n = Number(v); return isFinite(n) ? n : NaN; }

// The original backend stored roasts on a sheet named "Roasts". Prefer that by
// NAME (falling back to the first tab) so we never read the wrong tab if the
// spreadsheet has more than one — reading the wrong tab would look like every
// row lost its favorite/times.
var SHEET_NAME = "Roasts";
function getSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  return ss.getSheetByName(SHEET_NAME) || ss.getSheets()[0];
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
    sheet.getRange(1, 1, 1, FIELDS.length).setFontWeight("bold");
    sheet.setFrozenRows(1);
  }
  var lastCol = sheet.getLastColumn();
  var headers = lastCol > 0 ? sheet.getRange(1, 1, 1, lastCol).getValues()[0] : [];
  var cols = {};
  headers.forEach(function (h, i) {
    var nm = norm_(h);
    if (!nm) return;
    for (var key in HEADER_ALIASES) {
      if (cols[key]) continue;
      if (norm_(key) === nm || HEADER_ALIASES[key].indexOf(nm) >= 0) { cols[key] = i + 1; break; }
    }
    // read-only extras (stored total/loss/dtr from the old backend); mapped, never appended
    for (var ek in EXTRA_ALIASES) {
      if (cols[ek]) continue;
      if (norm_(ek) === nm || EXTRA_ALIASES[ek].indexOf(nm) >= 0) { cols[ek] = i + 1; break; }
    }
  });
  // append columns for any fields the sheet doesn't have yet (e.g. Country/Farm)
  FIELDS.forEach(function (key) {
    if (!cols[key]) {
      var col = sheet.getLastColumn() + 1;
      sheet.getRange(1, col).setValue(HEADER_LABELS[key]).setFontWeight("bold");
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
    var v = vals[i][0];
    var key = (v instanceof Date) ? v.toISOString() : String(v);
    if (key.slice(0, 19) === want) return i + 2;
  }
  return -1;
}

function writeRow_(sheet, cols, row, d) {
  FIELDS.forEach(function (key) {
    var v = d[key];
    sheet.getRange(row, cols[key]).setValue(v == null ? "" : v);
  });
}

/**
 * Loss %, total minutes and DTR % for a roast, using the same rules the app
 * shows on the Finish tab. Anything that can't be computed comes back as ""
 * so the cell reads blank instead of a misleading 0 — note Number("") is 0,
 * which is why every value goes through numCell_ first. Skipped phases arrive
 * as "N/A" and drop out of the total.
 */
function derived_(d) {
  var g = numCell_(d.green), ro = numCell_(d.roasted);
  var loss = (isNum_(g) && isNum_(ro) && g > 0 && ro <= g) ? (g - ro) / g * 100 : "";

  var durs = [d.p1dur, d.p2dur, d.p3dur, d.p4dur].map(numCell_).filter(isNum_);
  var total = durs.length ? durs.reduce(function (a, b) { return a + b; }, 0) : "";

  var dtr = "";
  var fc = numCell_(d.fcMin), p3 = numCell_(d.p3dur);
  if (isNum_(total) && total > 0) {
    if (isNum_(fc))      dtr = Math.max(0, total - fc) / total * 100;
    else if (isNum_(p3)) dtr = p3 / total * 100;
  }
  return { loss: round_(loss), totalMin: round_(total), dtr: round_(dtr) };
}

function round_(n) { return (n === "" || n == null) ? "" : Math.round(n * 10) / 10; }

// Write the derived columns, but only where the sheet actually has them —
// these are never appended, so a sheet without a Loss % column just skips it.
function writeDerived_(sheet, cols, row, d) {
  var v = derived_(d);
  ["loss", "totalMin", "dtr"].forEach(function (key) {
    if (cols[key]) sheet.getRange(row, cols[key]).setValue(v[key]);
  });
}

/* ---------- web app entry points ---------- */

function doPost(e) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var d = JSON.parse(e.postData.contents);
    var h = ensureHeaders(), sheet = h.sheet, cols = h.cols;

    if (d.action === "delete") {
      var row = findRow_(sheet, cols, d.savedAt);
      if (row > 0) sheet.deleteRow(row);
      return json_({ status: "ok" });
    }

    if (d.action === "favorite") {
      var row2 = findRow_(sheet, cols, d.savedAt);
      if (row2 > 0) sheet.getRange(row2, cols.favorite).setValue(d.value === true);
      return json_({ status: "ok" });
    }

    // keep country/farm and the combined origin consistent whichever version
    // of the app posted the data
    if (!d.country && d.origin) {
      var p = parseOrigin_(d.origin);
      d.country = p.country; d.farm = d.farm || p.farm;
    }
    if (!d.origin) d.origin = [d.country, d.farm].filter(function (x) { return x; }).join(" ");

    if (d.action === "update") {
      var row3 = findRow_(sheet, cols, d.savedAt);
      if (row3 > 0) {
        writeRow_(sheet, cols, row3, d);               // d.savedAt is the original id, kept as-is
        writeDerived_(sheet, cols, row3, d);
      }
      return json_({ status: "ok" });
    }

    // append a new roast; the client's timestamp becomes the row's stable id,
    // which the app reads back to confirm the save actually landed
    d.savedAt = d.timestamp || new Date().toISOString();
    var newRow = sheet.getLastRow() + 1;
    writeRow_(sheet, cols, newRow, d);
    writeDerived_(sheet, cols, newRow, d);
    return json_({ status: "ok" });

  } catch (err) {
    return json_({ status: "error", message: String(err) });
  } finally {
    lock.releaseLock();
  }
}

function doGet(e) {
  var callback = e && e.parameter ? e.parameter.callback : null;
  if (callback && !/^[A-Za-z0-9_]+$/.test(callback)) callback = null;  // echo only safe names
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
        // total time: prefer the stored "Total Min" column (the old backend kept
        // it) so times keep showing even if a per-phase cell isn't a clean number;
        // fall back to summing the phases, skipping "N/A" (Number("N/A") = NaN)
        var storedTotal = cols.totalMin ? numCell_(rowVals[cols.totalMin - 1]) : NaN;
        if (isNum_(storedTotal)) {
          r.totalMin = Math.round(storedTotal * 10) / 10;
        } else {
          var durs = [r.p1dur, r.p2dur, r.p3dur, r.p4dur].map(numCell_).filter(isNum_);
          r.totalMin = durs.length
            ? Math.round(durs.reduce(function (a, b) { return a + b; }, 0) * 10) / 10 : null;
        }
        // weight loss: prefer stored column, else recompute from green/roasted
        var storedLoss = cols.loss ? numCell_(rowVals[cols.loss - 1]) : NaN;
        if (isNum_(storedLoss)) {
          r.loss = Math.round(storedLoss * 10) / 10;
        } else {
          var g = numCell_(r.green), ro = numCell_(r.roasted);
          r.loss = (isNum_(g) && isNum_(ro) && g > 0 && ro <= g)
            ? Math.round((g - ro) / g * 1000) / 10 : null;
        }
        roasts.push(r);
      });
    }
    payload = { status: "ok", roasts: roasts.reverse() };   // newest first
  } catch (err) {
    payload = { status: "error", message: String(err) };
  }
  return reply_(payload, callback);
}

function reply_(obj, callback) {
  var body = JSON.stringify(obj);
  if (callback) {
    // JSONP: the app loads this as a <script> because CORS blocks reading a plain fetch
    return ContentService.createTextOutput(callback + "(" + body + ")")
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(body).setMimeType(ContentService.MimeType.JSON);
}

function json_(obj) { return reply_(obj, null); }
