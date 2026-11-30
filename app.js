(function () {
  'use strict';

  var DB_NAME = 'KilatNoteDB';
  var DB_VERSION = 1;
  var STORE_NOTES = 'notes';
  var STORE_SETTINGS = 'settings';

  var TEMPLATE_META = {
    plain: { label: '📝 Polos', titlePlaceholder: 'Judul catatan...', bodyPlaceholder: 'Tulis catatan bebas di sini...' },
    checklist: { label: '☑️ Checklist', titlePlaceholder: 'Judul daftar (misal: Belanja Mingguan)', bodyPlaceholder: 'Catatan tambahan (opsional)...' },
    expense: { label: '💰 Jurnal Keuangan', titlePlaceholder: 'Judul jurnal (misal: Keuangan Bulan Ini)', bodyPlaceholder: 'Catatan keuangan tambahan (opsional)...' },
    journal: { label: '📔 Jurnal Harian', titlePlaceholder: 'Judul jurnal hari ini...', bodyPlaceholder: 'Hal yang kusyukuri hari ini:\n\nCerita & perasaanku:\n' },
    idea: { label: '💡 Ide & Kerja', titlePlaceholder: 'Nama ide / pekerjaan...', bodyPlaceholder: '🎯 Tujuan Utama:\n\n💡 Poin Penting:\n\n🚀 Langkah Selanjutnya:\n' }
  };

  var state = {
    db: null,
    notes: [],
    settings: {
      pinHash: null,
      pinSalt: null,
      appLockEnabled: false
    },
    quickLocked: false,
    filter: 'all',
    search: '',
    currentNote: null,
    currentTxType: 'out',
    pendingImportData: null,
    pinModalCtx: null,
    pinInputBuffer: '',
    appLockInputBuffer: ''
  };

  function $(id) {
    return document.getElementById(id);
  }

  function escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showToast(msg) {
    var toast = $('toast');
    toast.textContent = msg;
    toast.classList.remove('hidden');
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(function () {
      toast.classList.add('hidden');
    }, 2600);
  }

  function showLoading(show, text) {
    var overlay = $('loadingOverlay');
    if (text) $('loadingText').textContent = text;
    if (show) overlay.classList.remove('hidden');
    else overlay.classList.add('hidden');
  }

  function formatRupiah(num) {
    var n = Number(num) || 0;
    var prefix = n < 0 ? '-Rp ' : 'Rp ';
    var absStr = Math.abs(Math.round(n)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
    return prefix + absStr;
  }

  function formatDate(ts) {
    if (!ts) return '';
    var d = new Date(ts);
    var now = new Date();
    var hh = ('0' + d.getHours()).slice(-2);
    var mm = ('0' + d.getMinutes()).slice(-2);
    if (d.toDateString() === now.toDateString()) {
      return 'Hari ini, ' + hh + ':' + mm;
    }
    var months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
    return d.getDate() + ' ' + months[d.getMonth()] + ' ' + d.getFullYear();
  }

  function generateId() {
    return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  function computeFinanceTotals(expenses) {
    var totalIn = 0;
    var totalOut = 0;
    var list = Array.isArray(expenses) ? expenses : [];
    for (var i = 0; i < list.length; i++) {
      var amt = Math.abs(Number(list[i].amount) || 0);
      var type = list[i].type || 'out';
      if (type === 'in') totalIn += amt;
      else totalOut += amt;
    }
    return {
      totalIn: totalIn,
      totalOut: totalOut,
      balance: totalIn - totalOut
    };
  }

  // ---------- IndexedDB ----------
  function openDatabase() {
    return new Promise(function (resolve, reject) {
      var req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = function (e) {
        var db = e.target.result;
        if (!db.objectStoreNames.contains(STORE_NOTES)) {
          db.createObjectStore(STORE_NOTES, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_SETTINGS)) {
          db.createObjectStore(STORE_SETTINGS, { keyPath: 'key' });
        }
      };
      req.onsuccess = function (e) { resolve(e.target.result); };
      req.onerror = function (e) { reject(e.target.error); };
    });
  }

  function dbGetAll(storeName) {
    return new Promise(function (resolve, reject) {
      var tx = state.db.transaction(storeName, 'readonly');
      var req = tx.objectStore(storeName).getAll();
      req.onsuccess = function () { resolve(req.result || []); };
      req.onerror = function () { reject(req.error); };
    });
  }

  function dbPut(storeName, value) {
    return new Promise(function (resolve, reject) {
      var tx = state.db.transaction(storeName, 'readwrite');
      var req = tx.objectStore(storeName).put(value);
      req.onsuccess = function () { resolve(); };
      req.onerror = function () { reject(req.error); };
    });
  }

  function dbDelete(storeName, key) {
    return new Promise(function (resolve, reject) {
      var tx = state.db.transaction(storeName, 'readwrite');
      var req = tx.objectStore(storeName).delete(key);
      req.onsuccess = function () { resolve(); };
      req.onerror = function () { reject(req.error); };
    });
  }

  function dbClear(storeName) {
    return new Promise(function (resolve, reject) {
      var tx = state.db.transaction(storeName, 'readwrite');
      var req = tx.objectStore(storeName).clear();
      req.onsuccess = function () { resolve(); };
      req.onerror = function () { reject(req.error); };
    });
  }

  // ---------- Enkripsi & PIN ----------
  function hasWebCrypto() {
    return Boolean(window.crypto && window.crypto.subtle);
  }

  function bytesToHex(bytes) {
    var out = '';
    for (var i = 0; i < bytes.length; i++) {
      out += ('0' + bytes[i].toString(16)).slice(-2);
    }
    return out;
  }

  function bytesToBase64(bytes) {
    var bin = '';
    for (var i = 0; i < bytes.length; i++) {
      bin += String.fromCharCode(bytes[i]);
    }
    return btoa(bin);
  }

  function base64ToBytes(b64) {
    var bin = atob(b64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  }

  function randomBytes(len) {
    var arr = new Uint8Array(len);
    if (window.crypto && window.crypto.getRandomValues) {
      window.crypto.getRandomValues(arr);
    } else {
      for (var i = 0; i < len; i++) arr[i] = Math.floor(Math.random() * 256);
    }
    return arr;
  }

  async function hashPin(pin, saltHex) {
    var input = saltHex + ':' + pin;
    if (hasWebCrypto()) {
      var enc = new TextEncoder().encode(input);
      var buf = await window.crypto.subtle.digest('SHA-256', enc);
      return bytesToHex(new Uint8Array(buf));
    }
    var h = 2166136261;
    for (var i = 0; i < input.length; i++) {
      h ^= input.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return 'fb-' + (h >>> 0).toString(16);
  }

  async function deriveAesKey(pin, saltBytes) {
    var enc = new TextEncoder().encode(pin);
    var baseKey = await window.crypto.subtle.importKey('raw', enc, 'PBKDF2', false, ['deriveKey']);
    return window.crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: saltBytes, iterations: 100000, hash: 'SHA-256' },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  async function encryptPayload(obj, pin) {
    var jsonStr = JSON.stringify(obj);
    if (!hasWebCrypto()) {
      return { fallback: true, data: btoa(unescape(encodeURIComponent(jsonStr))) };
    }
    var salt = randomBytes(16);
    var iv = randomBytes(12);
    var key = await deriveAesKey(pin, salt);
    var encoded = new TextEncoder().encode(jsonStr);
    var cipherBuf = await window.crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, encoded);
    return {
      v: 1,
      salt: bytesToBase64(salt),
      iv: bytesToBase64(iv),
      ct: bytesToBase64(new Uint8Array(cipherBuf))
    };
  }

  async function decryptPayload(payload, pin) {
    if (!payload) return {};
    if (payload.fallback) {
      return JSON.parse(decodeURIComponent(escape(atob(payload.data))));
    }
    if (!hasWebCrypto()) {
      throw new Error('Perlu koneksi HTTPS untuk membuka enkripsi.');
    }
    var salt = base64ToBytes(payload.salt);
    var iv = base64ToBytes(payload.iv);
    var ct = base64ToBytes(payload.ct);
    var key = await deriveAesKey(pin, salt);
    var plainBuf = await window.crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv }, key, ct);
    var jsonStr = new TextDecoder().decode(plainBuf);
    return JSON.parse(jsonStr);
  }

  async function verifyPin(pin) {
    if (!state.settings.pinHash || !state.settings.pinSalt) return false;
    var h = await hashPin(pin, state.settings.pinSalt);
    return h === state.settings.pinHash;
  }

  async function saveSettings() {
    await dbPut(STORE_SETTINGS, { key: 'config', value: state.settings });
    updateSecurityUI();
  }

  async function loadAllData() {
    var settingsRows = await dbGetAll(STORE_SETTINGS);
    for (var i = 0; i < settingsRows.length; i++) {
      if (settingsRows[i].key === 'config' && settingsRows[i].value) {
        state.settings = settingsRows[i].value;
      }
    }
    state.notes = await dbGetAll(STORE_NOTES);
    updateSecurityUI();
  }

  function updateSecurityUI() {
    var hasPin = Boolean(state.settings.pinHash);
    $('toggleAppLock').checked = Boolean(state.settings.appLockEnabled && hasPin);
    if (hasPin) {
      $('btnRemovePin').classList.remove('hidden');
      $('btnSetupOrChangePin').textContent = '🔑 Ubah PIN Keamanan';
    } else {
      $('btnRemovePin').classList.add('hidden');
      $('btnSetupOrChangePin').textContent = '🔑 Buat PIN Keamanan';
    }
    if (state.settings.appLockEnabled && hasPin) {
      $('btnQuickLockApp').classList.remove('hidden');
    } else {
      $('btnQuickLockApp').classList.add('hidden');
    }
  }

  // ---------- Dashboard ----------
  function renderDashboard() {
    var notes = state.notes.slice().sort(function (a, b) {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });

    var totalCount = notes.length;
    var lockedCount = 0;
    var totalBalance = 0;

    for (var i = 0; i < notes.length; i++) {
      if (notes[i].isLocked) {
        lockedCount++;
      } else if (notes[i].template === 'expense' && Array.isArray(notes[i].expenses)) {
        totalBalance += computeFinanceTotals(notes[i].expenses).balance;
      }
    }

    $('statTotal').textContent = totalCount;
    $('statLocked').textContent = lockedCount;
    var statExpEl = $('statExpense');
    statExpEl.textContent = formatRupiah(totalBalance);
    statExpEl.classList.toggle('accent-danger', totalBalance < 0);
    statExpEl.classList.toggle('accent-teal', totalBalance >= 0);

    var q = state.search.trim().toLowerCase();
    var filtered = notes.filter(function (n) {
      if (state.filter === 'pinned' && !n.pinned) return false;
      if (state.filter === 'locked' && !n.isLocked) return false;
      if (state.filter === 'checklist' && n.template !== 'checklist') return false;
      if (state.filter === 'expense' && n.template !== 'expense') return false;

      if (q) {
        if ((n.title || '').toLowerCase().indexOf(q) !== -1) return true;
        if (!n.isLocked) {
          if ((n.body || '').toLowerCase().indexOf(q) !== -1) return true;
          if (Array.isArray(n.items)) {
            for (var k = 0; k < n.items.length; k++) {
              if ((n.items[k].text || '').toLowerCase().indexOf(q) !== -1) return true;
            }
          }
          if (Array.isArray(n.expenses)) {
            for (var m = 0; m < n.expenses.length; m++) {
              if ((n.expenses[m].name || '').toLowerCase().indexOf(q) !== -1) return true;
            }
          }
        }
        return false;
      }
      return true;
    });

    var container = $('notesList');
    var empty = $('emptyState');

    if (filtered.length === 0) {
      container.innerHTML = '';
      empty.classList.remove('hidden');
      return;
    }

    empty.classList.add('hidden');
    var html = '';
    for (var x = 0; x < filtered.length; x++) {
      var note = filtered[x];
      var tplInfo = TEMPLATE_META[note.template] || TEMPLATE_META.plain;
      var titleText = note.title ? escapeHtml(note.title) : 'Tanpa Judul';
      var badges = (note.pinned ? '⭐ ' : '') + (note.isLocked ? '🔒' : '');

      var previewHtml = '';
      if (note.isLocked) {
        previewHtml = '<div class="note-locked-box">🔒 Catatan terkunci — Ketuk & masukkan PIN untuk membaca</div>';
      } else {
        var previewText = '';
        if (note.template === 'checklist' && Array.isArray(note.items)) {
          var doneCount = 0;
          for (var c = 0; c < note.items.length; c++) {
            if (note.items[c].done) doneCount++;
          }
          previewText = '☑️ ' + doneCount + ' dari ' + note.items.length + ' selesai';
          if (note.body) previewText += '\n' + note.body;
        } else if (note.template === 'expense' && Array.isArray(note.expenses)) {
          var fin = computeFinanceTotals(note.expenses);
          previewText = '💰 Saldo: ' + formatRupiah(fin.balance)
            + '\n(+ ' + formatRupiah(fin.totalIn) + ' | - ' + formatRupiah(fin.totalOut) + ')';
        } else if (note.template === 'journal') {
          previewText = (note.mood ? 'Mood ' + note.mood + ' • ' : '') + (note.body || 'Kosong');
        } else {
          previewText = note.body || 'Catatan kosong';
        }
        previewHtml = '<p class="note-preview">' + escapeHtml(previewText) + '</p>';
      }

      html += ''
        + '<article class="note-card ' + (note.pinned ? 'is-pinned' : '') + '" data-id="' + escapeHtml(note.id) + '">'
        + '  <div>'
        + '    <div class="note-card-top">'
        + '      <span class="note-tpl-tag">' + tplInfo.label + '</span>'
        + '      <span class="note-badges">' + badges + '</span>'
        + '    </div>'
        + '    <h3 class="note-title">' + titleText + '</h3>'
        + previewHtml
        + '  </div>'
        + '  <div class="note-card-footer">'
        + '    <span>' + formatDate(note.updatedAt) + '</span>'
        + '    <span>Ketuk untuk buka →</span>'
        + '  </div>'
        + '</article>';
    }
    container.innerHTML = html;
  }

  // ---------- Quick Capture ----------
  function updateQuickLockButton() {
    var btn = $('btnQuickLockToggle');
    if (state.quickLocked) {
      btn.classList.add('active');
      btn.setAttribute('aria-pressed', 'true');
      $('quickLockIcon').textContent = '🔒';
      $('quickLockLabel').textContent = 'Pakai PIN';
    } else {
      btn.classList.remove('active');
      btn.setAttribute('aria-pressed', 'false');
      $('quickLockIcon').textContent = '🔓';
      $('quickLockLabel').textContent = 'Tanpa Sandi';
    }
  }

  async function saveQuickNote() {
    var title = $('quickTitle').value.trim();
    var body = $('quickBody').value.trim();
    if (!title && !body) {
      showToast('Tulis catatan dulu sebelum menyimpan');
      $('quickBody').focus();
      return;
    }

    var now = Date.now();
    var baseNote = {
      id: generateId(),
      template: 'plain',
      title: title || (body.split('\n')[0].slice(0, 32)),
      body: body,
      items: [],
      expenses: [],
      mood: '',
      pinned: false,
      isLocked: state.quickLocked,
      createdAt: now,
      updatedAt: now
    };

    if (state.quickLocked) {
      ensurePinAndRun('Gunakan PIN untuk mengunci catatan ini', async function (pin) {
        await finalizeSaveNote(baseNote, pin);
        $('quickTitle').value = '';
        $('quickBody').value = '';
        state.quickLocked = false;
        updateQuickLockButton();
        showToast('Catatan terkunci tersimpan offline 🔒');
      });
    } else {
      await finalizeSaveNote(baseNote, null);
      $('quickTitle').value = '';
      $('quickBody').value = '';
      showToast('Catatan tersimpan offline ✓');
    }
  }

  async function finalizeSaveNote(noteObj, pinForEncryption) {
    var record;
    if (noteObj.isLocked) {
      showLoading(true, 'Mengamankan catatan dengan PIN...');
      try {
        var encrypted = await encryptPayload({
          body: noteObj.body || '',
          items: noteObj.items || [],
          expenses: noteObj.expenses || [],
          mood: noteObj.mood || ''
        }, pinForEncryption);
        record = {
          id: noteObj.id,
          template: noteObj.template,
          title: noteObj.title,
          pinned: Boolean(noteObj.pinned),
          isLocked: true,
          encryptedPayload: encrypted,
          createdAt: noteObj.createdAt,
          updatedAt: Date.now()
        };
      } finally {
        showLoading(false);
      }
    } else {
      record = {
        id: noteObj.id,
        template: noteObj.template,
        title: noteObj.title,
        body: noteObj.body || '',
        items: noteObj.items || [],
        expenses: noteObj.expenses || [],
        mood: noteObj.mood || '',
        pinned: Boolean(noteObj.pinned),
        isLocked: false,
        createdAt: noteObj.createdAt,
        updatedAt: Date.now()
      };
    }

    await dbPut(STORE_NOTES, record);
    var idx = -1;
    for (var i = 0; i < state.notes.length; i++) {
      if (state.notes[i].id === record.id) { idx = i; break; }
    }
    if (idx !== -1) state.notes[idx] = record;
    else state.notes.push(record);
    renderDashboard();
  }

  // ---------- Editor ----------
  function openNewTemplateNote(template) {
    var now = Date.now();
    var initialBody = '';
    if (template === 'journal') {
      initialBody = 'Hal yang kusyukuri hari ini:\n- \n\nCerita & perasaanku hari ini:\n';
    } else if (template === 'idea') {
      initialBody = '🎯 Tujuan Utama:\n\n💡 Detail / Poin Penting:\n- \n\n🚀 Langkah Selanjutnya:\n- ';
    }

    state.currentNote = {
      id: generateId(),
      template: template,
      title: '',
      body: initialBody,
      items: template === 'checklist' ? [{ id: generateId(), text: 'Contoh tugas pertama', done: false }] : [],
      expenses: [],
      mood: template === 'journal' ? '😊' : '',
      pinned: false,
      isLocked: false,
      createdAt: now,
      updatedAt: now,
      isNew: true
    };
    renderEditorModal();
  }

  function handleCardClick(noteId) {
    var found = null;
    for (var i = 0; i < state.notes.length; i++) {
      if (state.notes[i].id === noteId) { found = state.notes[i]; break; }
    }
    if (!found) return;

    if (found.isLocked) {
      openPinModal({
        mode: 'verify',
        title: 'Buka Catatan Terkunci',
        subtitle: 'Masukkan PIN untuk membuka "' + (found.title || 'Catatan') + '"',
        onSuccess: async function (pin) {
          showLoading(true, 'Membuka kunci catatan...');
          try {
            var secret = await decryptPayload(found.encryptedPayload, pin);
            state.currentNote = {
              id: found.id,
              template: found.template || 'plain',
              title: found.title || '',
              body: secret.body || '',
              items: Array.isArray(secret.items) ? secret.items : [],
              expenses: Array.isArray(secret.expenses) ? secret.expenses : [],
              mood: secret.mood || '',
              pinned: Boolean(found.pinned),
              isLocked: true,
              createdAt: found.createdAt,
              updatedAt: found.updatedAt,
              unlockedPin: pin
            };
            renderEditorModal();
          } catch (err) {
            showToast('Gagal membuka enkripsi catatan');
          } finally {
            showLoading(false);
          }
        }
      });
    } else {
      state.currentNote = JSON.parse(JSON.stringify(found));
      renderEditorModal();
    }
  }

  function updateTxTypeButtons() {
    var btns = document.querySelectorAll('.tx-btn');
    for (var i = 0; i < btns.length; i++) {
      btns[i].classList.toggle('active', btns[i].getAttribute('data-tx-type') === state.currentTxType);
    }
  }

  function renderEditorModal() {
    var note = state.currentNote;
    if (!note) return;

    var meta = TEMPLATE_META[note.template] || TEMPLATE_META.plain;
    $('editorTemplateBadge').textContent = meta.label;
    $('editorTitle').value = note.title || '';
    $('editorTitle').placeholder = meta.titlePlaceholder;
    $('editorBody').value = note.body || '';
    $('editorBody').placeholder = meta.bodyPlaceholder;
    $('editorUpdatedAt').textContent = note.isNew ? 'Catatan Baru' : 'Diubah: ' + formatDate(note.updatedAt);

    $('btnPinNote').textContent = note.pinned ? '⭐' : '☆';
    $('btnLockNote').textContent = note.isLocked ? '🔒' : '🔓';

    $('editorMoodSection').classList.toggle('hidden', note.template !== 'journal');
    $('editorChecklistSection').classList.toggle('hidden', note.template !== 'checklist');
    $('editorExpenseSection').classList.toggle('hidden', note.template !== 'expense');

    if (note.template === 'journal') {
      var moodBtns = document.querySelectorAll('.mood-btn');
      for (var i = 0; i < moodBtns.length; i++) {
        moodBtns[i].classList.toggle('active', moodBtns[i].getAttribute('data-mood') === note.mood);
      }
    }

    if (note.template === 'checklist') renderChecklistItems();
    if (note.template === 'expense') {
      updateTxTypeButtons();
      renderExpenseItems();
    }

    $('editorModal').classList.remove('hidden');
  }

  function renderChecklistItems() {
    var items = state.currentNote.items || [];
    var ul = $('checklistItems');
    var html = '';
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      html += ''
        + '<li class="checklist-item">'
        + '  <label class="checklist-left">'
        + '    <input type="checkbox" data-check-idx="' + i + '" ' + (item.done ? 'checked' : '') + ' />'
        + '    <span class="checklist-text ' + (item.done ? 'done' : '') + '">' + escapeHtml(item.text) + '</span>'
        + '  </label>'
        + '  <button type="button" class="item-del-btn" data-del-check="' + i + '">✕</button>'
        + '</li>';
    }
    ul.innerHTML = html;
  }

  function renderExpenseItems() {
    var list = state.currentNote.expenses || [];
    var ul = $('expenseItems');
    var html = '';
    for (var i = 0; i < list.length; i++) {
      var row = list[i];
      var type = row.type || 'out';
      var amt = Math.abs(Number(row.amount) || 0);
      var sign = type === 'in' ? '+ ' : '- ';
      var amtClass = type === 'in' ? 'tx-amount-in' : 'tx-amount-out';

      html += ''
        + '<li class="expense-item">'
        + '  <span class="tx-name">' + escapeHtml(row.name) + '</span>'
        + '  <div>'
        + '    <span class="' + amtClass + '">' + sign + formatRupiah(amt) + '</span>'
        + '    <button type="button" class="item-del-btn" data-del-exp="' + i + '">✕</button>'
        + '  </div>'
        + '</li>';
    }
    ul.innerHTML = html;

    var totals = computeFinanceTotals(list);
    $('expenseBalanceDisplay').textContent = formatRupiah(totals.balance);
    $('expenseInDisplay').textContent = formatRupiah(totals.totalIn);
    $('expenseOutDisplay').textContent = formatRupiah(totals.totalOut);
  }

  async function saveEditorNote() {
    var note = state.currentNote;
    if (!note) return;

    note.title = $('editorTitle').value.trim();
    note.body = $('editorBody').value;

    if (!note.title && !note.body.trim() && (!note.items || note.items.length === 0) && (!note.expenses || note.expenses.length === 0)) {
      showToast('Isi catatan masih kosong');
      return;
    }

    if (!note.title) {
      note.title = (TEMPLATE_META[note.template] ? TEMPLATE_META[note.template].label.slice(2).trim() : 'Catatan') + ' - ' + formatDate(Date.now());
    }

    if (note.isLocked) {
      if (note.unlockedPin) {
        await finalizeSaveNote(note, note.unlockedPin);
        closeEditorModal();
        showToast('Catatan terkunci disimpan 🔒');
      } else {
        ensurePinAndRun('Masukkan PIN untuk mengunci catatan ini', async function (pin) {
          await finalizeSaveNote(note, pin);
          closeEditorModal();
          showToast('Catatan terkunci disimpan 🔒');
        });
      }
    } else {
      await finalizeSaveNote(note, null);
      closeEditorModal();
      showToast('Catatan tersimpan ✓');
    }
  }

  function closeEditorModal() {
    state.currentNote = null;
    $('editorModal').classList.add('hidden');
  }

  async function deleteCurrentNote() {
    var note = state.currentNote;
    if (!note) return;
    if (!confirm('Yakin ingin menghapus catatan ini secara permanen?')) return;
    await dbDelete(STORE_NOTES, note.id);
    state.notes = state.notes.filter(function (n) { return n.id !== note.id; });
    closeEditorModal();
    renderDashboard();
    showToast('Catatan dihapus');
  }

  // ---------- PIN Modal & Flow ----------
  function renderDots(containerId, count) {
    var html = '';
    for (var i = 0; i < 6; i++) {
      html += '<span class="pin-dot ' + (i < count ? 'filled' : '') + '"></span>';
    }
    $(containerId).innerHTML = html;
  }

  function openPinModal(opts) {
    state.pinModalCtx = opts;
    state.pinInputBuffer = '';
    $('pinModalTitle').textContent = opts.title || 'Masukkan PIN';
    $('pinModalSubtitle').textContent = opts.subtitle || 'Masukkan 4 sampai 6 angka';
    $('pinModalError').textContent = '';
    renderDots('pinModalDots', 0);
    $('pinModal').classList.remove('hidden');
  }

  function closePinModal() {
    state.pinModalCtx = null;
    state.pinInputBuffer = '';
    $('pinModal').classList.add('hidden');
  }

  function ensurePinAndRun(subtitle, callback) {
    if (state.settings.pinHash) {
      openPinModal({
        mode: 'verify',
        title: 'Konfirmasi PIN',
        subtitle: subtitle,
        onSuccess: callback
      });
    } else {
      startCreatePinFlow(function (newPin) {
        callback(newPin);
      });
    }
  }

  function startCreatePinFlow(onDone) {
    openPinModal({
      mode: 'create1',
      title: 'Buat PIN Keamanan',
      subtitle: 'Masukkan 4 sampai 6 angka PIN baru',
      onFirstDone: function (firstPin) {
        openPinModal({
          mode: 'create2',
          title: 'Ulangi PIN Baru',
          subtitle: 'Ketik ulang PIN yang sama untuk konfirmasi',
          firstPin: firstPin,
          onSuccess: async function (confirmedPin) {
            var salt = bytesToHex(randomBytes(16));
            var hash = await hashPin(confirmedPin, salt);
            state.settings.pinSalt = salt;
            state.settings.pinHash = hash;
            await saveSettings();
            showToast('PIN keamanan berhasil dibuat 🔐');
            if (onDone) onDone(confirmedPin);
          }
        });
      }
    });
  }

  async function handlePinModalSubmit() {
    var ctx = state.pinModalCtx;
    var pin = state.pinInputBuffer;
    if (!ctx) return;

    if (pin.length < 4 || pin.length > 6) {
      $('pinModalError').textContent = 'PIN harus 4 sampai 6 angka';
      return;
    }

    if (ctx.mode === 'create1') {
      var cb = ctx.onFirstDone;
      closePinModal();
      cb(pin);
      return;
    }

    if (ctx.mode === 'create2') {
      if (pin !== ctx.firstPin) {
        $('pinModalError').textContent = 'PIN tidak sama, coba lagi';
        state.pinInputBuffer = '';
        renderDots('pinModalDots', 0);
        return;
      }
      var doneCb = ctx.onSuccess;
      closePinModal();
      await doneCb(pin);
      return;
    }

    if (ctx.mode === 'verify') {
      var ok = await verifyPin(pin);
      if (!ok) {
        $('pinModalError').textContent = 'PIN salah! Silakan coba lagi';
        state.pinInputBuffer = '';
        renderDots('pinModalDots', 0);
        return;
      }
      var verifyCb = ctx.onSuccess;
      closePinModal();
      await verifyCb(pin);
    }
  }

  // ---------- App Lock ----------
  function showAppLockScreen() {
    state.appLockInputBuffer = '';
    $('appLockError').textContent = '';
    renderDots('appLockDots', 0);
    $('appLockScreen').classList.remove('hidden');
  }

  async function handleAppLockSubmit() {
    var pin = state.appLockInputBuffer;
    if (pin.length < 4) {
      $('appLockError').textContent = 'Masukkan minimal 4 angka PIN';
      return;
    }
    var ok = await verifyPin(pin);
    if (!ok) {
      $('appLockError').textContent = 'PIN salah!';
      state.appLockInputBuffer = '';
      renderDots('appLockDots', 0);
      return;
    }
    $('appLockScreen').classList.add('hidden');
  }

  function handleSetupOrChangePin() {
    if (!state.settings.pinHash) {
      startCreatePinFlow();
      return;
    }
    openPinModal({
      mode: 'verify',
      title: 'Masukkan PIN Lama',
      subtitle: 'Diperlukan untuk memperbarui kunci catatanmu',
      onSuccess: function (oldPin) {
        startCreatePinFlow(async function (newPin) {
          showLoading(true, 'Memperbarui enkripsi catatan...');
          try {
            for (var i = 0; i < state.notes.length; i++) {
              var n = state.notes[i];
              if (n.isLocked && n.encryptedPayload) {
                var plain = await decryptPayload(n.encryptedPayload, oldPin);
                n.encryptedPayload = await encryptPayload(plain, newPin);
                await dbPut(STORE_NOTES, n);
              }
            }
            renderDashboard();
          } catch (e) {
            showToast('Sebagian catatan gagal diperbarui');
          } finally {
            showLoading(false);
          }
        });
      }
    });
  }

  function handleRemovePin() {
    openPinModal({
      mode: 'verify',
      title: 'Hapus Semua Kunci PIN',
      subtitle: 'Masukkan PIN untuk membuka semua catatan & menghapus kunci',
      onSuccess: async function (oldPin) {
        showLoading(true, 'Membuka semua catatan...');
        try {
          for (var i = 0; i < state.notes.length; i++) {
            var n = state.notes[i];
            if (n.isLocked && n.encryptedPayload) {
              var plain = await decryptPayload(n.encryptedPayload, oldPin);
              var unlocked = {
                id: n.id,
                template: n.template,
                title: n.title,
                body: plain.body || '',
                items: plain.items || [],
                expenses: plain.expenses || [],
                mood: plain.mood || '',
                pinned: Boolean(n.pinned),
                isLocked: false,
                createdAt: n.createdAt,
                updatedAt: n.updatedAt
              };
              state.notes[i] = unlocked;
              await dbPut(STORE_NOTES, unlocked);
            }
          }
          state.settings.pinHash = null;
          state.settings.pinSalt = null;
          state.settings.appLockEnabled = false;
          await saveSettings();
          renderDashboard();
          showToast('Semua kunci PIN telah dihapus');
        } finally {
          showLoading(false);
        }
      }
    });
  }

  // ---------- Backup & Cloud ----------
  function buildBackupBlob() {
    var payload = {
      app: 'KilatNote',
      version: 1,
      exportedAt: new Date().toISOString(),
      settings: state.settings,
      notes: state.notes
    };
    var json = JSON.stringify(payload, null, 2);
    var dateStr = new Date().toISOString().slice(0, 10);
    return {
      filename: 'KilatNote-Backup-' + dateStr + '.json',
      blob: new Blob([json], { type: 'application/json' })
    };
  }

  function downloadBlob(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
  }

  async function handleExportShare() {
    var pkg = buildBackupBlob();
    try {
      var file = new File([pkg.blob], pkg.filename, { type: 'application/json' });
      if (navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({
          files: [file],
          title: 'Backup KilatNote',
          text: 'File cadangan catatan KilatNote'
        });
        showToast('Backup siap disimpan ke Cloud ✓');
        return;
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
    }
    downloadBlob(pkg.blob, pkg.filename);
    showToast('File diunduh! Simpan file ini ke Google Drive-mu');
  }

  function handleExportDownload() {
    var pkg = buildBackupBlob();
    downloadBlob(pkg.blob, pkg.filename);
    showToast('File backup berhasil diunduh 💾');
  }

  function handleImportFileSelected(e) {
    var file = e.target.files && e.target.files[0];
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function (ev) {
      try {
        var data = JSON.parse(ev.target.result);
        if (!data || data.app !== 'KilatNote' || !Array.isArray(data.notes)) {
          showToast('File bukan backup KilatNote yang valid');
          return;
        }
        state.pendingImportData = data;
        var tgl = data.exportedAt ? formatDate(new Date(data.exportedAt).getTime()) : '-';
        $('importSummaryText').textContent = 'Ditemukan ' + data.notes.length + ' catatan (Backup: ' + tgl + '). Pilih cara memulihkan:';
        $('importConfirmBox').classList.remove('hidden');
      } catch (err) {
        showToast('Gagal membaca file backup');
      }
    };
    reader.readAsText(file);
    e.target.value = '';
  }

  async function applyImport(mode) {
    var data = state.pendingImportData;
    if (!data) return;

    showLoading(true, 'Memulihkan catatan...');
    try {
      if (mode === 'replace') {
        await dbClear(STORE_NOTES);
        state.notes = [];
        if (data.settings) {
          state.settings = data.settings;
          await saveSettings();
        }
        for (var i = 0; i < data.notes.length; i++) {
          await dbPut(STORE_NOTES, data.notes[i]);
          state.notes.push(data.notes[i]);
        }
      } else {
        if (!state.settings.pinHash && data.settings && data.settings.pinHash) {
          state.settings = data.settings;
          await saveSettings();
        }
        var existingIds = {};
        for (var j = 0; j < state.notes.length; j++) {
          existingIds[state.notes[j].id] = true;
        }
        for (var k = 0; k < data.notes.length; k++) {
          var incoming = data.notes[k];
          if (!existingIds[incoming.id]) {
            await dbPut(STORE_NOTES, incoming);
            state.notes.push(incoming);
          }
        }
      }
      state.pendingImportData = null;
      $('importConfirmBox').classList.add('hidden');
      $('backupModal').classList.add('hidden');
      renderDashboard();
      showToast('Backup berhasil dipulihkan ✓');
    } finally {
      showLoading(false);
    }
  }

  function updateNetworkBadge() {
    var badge = $('statusBadge');
    if (navigator.onLine) {
      badge.textContent = 'Siap Offline ✓';
      badge.classList.remove('offline');
    } else {
      badge.textContent = 'Mode Offline ✓';
      badge.classList.add('offline');
    }
  }

  function registerSW() {
    if ('serviceWorker' in navigator) {
      window.addEventListener('load', function () {
        navigator.serviceWorker.register('./sw.js').catch(function (err) {
          console.log('Service Worker info:', err);
        });
      });
    }
  }

  function bindEvents() {
    $('btnQuickLockToggle').addEventListener('click', function () {
      state.quickLocked = !state.quickLocked;
      updateQuickLockButton();
    });
    $('btnSaveQuick').addEventListener('click', saveQuickNote);

    var tplButtons = document.querySelectorAll('.template-pill');
    for (var i = 0; i < tplButtons.length; i++) {
      tplButtons[i].addEventListener('click', function () {
        openNewTemplateNote(this.getAttribute('data-template'));
      });
    }

    $('searchInput').addEventListener('input', function () {
      state.search = this.value;
      renderDashboard();
    });

    $('filterTabs').addEventListener('click', function (e) {
      var btn = e.target.closest('.filter-btn');
      if (!btn) return;
      var all = document.querySelectorAll('.filter-btn');
      for (var j = 0; j < all.length; j++) all[j].classList.remove('active');
      btn.classList.add('active');
      state.filter = btn.getAttribute('data-filter');
      renderDashboard();
    });

    $('notesList').addEventListener('click', function (e) {
      var card = e.target.closest('.note-card');
      if (!card) return;
      handleCardClick(card.getAttribute('data-id'));
    });

    $('btnCloseEditor').addEventListener('click', closeEditorModal);
    $('btnSaveNote').addEventListener('click', saveEditorNote);
    $('btnDeleteNote').addEventListener('click', deleteCurrentNote);

    $('btnPinNote').addEventListener('click', function () {
      if (!state.currentNote) return;
      state.currentNote.pinned = !state.currentNote.pinned;
      $('btnPinNote').textContent = state.currentNote.pinned ? '⭐' : '☆';
      showToast(state.currentNote.pinned ? 'Ditandai favorit ⭐' : 'Dihapus dari favorit');
    });

    $('btnLockNote').addEventListener('click', function () {
      if (!state.currentNote) return;
      if (state.currentNote.isLocked) {
        state.currentNote.isLocked = false;
        state.currentNote.unlockedPin = null;
        $('btnLockNote').textContent = '🔓';
        showToast('Kunci catatan dimatikan (tekan Simpan)');
      } else {
        ensurePinAndRun('Gunakan PIN untuk mengunci catatan ini', function (pin) {
          state.currentNote.isLocked = true;
          state.currentNote.unlockedPin = pin;
          $('btnLockNote').textContent = '🔒';
          showToast('Catatan akan dikunci (tekan Simpan) 🔒');
        });
      }
    });

    $('editorMoodSection').addEventListener('click', function (e) {
      var btn = e.target.closest('.mood-btn');
      if (!btn || !state.currentNote) return;
      state.currentNote.mood = btn.getAttribute('data-mood');
      var all = document.querySelectorAll('.mood-btn');
      for (var j = 0; j < all.length; j++) all[j].classList.remove('active');
      btn.classList.add('active');
    });

    $('btnAddChecklistItem').addEventListener('click', function () {
      if (!state.currentNote) return;
      var txt = $('newChecklistText').value.trim();
      if (!txt) return;
      state.currentNote.items.push({ id: generateId(), text: txt, done: false });
      $('newChecklistText').value = '';
      renderChecklistItems();
    });

    $('checklistItems').addEventListener('click', function (e) {
      if (!state.currentNote) return;
      var delIdx = e.target.getAttribute('data-del-check');
      if (delIdx !== null) {
        state.currentNote.items.splice(Number(delIdx), 1);
        renderChecklistItems();
        return;
      }
      var chkIdx = e.target.getAttribute('data-check-idx');
      if (chkIdx !== null) {
        state.currentNote.items[Number(chkIdx)].done = e.target.checked;
        renderChecklistItems();
      }
    });

    $('txTypeToggle').addEventListener('click', function (e) {
      var btn = e.target.closest('.tx-btn');
      if (!btn) return;
      state.currentTxType = btn.getAttribute('data-tx-type');
      updateTxTypeButtons();
    });

    $('btnAddExpenseItem').addEventListener('click', function () {
      if (!state.currentNote) return;
      var name = $('newExpenseName').value.trim();
      var amt = Math.abs(Number($('newExpenseAmount').value));
      if (!name || !amt) {
        showToast('Isi keterangan dan nominalnya');
        return;
      }
      state.currentNote.expenses.push({
        id: generateId(),
        name: name,
        amount: amt,
        type: state.currentTxType
      });
      $('newExpenseName').value = '';
      $('newExpenseAmount').value = '';
      renderExpenseItems();
    });

    $('expenseItems').addEventListener('click', function (e) {
      if (!state.currentNote) return;
      var delIdx = e.target.getAttribute('data-del-exp');
      if (delIdx !== null) {
        state.currentNote.expenses.splice(Number(delIdx), 1);
        renderExpenseItems();
      }
    });

    var numpads = document.querySelectorAll('.numpad');
    for (var n = 0; n < numpads.length; n++) {
      numpads[n].addEventListener('click', function (e) {
        var btn = e.target.closest('.num-btn');
        if (!btn) return;
        var target = this.getAttribute('data-target');
        var key = btn.getAttribute('data-key');

        if (target === 'pinModal') {
          if (key === 'back') state.pinInputBuffer = state.pinInputBuffer.slice(0, -1);
          else if (key === 'ok') { handlePinModalSubmit(); return; }
          else if (state.pinInputBuffer.length < 6) state.pinInputBuffer += key;
          $('pinModalError').textContent = '';
          renderDots('pinModalDots', state.pinInputBuffer.length);
        } else if (target === 'appLock') {
          if (key === 'back') state.appLockInputBuffer = state.appLockInputBuffer.slice(0, -1);
          else if (key === 'ok') { handleAppLockSubmit(); return; }
          else if (state.appLockInputBuffer.length < 6) state.appLockInputBuffer += key;
          $('appLockError').textContent = '';
          renderDots('appLockDots', state.appLockInputBuffer.length);
        }
      });
    }

    $('btnClosePinModal').addEventListener('click', closePinModal);
    $('btnSettings').addEventListener('click', function () {
      updateSecurityUI();
      $('settingsModal').classList.remove('hidden');
    });
    $('btnCloseSettings').addEventListener('click', function () {
      $('settingsModal').classList.add('hidden');
    });
    $('btnQuickLockApp').addEventListener('click', showAppLockScreen);

    $('toggleAppLock').addEventListener('change', function () {
      var wantsOn = this.checked;
      if (wantsOn && !state.settings.pinHash) {
        this.checked = false;
        startCreatePinFlow(async function () {
          state.settings.appLockEnabled = true;
          await saveSettings();
          showToast('Kunci aplikasi diaktifkan 🔒');
        });
      } else {
        state.settings.appLockEnabled = wantsOn;
        saveSettings();
        showToast(wantsOn ? 'Kunci aplikasi aktif 🔒' : 'Kunci aplikasi dimatikan (langsung siap ketik)');
      }
    });

    $('btnSetupOrChangePin').addEventListener('click', handleSetupOrChangePin);
    $('btnRemovePin').addEventListener('click', handleRemovePin);

    $('btnBackupMenu').addEventListener('click', function () {
      $('importConfirmBox').classList.add('hidden');
      $('backupModal').classList.remove('hidden');
    });
    $('btnCloseBackup').addEventListener('click', function () {
      $('backupModal').classList.add('hidden');
    });
    $('btnExportShare').addEventListener('click', handleExportShare);
    $('btnExportDownload').addEventListener('click', handleExportDownload);
    $('btnImportTrigger').addEventListener('click', function () {
      $('inputImportFile').click();
    });
    $('inputImportFile').addEventListener('change', handleImportFileSelected);
    $('btnImportMerge').addEventListener('click', function () { applyImport('merge'); });
    $('btnImportReplace').addEventListener('click', function () { applyImport('replace'); });
    $('btnImportCancel').addEventListener('click', function () {
      state.pendingImportData = null;
      $('importConfirmBox').classList.add('hidden');
    });

    window.addEventListener('online', updateNetworkBadge);
    window.addEventListener('offline', updateNetworkBadge);
  }

  async function init() {
    try {
      state.db = await openDatabase();
      await loadAllData();
      bindEvents();
      updateNetworkBadge();
      renderDashboard();
      registerSW();

      if (state.settings.appLockEnabled && state.settings.pinHash) {
        showAppLockScreen();
      }
    } catch (err) {
      console.error(err);
      showToast('Gagal memulai penyimpanan HP');
    }
  }

  init();
})();
