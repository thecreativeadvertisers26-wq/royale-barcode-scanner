/**
 * ROYALE GROUP — Furniture Barcode Scanner Google Sheets Backend (Apps Script)
 *
 * Setup:
 * 1. Open your Google Sheet (with your product catalog tab, e.g. "Products" or "Scanner_Catalog",
 *    or import backend/Royale_Group_Samalkha_Catalog.csv into a sheet).
 * 2. Go to Extensions -> Apps Script, paste this entire file, and Save.
 * 3. Click Deploy -> New deployment -> Web app:
 *    - Execute as: Me
 *    - Who has access: Anyone
 * 4. Copy the Web App URL (ends with /exec) and paste it into the website's "Sheet Sync" tab.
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
    if (sheet && sheet.getLastRow() >= 2) return sheet;
  }
  var sheets = ss.getSheets();
  for (var j = 0; j < sheets.length; j++) {
    if (sheets[j].getLastRow() >= 2) return sheets[j];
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

function pick(row, colMap, aliases, fallbackIdx) {
  for (var i = 0; i < aliases.length; i++) {
    var idx = colMap[aliases[i]];
    if (idx !== undefined && idx < row.length) return row[idx];
  }
  if (fallbackIdx !== undefined && fallbackIdx < row.length) return row[fallbackIdx];
  return '';
}

function rowToProduct(row, colMap) {
  var code = String(pick(row, colMap, ['unique_code', 'code', 'sku', 'product_code', 'item_code'], 0) || '').trim().toUpperCase();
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
      return jsonResponse({ ok: false, error: 'Sheet is empty.' }, callback);
    }

    var colMap = buildColumnMap(values[0]);
    var products = [];
    for (var r = 1; r < values.length; r++) {
      var prod = rowToProduct(values[r], colMap);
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
      return jsonResponse({ ok: false, syncedAt: syncedAt, error: 'Product code not found: ' + requestedCode }, callback);
    }

    return jsonResponse({ ok: true, syncedAt: syncedAt, count: products.length, products: products }, callback);
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err && err.message ? err.message : err) }, callback);
  }
}
