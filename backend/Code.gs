/**
 * ROYALE GROUP — Furniture Barcode Scanner Google Sheets Backend (Apps Script)
 *
 * Features:
 * - Reads live rows from "Scanner_Catalog" (or "Products" / active sheet).
 * - If you delete a row in Google Sheet, it is immediately removed from the API response.
 * - If you add a new product row without a Unique Code, Code.gs automatically generates
 *   a permanent Unique Code (e.g. RG-NEW-001) and writes it into Column A so the website
 *   generates its QR code automatically.
 */

var DEFAULT_SPREADSHEET_ID = '1r6iFwQhkNKn_WFykcE4L4N8hb-fI-ugAPY7y7gTTdA0';
var PREFERRED_TABS = ['Scanner_Catalog', 'Products', 'Catalog', 'Sheet1'];

function jsonResponse(obj, callbackName) {
  var json = JSON.stringify(obj);
  if (callbackName && /^[a-zA-Z0-9_$.]+$/.test(callbackName)) {
    return ContentService
      .createTextOutput(callbackName + '(' + json + ');')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService
    .createTextOutput(json)
    .setMimeType(ContentService.MimeType.JSON);
}

function getCatalogSheet(ss) {
  for (var i = 0; i < PREFERRED_TABS.length; i++) {
    var sheet = ss.getSheetByName(PREFERRED_TABS[i]);
    if (sheet && sheet.getLastRow() >= 1) return sheet;
  }
  var sheets = ss.getSheets();
  for (var j = 0; j < sheets.length; j++) {
    if (sheets[j].getLastRow() >= 1) return sheets[j];
  }
  return ss.getActiveSheet();
}

function normalizeHeader(h) {
  return String(h || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
}

function buildColumnMap(headers) {
  var map = {};
  for (var i = 0; i < headers.length; i++) {
    var key = normalizeHeader(headers[i]);
    if (key) map[key] = i;
  }
  return map;
}

function findColIndex(colMap, aliases, fallbackIdx) {
  for (var i = 0; i < aliases.length; i++) {
    if (colMap[aliases[i]] !== undefined) return colMap[aliases[i]];
  }
  return fallbackIdx;
}

function pick(row, colMap, aliases, fallbackIdx) {
  var idx = findColIndex(colMap, aliases, fallbackIdx);
  if (idx !== undefined && idx < row.length) return row[idx];
  return '';
}

function generateNextCode(existingCodes) {
  var n = 1;
  while (true) {
    var padded = ('000' + n).slice(-3);
    var candidate = 'RG-NEW-' + padded;
    if (!existingCodes[candidate]) {
      existingCodes[candidate] = true;
      return candidate;
    }
    n++;
  }
}

function rowToProduct(row, colMap, forcedCode) {
  var code = forcedCode || String(pick(row, colMap, ['unique_code', 'code', 'sku', 'product_code', 'item_code'], 0) || '').trim().toUpperCase();
  if (!code) return null;

  return {
    code: code,
    name: String(pick(row, colMap, ['name', 'product_name', 'title', 'item_name', 'description'], 1) || '').trim(),
    category: String(pick(row, colMap, ['category', 'type', 'group'], 2) || 'Furniture').trim(),
    location: String(pick(row, colMap, ['location', 'branch', 'showroom'], 3) || 'Samalkha').trim(),
    quantity: pick(row, colMap, ['quantity', 'qty', 'stock', 'available_qty'], 4),
    status: String(pick(row, colMap, ['status', 'availability', 'stock_status'], 5) || 'Available').trim(),
    buyingPrice: pick(row, colMap, ['buying_price', 'cost_price', 'purchase_price', 'buying', 'cost'], 6),
    sellingPrice: pick(row, colMap, ['selling_price', 'mrp', 'sale_price', 'price', 'selling'], 7),
    imageUrl: String(pick(row, colMap, ['image_url', 'image', 'photo_url', 'photo'], 8) || '').trim(),
    notes: String(pick(row, colMap, ['notes', 'note', 'remarks'], 9) || '').trim(),
    lastUpdated: String(pick(row, colMap, ['last_updated', 'updated_at'], 10) || '').trim()
  };
}

function doGet(e) {
  var params = (e && e.parameter) || {};
  var callback = params.callback || '';

  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet() || SpreadsheetApp.openById(DEFAULT_SPREADSHEET_ID);
    var sheet = getCatalogSheet(ss);
    var values = sheet.getDataRange().getValues();
    if (!values || values.length < 2) {
      return jsonResponse({ ok: true, syncedAt: '', count: 0, products: [] }, callback);
    }

    var colMap = buildColumnMap(values[0]);
    var codeCol = findColIndex(colMap, ['unique_code', 'code', 'sku', 'product_code', 'item_code'], 0);
    var nameCol = findColIndex(colMap, ['name', 'product_name', 'title', 'item_name', 'description'], 1);

    // Collect existing codes so newly added rows without a code get unique codes without collisions
    var existingCodes = {};
    for (var r0 = 1; r0 < values.length; r0++) {
      var c0 = String((codeCol < values[r0].length ? values[r0][codeCol] : '') || '').trim().toUpperCase();
      if (c0) existingCodes[c0] = true;
    }

    var products = [];
    for (var r = 1; r < values.length; r++) {
      var rawCode = String((codeCol < values[r].length ? values[r][codeCol] : '') || '').trim().toUpperCase();
      var rawName = String((nameCol < values[r].length ? values[r][nameCol] : '') || '').trim();

      // Skip completely blank rows (or deleted rows)
      if (!rawCode && !rawName) continue;

      // Auto-generate a permanent Unique Code if user added a new product name without a code
      if (!rawCode && rawName) {
        rawCode = generateNextCode(existingCodes);
        try {
          sheet.getRange(r + 1, codeCol + 1).setValue(rawCode);
        } catch (_) {}
      }

      var prod = rowToProduct(values[r], colMap, rawCode);
      if (prod) products.push(prod);
    }

    var syncedAt = Utilities.formatDate(new Date(), Session.getScriptTimeZone() || 'Asia/Kolkata', 'dd MMM yyyy, hh:mm a');
    var requestedCode = String(params.code || '').trim().toUpperCase();

    if (requestedCode) {
      for (var p = 0; p < products.length; p++) {
        if (products[p].code === requestedCode) {
          return jsonResponse({ ok: true, syncedAt: syncedAt, product: products[p] }, callback);
        }
      }
      return jsonResponse({ ok: false, notFound: true, syncedAt: syncedAt, error: 'Product code not found: ' + requestedCode }, callback);
    }

    return jsonResponse({ ok: true, syncedAt: syncedAt, count: products.length, products: products }, callback);
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err && err.message ? err.message : err) }, callback);
  }
}
