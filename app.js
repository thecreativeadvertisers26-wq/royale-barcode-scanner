/* ==========================================================================
   ROYALE GROUP — Furniture Barcode Scanner Application Logic
   Live Google Sheets Sync + Browser Camera Barcode/QR Scanner + Sticker Print
   ========================================================================== */

(function () {
  'use strict';

  const STORAGE_KEYS = {
    scriptUrl: 'rg_script_url_v1',
    pin: 'rg_buying_pin_v1',
    recent: 'rg_recent_scans_v1',
    hideBuying: 'rg_hide_buying_v1'
  };

  // Build local image lookup map from bundled thumbnails (window.ROYALE_IMAGES) so Samalkha photos display even when Sheet Image URL is empty
  const localCatalog = Array.isArray(window.ROYALE_PRODUCTS) ? window.ROYALE_PRODUCTS : [];
  const bundledImages = (window.ROYALE_IMAGES && typeof window.ROYALE_IMAGES === 'object') ? window.ROYALE_IMAGES : {};
  const localImageByCode = {};
  Object.entries(bundledImages).forEach(([k, v]) => {
    if (k && v) localImageByCode[String(k).trim().toUpperCase()] = v;
  });
  localCatalog.forEach(p => {
    const code = p && p.code ? String(p.code).trim().toUpperCase() : '';
    if (code && !localImageByCode[code] && p.image && !String(p.image).startsWith('assets/products/')) {
      localImageByCode[code] = p.image;
    }
  });

  const state = {
    products: localCatalog.map(normalizeProduct),
    byCode: new Map(),
    scriptUrl: '',
    isLive: false,
    lastSyncedAt: null,
    activeProduct: null,
    buyingHidden: localStorage.getItem(STORAGE_KEYS.hideBuying) === 'true',
    pinUnlockedThisSession: false,
    selectedCategory: 'All',
    statusFilter: 'all',
    searchQuery: '',
    stickersSearch: '',
    stickersCategory: 'All',
    selectedCodes: new Set(),
    html5Qr: null,
    isScanning: false,
    cameras: [],
    cameraIndex: 0,
    lastScanText: '',
    lastScanTime: 0
  };

  // ---------- Helpers ----------
  function $(id) { return document.getElementById(id); }

  function escapeHtml(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatINR(val) {
    if (val === '' || val === null || val === undefined) return '';
    const num = Number(String(val).replace(/[₹,\s]/g, ''));
    if (isNaN(num)) return String(val);
    return '₹' + num.toLocaleString('en-IN', { maximumFractionDigits: 2 });
  }

  function toNumber(val) {
    if (val === '' || val === null || val === undefined) return NaN;
    return Number(String(val).replace(/[₹,\s]/g, ''));
  }

  function normalizeProduct(p) {
    const code = String(p.code || '').trim().toUpperCase();
    const imgUrl = String(p.imageUrl || '').trim();
    const fallbackImg = localImageByCode[code] || (p.image && !String(p.image).startsWith('assets/products/') ? p.image : '') || '';
    return {
      code,
      name: String(p.name || '').trim() || 'Unnamed Product',
      category: String(p.category || 'Furniture').trim(),
      location: String(p.location || 'Samalkha').trim(),
      quantity: p.quantity === '' || p.quantity === null || p.quantity === undefined ? '' : p.quantity,
      status: String(p.status || 'Available').trim(),
      buyingPrice: p.buyingPrice ?? '',
      sellingPrice: p.sellingPrice ?? '',
      image: imgUrl || fallbackImg,
      imageUrl: imgUrl,
      notes: String(p.notes || '').trim(),
      lastUpdated: String(p.lastUpdated || '').trim()
    };
  }

  function rebuildIndex() {
    state.byCode.clear();
    state.products.forEach(p => {
      if (p.code) state.byCode.set(p.code.toUpperCase(), p);
    });
    const badge = $('catalog-count-badge');
    if (badge) badge.textContent = state.products.length;
  }

  function extractCode(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    // Support QR deep links like https://site/?code=RG-BED-001
    try {
      if (/^https?:\/\//i.test(s)) {
        const u = new URL(s);
        const paramCode = u.searchParams.get('code');
        if (paramCode) return paramCode.trim().toUpperCase();
      }
    } catch (_) {}
    return s.toUpperCase();
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
  }

  function playBeep() {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 920;
      gain.gain.value = 0.08;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      setTimeout(() => { osc.stop(); ctx.close(); }, 110);
    } catch (_) {}
    if (navigator.vibrate) navigator.vibrate(60);
  }

  function updateSyncBadge(mode, label) {
    const badge = $('sync-status-btn');
    const txt = $('sync-status-text');
    badge.classList.remove('live', 'syncing');
    if (mode === 'live') badge.classList.add('live');
    if (mode === 'syncing') badge.classList.add('syncing');
    txt.textContent = label;
  }

  // ---------- JSONP + Fetch Helper for Google Apps Script ----------
  function fetchAppsScript(url, params = {}) {
    const u = new URL(url);
    Object.entries(params).forEach(([k, v]) => u.searchParams.set(k, v));
    u.searchParams.set('_t', String(Date.now()));

    return fetch(u.toString(), { method: 'GET', redirect: 'follow', cache: 'no-store' })
      .then(res => {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .catch(() => {
        // Fallback to JSONP if browser CORS blocks fetch on Apps Script redirect
        return new Promise((resolve, reject) => {
          const cbName = 'rgCb_' + Math.random().toString(36).slice(2);
          const script = document.createElement('script');
          const timeout = setTimeout(() => {
            cleanup();
            reject(new Error('Google Sheet request timed out'));
          }, 12000);

          function cleanup() {
            clearTimeout(timeout);
            delete window[cbName];
            if (script.parentNode) script.parentNode.removeChild(script);
          }

          window[cbName] = data => {
            cleanup();
            resolve(data);
          };
          script.onerror = () => {
            cleanup();
            reject(new Error('Could not connect to Google Sheet Web App URL'));
          };

          u.searchParams.set('callback', cbName);
          script.src = u.toString();
          document.head.appendChild(script);
        });
      });
  }

  async function syncAllFromSheet(showFeedback = false) {
    if (!state.scriptUrl) {
      state.isLive = false;
      updateSyncBadge('local', 'Local Catalog');
      return false;
    }
    updateSyncBadge('syncing', 'Syncing Sheet...');
    try {
      const data = await fetchAppsScript(state.scriptUrl, { action: 'all' });
      if (!data || !data.ok || !Array.isArray(data.products)) {
        throw new Error((data && data.error) || 'Invalid response from sheet');
      }
      state.products = data.products.map(normalizeProduct);
      rebuildIndex();
      // Prune any selected codes that were deleted from Google Sheet
      Array.from(state.selectedCodes).forEach(c => {
        if (!state.byCode.has(c)) state.selectedCodes.delete(c);
      });
      updateSelectedCounts();
      state.isLive = true;
      state.lastSyncedAt = data.syncedAt || new Date().toLocaleTimeString();
      updateSyncBadge('live', `Live · ${state.products.length}`);
      renderCategoryPills();
      renderCatalog();
      renderStickersTab();
      renderRecentChips();
      if (state.activeProduct) {
        const refreshed = state.byCode.get(state.activeProduct.code);
        if (refreshed) {
          state.activeProduct = refreshed;
          renderResult(refreshed, 'Synced live from Google Sheet');
        } else {
          // Product was deleted from Google Sheet
          state.activeProduct = null;
          $('result-content').style.display = 'none';
          $('result-empty').style.display = 'flex';
        }
      }
      if (showFeedback) showToast(`Synced ${state.products.length} products from Google Sheet`);
      return true;
    } catch (err) {
      state.isLive = false;
      updateSyncBadge('local', 'Sync Error');
      if (showFeedback) showToast('Sync failed: ' + err.message);
      return false;
    }
  }

  async function lookupProductByCode(rawInput, { beep = false } = {}) {
    const code = extractCode(rawInput);
    if (!code) return;

    const emptyEl = $('result-empty');
    const contentEl = $('result-content');
    let localMatch = state.byCode.get(code) || null;

    // Also allow exact name fallback if user typed a product title
    if (!localMatch) {
      const q = code.toLowerCase();
      localMatch = state.products.find(p => p.name.toLowerCase() === q) || null;
    }

    if (beep) playBeep();
    if (localMatch) {
      state.activeProduct = localMatch;
      saveRecentScan(localMatch.code);
      renderResult(localMatch, state.scriptUrl ? 'Refreshing live price from sheet...' : 'Local Samalkha catalog');
    }

    // Live per-scan check directly against Google Sheet so any price edit appears instantly!
    if (state.scriptUrl) {
      try {
        updateSyncBadge('syncing', 'Checking price...');
        const data = await fetchAppsScript(state.scriptUrl, { code });
        if (data && data.ok && data.product) {
          const fresh = normalizeProduct(data.product);
          // Upsert into in-memory list
          const idx = state.products.findIndex(p => p.code === fresh.code);
          if (idx >= 0) state.products[idx] = fresh;
          else state.products.push(fresh);
          state.byCode.set(fresh.code, fresh);
          state.activeProduct = fresh;
          state.isLive = true;
          state.lastSyncedAt = data.syncedAt || new Date().toLocaleTimeString();
          updateSyncBadge('live', `Live · ${state.products.length}`);
          saveRecentScan(fresh.code);
          renderResult(fresh, 'Live from Google Sheet · ' + (fresh.lastUpdated || state.lastSyncedAt));
          return;
        }
        if (data && data.ok === false && (data.notFound || /not found/i.test(data.error || ''))) {
          // Deleted in Google Sheet: remove from local memory & re-render catalog immediately
          const prevLen = state.products.length;
          state.products = state.products.filter(p => p.code !== code);
          if (state.products.length !== prevLen) {
            rebuildIndex();
            renderCategoryPills();
            renderCatalog();
          }
          localMatch = null;
          state.activeProduct = null;
        }
        updateSyncBadge('live', `Live · ${state.products.length}`);
      } catch (_) {
        updateSyncBadge('local', 'Offline fallback');
      }
    }

    if (!localMatch) {
      emptyEl.style.display = 'none';
      contentEl.style.display = 'block';
      contentEl.innerHTML = `
        <div class="result-empty">
          <div class="empty-emblem" style="background:var(--red-bg);border-color:#f5c5c5;color:var(--red-ink);">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>
          </div>
          <h3>Code not found</h3>
          <p>No product matched <strong style="font-family:var(--font-mono);">${escapeHtml(code)}</strong>. Check the label or sync your Google Sheet.</p>
        </div>
      `;
    }
  }

  function saveRecentScan(code) {
    let list = [];
    try { list = JSON.parse(localStorage.getItem(STORAGE_KEYS.recent) || '[]'); } catch (_) {}
    list = [code, ...list.filter(c => c !== code)].slice(0, 5);
    localStorage.setItem(STORAGE_KEYS.recent, JSON.stringify(list));
    renderRecentChips();
  }

  function renderRecentChips() {
    const wrap = $('recent-chips');
    let list = [];
    try { list = JSON.parse(localStorage.getItem(STORAGE_KEYS.recent) || '[]'); } catch (_) {}
    if (!list.length) {
      // Suggest 3 real Samalkha codes so the user can test immediately
      list = state.products.slice(0, 3).map(p => p.code);
    }
    wrap.innerHTML = list.map(code =>
      `<button type="button" class="chip" data-code="${escapeHtml(code)}">${escapeHtml(code)}</button>`
    ).join('');
    wrap.querySelectorAll('.chip').forEach(btn => {
      btn.addEventListener('click', () => {
        const c = btn.dataset.code;
        $('manual-code-input').value = c;
        lookupProductByCode(c);
      });
    });
  }

  function hasPin() {
    return /^\d{4}$/.test(localStorage.getItem(STORAGE_KEYS.pin) || '');
  }

  function isBuyingVisible() {
    if (state.buyingHidden) return false;
    if (hasPin() && !state.pinUnlockedThisSession) return false;
    return true;
  }

  function renderResult(p, sourceLabel) {
    const emptyEl = $('result-empty');
    const contentEl = $('result-content');
    emptyEl.style.display = 'none';
    contentEl.style.display = 'block';

    const showBuy = isBuyingVisible();
    const sellText = p.sellingPrice !== '' ? formatINR(p.sellingPrice) : 'Not set in Sheet';
    const buyText = p.buyingPrice !== '' ? formatINR(p.buyingPrice) : 'Not set in Sheet';
    const sellNum = toNumber(p.sellingPrice);
    const buyNum = toNumber(p.buyingPrice);
    const profitHtml = (showBuy && !isNaN(sellNum) && !isNaN(buyNum))
      ? `<span>Margin: <strong>${escapeHtml(formatINR(sellNum - buyNum))}</strong></span>`
      : '';

    const isSold = String(p.status).toLowerCase() === 'sold';
    const eyeIcon = showBuy
      ? `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>`
      : `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>`;

    const heroInner = p.image
      ? `<img src="${escapeHtml(p.image)}" alt="${escapeHtml(p.name)}" id="result-photo-img" loading="eager" />`
      : `<div class="no-img"><svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/></svg><span>No photo added yet</span></div>`;

    contentEl.innerHTML = `
      <div class="result-hero" id="result-hero-zoom">
        ${heroInner}
        <span class="status-pill ${isSold ? 'sold' : 'available'}">${escapeHtml(p.status || 'Available')}</span>
      </div>
      <div class="result-body">
        <div class="result-meta-top">
          <span class="code-tag">${escapeHtml(p.code)}</span>
          <span class="cat-label">${escapeHtml(p.category)}</span>
        </div>

        <h2 class="result-name">${escapeHtml(p.name)}</h2>

        <div class="price-grid">
          <div class="price-box selling">
            <div class="price-label">Selling Price</div>
            <div class="price-value ${p.sellingPrice === '' ? 'unset' : ''}">${escapeHtml(sellText)}</div>
          </div>

          <div class="price-box">
            <div class="price-label">
              <span>Buying Price</span>
              <button type="button" class="eye-btn" id="toggle-buying-btn" title="${showBuy ? 'Hide Buying Price' : 'Show Buying Price'}">${eyeIcon}</button>
            </div>
            <div class="price-value ${!showBuy || p.buyingPrice === '' ? 'unset' : ''}">
              ${showBuy ? escapeHtml(buyText) : '••••••'}
            </div>
          </div>
        </div>

        <div class="detail-row">
          <span>Showroom: <strong>${escapeHtml(p.location || 'Samalkha')}</strong></span>
          <span>Qty: <strong>${escapeHtml(p.quantity !== '' ? p.quantity : '—')}</strong></span>
          ${profitHtml}
          ${p.notes ? `<span>Note: <strong>${escapeHtml(p.notes)}</strong></span>` : ''}
        </div>

        <div class="result-actions">
          <button type="button" class="btn btn-sm btn-gold" id="result-print-btn">Print Permanent Sticker</button>
          <button type="button" class="btn btn-sm" id="result-copy-code-btn">Copy Code</button>
          <button type="button" class="btn btn-sm btn-subtle" id="result-rescan-btn">Clear</button>
        </div>

        <div class="sync-footnote">
          <span>${escapeHtml(sourceLabel || '')}</span>
          <span>Permanent code</span>
        </div>
      </div>
    `;

    const zoomEl = $('result-hero-zoom');
    if (p.image && zoomEl) {
      zoomEl.addEventListener('click', () => {
        $('lightbox-img').src = p.image;
        $('lightbox-modal').classList.add('open');
      });
    }

    $('toggle-buying-btn').addEventListener('click', () => {
      if (!showBuy && hasPin() && !state.pinUnlockedThisSession) {
        $('pin-error').style.display = 'none';
        $('pin-unlock-input').value = '';
        $('pin-modal').classList.add('open');
        setTimeout(() => $('pin-unlock-input').focus(), 80);
        return;
      }
      state.buyingHidden = showBuy;
      localStorage.setItem(STORAGE_KEYS.hideBuying, String(state.buyingHidden));
      renderResult(p, sourceLabel);
    });

    $('result-print-btn').addEventListener('click', () => {
      openStickerModal([p.code]);
    });

    $('result-copy-code-btn').addEventListener('click', () => {
      navigator.clipboard?.writeText(p.code).then(() => showToast('Copied ' + p.code));
    });

    $('result-rescan-btn').addEventListener('click', () => {
      state.activeProduct = null;
      contentEl.style.display = 'none';
      emptyEl.style.display = 'flex';
      $('manual-code-input').value = '';
      $('manual-code-input').focus();
    });
  }

  // ---------- Camera Barcode & QR Scanner ----------
  function showScanError(msg) {
    const el = $('scanner-error');
    if (!msg) {
      el.classList.remove('visible');
      el.textContent = '';
    } else {
      el.textContent = msg;
      el.classList.add('visible');
    }
  }

  async function startCamera() {
    showScanError('');
    if (typeof Html5Qrcode === 'undefined') {
      showScanError('Scanner library is still loading. Check your internet connection or use manual entry.');
      return;
    }

    try {
      if (!state.html5Qr) {
        state.html5Qr = new Html5Qrcode('qr-reader', {
          formatsToSupport: [
            Html5QrcodeSupportedFormats.QR_CODE,
            Html5QrcodeSupportedFormats.CODE_128,
            Html5QrcodeSupportedFormats.CODE_39,
            Html5QrcodeSupportedFormats.EAN_13,
            Html5QrcodeSupportedFormats.EAN_8,
            Html5QrcodeSupportedFormats.UPC_A
          ]
        });
      }

      if (!state.cameras.length) {
        try {
          state.cameras = await Html5Qrcode.getCameras();
        } catch (_) {
          state.cameras = [];
        }
      }

      // Prefer rear/environment camera on phones
      let camConfig = { facingMode: 'environment' };
      if (state.cameras.length > 0) {
        if (state.cameraIndex === 0) {
          const backIdx = state.cameras.findIndex(c => /back|rear|environment/i.test(c.label));
          if (backIdx >= 0) state.cameraIndex = backIdx;
        }
        camConfig = state.cameras[state.cameraIndex % state.cameras.length].id;
      }

      await state.html5Qr.start(
        camConfig,
        { fps: 12, qrbox: { width: 240, height: 150 }, aspectRatio: 1.33 },
        (decodedText) => {
          const now = Date.now();
          if (decodedText === state.lastScanText && now - state.lastScanTime < 2200) return;
          state.lastScanText = decodedText;
          state.lastScanTime = now;
          $('manual-code-input').value = extractCode(decodedText);
          lookupProductByCode(decodedText, { beep: true });
          showToast('Scanned: ' + extractCode(decodedText));
        },
        () => {}
      );

      state.isScanning = true;
      $('viewfinder-idle').classList.add('hidden');
      $('scan-overlay').classList.add('active');
      $('start-cam-btn').style.display = 'none';
      $('stop-cam-btn').style.display = 'inline-flex';
      $('flip-cam-btn').style.display = state.cameras.length > 1 ? 'inline-flex' : 'none';
    } catch (err) {
      showScanError('Camera could not start (' + (err.message || err) + '). Make sure camera permission is allowed and the website is opened over HTTPS.');
    }
  }

  async function stopCamera() {
    if (state.html5Qr && state.isScanning) {
      try { await state.html5Qr.stop(); } catch (_) {}
    }
    state.isScanning = false;
    $('viewfinder-idle').classList.remove('hidden');
    $('scan-overlay').classList.remove('active');
    $('start-cam-btn').style.display = 'inline-flex';
    $('stop-cam-btn').style.display = 'none';
    $('flip-cam-btn').style.display = 'none';
  }

  async function flipCamera() {
    if (state.cameras.length < 2) return;
    await stopCamera();
    state.cameraIndex = (state.cameraIndex + 1) % state.cameras.length;
    await startCamera();
  }

  async function scanFromFile(file) {
    if (!file) return;
    showScanError('');
    try {
      if (state.isScanning) await stopCamera();
      const reader = state.html5Qr || new Html5Qrcode('qr-reader');
      state.html5Qr = reader;
      const decoded = await reader.scanFile(file, true);
      $('manual-code-input').value = extractCode(decoded);
      lookupProductByCode(decoded, { beep: true });
      showToast('Scanned photo: ' + extractCode(decoded));
    } catch (_) {
      showScanError('No barcode or QR code detected in that photo. Try a clearer, closer shot.');
    }
  }

  // ---------- Autocomplete ----------
  function renderAutocomplete(q) {
    const box = $('manual-autocomplete');
    const query = q.trim().toLowerCase();
    if (query.length < 2) {
      box.classList.remove('open');
      return;
    }
    const matches = state.products
      .filter(p => p.code.toLowerCase().includes(query) || p.name.toLowerCase().includes(query) || p.category.toLowerCase().includes(query))
      .slice(0, 8);

    if (!matches.length) {
      box.classList.remove('open');
      return;
    }

    box.innerHTML = matches.map(p => `
      <button type="button" class="ac-item" data-code="${escapeHtml(p.code)}">
        ${p.image ? `<img src="${escapeHtml(p.image)}" class="ac-thumb" alt="" loading="lazy" />` : `<div class="ac-thumb"></div>`}
        <div class="ac-info">
          <div class="ac-name">${escapeHtml(p.name)}</div>
          <div class="ac-meta">${escapeHtml(p.code)} · ${escapeHtml(p.category)}</div>
        </div>
      </button>
    `).join('');
    box.classList.add('open');

    box.querySelectorAll('.ac-item').forEach(btn => {
      btn.addEventListener('click', () => {
        const c = btn.dataset.code;
        $('manual-code-input').value = c;
        box.classList.remove('open');
        lookupProductByCode(c);
      });
    });
  }

  // ---------- Catalog & Sticker Studio ----------
  function getCategories() {
    const set = new Set(['All']);
    state.products.forEach(p => { if (p.category) set.add(p.category); });
    return Array.from(set);
  }

  function renderCategoryPills() {
    const wrap = $('category-pills');
    const cats = getCategories();
    wrap.innerHTML = cats.map(c =>
      `<button type="button" class="cat-pill ${c === state.selectedCategory ? 'active' : ''}" data-cat="${escapeHtml(c)}">${escapeHtml(c)}</button>`
    ).join('');
    wrap.querySelectorAll('.cat-pill').forEach(btn => {
      btn.addEventListener('click', () => {
        state.selectedCategory = btn.dataset.cat;
        renderCategoryPills();
        renderCatalog();
      });
    });
  }

  function getFilteredProducts() {
    const q = state.searchQuery.trim().toLowerCase();
    return state.products.filter(p => {
      if (state.selectedCategory !== 'All' && p.category !== state.selectedCategory) return false;
      if (state.statusFilter === 'available' && p.status.toLowerCase() === 'sold') return false;
      if (state.statusFilter === 'sold' && p.status.toLowerCase() !== 'sold') return false;
      if (q && !(p.code.toLowerCase().includes(q) || p.name.toLowerCase().includes(q) || p.category.toLowerCase().includes(q))) {
        return false;
      }
      return true;
    });
  }

  function updateSelectedCounts() {
    const n = state.selectedCodes.size;
    if ($('top-selected-count')) $('top-selected-count').textContent = n;
    if ($('bar-selected-count')) $('bar-selected-count').textContent = n;
    if ($('stickers-selected-badge')) $('stickers-selected-badge').textContent = n;
    if ($('stickers-tab-count')) $('stickers-tab-count').textContent = n;
    if ($('sticker-bar')) $('sticker-bar').classList.toggle('visible', n > 0);
  }

  function renderStickersCategoryDropdown() {
    const sel = $('stickers-cat-filter');
    if (!sel) return;
    const cats = getCategories();
    const cur = state.stickersCategory;
    sel.innerHTML = cats.map(c =>
      `<option value="${escapeHtml(c)}" ${c === cur ? 'selected' : ''}>${c === 'All' ? 'All Categories' : escapeHtml(c)}</option>`
    ).join('');
  }

  function getFilteredStickersProducts() {
    const q = state.stickersSearch.trim().toLowerCase();
    return state.products.filter(p => {
      if (state.stickersCategory !== 'All' && p.category !== state.stickersCategory) return false;
      if (q) {
        const hay = `${p.code} ${p.name} ${p.category} ${p.location}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function renderStickersTab() {
    const grid = $('stickers-studio-grid');
    if (!grid) return;
    renderStickersCategoryDropdown();
    const list = getFilteredStickersProducts();
    const type = $('stickers-tab-type') ? $('stickers-tab-type').value : 'qr';

    if (!list.length) {
      grid.innerHTML = `<div style="grid-column:1/-1;text-align:center;padding:48px 20px;color:var(--ink-muted);">No matching products for stickers.</div>`;
      return;
    }

    grid.innerHTML = '';
    list.forEach(p => {
      const sel = state.selectedCodes.has(p.code);
      const wrap = document.createElement('div');
      wrap.className = 'sticker-card-wrap' + (sel ? ' selected' : '');
      wrap.dataset.code = p.code;

      const qrPayload = buildQrPayload(p.code);
      const qrHtml = (type === 'both' || type === 'qr')
        ? `<div class="sticker-qr">${makeQrSvg(qrPayload)}<span class="sticker-qr-badge">RG</span></div>` : '';
      const barHtml = (type === 'both' || type === 'barcode')
        ? `<div class="sticker-barcode"><svg class="bc-svg" data-code="${escapeHtml(p.code)}"></svg></div>` : '';

      wrap.innerHTML = `
        <input type="checkbox" class="sticker-card-check" ${sel ? 'checked' : ''} aria-label="Select sticker ${escapeHtml(p.code)}" />
        <div class="sticker">
          <div class="sticker-brand">
            <span>ROYALE GROUP</span>
            <small>${escapeHtml((p.location || 'Samalkha').toUpperCase())} SHOWROOM</small>
          </div>
          ${qrHtml}
          ${barHtml}
          <div class="sticker-code">${escapeHtml(p.code)}</div>
          <div class="sticker-name">${escapeHtml(p.name)}</div>
          <div class="sticker-loc">Authorized Scan Only · No Price</div>
          <button type="button" class="btn btn-sm btn-subtle sticker-single-print" data-print-one="${escapeHtml(p.code)}">Print This Sticker</button>
        </div>
      `;

      wrap.addEventListener('click', e => {
        if (e.target.closest('[data-print-one]')) return;
        const cb = wrap.querySelector('.sticker-card-check');
        if (e.target !== cb) cb.checked = !cb.checked;
        if (cb.checked) state.selectedCodes.add(p.code);
        else state.selectedCodes.delete(p.code);
        wrap.classList.toggle('selected', cb.checked);
        renderCatalog();
        updateSelectedCounts();
      });

      wrap.querySelector('[data-print-one]').addEventListener('click', e => {
        e.stopPropagation();
        const layout = $('stickers-tab-layout') ? $('stickers-tab-layout').value : 'a4';
        if ($('sticker-type-select')) $('sticker-type-select').value = type;
        if ($('sticker-layout-select')) $('sticker-layout-select').value = layout;
        modalStickerCodes = [p.code];
        printStickers();
      });

      grid.appendChild(wrap);
    });

    if (typeof JsBarcode !== 'undefined') {
      grid.querySelectorAll('.bc-svg').forEach(svg => {
        try {
          JsBarcode(svg, svg.dataset.code, {
            format: 'CODE128',
            displayValue: false,
            height: 40,
            width: 1.5,
            margin: 2
          });
        } catch (_) {}
      });
    }
  }

  function renderCatalog() {
    const grid = $('product-grid');
    const list = getFilteredProducts();
    if (!list.length) {
      grid.innerHTML = `<div style="grid-column:1/-1;text-align:center;padding:48px 20px;color:var(--ink-muted);">No matching products found.</div>`;
      return;
    }

    grid.innerHTML = list.map(p => {
      const sel = state.selectedCodes.has(p.code);
      const isSold = p.status.toLowerCase() === 'sold';
      const sellLabel = p.sellingPrice !== '' ? formatINR(p.sellingPrice) : 'Price pending';
      return `
        <article class="prod-card ${sel ? 'selected' : ''}" data-code="${escapeHtml(p.code)}">
          <div class="prod-img-wrap" data-view="${escapeHtml(p.code)}">
            ${p.image ? `<img src="${escapeHtml(p.image)}" alt="${escapeHtml(p.name)}" loading="lazy" />` : `<div class="prod-img-empty">No photo</div>`}
            <input type="checkbox" class="prod-select" data-select="${escapeHtml(p.code)}" ${sel ? 'checked' : ''} aria-label="Select ${escapeHtml(p.code)} for sticker printing" />
            ${isSold ? `<span class="prod-status-dot sold">Sold</span>` : ''}
          </div>
          <div class="prod-info">
            <div class="prod-code">${escapeHtml(p.code)}</div>
            <h3 class="prod-title">${escapeHtml(p.name)}</h3>
            <div class="prod-prices">
              <span class="prod-sell">${escapeHtml(sellLabel)}</span>
              <span class="prod-qty">Qty: ${escapeHtml(p.quantity !== '' ? p.quantity : '—')}</span>
            </div>
            <div class="prod-actions">
              <button type="button" class="btn btn-sm" data-open="${escapeHtml(p.code)}">View</button>
              <button type="button" class="btn btn-sm btn-subtle" data-sticker="${escapeHtml(p.code)}">Sticker</button>
            </div>
          </div>
        </article>
      `;
    }).join('');

    grid.querySelectorAll('.prod-select').forEach(cb => {
      cb.addEventListener('click', e => e.stopPropagation());
      cb.addEventListener('change', () => {
        const c = cb.dataset.select;
        if (cb.checked) state.selectedCodes.add(c);
        else state.selectedCodes.delete(c);
        cb.closest('.prod-card').classList.toggle('selected', cb.checked);
        updateSelectedCounts();
      });
    });

    grid.querySelectorAll('[data-view], [data-open]').forEach(el => {
      el.addEventListener('click', () => {
        const c = el.dataset.view || el.dataset.open;
        switchTab('scanner');
        $('manual-code-input').value = c;
        lookupProductByCode(c);
        window.scrollTo({ top: 0, behavior: 'smooth' });
      });
    });

    grid.querySelectorAll('[data-sticker]').forEach(btn => {
      btn.addEventListener('click', () => openStickerModal([btn.dataset.sticker]));
    });
  }

  // ---------- Sticker Generator & Print ----------
  let modalStickerCodes = [];

  function makeQrSvg(text) {
    if (typeof qrcode === 'undefined') return '';
    const qr = qrcode(0, 'H');
    qr.addData(text);
    qr.make();
    return qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
  }

  function buildQrPayload(code) {
    // PRIVACY: encode ONLY the permanent product code (e.g. RG-BED-001).
    // If a customer scans with a normal phone camera, they never see any price or link.
    return String(code || '').trim().toUpperCase();
  }

  function renderStickersInto(container, codes, type) {
    container.innerHTML = '';
    codes.forEach(code => {
      const p = state.byCode.get(code);
      if (!p) return;
      const el = document.createElement('div');
      el.className = 'sticker';

      const qrPayload = buildQrPayload(p.code);
      const qrHtml = (type === 'both' || type === 'qr')
        ? `<div class="sticker-qr">${makeQrSvg(qrPayload)}<span class="sticker-qr-badge">RG</span></div>` : '';
      const barHtml = (type === 'both' || type === 'barcode')
        ? `<div class="sticker-barcode"><svg class="bc-svg" data-code="${escapeHtml(p.code)}"></svg></div>` : '';

      el.innerHTML = `
        <div class="sticker-brand">
          <span>ROYALE GROUP</span>
          <small>${escapeHtml((p.location || 'Samalkha').toUpperCase())} SHOWROOM</small>
        </div>
        ${qrHtml}
        ${barHtml}
        <div class="sticker-code">${escapeHtml(p.code)}</div>
        <div class="sticker-name">${escapeHtml(p.name)}</div>
        <div class="sticker-loc">Authorized Scan Only · No Price</div>
      `;
      container.appendChild(el);
    });

    if (typeof JsBarcode !== 'undefined') {
      container.querySelectorAll('.bc-svg').forEach(svg => {
        try {
          JsBarcode(svg, svg.dataset.code, {
            format: 'CODE128',
            displayValue: false,
            height: 40,
            width: 1.5,
            margin: 2
          });
        } catch (_) {}
      });
    }
  }

  function openStickerModal(codes) {
    if (!codes || !codes.length) {
      showToast('Select at least one product first');
      return;
    }
    modalStickerCodes = codes;
    renderStickersInto($('sticker-preview-grid'), modalStickerCodes, $('sticker-type-select').value);
    $('sticker-modal').classList.add('open');
  }

  function printStickers() {
    const printArea = $('print-area');
    const layout = $('sticker-layout-select').value;
    printArea.classList.toggle('thermal', layout === 'thermal');
    renderStickersInto(printArea, modalStickerCodes, $('sticker-type-select').value);
    setTimeout(() => window.print(), 120);
  }

  // ---------- Navigation ----------
  function switchTab(name) {
    document.querySelectorAll('.nav-tab').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.tab === name);
    });
    document.querySelectorAll('.tab-panel').forEach(panel => {
      panel.classList.toggle('active', panel.id === 'panel-' + name);
    });
    if (name === 'stickers') {
      renderStickersTab();
      if (state.scriptUrl) syncAllFromSheet(false);
    }
    if (name === 'catalog' && state.scriptUrl) {
      syncAllFromSheet(false);
    }
    if (name !== 'scanner' && state.isScanning) {
      stopCamera();
    }
  }

  function updateShareLinkUI() {
    const sec = $('share-link-section');
    const box = $('share-link-box');
    if (!state.scriptUrl) {
      sec.style.display = 'none';
      return;
    }
    const u = new URL(window.location.href.split('#')[0]);
    u.searchParams.delete('code');
    u.searchParams.set('sheet', state.scriptUrl);
    box.textContent = u.toString();
    sec.style.display = 'flex';
  }

  // ---------- Init & Wire Events ----------
  function init() {
    rebuildIndex();
    renderCategoryPills();
    renderCatalog();
    renderStickersTab();
    renderRecentChips();

    // Load saved Google Apps Script URL (or ?sheet= param from shared staff link)
    const params = new URLSearchParams(window.location.search);
    const urlSheet = params.get('sheet');
    if (urlSheet && urlSheet.startsWith('https://')) {
      state.scriptUrl = urlSheet.trim();
      localStorage.setItem(STORAGE_KEYS.scriptUrl, state.scriptUrl);
    } else {
      state.scriptUrl = localStorage.getItem(STORAGE_KEYS.scriptUrl) || '';
    }
    $('script-url-input').value = state.scriptUrl;
    updateShareLinkUI();

    if (state.scriptUrl) {
      syncAllFromSheet(false);
    }

    // Auto-sync with Google Sheet every 15s and when returning to the tab so additions/deletions reflect automatically
    setInterval(() => {
      if (state.scriptUrl && document.visibilityState === 'visible') {
        syncAllFromSheet(false);
      }
    }, 15000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && state.scriptUrl) {
        syncAllFromSheet(false);
      }
    });

    // Deep link ?code=RG-BED-001
    const urlCode = params.get('code');
    if (urlCode) {
      $('manual-code-input').value = urlCode.toUpperCase();
      lookupProductByCode(urlCode);
    }

    // Navigation
    document.querySelectorAll('.nav-tab').forEach(btn => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });
    $('brand-home-link').addEventListener('click', e => { e.preventDefault(); switchTab('scanner'); });
    $('sync-status-btn').addEventListener('click', () => switchTab('sync'));

    // Scanner actions
    $('start-cam-btn').addEventListener('click', startCamera);
    $('stop-cam-btn').addEventListener('click', stopCamera);
    $('flip-cam-btn').addEventListener('click', flipCamera);
    $('scan-file-input').addEventListener('change', e => {
      if (e.target.files && e.target.files[0]) scanFromFile(e.target.files[0]);
      e.target.value = '';
    });
    $('refresh-sheet-btn').addEventListener('click', () => {
      if (!state.scriptUrl) {
        switchTab('sync');
        showToast('Connect your Google Sheet URL first');
        return;
      }
      syncAllFromSheet(true);
    });

    // Manual / USB scanner input
    const manualInput = $('manual-code-input');
    manualInput.addEventListener('input', () => renderAutocomplete(manualInput.value));
    manualInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        $('manual-autocomplete').classList.remove('open');
        lookupProductByCode(manualInput.value, { beep: false });
      }
    });
    $('manual-lookup-btn').addEventListener('click', () => {
      $('manual-autocomplete').classList.remove('open');
      lookupProductByCode(manualInput.value);
    });
    document.addEventListener('click', e => {
      if (!e.target.closest('.input-row')) {
        $('manual-autocomplete').classList.remove('open');
      }
    });

    // Catalog controls
    $('catalog-search').addEventListener('input', e => {
      state.searchQuery = e.target.value;
      renderCatalog();
    });
    $('status-filter').addEventListener('change', e => {
      state.statusFilter = e.target.value;
      renderCatalog();
    });
    $('select-visible-btn').addEventListener('click', () => {
      const list = getFilteredProducts();
      list.forEach(p => state.selectedCodes.add(p.code));
      renderCatalog();
      updateSelectedCounts();
      showToast(`Selected ${list.length} product(s)`);
    });
    $('clear-selection-btn').addEventListener('click', () => {
      state.selectedCodes.clear();
      renderCatalog();
      updateSelectedCounts();
    });
    $('open-sticker-modal-btn').addEventListener('click', () => openStickerModal(Array.from(state.selectedCodes)));
    $('bar-print-btn').addEventListener('click', () => openStickerModal(Array.from(state.selectedCodes)));

    // Dedicated Stickers Studio Tab Controls
    $('stickers-search')?.addEventListener('input', e => {
      state.stickersSearch = e.target.value;
      renderStickersTab();
    });
    $('stickers-cat-filter')?.addEventListener('change', e => {
      state.stickersCategory = e.target.value;
      renderStickersTab();
    });
    $('stickers-tab-type')?.addEventListener('change', () => renderStickersTab());
    $('stickers-select-all-btn')?.addEventListener('click', () => {
      const list = getFilteredStickersProducts();
      list.forEach(p => state.selectedCodes.add(p.code));
      renderStickersTab();
      renderCatalog();
      updateSelectedCounts();
      showToast(`Selected ${list.length} sticker(s)`);
    });
    $('stickers-clear-btn')?.addEventListener('click', () => {
      state.selectedCodes.clear();
      renderStickersTab();
      renderCatalog();
      updateSelectedCounts();
    });
    $('stickers-print-selected-btn')?.addEventListener('click', () => {
      const codes = Array.from(state.selectedCodes);
      if (!codes.length) {
        showToast('Tap at least one sticker to select it first');
        return;
      }
      if ($('sticker-type-select') && $('stickers-tab-type')) {
        $('sticker-type-select').value = $('stickers-tab-type').value;
      }
      if ($('sticker-layout-select') && $('stickers-tab-layout')) {
        $('sticker-layout-select').value = $('stickers-tab-layout').value;
      }
      modalStickerCodes = codes;
      printStickers();
    });

    // Sticker Modal
    $('close-sticker-modal-btn').addEventListener('click', () => $('sticker-modal').classList.remove('open'));
    $('sticker-modal').addEventListener('click', e => {
      if (e.target === $('sticker-modal')) $('sticker-modal').classList.remove('open');
    });
    $('sticker-type-select').addEventListener('change', () => {
      renderStickersInto($('sticker-preview-grid'), modalStickerCodes, $('sticker-type-select').value);
    });
    $('print-stickers-now-btn').addEventListener('click', printStickers);

    // Sync Settings
    $('save-sync-url-btn').addEventListener('click', async () => {
      const val = $('script-url-input').value.trim();
      if (!val || !val.startsWith('https://')) {
        $('sync-feedback').textContent = 'Please paste a valid https:// Google Apps Script Web App URL.';
        return;
      }
      state.scriptUrl = val;
      localStorage.setItem(STORAGE_KEYS.scriptUrl, val);
      $('sync-feedback').textContent = 'Connecting to Google Sheet...';
      const ok = await syncAllFromSheet(true);
      $('sync-feedback').textContent = ok
        ? `Connected live! ${state.products.length} products synced from your Google Sheet.`
        : 'Could not reach that Web App URL. Make sure deployment access is set to "Anyone".';
      updateShareLinkUI();
    });

    $('disconnect-sync-btn').addEventListener('click', () => {
      state.scriptUrl = '';
      state.isLive = false;
      localStorage.removeItem(STORAGE_KEYS.scriptUrl);
      $('script-url-input').value = '';
      state.products = localCatalog.map(normalizeProduct);
      rebuildIndex();
      renderCategoryPills();
      renderCatalog();
      updateSyncBadge('local', 'Local Catalog');
      updateShareLinkUI();
      $('sync-feedback').textContent = 'Switched back to local Samalkha catalog.';
    });

    $('copy-share-link-btn').addEventListener('click', () => {
      navigator.clipboard?.writeText($('share-link-box').textContent)
        .then(() => showToast('Shareable staff link copied'));
    });

    $('save-pin-btn').addEventListener('click', () => {
      const pin = $('pin-input').value.trim();
      if (!/^\d{4}$/.test(pin)) {
        showToast('Enter a 4-digit numeric PIN');
        return;
      }
      localStorage.setItem(STORAGE_KEYS.pin, pin);
      state.pinUnlockedThisSession = false;
      state.buyingHidden = false;
      localStorage.setItem(STORAGE_KEYS.hideBuying, 'false');
      $('pin-input').value = '';
      if (state.activeProduct) renderResult(state.activeProduct, state.isLive ? 'Live from Google Sheet' : 'Local catalog');
      showToast('Buying Price PIN enabled');
    });

    $('clear-pin-btn').addEventListener('click', () => {
      localStorage.removeItem(STORAGE_KEYS.pin);
      state.pinUnlockedThisSession = false;
      if (state.activeProduct) renderResult(state.activeProduct, state.isLive ? 'Live from Google Sheet' : 'Local catalog');
      showToast('PIN removed');
    });

    $('copy-apps-script-hint-btn').addEventListener('click', () => {
      const txt = 'Catalog CSV: /Users/user/Downloads/royale-group-deploy/backend/Royale_Group_Samalkha_Catalog.csv\nApps Script: /Users/user/Downloads/royale-group-deploy/backend/Code.gs';
      navigator.clipboard?.writeText(txt).then(() => showToast('Backend file paths copied'));
    });

    // PIN Unlock Modal
    $('close-pin-modal-btn').addEventListener('click', () => $('pin-modal').classList.remove('open'));
    $('pin-unlock-btn').addEventListener('click', () => {
      const entered = $('pin-unlock-input').value.trim();
      if (entered === localStorage.getItem(STORAGE_KEYS.pin)) {
        state.pinUnlockedThisSession = true;
        state.buyingHidden = false;
        localStorage.setItem(STORAGE_KEYS.hideBuying, 'false');
        $('pin-modal').classList.remove('open');
        if (state.activeProduct) renderResult(state.activeProduct, state.isLive ? 'Live from Google Sheet' : 'Local catalog');
        showToast('Buying Price unlocked');
      } else {
        $('pin-error').style.display = 'block';
      }
    });
    $('pin-unlock-input').addEventListener('keydown', e => {
      if (e.key === 'Enter') $('pin-unlock-btn').click();
    });

    // Lightbox close
    $('lightbox-modal').addEventListener('click', () => $('lightbox-modal').classList.remove('open'));
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        $('sticker-modal').classList.remove('open');
        $('pin-modal').classList.remove('open');
        $('lightbox-modal').classList.remove('open');
      }
    });
  }

  document.addEventListener('DOMContentLoaded', init);
})();
