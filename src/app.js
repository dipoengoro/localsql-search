(function () {
  'use strict';

  const APP_VERSION = window.__APP_VERSION__ || '1.0.0';
  const I18N = window.LocalSqlI18n || {
    getLang: () => window.__APP_LANG__ || 'id',
    getLocale: () => window.__APP_LOCALE__ || 'id-ID',
    getAssetName: () => window.__APP_ASSET__ || 'localsql.html',
    t: (k) => k,
    displayBucket: (k) => (k == null ? '' : String(k)),
    setRichText: (el, txt) => { if (el) el.textContent = txt; },
    applyDomTranslations: () => {}
  };
  const t = I18N.t;
  const displayBucket = I18N.displayBucket;
  const APP_LANG = I18N.getLang();
  const DEFAULT_ASSET_NAME = I18N.getAssetName();
  const STORAGE_THEME_KEY = 'lsql-color-scheme';
  const WARN_BYTES = 50 * 1024 * 1024;
  const DANGER_FILE_BYTES = 150 * 1024 * 1024;
  const HIGH_DB_BYTES = 120 * 1024 * 1024;

  // --- Utilities ---
  function formatBytes(bytes) {
    const b = Number(bytes) || 0;
    if (b < 1024) return b + ' B';
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
    return (b / (1024 * 1024)).toFixed(b >= 10 * 1024 * 1024 ? 1 : 2) + ' MB';
  }

  function formatNumber(n) {
    return Number(n || 0).toLocaleString(I18N.getLocale());
  }

  function resolveEffectiveAssetName(savedName) {
    const trimmed = String(savedName || '').trim();
    if (!trimmed) return DEFAULT_ASSET_NAME;
    if (trimmed === 'localsql.html' && DEFAULT_ASSET_NAME !== 'localsql.html') {
      return DEFAULT_ASSET_NAME;
    }
    return trimmed;
  }

  function escapeRegex(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function parseVersion(v) {
    const cleaned = String(v || '').trim().replace(/^v/i, '').split('-')[0];
    const parts = cleaned.split('.').map((p) => parseInt(p, 10));
    return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
  }

  function compareSemver(a, b) {
    const pa = parseVersion(a);
    const pb = parseVersion(b);
    for (let i = 0; i < 3; i++) {
      if (pa[i] !== pb[i]) return pa[i] - pb[i];
    }
    return 0;
  }

  function setStoredTheme(val) {
    try {
      if (val === 'light' || val === 'dark') {
        localStorage.setItem(STORAGE_THEME_KEY, val);
      } else {
        localStorage.removeItem(STORAGE_THEME_KEY);
      }
    } catch (_e) {}
  }

  function applyColorScheme(pref) {
    const meta = document.querySelector('meta[name="color-scheme"]');
    const content = pref === 'light' || pref === 'dark' ? pref : 'light dark';
    if (meta) meta.setAttribute('content', content);
    setStoredTheme(pref);
    const sysLabel = $('theme-system-label');
    if (sysLabel) {
      const osDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
      sysLabel.textContent = t('settings.theme_system_val', {
        mode: osDark ? t('settings.theme_dark') : t('settings.theme_light')
      });
    }
    requestAnimationFrame(() => {
      if (state.lastPivot && state.activeTab === 'tab-pivot') {
        const box = $('pivot-chart-box');
        if (box && !box.hidden) renderPivotChartView();
      }
    });
  }

  function $(id) {
    return document.getElementById(id);
  }

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v == null || v === false) continue;
        if (k === 'className') node.className = v;
        else if (k === 'textContent') node.textContent = v;
        else if (k === 'style' && typeof v === 'object') Object.assign(node.style, v);
        else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
        else node.setAttribute(k, v === true ? '' : String(v));
      }
    }
    if (Array.isArray(children)) {
      for (const ch of children) {
        if (ch == null || ch === false) continue;
        node.appendChild(typeof ch === 'string' ? document.createTextNode(ch) : ch);
      }
    } else if (typeof children === 'string') {
      node.appendChild(document.createTextNode(children));
    }
    return node;
  }

  function showToast(message, kind) {
    const container = $('toast-container');
    const toast = el('div', {
      className: 'toast' + (kind === 'error' ? ' toast-error' : kind === 'ok' ? ' toast-ok' : ''),
      textContent: message
    });
    container.appendChild(toast);
    setTimeout(() => {
      toast.remove();
    }, kind === 'error' ? 5000 : 2800);
  }

  function announceStatus(message) {
    const live = $('live-status');
    if (!live) return;
    live.textContent = '';
    requestAnimationFrame(() => {
      live.textContent = message;
    });
  }

  function copyText(text, label) {
    const lbl = label || t('toast.text_default');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        () => showToast(t('toast.copied', { label: lbl }), 'ok'),
        () => fallbackCopy(text, lbl)
      );
    } else {
      fallbackCopy(text, lbl);
    }
  }

  function fallbackCopy(text, label) {
    const lbl = label || t('toast.text_default');
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      showToast(t('toast.copied', { label: lbl }), 'ok');
    } catch (_e) {
      showToast(t('toast.copy_failed'), 'error');
    }
    ta.remove();
  }

  function triggerBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  // --- Worker RPC Client ---
  class WorkerClient {
    constructor() {
      const sourceEl = $('lsql-worker-source');
      if (!sourceEl) throw new Error('Sumber worker tidak ditemukan.');
      const blob = new Blob([sourceEl.textContent], { type: 'text/javascript' });
      this.workerUrl = URL.createObjectURL(blob);
      this.worker = new Worker(this.workerUrl);
      this.nextId = 1;
      this.pending = new Map();

      this.worker.addEventListener('message', (event) => {
        const data = event.data || {};
        if (data.type === 'PROGRESS') {
          const entry = this.pending.get(data.id);
          if (entry && entry.onProgress) entry.onProgress(data);
          return;
        }
        const entry = this.pending.get(data.id);
        if (!entry) return;
        this.pending.delete(data.id);
        if (data.ok) {
          entry.resolve(data.result);
        } else {
          const err = new Error((data.error && data.error.message) || 'Terjadi kesalahan pada worker.');
          err.errorCode = data.error && data.error.errorCode;
          entry.reject(err);
        }
      });

      this.worker.addEventListener('error', (event) => {
        showToast('Worker error: ' + (event.message || 'unknown'), 'error');
      });
    }

    call(action, payload, options) {
      const opts = options || {};
      const id = this.nextId++;
      return new Promise((resolve, reject) => {
        this.pending.set(id, { resolve, reject, onProgress: opts.onProgress });
        this.worker.postMessage({ id, action, payload }, opts.transfer || []);
      });
    }
  }

  // --- Application State ---
  const state = {
    worker: null,
    tables: [],
    settings: {
      theme: 'system',
      github_repo: 'dipoengoro/localsql-search',
      github_branch: 'main',
      github_asset_name: DEFAULT_ASSET_NAME,
      auto_check_update: 'true',
      auto_save_sqlite: 'true',
      page_size: '100',
      highlight_matches: 'true',
      compact_mode: 'false',
      search_visible_only: 'false',
      active_table: ''
    },
    stats: {
      dbBytes: 0,
      totalRows: 0,
      tableCount: 0,
      health: 'ok'
    },
    activeTable: '',
    currentDbFileName: '',
    dbFileHandle: null,
    dbHandleWritable: false,
    saving: false,
    pendingAutoSave: false,
    autoSaveTimer: null,
    dirty: false,
    search: '',
    searchColumn: '__all__',
    searchOptions: {
      caseSensitive: false,
      wholeWord: false,
      exactMatch: false,
      regex: false
    },
    filters: [],
    filterLogic: 'AND',
    sortColumn: '',
    sortDir: 'asc',
    page: 1,
    pageSize: 100,
    totalMatches: 0,
    totalTableRows: 0,
    totalPages: 1,
    lastRows: [],
    lastQuerySeq: 0,
    columnsSaveSeq: 0,
    importFile: null,
    importPreview: null,
    importCustomHeaders: [],
    importFirstRowRaw: [],
    importing: false,
    activeDetailRow: null,
    availableUpdate: null,
    views: [],
    activeTab: 'tab-data',
    lastProfile: null,
    lastPivot: null,
    pivotQueryKey: '',
    pivotChartType: 'bar',
    lastPivotSvg: null,
    pivots: [],
    savedQueries: [],
    lastSqlText: '',
    colSearchQuery: '',
    filterIdCounter: 1,
    joinDraft: null,
    joinPreviewSeq: 0
  };

  let searchDebounceTimer = null;
  let joinPreviewTimer = null;
  let pivotCopyLabelTimer = null;
  let pivotResizeTimer = null;

  function currentPivotFilterKey() {
    return JSON.stringify(currentFilterPayload());
  }

  function positionPivotExportMenu() {
    const split = $('pivot-export-split');
    const menu = $('pivot-export-menu');
    if (!split || !menu) return;
    const r = split.getBoundingClientRect();
    const menuW = menu.offsetWidth || 180;
    const left = Math.max(8, Math.min(window.innerWidth - menuW - 8, r.right - menuW));
    const top = Math.min(window.innerHeight - 130, r.bottom + 4);
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  }

  function closePivotExportMenu() {
    const menu = $('pivot-export-menu');
    const caret = $('btn-pivot-export-more');
    if (!menu) return;
    if (typeof menu.hidePopover === 'function') {
      try { menu.hidePopover(); } catch (_e) {}
    }
    menu.classList.remove(':popover-open');
    if (caret) caret.setAttribute('aria-expanded', 'false');
  }

  function positionTableActionsMenu() {
    const btn = $('btn-table-actions-more');
    const menu = $('table-actions-menu');
    if (!btn || !menu) return;
    const r = btn.getBoundingClientRect();
    const menuW = menu.offsetWidth || 180;
    const left = Math.max(8, Math.min(window.innerWidth - menuW - 8, r.right - menuW));
    const top = Math.min(window.innerHeight - 140, r.bottom + 4);
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  }

  function closeTableActionsMenu() {
    const menu = $('table-actions-menu');
    const btn = $('btn-table-actions-more');
    if (!menu) return;
    if (typeof menu.hidePopover === 'function') {
      try { menu.hidePopover(); } catch (_e) {}
    }
    menu.classList.remove(':popover-open');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  function syncPivotChartExportButtons() {
    const box = $('pivot-chart-box');
    const disabled = !state.lastPivotSvg || (box && box.hidden);
    const copyBtn = $('btn-pivot-copy');
    const moreBtn = $('btn-pivot-export-more');
    if (copyBtn) copyBtn.disabled = disabled;
    if (moreBtn) moreBtn.disabled = disabled;
    if (disabled) closePivotExportMenu();
  }

  function schedulePivotChartResize() {
    if (!state.lastPivot || state.activeTab !== 'tab-pivot') return;
    const box = $('pivot-chart-box');
    if (!box || box.hidden) return;
    clearTimeout(pivotResizeTimer);
    pivotResizeTimer = setTimeout(() => {
      pivotResizeTimer = null;
      if (state.lastPivot && state.activeTab === 'tab-pivot' && !$('pivot-chart-box').hidden) {
        renderPivotChartView();
      }
    }, 120);
  }

  function getActiveTableMeta() {
    return state.tables.find((t) => t.tableName === state.activeTable) || null;
  }

  const SQLITE_PICKER_TYPES = [
    {
      description: 'SQLite Database',
      accept: { 'application/x-sqlite3': ['.sqlite', '.db', '.sqlite3'] }
    }
  ];

  function supportsFsOpen() {
    return typeof window.showOpenFilePicker === 'function';
  }

  function supportsFsSave() {
    return typeof window.showSaveFilePicker === 'function';
  }

  function setSyncBadge(text, variant) {
    const badge = $('db-sync-badge');
    if (!badge) return;
    if (!text) {
      badge.hidden = true;
      badge.textContent = '';
      badge.className = 'sync-badge';
      return;
    }
    badge.hidden = false;
    badge.textContent = text;
    badge.className = 'sync-badge' + (variant ? ' sync-' + variant : '');
  }

  function updateFsAccessStatus() {
    const statusEl = $('fs-access-status');
    if (!statusEl) return;
    if (state.dbFileHandle && state.dbHandleWritable) {
      statusEl.textContent = t('fs.writable_active', { name: state.dbFileHandle.name });
    } else if (state.dbFileHandle) {
      statusEl.textContent = t('fs.read_only_linked', { name: state.dbFileHandle.name });
    } else if (supportsFsSave()) {
      statusEl.textContent = t('fs.no_linked');
    } else {
      statusEl.textContent = t('fs.unsupported');
    }
  }

  function scheduleAutoSave() {
    clearTimeout(state.autoSaveTimer);
    if (state.settings.auto_save_sqlite !== 'true' || !state.dbFileHandle || !state.dbHandleWritable) {
      return;
    }
    state.autoSaveTimer = setTimeout(() => {
      saveSqliteFile({ silent: true });
    }, 600);
  }

  function markDirty(isDirty) {
    state.dirty = Boolean(isDirty);
    $('dirty-dot').hidden = !state.dirty;
    $('save-dirty-dot').hidden = !state.dirty;
    updateDbIndicator();
    if (state.dirty) {
      scheduleAutoSave();
    }
  }

  function updateDbIndicator() {
    const ind = $('db-file-indicator');
    const nameEl = $('db-file-name');
    if (state.tables.length === 0 && !state.currentDbFileName) {
      ind.hidden = true;
      setSyncBadge('', '');
      return;
    }
    ind.hidden = false;
    nameEl.textContent = state.currentDbFileName || 'database-baru.sqlite';

    if (state.saving) {
      setSyncBadge(t('fs.badge_saving'), 'saving');
    } else if (state.dbFileHandle && state.dbHandleWritable) {
      if (state.settings.auto_save_sqlite === 'true') {
        setSyncBadge(state.dirty ? t('fs.badge_autosave_pending') : t('fs.badge_autosave_live'), 'live');
      } else {
        setSyncBadge(state.dirty ? t('fs.badge_unsaved') : t('fs.badge_saved'), state.dirty ? '' : 'live');
      }
    } else if (state.dbFileHandle) {
      setSyncBadge(t('fs.badge_link_write'), '');
    } else {
      setSyncBadge('', '');
    }
    updateFsAccessStatus();
  }

  function renderSidebar() {
    const list = $('table-list');
    list.textContent = '';

    const joinBtn = $('btn-sidebar-join');
    if (joinBtn) joinBtn.disabled = state.tables.length === 0;

    if (state.tables.length === 0) {
      const p = el('p', { className: 'sidebar-empty' });
      I18N.setRichText(p, t('sidebar.empty'));
      list.appendChild(p);
    } else {
      for (const tbl of state.tables) {
        const isActive = tbl.tableName === state.activeTable;
        const badges = [];
        if (tbl.recipe) {
          if (tbl.recipe.missingSources && tbl.recipe.missingSources.length > 0) {
            badges.push(el('span', { className: 'table-missing-dot', title: t('sidebar.missing_dot_title') }));
          } else if (tbl.recipe.isStale) {
            badges.push(el('span', { className: 'table-stale-dot', title: t('sidebar.stale_dot_title') }));
          }
          const isSql = tbl.recipe.recipeType === 'sql';
          badges.push(
            el('span', {
              className: 'table-origin-badge' + (isSql ? ' is-sql' : ''),
              textContent: isSql ? 'SQL' : 'JOIN',
              title: isSql ? t('sidebar.origin_sql_title') : t('sidebar.origin_join_title')
            })
          );
        }
        const btn = el(
          'button',
          {
            type: 'button',
            className: 'table-item' + (isActive ? ' active' : ''),
            'aria-current': isActive ? 'true' : null,
            onClick: () => selectTable(tbl.tableName)
          },
          [
            el('div', { className: 'table-item-main' }, [
              el('div', { className: 'table-item-top' }, [
                el('span', { className: 'table-item-name', textContent: tbl.displayName, title: tbl.displayName }),
                badges.length ? el('span', { className: 'table-item-badges' }, badges) : null
              ]),
              el('span', {
                className: 'table-item-meta',
                textContent: t('sidebar.table_meta', { rows: formatNumber(tbl.rowCount), cols: tbl.columns.length })
              })
            ])
          ]
        );
        list.appendChild(btn);
      }
    }

    // Memory stats
    const st = state.stats || { dbBytes: 0, totalRows: 0, tableCount: 0, health: 'ok' };
    $('stat-db-bytes').textContent = formatBytes(st.dbBytes);
    $('stat-total-rows').textContent = formatNumber(st.totalRows);
    $('stat-table-count').textContent = formatNumber(st.tableCount);

    const badge = $('memory-health-badge');
    const fill = $('memory-meter-fill');
    const meter = $('memory-meter');
    const mb = st.dbBytes / (1024 * 1024);
    const pct = Math.min(100, Math.round((st.dbBytes / HIGH_DB_BYTES) * 100));
    fill.style.width = pct + '%';
    meter.setAttribute('aria-valuenow', String(Math.round(mb)));

    badge.className = 'health-badge health-' + st.health;
    fill.className = 'meter-fill health-' + st.health;
    badge.textContent =
      st.health === 'high' ? t('sidebar.health_high') : st.health === 'warn' ? t('sidebar.health_warn') : t('sidebar.health_ok');
  }

  function syncRecipeUI(meta) {
    const refreshBtn = $('btn-refresh-recipe');
    const editBtn = $('btn-edit-recipe');
    const banner = $('recipe-status-banner');
    const bannerText = $('recipe-status-text');
    const bannerRefresh = $('btn-banner-refresh');
    if (!refreshBtn || !editBtn || !banner) return;

    const recipe = meta && meta.recipe;
    if (!recipe) {
      refreshBtn.hidden = true;
      editBtn.hidden = true;
      banner.hidden = true;
      return;
    }

    const hasMissing = Array.isArray(recipe.missingSources) && recipe.missingSources.length > 0;
    const isStale = Boolean(recipe.isStale);
    const isSql = recipe.recipeType === 'sql';

    refreshBtn.hidden = false;
    refreshBtn.disabled = hasMissing;
    refreshBtn.classList.toggle('btn-warn-soft', !hasMissing && isStale);

    editBtn.hidden = false;
    editBtn.textContent = isSql ? t('recipe.edit_sql_btn') : t('recipe.edit_join_btn');

    if (hasMissing) {
      banner.hidden = false;
      banner.className = 'recipe-banner recipe-danger';
      bannerText.textContent = t('recipe.banner_missing', { sources: recipe.missingSources.join(', ') });
      bannerRefresh.hidden = true;
    } else if (isStale) {
      banner.hidden = false;
      banner.className = 'recipe-banner';
      bannerText.textContent = t('recipe.banner_stale');
      bannerRefresh.hidden = false;
    } else {
      banner.hidden = true;
    }
  }

  function updateVisibility() {
    const hasActive = Boolean(getActiveTableMeta());
    $('empty-state').hidden = hasActive;
    $('table-workspace').hidden = !hasActive;
    syncRecipeUI(getActiveTableMeta());
    updateDbIndicator();
  }

  async function selectTable(tableName, preserveQuery) {
    const meta = state.tables.find((t) => t.tableName === tableName);
    if (!meta) return;
    state.activeTable = tableName;
    if (!preserveQuery) {
      state.page = 1;
      state.sortColumn = '';
      state.sortDir = 'asc';
      state.searchColumn = '__all__';
      state.filters = [];
      renderFilterRows();
      $('filter-panel').hidden = true;
      $('btn-toggle-filters').setAttribute('aria-expanded', 'false');
    }
    state.settings.active_table = tableName;
    state.worker.call('setSettings', { active_table: tableName }).catch(() => {});

    populateSearchColumnOptions(meta);
    populatePivotControls(meta);
    populateSqlHelper(meta);
    state.lastProfile = null;
    state.lastPivot = null;
    state.pivotQueryKey = '';
    renderSidebar();
    updateVisibility();
    $('active-table-title').textContent = meta.displayName;
    $('active-table-meta').textContent = t('workspace.active_meta', {
      rows: formatNumber(meta.rowCount),
      cols: meta.columns.length,
      size: formatBytes(meta.approxBytes)
    });
    updateColumnCountBadge(meta);
    renderColumnManager();
    await Promise.all([runQuery(), refreshSavedViews(tableName), refreshSavedPivots(tableName), refreshSavedQueries()]);
    if (state.activeTab === 'tab-observe') {
      loadProfile();
    } else if (state.activeTab === 'tab-pivot') {
      runPivot();
    }
  }

  function populateSearchColumnOptions(meta) {
    const sel = $('search-column-select');
    const prev = state.searchColumn;
    sel.textContent = '';
    sel.appendChild(el('option', { value: '__all__', textContent: t('common.all_columns') }));
    for (const col of meta.columns) {
      sel.appendChild(el('option', { value: col.name, textContent: col.label || col.name }));
    }
    const valid = prev === '__all__' || meta.columns.some((c) => c.name === prev);
    sel.value = valid ? prev : '__all__';
    state.searchColumn = sel.value;
  }

  function updateColumnCountBadge(meta) {
    const visibleCount = meta.columns.filter((c) => c.visible).length;
    $('column-count-badge').textContent = `${visibleCount}/${meta.columns.length}`;
  }

  function buildHighlightRegex() {
    if (state.settings.highlight_matches !== 'true') return null;
    if (!state.search) return null;
    const { caseSensitive, wholeWord, exactMatch, regex } = state.searchOptions;
    try {
      if (regex) {
        const pat = exactMatch ? `^(?:${state.search})$` : state.search;
        return new RegExp(pat, caseSensitive ? 'g' : 'gi');
      }
      if (exactMatch) {
        return new RegExp(`^${escapeRegex(state.search)}$`, caseSensitive ? 'g' : 'gi');
      }
      if (wholeWord) {
        return new RegExp(`\\b${escapeRegex(state.search)}\\b`, caseSensitive ? 'g' : 'gi');
      }
      return new RegExp(escapeRegex(state.search), caseSensitive ? 'g' : 'gi');
    } catch (_e) {
      return null;
    }
  }

  function appendHighlightedText(parent, text, regex) {
    if (!text) return;
    if (!regex) {
      parent.appendChild(document.createTextNode(text));
      return;
    }
    regex.lastIndex = 0;
    let lastIdx = 0;
    let match;
    let guard = 0;
    while ((match = regex.exec(text)) !== null && guard < 100) {
      guard++;
      if (match.index > lastIdx) {
        parent.appendChild(document.createTextNode(text.slice(lastIdx, match.index)));
      }
      const matchedText = match[0];
      if (!matchedText) {
        regex.lastIndex++;
        continue;
      }
      parent.appendChild(el('mark', { className: 'hl', textContent: matchedText }));
      lastIdx = match.index + matchedText.length;
    }
    if (lastIdx < text.length) {
      parent.appendChild(document.createTextNode(text.slice(lastIdx)));
    }
  }

  async function runQuery() {
    const meta = getActiveTableMeta();
    if (!meta) return;
    const seq = ++state.lastQuerySeq;
    const searchErrorEl = $('search-error');
    searchErrorEl.hidden = true;
    searchErrorEl.textContent = '';

    try {
      const res = await state.worker.call('queryTable', {
        tableName: meta.tableName,
        search: state.search,
        searchColumn: state.searchColumn,
        searchOptions: state.searchOptions,
        filters: state.filters,
        filterLogic: state.filterLogic,
        sortColumn: state.sortColumn,
        sortDir: state.sortDir,
        page: state.page,
        pageSize: state.pageSize,
        visibleColumnsOnly: state.settings.search_visible_only === 'true'
      });

      if (seq !== state.lastQuerySeq) return;

      state.totalMatches = res.totalMatches;
      state.totalTableRows = res.totalTableRows;
      state.totalPages = res.totalPages;
      state.page = res.page;
      state.lastRows = res.rows;

      const idx = state.tables.findIndex((t) => t.tableName === res.tableName);
      if (idx !== -1) {
        state.tables[idx].columns = res.columns;
        state.tables[idx].rowCount = res.totalTableRows;
      }

      renderTable(state.tables[idx] || meta, res.rows);
      updatePaginationUI();

      $('search-summary').textContent = t('search.summary_result', {
        matches: formatNumber(res.totalMatches),
        total: formatNumber(res.totalTableRows),
        ms: res.elapsedMs
      });
      $('table-caption').textContent = t('search.table_caption', {
        name: meta.displayName,
        shown: formatNumber(res.rows.length),
        total: formatNumber(res.totalMatches)
      });
      announceStatus(t('search.announce', {
        shown: res.rows.length,
        total: res.totalMatches,
        name: meta.displayName
      }));
    } catch (err) {
      if (seq !== state.lastQuerySeq) return;
      searchErrorEl.hidden = false;
      searchErrorEl.textContent = err.message || t('search.query_failed');
      $('search-summary').textContent = t('search.query_error');
    }
  }

  function renderTable(meta, rows) {
    const table = $('data-table');
    table.classList.toggle('compact', state.settings.compact_mode === 'true');
    const thead = $('table-head');
    const tbody = $('table-body');
    const emptyRes = $('table-empty-results');

    thead.textContent = '';
    tbody.textContent = '';

    const visibleCols = meta.columns.filter((c) => c.visible);
    const colsToRender = visibleCols.length ? visibleCols : [];

    // Header Row
    const headRow = el('tr');
    const numTh = el('th', { scope: 'col', className: 'col-rownum', textContent: '#' });
    headRow.appendChild(numTh);

    for (const col of colsToRender) {
      const th = el('th', {
        scope: 'col',
        style: { width: col.width + 'px', minWidth: col.width + 'px', maxWidth: col.width + 'px' }
      });
      if (state.sortColumn === col.name) {
        th.setAttribute('aria-sort', state.sortDir === 'desc' ? 'descending' : 'ascending');
      }

      const sortBtn = el(
        'button',
        {
          type: 'button',
          className: 'sort-btn',
          commandfor: 'data-table',
          command: '--sort',
          'aria-description': 'Sortable',
          'data-col': col.name,
          title: `${col.label || col.name} (${col.type || 'text'})`
        },
        [
          el('span', { className: 'sort-label', textContent: col.label || col.name }),
          el('span', { className: 'sort-indicator', 'aria-hidden': 'true' })
        ]
      );

      // Fallback click listener ONLY when Invoker Commands are unsupported
      if (!('commandForElement' in HTMLButtonElement.prototype)) {
        sortBtn.addEventListener('click', () => handleSort(sortBtn));
      }

      const resizer = el('span', {
        className: 'col-resizer',
        title: t('table.resizer_title')
      });
      bindResizer(resizer, th, col.name);

      th.appendChild(sortBtn);
      th.appendChild(resizer);
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);

    if (!colsToRender.length) {
      $('table-empty-message').textContent = t('table.empty_hidden_cols');
      $('btn-reset-search-empty').hidden = true;
      $('btn-show-all-cols-empty').hidden = false;
      emptyRes.hidden = false;
      return;
    }
    if (!rows.length) {
      $('table-empty-message').textContent = t('table.empty_no_matches');
      $('btn-reset-search-empty').hidden = false;
      $('btn-show-all-cols-empty').hidden = true;
      emptyRes.hidden = false;
      return;
    }
    emptyRes.hidden = true;

    const hlRegex = buildHighlightRegex();
    const startIndex = (state.page - 1) * state.pageSize;
    const frag = document.createDocumentFragment();

    rows.forEach((rowObj, idx) => {
      const tr = el('tr', {
        tabindex: '0',
        onClick: (e) => {
          const td = e.target.closest('td[data-col]');
          openRowDetail(rowObj, startIndex + idx + 1, td ? td.getAttribute('data-col') : '', idx);
        },
        onKeydown: (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            openRowDetail(rowObj, startIndex + idx + 1, '', idx);
          }
        }
      });
      tr.appendChild(
        el('th', {
          scope: 'row',
          className: 'col-rownum',
          textContent: String(startIndex + idx + 1)
        })
      );

      for (const col of colsToRender) {
        const val = rowObj[col.name] == null ? '' : String(rowObj[col.name]);
        const shouldHl =
          hlRegex && (state.searchColumn === '__all__' || state.searchColumn === col.name);
        const isMonoType = col.type === 'number' || col.type === 'date';
        const td = el('td', {
          'data-col': col.name,
          className: isMonoType ? 'mono' : null,
          title: val.length > 40 ? val.slice(0, 300) : null,
          style: { width: col.width + 'px', maxWidth: col.width + 'px' }
        });
        appendHighlightedText(td, val, shouldHl ? hlRegex : null);
        tr.appendChild(td);
      }
      frag.appendChild(tr);
    });
    tbody.appendChild(frag);
  }

  function handleSort(button) {
    const colName = button.getAttribute('data-col');
    if (!colName) return;
    if (state.sortColumn === colName) {
      if (state.sortDir === 'asc') {
        state.sortDir = 'desc';
      } else {
        state.sortColumn = '';
        state.sortDir = 'asc';
      }
    } else {
      state.sortColumn = colName;
      state.sortDir = 'asc';
    }
    state.page = 1;
    runQuery();
  }

  function mutateActiveColumn(colName, mutator) {
    const meta = getActiveTableMeta();
    if (!meta) return null;
    const liveCol = meta.columns.find((c) => c.name === colName);
    if (!liveCol) return meta;
    mutator(liveCol, meta);
    return meta;
  }

  function bindResizer(resizer, th, colName) {
    resizer.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const meta = getActiveTableMeta();
      const liveCol = meta && meta.columns.find((c) => c.name === colName);
      if (!liveCol) return;
      const startX = e.clientX;
      const startWidth = liveCol.width;
      resizer.classList.add('dragging');
      resizer.setPointerCapture(e.pointerId);

      const onMove = (ev) => {
        const nextWidth = Math.max(56, Math.min(900, Math.round(startWidth + (ev.clientX - startX))));
        mutateActiveColumn(colName, (c) => {
          c.width = nextWidth;
        });
        th.style.width = nextWidth + 'px';
        th.style.minWidth = nextWidth + 'px';
        th.style.maxWidth = nextWidth + 'px';
      };

      const onUp = () => {
        resizer.classList.remove('dragging');
        resizer.removeEventListener('pointermove', onMove);
        resizer.removeEventListener('pointerup', onUp);
        resizer.removeEventListener('pointercancel', onUp);
        persistColumnsConfig();
        renderTable(getActiveTableMeta(), state.lastRows);
        renderColumnManager();
      };

      resizer.addEventListener('pointermove', onMove);
      resizer.addEventListener('pointerup', onUp);
      resizer.addEventListener('pointercancel', onUp);
    });

    resizer.addEventListener('dblclick', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const liveMeta = mutateActiveColumn(colName, (c) => {
        c.width = c.width <= 105 ? 200 : 90;
      });
      if (!liveMeta) return;
      persistColumnsConfig();
      renderTable(liveMeta, state.lastRows);
      renderColumnManager();
    });
  }

  async function persistColumnsConfig() {
    const meta = getActiveTableMeta();
    if (!meta) return;
    const seq = ++state.columnsSaveSeq;
    const columnsSnapshot = meta.columns.map((c) => ({ ...c }));
    const tableName = meta.tableName;
    try {
      const res = await state.worker.call('updateTableColumns', {
        tableName,
        columns: columnsSnapshot
      });
      if (seq === state.columnsSaveSeq) {
        const idx = state.tables.findIndex((t) => t.tableName === tableName);
        if (idx !== -1) {
          state.tables[idx].columns = res.table.columns;
        } else {
          state.tables = res.tables;
        }
        updateColumnCountBadge(res.table);
      }
      markDirty(true);
    } catch (err) {
      showToast(t('toast.col_save_err', { msg: err.message }), 'error');
    }
  }

  function updatePaginationUI() {
    const start = state.totalMatches === 0 ? 0 : (state.page - 1) * state.pageSize + 1;
    const end = Math.min(state.totalMatches, state.page * state.pageSize);
    $('page-range-label').textContent = t('pagination.range', {
      start: formatNumber(start),
      end: formatNumber(end),
      total: formatNumber(state.totalMatches)
    });
    $('page-jump-input').value = String(state.page);
    $('page-jump-input').max = String(state.totalPages);
    $('page-total-label').textContent = `/ ${formatNumber(state.totalPages)}`;
    $('btn-page-first').disabled = state.page <= 1;
    $('btn-page-prev').disabled = state.page <= 1;
    $('btn-page-next').disabled = state.page >= state.totalPages;
    $('btn-page-last').disabled = state.page >= state.totalPages;
  }

  // --- Column Manager ---
  function renderColumnManager() {
    const meta = getActiveTableMeta();
    const list = $('col-manager-list');
    list.textContent = '';
    if (!meta) return;

    const filter = state.colSearchQuery.trim().toLowerCase();
    const cols = meta.columns;

    cols.forEach((col, idx) => {
      const colName = col.name;
      if (filter && !(col.label || colName).toLowerCase().includes(filter)) return;

      const checkbox = el('input', {
        type: 'checkbox',
        onChange: () => {
          const liveMeta = mutateActiveColumn(colName, (c) => {
            c.visible = checkbox.checked;
          });
          if (!liveMeta) return;
          persistColumnsConfig();
          renderTable(liveMeta, state.lastRows);
          updateColumnCountBadge(liveMeta);
        }
      });
      checkbox.checked = Boolean(col.visible);

      const typeSel = el(
        'select',
        {
          className: 'col-type-select',
          'aria-label': t('col_mgr.type_aria', { col: col.label || colName }),
          onChange: () => {
            const nextType = typeSel.value;
            const liveMeta = mutateActiveColumn(colName, (c) => {
              c.type = nextType;
            });
            if (!liveMeta) return;
            persistColumnsConfig();
            if (state.sortColumn === colName) {
              runQuery();
            } else {
              renderTable(liveMeta, state.lastRows);
            }
          }
        },
        [
          el('option', { value: 'text', textContent: t('col_mgr.type_text') }),
          el('option', { value: 'number', textContent: t('col_mgr.type_number') }),
          el('option', { value: 'date', textContent: t('col_mgr.type_date') }),
          el('option', { value: 'url', textContent: t('col_mgr.type_url') }),
          el('option', { value: 'boolean', textContent: t('col_mgr.type_boolean') })
        ]
      );
      typeSel.value = col.type || 'text';

      const widthInput = el('input', {
        type: 'number',
        className: 'col-width-input',
        min: '56',
        max: '900',
        value: String(col.width),
        'aria-label': t('col_mgr.width_aria', { col: col.label || colName }),
        onChange: () => {
          const val = Math.max(56, Math.min(900, parseInt(widthInput.value, 10) || 180));
          widthInput.value = String(val);
          const liveMeta = mutateActiveColumn(colName, (c) => {
            c.width = val;
          });
          if (!liveMeta) return;
          persistColumnsConfig();
          renderTable(liveMeta, state.lastRows);
        }
      });

      const upBtn = el('button', {
        type: 'button',
        className: 'icon-btn icon-btn-sm',
        textContent: '↑',
        title: t('col_mgr.move_up'),
        disabled: idx === 0,
        onClick: () => moveColumn(idx, -1)
      });

      const downBtn = el('button', {
        type: 'button',
        className: 'icon-btn icon-btn-sm',
        textContent: '↓',
        title: t('col_mgr.move_down'),
        disabled: idx === cols.length - 1,
        onClick: () => moveColumn(idx, 1)
      });

      const item = el('div', { className: 'col-manager-item' }, [
        el('label', { className: 'col-manager-check', title: col.label || col.name }, [
          checkbox,
          el('span', { textContent: col.label || col.name })
        ]),
        el('div', { className: 'col-manager-controls' }, [
          typeSel,
          widthInput,
          upBtn,
          downBtn
        ])
      ]);
      list.appendChild(item);
    });
  }

  function moveColumn(index, delta) {
    const meta = getActiveTableMeta();
    if (!meta) return;
    const target = index + delta;
    if (target < 0 || target >= meta.columns.length) return;
    const cols = meta.columns;
    const tmp = cols[index];
    cols[index] = cols[target];
    cols[target] = tmp;
    cols.forEach((c, i) => {
      c.order = i;
    });
    persistColumnsConfig();
    renderTable(meta, state.lastRows);
    renderColumnManager();
  }

  function bulkUpdateColumns(mutator) {
    const meta = getActiveTableMeta();
    if (!meta) return;
    mutator(meta.columns);
    persistColumnsConfig();
    renderTable(meta, state.lastRows);
    renderColumnManager();
    updateColumnCountBadge(meta);
  }

  // --- Filter Builder ---
  const FILTER_OPERATORS = [
    { value: 'contains', key: 'filter.op_contains' },
    { value: 'not_contains', key: 'filter.op_not_contains' },
    { value: 'exact', key: 'filter.op_exact' },
    { value: 'not_exact', key: 'filter.op_not_exact' },
    { value: 'starts_with', key: 'filter.op_starts_with' },
    { value: 'ends_with', key: 'filter.op_ends_with' },
    { value: 'regex', key: 'filter.op_regex' },
    { value: 'is_empty', key: 'filter.op_is_empty' },
    { value: 'not_empty', key: 'filter.op_not_empty' },
    { value: 'gt', key: 'filter.op_gt' },
    { value: 'gte', key: 'filter.op_gte' },
    { value: 'lt', key: 'filter.op_lt' },
    { value: 'lte', key: 'filter.op_lte' }
  ];

  function updateFilterCountBadge() {
    const activeCount = state.filters.filter(
      (f) => f.operator === 'is_empty' || f.operator === 'not_empty' || String(f.value || '') !== ''
    ).length;
    const badge = $('filter-count-badge');
    badge.hidden = activeCount === 0;
    badge.textContent = String(activeCount);
  }

  function renderFilterRows() {
    const meta = getActiveTableMeta();
    const container = $('filter-rows');
    container.textContent = '';
    updateFilterCountBadge();
    if (!meta) return;

    state.filters.forEach((f) => {
      const colSel = el(
        'select',
        {
          'aria-label': t('filter.col_aria'),
          onChange: () => {
            f.column = colSel.value;
            scheduleQuery();
          }
        },
        meta.columns.map((c) => el('option', { value: c.name, textContent: c.label || c.name }))
      );
      colSel.value = f.column;

      const opSel = el(
        'select',
        {
          'aria-label': t('filter.op_aria'),
          onChange: () => {
            f.operator = opSel.value;
            const noVal = f.operator === 'is_empty' || f.operator === 'not_empty';
            valInput.disabled = noVal;
            if (noVal) valInput.value = '';
            updateFilterCountBadge();
            scheduleQuery();
          }
        },
        FILTER_OPERATORS.map((o) => el('option', { value: o.value, textContent: t(o.key) }))
      );
      opSel.value = f.operator;

      const valInput = el('input', {
        type: 'text',
        placeholder: t('filter.val_placeholder'),
        value: f.value || '',
        disabled: f.operator === 'is_empty' || f.operator === 'not_empty',
        onInput: () => {
          f.value = valInput.value;
          updateFilterCountBadge();
          scheduleQuery();
        }
      });

      const csBtn = el('button', {
        type: 'button',
        className: 'toggle-chip',
        'aria-pressed': f.caseSensitive ? 'true' : 'false',
        title: t('search.opt_case_aria'),
        textContent: 'Aa',
        onClick: () => {
          f.caseSensitive = !f.caseSensitive;
          csBtn.setAttribute('aria-pressed', f.caseSensitive ? 'true' : 'false');
          scheduleQuery();
        }
      });

      const rmBtn = el('button', {
        type: 'button',
        className: 'icon-btn icon-btn-sm icon-btn-close',
        title: t('filter.remove_title'),
        'aria-label': t('filter.remove_aria'),
        textContent: '×',
        onClick: () => {
          state.filters = state.filters.filter((x) => x.id !== f.id);
          if (state.filters.length === 0 && !$('filter-panel').hidden) {
            addFilterRow();
          } else {
            renderFilterRows();
          }
          scheduleQuery();
        }
      });

      container.appendChild(el('div', { className: 'filter-row' }, [colSel, opSel, valInput, csBtn, rmBtn]));
    });
  }

  function addFilterRow() {
    const meta = getActiveTableMeta();
    if (!meta || !meta.columns.length) return;
    state.filters.push({
      id: state.filterIdCounter++,
      column: meta.columns[0].name,
      operator: 'contains',
      value: '',
      caseSensitive: false
    });
    renderFilterRows();
    const container = $('filter-rows');
    if (container) {
      container.scrollTop = container.scrollHeight;
    }
  }

  function scheduleQuery() {
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => {
      state.page = 1;
      runQuery();
    }, 180);
  }

  // --- Saved Views ---
  async function refreshSavedViews(tableName) {
    if (!tableName) {
      state.views = [];
      renderSavedViews();
      return;
    }
    try {
      state.views = await state.worker.call('listViews', { tableName });
    } catch (_e) {
      state.views = [];
    }
    renderSavedViews();
  }

  function renderSavedViews() {
    const list = $('views-list');
    const badge = $('views-count-badge');
    if (!list) return;
    list.textContent = '';

    if (badge) {
      badge.hidden = state.views.length === 0;
      badge.textContent = String(state.views.length);
    }

    if (state.views.length === 0) {
      list.appendChild(
        el('p', {
          className: 'sidebar-empty',
          textContent: t('views.empty')
        })
      );
      return;
    }

    for (const view of state.views) {
      const applyBtn = el('button', {
        type: 'button',
        className: 'view-apply-btn',
        textContent: view.name,
        title: t('views.apply_title', { name: view.name }),
        onClick: () => applySavedView(view)
      });
      const updateBtn = el('button', {
        type: 'button',
        className: 'btn btn-xs',
        textContent: t('common.save'),
        title: t('views.overwrite_title'),
        onClick: () => saveCurrentView(view.viewId, view.name)
      });
      const delBtn = el('button', {
        type: 'button',
        className: 'icon-btn icon-btn-sm icon-btn-close',
        textContent: '×',
        title: t('views.delete_title'),
        'aria-label': t('views.delete_aria', { name: view.name }),
        onClick: () => deleteSavedView(view.viewId)
      });
      list.appendChild(
        el('div', { className: 'view-item' }, [
          applyBtn,
          el('div', { className: 'col-manager-controls' }, [updateBtn, delBtn])
        ])
      );
    }
  }

  async function saveCurrentView(viewId, overrideName) {
    const meta = getActiveTableMeta();
    if (!meta) return;
    const nameInput = $('view-name-input');
    const name = (overrideName || (nameInput && nameInput.value) || '').trim();
    if (!name) {
      showToast(t('views.need_name'), 'error');
      if (nameInput) nameInput.focus();
      return;
    }

    const viewState = {
      columns: meta.columns.map((c) => ({ ...c })),
      search: state.search,
      searchColumn: state.searchColumn,
      searchOptions: { ...state.searchOptions },
      filters: state.filters.map((f) => ({
        column: f.column,
        operator: f.operator,
        value: f.value,
        caseSensitive: Boolean(f.caseSensitive)
      })),
      filterLogic: state.filterLogic,
      sortColumn: state.sortColumn,
      sortDir: state.sortDir,
      pageSize: state.pageSize
    };

    try {
      const res = await state.worker.call('saveView', {
        tableName: meta.tableName,
        viewId: viewId || undefined,
        name,
        state: viewState
      });
      state.views = res.views;
      if (!viewId && nameInput) nameInput.value = '';
      renderSavedViews();
      markDirty(true);
      showToast(t('views.saved', { name }), 'ok');
    } catch (err) {
      showToast(t('views.save_err', { msg: err.message }), 'error');
    }
  }

  async function applySavedView(view) {
    const meta = getActiveTableMeta();
    if (!meta || !view || !view.state) return;
    const vs = view.state;

    if (Array.isArray(vs.columns)) {
      const res = await state.worker.call('updateTableColumns', {
        tableName: meta.tableName,
        columns: vs.columns
      });
      const idx = state.tables.findIndex((t) => t.tableName === meta.tableName);
      if (idx !== -1) state.tables[idx].columns = res.table.columns;
      updateColumnCountBadge(res.table);
      renderColumnManager();
    }

    state.search = vs.search || '';
    $('search-input').value = state.search;
    const colValid = vs.searchColumn === '__all__' || meta.columns.some((c) => c.name === vs.searchColumn);
    state.searchColumn = colValid ? vs.searchColumn : '__all__';
    $('search-column-select').value = state.searchColumn;

    const opts = vs.searchOptions || {};
    state.searchOptions = {
      caseSensitive: Boolean(opts.caseSensitive),
      wholeWord: Boolean(opts.wholeWord),
      exactMatch: Boolean(opts.exactMatch),
      regex: Boolean(opts.regex)
    };
    $('opt-case').setAttribute('aria-pressed', String(state.searchOptions.caseSensitive));
    $('opt-word').setAttribute('aria-pressed', String(state.searchOptions.wholeWord));
    $('opt-exact').setAttribute('aria-pressed', String(state.searchOptions.exactMatch));
    $('opt-regex').setAttribute('aria-pressed', String(state.searchOptions.regex));

    state.filterLogic = vs.filterLogic === 'OR' ? 'OR' : 'AND';
    $('filter-logic-select').value = state.filterLogic;
    state.filters = Array.isArray(vs.filters)
      ? vs.filters.map((f) => ({
          id: state.filterIdCounter++,
          column: f.column,
          operator: f.operator || 'contains',
          value: f.value || '',
          caseSensitive: Boolean(f.caseSensitive)
        }))
      : [];
    renderFilterRows();
    const hasFilters = state.filters.length > 0;
    $('filter-panel').hidden = !hasFilters;
    $('btn-toggle-filters').setAttribute('aria-expanded', String(hasFilters));

    state.sortColumn = vs.sortColumn || '';
    state.sortDir = vs.sortDir === 'desc' ? 'desc' : 'asc';
    state.pageSize = Math.max(10, parseInt(vs.pageSize, 10) || 100);
    $('page-size-select').value = String(state.pageSize);
    state.page = 1;

    const pop = $('views-popover');
    if (pop) {
      if (typeof pop.hidePopover === 'function') {
        try { pop.hidePopover(); } catch (_e) {}
      }
      pop.classList.remove(':popover-open');
    }

    await runQuery();
    showToast(t('views.applied', { name: view.name }), 'ok');
  }

  async function deleteSavedView(viewId) {
    try {
      const res = await state.worker.call('deleteView', { viewId });
      state.views = res.views;
      renderSavedViews();
      markDirty(true);
    } catch (err) {
      showToast(t('views.delete_err', { msg: err.message }), 'error');
    }
  }

  // --- Row Detail Inspector ---
  function appendDetailValue(parent, val) {
    if (!val) {
      parent.textContent = '—';
      return;
    }
    const urlRe = /https?:\/\/[^\s<>"']+/gi;
    let lastIdx = 0;
    let m;
    while ((m = urlRe.exec(val)) !== null) {
      if (m.index > lastIdx) {
        parent.appendChild(document.createTextNode(val.slice(lastIdx, m.index)));
      }
      const rawUrl = m[0];
      let validHref = '';
      try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          validHref = parsed.href;
        }
      } catch (_e) {}
      if (validHref) {
        parent.appendChild(
          el('a', {
            href: validHref,
            target: '_blank',
            rel: 'noopener noreferrer',
            className: 'detail-link',
            textContent: rawUrl
          })
        );
      } else {
        parent.appendChild(document.createTextNode(rawUrl));
      }
      lastIdx = m.index + rawUrl.length;
    }
    if (lastIdx < val.length) {
      parent.appendChild(document.createTextNode(val.slice(lastIdx)));
    }
  }

  function applyQuickValueFilter(colName, colLabel, value) {
    state.filters = [
      {
        id: state.filterIdCounter++,
        column: colName,
        operator: value === '' ? 'is_empty' : 'exact',
        value: value === '' ? '' : value,
        caseSensitive: true
      }
    ];
    state.filterLogic = 'AND';
    $('filter-logic-select').value = 'AND';
    $('filter-panel').hidden = false;
    $('btn-toggle-filters').setAttribute('aria-expanded', 'true');
    renderFilterRows();
    state.page = 1;
    $('dialog-row-detail').close();
    runQuery();
    showToast(t('toast.filter_applied', { col: colLabel }), 'ok');
  }

  function updateRowNavButtons() {
    const detail = state.activeDetailRow;
    const prevBtn = $('btn-row-prev');
    const nextBtn = $('btn-row-next');
    if (!detail || !prevBtn || !nextBtn) return;
    const idx = detail.rowIndex;
    prevBtn.disabled = idx <= 0 && state.page <= 1;
    nextBtn.disabled = idx >= state.lastRows.length - 1 && state.page >= state.totalPages;
  }

  async function navigateRowDetail(delta) {
    const detail = state.activeDetailRow;
    if (!detail) return;
    const nextIdx = detail.rowIndex + delta;

    if (nextIdx >= 0 && nextIdx < state.lastRows.length) {
      const startIndex = (state.page - 1) * state.pageSize;
      openRowDetail(state.lastRows[nextIdx], startIndex + nextIdx + 1, detail.clickedCol, nextIdx);
      return;
    }

    if (delta < 0 && state.page > 1) {
      state.page--;
      await runQuery();
      if (state.lastRows.length > 0) {
        const idx = state.lastRows.length - 1;
        const startIndex = (state.page - 1) * state.pageSize;
        openRowDetail(state.lastRows[idx], startIndex + idx + 1, detail.clickedCol, idx);
      }
      return;
    }

    if (delta > 0 && state.page < state.totalPages) {
      state.page++;
      await runQuery();
      if (state.lastRows.length > 0) {
        const startIndex = (state.page - 1) * state.pageSize;
        openRowDetail(state.lastRows[0], startIndex + 1, detail.clickedCol, 0);
      }
    }
  }

  function renderRowDetailList(filterText) {
    const detail = state.activeDetailRow;
    const list = $('row-detail-list');
    list.textContent = '';
    if (!detail) return null;

    const q = String(filterText || '').trim().toLowerCase();
    let clickedEl = null;

    for (const col of detail.columns) {
      const label = col.label || col.name;
      const val = detail.rowObj[col.name] == null ? '' : String(detail.rowObj[col.name]);
      if (q && !label.toLowerCase().includes(q) && !col.name.toLowerCase().includes(q) && !val.toLowerCase().includes(q)) {
        continue;
      }
      const isClicked = Boolean(detail.clickedCol && col.name === detail.clickedCol);
      const valEl = el('div', { className: 'row-detail-val' });
      appendDetailValue(valEl, val);

      const item = el(
        'div',
        { className: 'row-detail-item' + (isClicked ? ' is-clicked' : '') },
        [
          el('div', { className: 'row-detail-key', textContent: label }),
          valEl,
          el('div', { className: 'row-detail-actions' }, [
            el('button', {
              type: 'button',
              className: 'btn btn-xs',
              title: t('row_detail.filter_col_title'),
              textContent: 'Filter',
              onClick: () => applyQuickValueFilter(col.name, label, val)
            }),
            el('button', {
              type: 'button',
              className: 'btn btn-xs',
              textContent: 'Copy',
              onClick: () => copyText(val, label)
            })
          ])
        ]
      );
      if (isClicked) clickedEl = item;
      list.appendChild(item);
    }

    if (!list.children.length) {
      list.appendChild(
        el('div', {
          className: 'row-detail-item',
          textContent: t('row_detail.no_matching_cols')
        })
      );
    }

    return clickedEl;
  }

  function openRowDetail(rowObj, rowNum, clickedCol, rowIndex) {
    const meta = getActiveTableMeta();
    if (!meta) return;
    const resolvedIdx = typeof rowIndex === 'number' ? rowIndex : state.lastRows.indexOf(rowObj);
    state.activeDetailRow = {
      rowObj,
      rowNum,
      columns: meta.columns,
      clickedCol: clickedCol || '',
      rowIndex: resolvedIdx >= 0 ? resolvedIdx : 0
    };
    $('dialog-row-title').textContent = t('row_detail.title_num', { num: formatNumber(rowNum) });
    $('dialog-row-subtitle').textContent = t('row_detail.subtitle', {
      table: meta.displayName,
      cols: meta.columns.length
    });

    const filterInput = $('row-detail-filter');
    const currentFilter = filterInput.value;
    const dlg = $('dialog-row-detail');
    if (!dlg.open) {
      filterInput.value = '';
    }
    const clickedEl = renderRowDetailList(dlg.open ? currentFilter : '');
    updateRowNavButtons();

    const body = dlg.querySelector('.modal-body');
    if (!dlg.open) dlg.showModal();
    if (body) body.scrollTop = 0;
    if (clickedEl) {
      requestAnimationFrame(() => {
        clickedEl.scrollIntoView({ block: 'center' });
      });
    }
  }

  // --- Import CSV Flow ---
  function openImportDialog(file, presetMode) {
    const dlg = $('dialog-import');
    populateImportTableSelect();

    const mode = presetMode && state.tables.length > 0 ? presetMode : 'new';
    const modeRadio = dlg.querySelector(`input[name="import-mode"][value="${mode}"]`);
    if (modeRadio) modeRadio.checked = true;
    $('radio-mode-append').disabled = state.tables.length === 0;
    $('radio-mode-replace').disabled = state.tables.length === 0;

    const firstRowRadio = dlg.querySelector('input[name="import-header-mode"][value="first_row"]');
    if (firstRowRadio) firstRowRadio.checked = true;
    state.importCustomHeaders = [];
    state.importFirstRowRaw = [];
    $('import-custom-skip-first').checked = false;
    $('import-custom-headers-wrap').hidden = true;
    $('import-custom-headers-grid').textContent = '';

    syncImportModeUI();

    $('import-progress-wrap').hidden = true;
    $('import-progress-fill').style.width = '0%';
    $('import-progress-pct').textContent = '0%';
    $('btn-import-submit').disabled = true;
    $('btn-import-cancel').disabled = false;
    $('import-preview-wrap').hidden = true;
    $('import-size-warning').hidden = true;

    if (file) {
      setImportFile(file);
    } else {
      state.importFile = null;
      state.importPreview = null;
      $('import-file-info').textContent = t('import.no_file');
      $('import-new-name').value = '';
    }

    if (!dlg.open) dlg.showModal();
  }

  function populateImportTableSelect() {
    const sel = $('import-existing-table');
    sel.textContent = '';
    for (const tbl of state.tables) {
      sel.appendChild(
        el('option', {
          value: tbl.tableName,
          textContent: `${tbl.displayName} (${t('sidebar.table_meta', { rows: formatNumber(tbl.rowCount), cols: tbl.columns.length })})`
        })
      );
    }
    if (state.activeTable) sel.value = state.activeTable;
  }

  function getSelectedImportMode() {
    const checked = document.querySelector('input[name="import-mode"]:checked');
    return checked ? checked.value : 'new';
  }

  function getSelectedHeaderMode() {
    const checked = document.querySelector('input[name="import-header-mode"]:checked');
    return checked ? checked.value : 'first_row';
  }

  let customHdrDebounceTimer = null;

  function renderCustomHeaderInputs(colCount) {
    const grid = $('import-custom-headers-grid');
    grid.textContent = '';
    const count = Math.max(0, Number(colCount) || 0);
    while (state.importCustomHeaders.length < count) {
      state.importCustomHeaders.push('');
    }
    if (state.importCustomHeaders.length > count) {
      state.importCustomHeaders.length = count;
    }

    for (let i = 0; i < count; i++) {
      const inp = el('input', {
        type: 'text',
        placeholder: `col_${i + 1}`,
        value: state.importCustomHeaders[i] || '',
        'aria-label': t('import.custom_col_aria', { index: i + 1 }),
        onInput: () => {
          state.importCustomHeaders[i] = inp.value;
          clearTimeout(customHdrDebounceTimer);
          customHdrDebounceTimer = setTimeout(() => {
            refreshImportPreview();
          }, 150);
        }
      });
      grid.appendChild(
        el('label', { className: 'custom-hdr-field' }, [
          el('span', { className: 'custom-hdr-idx', textContent: `#${i + 1}` }),
          inp
        ])
      );
    }
  }

  function syncCustomHeaderInputsValues() {
    const inputs = $('import-custom-headers-grid').querySelectorAll('input');
    inputs.forEach((inp, i) => {
      inp.value = state.importCustomHeaders[i] || '';
    });
  }

  function syncHeaderModeUI() {
    const headerMode = getSelectedHeaderMode();
    const importMode = getSelectedImportMode();
    $('import-custom-headers-wrap').hidden = headerMode !== 'custom';
    $('btn-custom-hdr-from-table').hidden = importMode === 'new';
    if (headerMode === 'custom') {
      const colCount =
        (state.importPreview && state.importPreview.columnCount) ||
        state.importFirstRowRaw.length ||
        state.importCustomHeaders.length;
      if ($('import-custom-headers-grid').children.length !== colCount) {
        renderCustomHeaderInputs(colCount);
      }
    }
    if (state.importFile) {
      refreshImportPreview();
    }
  }

  function syncImportModeUI() {
    const mode = getSelectedImportMode();
    $('import-target-new').hidden = mode !== 'new';
    $('import-target-existing').hidden = mode === 'new';
    $('import-add-missing-wrap').hidden = mode !== 'append';
    $('btn-custom-hdr-from-table').hidden = mode === 'new';
    if (state.importFile) {
      refreshImportPreview();
    }
  }

  function setImportFile(file) {
    state.importFile = file;
    state.importCustomHeaders = [];
    state.importFirstRowRaw = [];
    $('import-custom-headers-grid').textContent = '';
    $('import-file-info').textContent = `${file.name} (${formatBytes(file.size)})`;
    const baseName = file.name.replace(/\.(csv|tsv|txt)$/i, '');
    $('import-new-name').value = baseName;

    const warn = $('import-size-warning');
    if (file.size >= DANGER_FILE_BYTES) {
      warn.hidden = false;
      warn.className = 'alert-box alert-danger';
      warn.textContent = t('import.warn_over_150', { size: formatBytes(file.size) });
    } else if (file.size >= WARN_BYTES) {
      warn.hidden = false;
      warn.className = 'alert-box';
      warn.textContent = t('import.warn_over_50', { size: formatBytes(file.size) });
    } else {
      warn.hidden = true;
    }

    refreshImportPreview();
  }

  async function refreshImportPreview() {
    if (!state.importFile) return;
    const mode = getSelectedImportMode();
    const compareTable = mode !== 'new' ? $('import-existing-table').value : '';
    const delimiter = $('import-delimiter').value;
    const headerMode = getSelectedHeaderMode();
    const skipFirstRow = $('import-custom-skip-first').checked;

    try {
      const preview = await state.worker.call('inspectCsvPreview', {
        file: state.importFile,
        options: {
          delimiter,
          compareTable,
          headerMode,
          customHeaders: state.importCustomHeaders,
          skipFirstRow
        }
      });
      state.importPreview = preview;
      state.importFirstRowRaw = preview.firstRowRaw || [];

      if (headerMode === 'custom') {
        const expected = preview.columnCount || state.importFirstRowRaw.length;
        if ($('import-custom-headers-grid').children.length !== expected) {
          renderCustomHeaderInputs(expected);
        }
      }

      const row1Label = preview.skipFirst ? t('import.preview_row1_header') : t('import.preview_row1_data');
      const sepLabel = preview.delimiter === '\t' ? 'TAB' : `"${preview.delimiter}"`;
      const sepHint = preview.sepDirective
        ? t('import.preview_sep_hint', { sep: preview.sepDirective === '\t' ? 'TAB' : preview.sepDirective })
        : '';
      $('import-preview-meta').textContent = t('import.preview_meta', {
        cols: preview.headers.length,
        sep: sepLabel,
        hint: sepHint,
        row1: row1Label
      });

      const pt = $('import-preview-table');
      pt.textContent = '';
      const thead = el('thead');
      thead.appendChild(el('tr', null, preview.headers.map((h) => el('th', { textContent: h }))));
      const tbody = el('tbody');
      preview.previewRows.forEach((row) => {
        tbody.appendChild(el('tr', null, row.map((v) => el('td', { textContent: v }))));
      });
      pt.appendChild(thead);
      pt.appendChild(tbody);
      $('import-preview-wrap').hidden = false;

      const diffEl = $('import-schema-diff');
      const dedupWrap = $('import-dedup-wrap');
      const dedupColSel = $('import-dedup-column');
      if (preview.schemaDiff && mode === 'append') {
        const d = preview.schemaDiff;
        diffEl.hidden = false;
        diffEl.textContent = '';
        diffEl.appendChild(
          document.createTextNode(
            t('import.schema_match', { count: d.matched.length }) +
              (d.added.length ? t('import.schema_added', { cols: d.added.join(', ') }) : '') +
              (d.missing.length ? t('import.schema_missing', { cols: d.missing.join(', ') }) : '')
          )
        );

        const prevDedup = dedupColSel.value;
        dedupColSel.textContent = '';
        dedupColSel.appendChild(el('option', { value: '', textContent: t('import.dedup_none') }));
        for (const colName of d.matched) {
          dedupColSel.appendChild(el('option', { value: colName, textContent: colName }));
        }
        dedupColSel.value = d.matched.includes(prevDedup) ? prevDedup : '';
        $('import-dedup-strategy-wrap').hidden = !dedupColSel.value;
        dedupWrap.hidden = d.matched.length === 0;
      } else {
        diffEl.hidden = true;
        dedupWrap.hidden = true;
        dedupColSel.value = '';
        $('import-dedup-strategy-wrap').hidden = true;
      }

      $('btn-import-submit').disabled = preview.headers.length === 0;
    } catch (err) {
      showToast(t('import.preview_err', { msg: err.message }), 'error');
      $('btn-import-submit').disabled = true;
    }
  }

  async function submitImport() {
    if (!state.importFile || state.importing) return;
    const mode = getSelectedImportMode();
    const tableName = mode !== 'new' ? $('import-existing-table').value : '';
    const displayName = mode === 'new' ? $('import-new-name').value.trim() : '';
    const delimiter = $('import-delimiter').value;
    const addMissingColumns = $('import-add-missing').checked;
    const headerMode = getSelectedHeaderMode();
    const customHeaders = headerMode === 'custom' ? state.importCustomHeaders.slice() : [];
    const skipFirstRow = headerMode === 'custom' ? $('import-custom-skip-first').checked : false;
    const dedupColumn = mode === 'append' ? $('import-dedup-column').value : '';
    const dedupStrategy = $('import-dedup-strategy').value || 'skip';

    state.importing = true;
    $('btn-import-submit').disabled = true;
    $('btn-import-cancel').disabled = true;
    $('import-progress-wrap').hidden = false;
    $('import-progress-text').textContent = t('import.progress_importing');

    try {
      const res = await state.worker.call(
        'importCsv',
        {
          file: state.importFile,
          fileName: state.importFile.name,
          fileSize: state.importFile.size,
          mode,
          tableName,
          displayName,
          delimiter,
          addMissingColumns,
          headerMode,
          customHeaders,
          skipFirstRow,
          dedupColumn,
          dedupStrategy
        },
        {
          onProgress: (p) => {
            const pct = p.totalBytes ? Math.min(100, Math.round((p.bytesProcessed / p.totalBytes) * 100)) : 50;
            $('import-progress-fill').style.width = pct + '%';
            $('import-progress-pct').textContent = pct + '%';
            $('import-progress-text').textContent = t('import.progress_rows', { rows: formatNumber(p.rowsInserted) });
          }
        }
      );

      state.tables = res.tables;
      state.stats = res.stats;
      markDirty(true);
      $('dialog-import').close();
      await selectTable(res.table.tableName, false);
      const summaryParts = [t('import.summary_rows', { rows: formatNumber(res.rowsInserted) })];
      if (res.rowsUpdated > 0) summaryParts.push(t('import.summary_updated', { rows: formatNumber(res.rowsUpdated) }));
      if (res.rowsSkipped > 0) summaryParts.push(t('import.summary_skipped', { rows: formatNumber(res.rowsSkipped) }));
      showToast(t('import.done_toast', { table: res.table.displayName, summary: summaryParts.join(', ') }), 'ok');

      if (res.stats.health === 'high') {
        showToast(t('import.high_mem_toast'), 'error');
      }
    } catch (err) {
      showToast(t('import.failed_toast', { msg: err.message }), 'error');
    } finally {
      state.importing = false;
      $('btn-import-cancel').disabled = false;
      $('btn-import-submit').disabled = false;
    }
  }

  // --- Save / Load SQLite (File System Access API + Fallback) ---
  async function ensureHandleWritePermission(handle, interactive) {
    if (!handle || typeof handle.queryPermission !== 'function') return false;
    try {
      const current = await handle.queryPermission({ mode: 'readwrite' });
      if (current === 'granted') return true;
      if (!interactive || typeof handle.requestPermission !== 'function') return false;
      const requested = await handle.requestPermission({ mode: 'readwrite' });
      return requested === 'granted';
    } catch (_e) {
      return false;
    }
  }

  async function writeBytesToHandle(handle, arrayBuffer) {
    const writable = await handle.createWritable();
    try {
      await writable.write(new Uint8Array(arrayBuffer));
      await writable.close();
    } catch (err) {
      try {
        await writable.abort();
      } catch (_e) {}
      throw err;
    }
  }

  async function openSqliteWithPicker() {
    if (!supportsFsOpen()) {
      $('input-sqlite-file').click();
      return;
    }
    try {
      const handles = await window.showOpenFilePicker({
        multiple: false,
        types: SQLITE_PICKER_TYPES
      });
      const handle = handles && handles[0];
      if (!handle) return;
      const file = await handle.getFile();
      const writable = await ensureHandleWritePermission(handle, true);
      await loadSqliteFile(file, handle, writable);
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      // Fallback for restricted file:/// policies
      $('input-sqlite-file').click();
    }
  }

  async function loadSqliteFile(file, handle = null, writable = false) {
    try {
      const buf = await file.arrayBuffer();
      const res = await state.worker.call(
        'loadDatabase',
        { buffer: buf },
        { transfer: [buf] }
      );
      state.tables = res.tables;
      state.stats = res.stats;
      state.currentDbFileName = file.name;
      state.dbFileHandle = handle || null;
      state.dbHandleWritable = Boolean(handle && writable);
      applyLoadedSettings(res.settings);
      markDirty(false);

      const preferred =
        res.settings.active_table && state.tables.some((t) => t.tableName === res.settings.active_table)
          ? res.settings.active_table
          : state.tables[0]
            ? state.tables[0].tableName
            : '';

      if (preferred) {
        await selectTable(preferred, false);
      } else {
        state.activeTable = '';
        renderSidebar();
        updateVisibility();
      }
      if (state.dbFileHandle && state.dbHandleWritable) {
        showToast(t('fs.loaded_writable', { name: file.name }), 'ok');
      } else if (state.dbFileHandle) {
        showToast(t('fs.loaded_readonly', { name: file.name }), 'ok');
      } else {
        showToast(t('fs.loaded_rows', { name: file.name, rows: formatNumber(res.stats.totalRows) }), 'ok');
      }
    } catch (err) {
      showToast(t('fs.open_err', { msg: err.message }), 'error');
    }
  }

  async function saveSqliteFile(options) {
    const opts = options || {};
    const saveAs = Boolean(opts.saveAs);
    const silent = Boolean(opts.silent);

    if (state.saving) {
      if (silent) state.pendingAutoSave = true;
      return;
    }

    state.saving = true;
    updateDbIndicator();

    try {
      const res = await state.worker.call('exportSqliteBytes');
      const filename = state.currentDbFileName || 'localsql-data.sqlite';

      // Path A: Overwrite currently linked writable handle
      if (!saveAs && state.dbFileHandle) {
        const granted = await ensureHandleWritePermission(state.dbFileHandle, !silent);
        if (granted) {
          await writeBytesToHandle(state.dbFileHandle, res.buffer);
          state.dbHandleWritable = true;
          state.currentDbFileName = state.dbFileHandle.name || filename;
          state.saving = false;
          markDirty(false);
          if (!silent) {
            showToast(t('fs.saved_direct', { name: state.currentDbFileName, size: formatBytes(res.byteLength) }), 'ok');
          }
          return;
        }
        if (silent) {
          state.dbHandleWritable = false;
          return;
        }
      }

      // Path B: Ask user for a writable handle via showSaveFilePicker
      if (supportsFsSave() && !silent) {
        try {
          const handle = await window.showSaveFilePicker({
            suggestedName: filename,
            types: SQLITE_PICKER_TYPES
          });
          await writeBytesToHandle(handle, res.buffer);
          state.dbFileHandle = handle;
          state.dbHandleWritable = true;
          state.currentDbFileName = handle.name || filename;
          state.saving = false;
          markDirty(false);
          showToast(t('fs.saved_direct_writable', { name: state.currentDbFileName }), 'ok');
          return;
        } catch (err) {
          if (err && err.name === 'AbortError') return;
          // Fall through to Blob download on restricted environments
        }
      }

      // Path C: Fallback download (Firefox / Safari / restricted file:///)
      if (!silent) {
        const blob = new Blob([res.buffer], { type: 'application/x-sqlite3' });
        triggerBlobDownload(blob, filename);
        state.currentDbFileName = filename;
        state.saving = false;
        markDirty(false);
        showToast(t('fs.saved_download', { name: filename, size: formatBytes(res.byteLength) }), 'ok');
      }
    } catch (err) {
      if (!silent) {
        showToast(t('fs.save_err', { msg: err.message }), 'error');
      } else {
        setSyncBadge(t('fs.badge_autosave_failed'), '');
      }
    } finally {
      state.saving = false;
      updateDbIndicator();
      if (state.pendingAutoSave) {
        state.pendingAutoSave = false;
        scheduleAutoSave();
      }
    }
  }

  // --- Export CSV ---
  function openExportDialog() {
    const meta = getActiveTableMeta();
    if (!meta) return;
    $('export-label-filtered').textContent = t('export.rows_filtered', { rows: formatNumber(state.totalMatches) });
    $('export-label-all').textContent = t('export.rows_all', { rows: formatNumber(meta.rowCount) });
    $('dialog-export').showModal();
  }

  async function performExportCsv() {
    const meta = getActiveTableMeta();
    if (!meta) return;
    const rowsScope = (document.querySelector('input[name="export-rows"]:checked') || {}).value || 'filtered';
    const colsScope = (document.querySelector('input[name="export-cols"]:checked') || {}).value || 'visible';
    const includeBom = $('export-include-bom').checked;

    try {
      const res = await state.worker.call('exportQueryCsv', {
        tableName: meta.tableName,
        search: state.search,
        searchColumn: state.searchColumn,
        searchOptions: state.searchOptions,
        filters: state.filters,
        filterLogic: state.filterLogic,
        sortColumn: state.sortColumn,
        sortDir: state.sortDir,
        visibleColumnsOnly: colsScope === 'visible',
        exportAllRows: rowsScope === 'all',
        includeBom
      });
      const safeName = meta.displayName.replace(/[^a-z0-9_-]+/gi, '_').toLowerCase() || 'export';
      const blob = new Blob([res.csv], { type: 'text/csv;charset=utf-8' });
      triggerBlobDownload(blob, `${safeName}.csv`);
      showToast(t('export.done_toast', { rows: formatNumber(res.rowCount), cols: res.columnCount }), 'ok');
    } catch (err) {
      showToast(t('export.failed_toast', { msg: err.message }), 'error');
    }
  }

  // --- Settings ---
  function applyLoadedSettings(s) {
    state.settings = { ...state.settings, ...(s || {}) };
    state.pageSize = Math.max(10, parseInt(state.settings.page_size, 10) || 100);
    $('page-size-select').value = String(state.pageSize);
    applyColorScheme(state.settings.theme || 'system');
  }

  function openSettingsDialog() {
    const s = state.settings;
    const themeRadio = document.querySelector(`input[name="setting-theme"][value="${s.theme || 'system'}"]`);
    if (themeRadio) themeRadio.checked = true;
    applyColorScheme(s.theme || 'system');

    $('setting-page-size').value = String(s.page_size || '100');
    $('setting-highlight').checked = s.highlight_matches !== 'false';
    $('setting-compact').checked = s.compact_mode === 'true';
    $('setting-search-visible').checked = s.search_visible_only === 'true';
    $('setting-auto-save').checked = s.auto_save_sqlite !== 'false';
    $('setting-gh-repo').value = s.github_repo || '';
    $('setting-gh-branch').value = s.github_branch || 'main';
    $('setting-gh-asset').value = resolveEffectiveAssetName(s.github_asset_name);
    $('setting-gh-autocheck').checked = s.auto_check_update !== 'false';
    const langInfoEl = $('setting-build-lang-info');
    if (langInfoEl) {
      const langNames = {
        id: 'Bahasa Indonesia',
        en: 'English',
        zh: '简体中文',
        es: 'Español',
        ja: '日本語',
        de: 'Deutsch'
      };
      I18N.setRichText(
        langInfoEl,
        t('settings.build_lang_info', {
          name: langNames[APP_LANG] || APP_LANG,
          asset: DEFAULT_ASSET_NAME
        })
      );
    }
    $('update-check-result').textContent = '';
    updateFsAccessStatus();

    $('dialog-settings').showModal();
  }

  async function saveSettingsFromDialog() {
    const theme = (document.querySelector('input[name="setting-theme"]:checked') || {}).value || 'system';
    const patch = {
      theme,
      page_size: $('setting-page-size').value,
      highlight_matches: $('setting-highlight').checked ? 'true' : 'false',
      compact_mode: $('setting-compact').checked ? 'true' : 'false',
      search_visible_only: $('setting-search-visible').checked ? 'true' : 'false',
      auto_save_sqlite: $('setting-auto-save').checked ? 'true' : 'false',
      github_repo: $('setting-gh-repo').value.trim(),
      github_branch: $('setting-gh-branch').value.trim() || 'main',
      github_asset_name: resolveEffectiveAssetName($('setting-gh-asset').value),
      auto_check_update: $('setting-gh-autocheck').checked ? 'true' : 'false'
    };

    try {
      const next = await state.worker.call('setSettings', patch);
      applyLoadedSettings(next);
      markDirty(true);
      if (getActiveTableMeta()) {
        await runQuery();
      }
      showToast(t('settings.saved_toast'), 'ok');
    } catch (err) {
      showToast(t('settings.save_err', { msg: err.message }), 'error');
    }
  }

  // --- GitHub Auto-Update ---
  async function checkForUpdate(manual) {
    const repo = (manual ? $('setting-gh-repo').value.trim() : state.settings.github_repo || '').replace(
      /^https?:\/\/github\.com\//i,
      ''
    ).replace(/\/+$/, '');
    const branch = (manual ? $('setting-gh-branch').value.trim() : state.settings.github_branch) || 'main';
    const assetName = resolveEffectiveAssetName(
      manual ? $('setting-gh-asset').value : state.settings.github_asset_name
    );
    const resultEl = $('update-check-result');

    if (!repo || !repo.includes('/')) {
      if (manual) resultEl.textContent = t('update.repo_required');
      return;
    }

    if (manual) resultEl.textContent = t('update.checking');

    let remoteInfo = null;
    try {
      const relRes = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
        headers: { Accept: 'application/vnd.github+json' }
      });
      if (relRes.ok) {
        const rel = await relRes.json();
        const tag = rel.tag_name || '';
        const matchedAsset = Array.isArray(rel.assets)
          ? (rel.assets.find((a) => a.name === assetName) ||
             rel.assets.find((a) => a.name === 'localsql.html') ||
             rel.assets.find((a) => a.name.endsWith('.html')))
          : null;
        remoteInfo = {
          version: tag.replace(/^v/i, ''),
          tagName: tag,
          notes: (rel.body || '').split('\n').slice(0, 2).join(' ').slice(0, 180),
          rawUrls: [
            `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(tag)}/dist/${encodeURIComponent(assetName)}`,
            `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/dist/${encodeURIComponent(assetName)}`
          ],
          fallbackUrl: (matchedAsset && matchedAsset.browser_download_url) || rel.html_url || ''
        };
      } else if (relRes.status === 404) {
        const verRes = await fetch(
          `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/version.json`,
          { cache: 'no-store' }
        );
        if (verRes.ok) {
          const vj = await verRes.json();
          const mappedAsset = vj.assets && vj.assets[APP_LANG] ? vj.assets[APP_LANG] : `dist/${assetName}`;
          const dlPath = (assetName === DEFAULT_ASSET_NAME ? mappedAsset : `dist/${assetName}` || vj.downloadPath).replace(/^\/+/, '');
          remoteInfo = {
            version: String(vj.version || '').replace(/^v/i, ''),
            tagName: 'v' + String(vj.version || ''),
            notes: String(vj.notes || '').slice(0, 180),
            rawUrls: [`https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/${dlPath}`],
            fallbackUrl: `https://github.com/${repo}/blob/${encodeURIComponent(branch)}/${dlPath}`
          };
        }
      } else {
        throw new Error(`HTTP ${relRes.status}`);
      }
    } catch (err) {
      if (manual) resultEl.textContent = t('update.offline_err', { msg: err.message });
      return;
    }

    if (!remoteInfo || !remoteInfo.version) {
      if (manual) resultEl.textContent = t('update.not_found');
      return;
    }

    if (compareSemver(remoteInfo.version, APP_VERSION) > 0) {
      state.availableUpdate = { ...remoteInfo, assetName };
      $('update-banner-title').textContent = t('update.available_title', {
        version: remoteInfo.version,
        current: APP_VERSION
      });
      $('update-banner-notes').textContent = remoteInfo.notes ? '— ' + remoteInfo.notes : '';
      $('update-banner').hidden = false;
      $('btn-update-status').hidden = false;
      $('btn-update-status').textContent = t('header.update_chip', { version: remoteInfo.version });
      if (manual) resultEl.textContent = t('update.found_status', { version: remoteInfo.version });
    } else if (manual) {
      resultEl.textContent = t('update.up_to_date', { version: APP_VERSION });
    }
  }

  async function downloadUpdate() {
    const info = state.availableUpdate;
    if (!info) return;
    const btn = $('btn-download-update');
    btn.disabled = true;
    btn.textContent = t('update.downloading');
    const saveName = info.assetName.replace(/\.html$/i, '') + `-v${info.version}.html`;

    for (const url of info.rawUrls || []) {
      try {
        const res = await fetch(url, { cache: 'no-store' });
        if (!res.ok) continue;
        const blob = await res.blob();
        triggerBlobDownload(blob, saveName);
        showToast(t('update.downloaded_toast', { file: saveName }), 'ok');
        btn.disabled = false;
        btn.textContent = t('update.download_btn');
        return;
      } catch (_e) {}
    }

    if (info.fallbackUrl) {
      window.open(info.fallbackUrl, '_blank', 'noopener');
      showToast(t('update.opened_fallback'), 'ok');
    } else {
      showToast(t('update.download_failed'), 'error');
    }
    btn.disabled = false;
    btn.textContent = t('update.download_btn');
  }

  // --- Dialog Light Dismiss Fallback (for browsers without closedBy) ---
  function setupDialogFallbacks() {
    if (!('closedBy' in HTMLDialogElement.prototype)) {
      const outside = (e, dialog) => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
        let pressedOutside = false;
        dialog.addEventListener('pointerdown', (e) => {
          pressedOutside = outside(e, dialog);
        });
        dialog.addEventListener('pointerup', (e) => {
          if (pressedOutside && outside(e, dialog)) dialog.close();
        });
      }
    }

    // Fallback for declarative command="close"
    if (!('commandForElement' in HTMLButtonElement.prototype)) {
      document.querySelectorAll('button[command="close"][commandfor]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const target = $(btn.getAttribute('commandfor'));
          if (target && typeof target.close === 'function') target.close();
        });
      });
    }

    // Fallback for Popover API
    if (!Object.hasOwn(HTMLElement.prototype, 'popover')) {
      [
        ['column-popover', 'btn-column-manager'],
        ['views-popover', 'btn-saved-views'],
        ['pivot-export-menu', 'btn-pivot-export-more'],
        ['table-actions-menu', 'btn-table-actions-more']
      ].forEach(([popId, trigId]) => {
        const pop = $(popId);
        const trigger = $(trigId);
        if (!pop || !trigger) return;
        trigger.addEventListener('click', (e) => {
          e.stopPropagation();
          const willOpen = !pop.classList.contains(':popover-open');
          pop.classList.toggle(':popover-open', willOpen);
          if (popId === 'pivot-export-menu') {
            if (willOpen) positionPivotExportMenu();
            trigger.setAttribute('aria-expanded', String(willOpen));
          } else if (popId === 'table-actions-menu') {
            if (willOpen) positionTableActionsMenu();
            trigger.setAttribute('aria-expanded', String(willOpen));
          }
        });
        document.querySelectorAll(`[popovertarget="${popId}"][popovertargetaction="hide"]`).forEach((btn) => {
          btn.addEventListener('click', () => pop.classList.remove(':popover-open'));
        });
      });

      const closeAllFallbackPopovers = () => {
        ['column-popover', 'views-popover', 'pivot-export-menu', 'table-actions-menu'].forEach((id) => {
          const pop = $(id);
          if (pop) pop.classList.remove(':popover-open');
        });
        const caret = $('btn-pivot-export-more');
        if (caret) caret.setAttribute('aria-expanded', 'false');
        const moreBtn = $('btn-table-actions-more');
        if (moreBtn) moreBtn.setAttribute('aria-expanded', 'false');
      };

      document.addEventListener('click', (e) => {
        if (!e.target.closest('[popover]')) {
          closeAllFallbackPopovers();
        }
      });

      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') closeAllFallbackPopovers();
      });
    }
  }

  // --- Bind Events ---
  function bindEvents() {
    // Sidebar toggle (integrated into brand logo icon)
    $('btn-toggle-sidebar').addEventListener('click', () => {
      const sb = $('sidebar');
      const nextHidden = !sb.hidden;
      sb.hidden = nextHidden;
      const btn = $('btn-toggle-sidebar');
      btn.setAttribute('aria-expanded', String(!nextHidden));
      const label = nextHidden ? t('header.toggle_sidebar_show') : t('header.toggle_sidebar_hide');
      btn.setAttribute('title', label);
      btn.setAttribute('aria-label', label.toLowerCase());
      requestAnimationFrame(() => schedulePivotChartResize());
    });

    // Header actions
    $('btn-import-csv').addEventListener('click', () => openImportDialog(null, 'new'));
    $('btn-sidebar-add-csv').addEventListener('click', () => openImportDialog(null, 'new'));
    $('btn-empty-csv').addEventListener('click', () => $('input-quick-csv').click());
    $('btn-open-sqlite').addEventListener('click', openSqliteWithPicker);
    $('btn-empty-sqlite').addEventListener('click', openSqliteWithPicker);
    $('btn-save-sqlite').addEventListener('click', (e) => {
      saveSqliteFile({ saveAs: e.shiftKey, silent: false });
    });
    $('btn-save-as-sqlite').addEventListener('click', () => {
      saveSqliteFile({ saveAs: true, silent: false });
    });
    $('btn-open-settings').addEventListener('click', openSettingsDialog);
    $('btn-update-status').addEventListener('click', () => {
      $('update-banner').hidden = false;
    });
    $('btn-download-update').addEventListener('click', downloadUpdate);
    $('btn-dismiss-update').addEventListener('click', () => {
      $('update-banner').hidden = true;
    });

    // File inputs
    $('input-sqlite-file').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (file) loadSqliteFile(file);
    });
    $('input-quick-csv').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (file) openImportDialog(file, 'new');
    });

    // Global drag & drop + empty dropzone
    const dz = $('dropzone');
    const handleFileDrop = (file) => {
      if (!file) return;
      if (/\.(sqlite|sqlite3|db)$/i.test(file.name)) {
        loadSqliteFile(file);
      } else {
        openImportDialog(file, state.tables.length ? 'new' : 'new');
      }
    };
    dz.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      $('input-quick-csv').click();
    });
    dz.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        $('input-quick-csv').click();
      }
    });
    ['dragenter', 'dragover'].forEach((evt) => {
      document.addEventListener(evt, (e) => {
        e.preventDefault();
        dz.classList.add('drag-over');
      });
    });
    ['dragleave', 'drop'].forEach((evt) => {
      document.addEventListener(evt, (e) => {
        e.preventDefault();
        if (evt === 'drop' || !e.relatedTarget) dz.classList.remove('drag-over');
      });
    });
    document.addEventListener('drop', async (e) => {
      const item = e.dataTransfer && e.dataTransfer.items && e.dataTransfer.items[0];
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (!file || state.importing) return;

      if (/\.(sqlite|sqlite3|db)$/i.test(file.name)) {
        let handle = null;
        let writable = false;
        if (item && typeof item.getAsFileSystemHandle === 'function') {
          try {
            const h = await item.getAsFileSystemHandle();
            if (h && h.kind === 'file') {
              handle = h;
              writable = await ensureHandleWritePermission(handle, false);
            }
          } catch (_err) {
            handle = null;
          }
        }
        loadSqliteFile(file, handle, writable);
      } else {
        handleFileDrop(file);
      }
    });

    // Workspace head actions
    $('btn-sidebar-join').addEventListener('click', () => openJoinDialog({ baseTable: state.activeTable }));
    $('btn-join-active').addEventListener('click', () => openJoinDialog({ baseTable: state.activeTable }));
    $('btn-refresh-recipe').addEventListener('click', refreshActiveDerivedTable);
    $('btn-banner-refresh').addEventListener('click', refreshActiveDerivedTable);
    $('btn-edit-recipe').addEventListener('click', () => {
      const meta = getActiveTableMeta();
      if (!meta || !meta.recipe) return;
      if (meta.recipe.recipeType === 'join') {
        openJoinDialog({ editMeta: meta });
      } else if (meta.recipe.recipeType === 'sql') {
        switchWorkspaceTab('tab-sql');
        $('sql-editor').value = (meta.recipe.config && meta.recipe.config.sql) || '';
        runSqlConsole();
      }
    });
    const tableActionsMenu = $('table-actions-menu');
    const tableActionsBtn = $('btn-table-actions-more');
    if (tableActionsMenu) {
      tableActionsMenu.addEventListener('toggle', (e) => {
        const isOpen = e.newState === 'open';
        if (isOpen) positionTableActionsMenu();
        if (tableActionsBtn) tableActionsBtn.setAttribute('aria-expanded', String(isOpen));
      });
    }
    $('btn-append-active').addEventListener('click', () => {
      closeTableActionsMenu();
      openImportDialog(null, 'append');
    });
    $('btn-rename-active').addEventListener('click', () => {
      closeTableActionsMenu();
      const meta = getActiveTableMeta();
      if (!meta) return;
      $('rename-input').value = meta.displayName;
      $('dialog-rename').showModal();
    });
    $('btn-delete-active').addEventListener('click', () => {
      closeTableActionsMenu();
      const meta = getActiveTableMeta();
      if (!meta) return;
      $('delete-confirm-text').textContent = t('delete.confirm_named', {
        name: meta.displayName,
        rows: formatNumber(meta.rowCount)
      });
      $('dialog-delete').showModal();
    });

    // Search & toggles
    $('search-column-select').addEventListener('change', (e) => {
      state.searchColumn = e.target.value;
      state.page = 1;
      runQuery();
    });
    $('search-input').addEventListener('input', (e) => {
      state.search = e.target.value;
      scheduleQuery();
    });

    const toggleBindings = [
      ['opt-case', 'caseSensitive'],
      ['opt-word', 'wholeWord'],
      ['opt-exact', 'exactMatch'],
      ['opt-regex', 'regex']
    ];
    toggleBindings.forEach(([id, key]) => {
      $(id).addEventListener('click', () => {
        state.searchOptions[key] = !state.searchOptions[key];
        $(id).setAttribute('aria-pressed', state.searchOptions[key] ? 'true' : 'false');
        state.page = 1;
        runQuery();
      });
    });

    // Keyboard shortcuts
    document.addEventListener('keydown', (e) => {
      if ($('dialog-row-detail').open) {
        const tag = document.activeElement && document.activeElement.tagName;
        if (tag !== 'INPUT' && tag !== 'TEXTAREA') {
          if (e.key === 'ArrowLeft') { e.preventDefault(); navigateRowDetail(-1); return; }
          if (e.key === 'ArrowRight') { e.preventDefault(); navigateRowDetail(1); return; }
        }
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveSqliteFile({ saveAs: e.shiftKey, silent: false });
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && getActiveTableMeta()) {
        if (state.activeTab === 'tab-data') {
          e.preventDefault();
          $('search-input').focus();
          $('search-input').select();
        } else if (state.activeTab === 'tab-observe') {
          e.preventDefault();
          $('observe-col-filter').focus();
          $('observe-col-filter').select();
        }
      } else if (e.key === '/' && document.activeElement === document.body && state.activeTab === 'tab-data' && getActiveTableMeta()) {
        e.preventDefault();
        $('search-input').focus();
      } else if (e.altKey && state.activeTab === 'tab-data' && getActiveTableMeta()) {
        const k = e.key.toLowerCase();
        if (k === 'c') { e.preventDefault(); $('opt-case').click(); }
        if (k === 'w') { e.preventDefault(); $('opt-word').click(); }
        if (k === 'e') { e.preventDefault(); $('opt-exact').click(); }
        if (k === 'r') { e.preventDefault(); $('opt-regex').click(); }
      }
    });

    // Sort via Invoker Command event
    $('data-table').addEventListener('command', (event) => {
      if (event.command === '--sort' && event.source) {
        handleSort(event.source);
      }
    });

    // Filter panel
    $('btn-toggle-filters').addEventListener('click', () => {
      const panel = $('filter-panel');
      const nextHidden = !panel.hidden;
      panel.hidden = nextHidden;
      $('btn-toggle-filters').setAttribute('aria-expanded', String(!nextHidden));
      if (!nextHidden && state.filters.length === 0) {
        addFilterRow();
      }
    });
    $('filter-logic-select').addEventListener('change', (e) => {
      state.filterLogic = e.target.value;
      state.page = 1;
      runQuery();
    });
    $('btn-add-filter-row').addEventListener('click', addFilterRow);
    $('btn-clear-filters').addEventListener('click', () => {
      state.filters = [];
      if (!$('filter-panel').hidden) {
        addFilterRow();
      } else {
        renderFilterRows();
      }
      state.page = 1;
      runQuery();
    });
    $('btn-reset-search-empty').addEventListener('click', () => {
      state.search = '';
      $('search-input').value = '';
      state.filters = [];
      if (!$('filter-panel').hidden) {
        addFilterRow();
      } else {
        renderFilterRows();
      }
      state.page = 1;
      runQuery();
    });
    $('btn-show-all-cols-empty').addEventListener('click', () => {
      bulkUpdateColumns((cols) => cols.forEach((c) => { c.visible = true; }));
    });

    // Export button
    $('btn-export-csv').addEventListener('click', openExportDialog);

    // Column Manager controls
    $('col-manager-search').addEventListener('input', (e) => {
      state.colSearchQuery = e.target.value;
      renderColumnManager();
    });
    $('btn-cols-show-all').addEventListener('click', () => {
      bulkUpdateColumns((cols) => cols.forEach((c) => { c.visible = true; }));
    });
    $('btn-cols-hide-all').addEventListener('click', () => {
      bulkUpdateColumns((cols) => cols.forEach((c) => { c.visible = false; }));
    });
    $('btn-cols-shrink-all').addEventListener('click', () => {
      bulkUpdateColumns((cols) => cols.forEach((c) => { c.width = 90; }));
    });
    $('btn-cols-normal-all').addEventListener('click', () => {
      bulkUpdateColumns((cols) => cols.forEach((c) => { c.width = 180; }));
    });
    $('btn-cols-reset').addEventListener('click', () => {
      bulkUpdateColumns((cols) => cols.forEach((c) => { c.visible = true; c.width = 180; }));
    });

    // Pagination controls
    $('page-size-select').addEventListener('change', (e) => {
      state.pageSize = parseInt(e.target.value, 10) || 100;
      state.page = 1;
      runQuery();
    });
    $('btn-page-first').addEventListener('click', () => { state.page = 1; runQuery(); });
    $('btn-page-prev').addEventListener('click', () => { if (state.page > 1) { state.page--; runQuery(); } });
    $('btn-page-next').addEventListener('click', () => { if (state.page < state.totalPages) { state.page++; runQuery(); } });
    $('btn-page-last').addEventListener('click', () => { state.page = state.totalPages; runQuery(); });
    $('page-jump-input').addEventListener('change', (e) => {
      const target = Math.max(1, Math.min(state.totalPages, parseInt(e.target.value, 10) || 1));
      state.page = target;
      runQuery();
    });

    // Import dialog controls
    $('btn-pick-csv-in-modal').addEventListener('click', () => {
      const tempInput = document.createElement('input');
      tempInput.type = 'file';
      tempInput.accept = '.csv,.tsv,.txt';
      tempInput.addEventListener('change', () => {
        if (tempInput.files && tempInput.files[0]) setImportFile(tempInput.files[0]);
      });
      tempInput.click();
    });
    $('import-delimiter').addEventListener('change', refreshImportPreview);
    $('import-existing-table').addEventListener('change', refreshImportPreview);
    $('import-dedup-column').addEventListener('change', (e) => {
      $('import-dedup-strategy-wrap').hidden = !e.target.value;
    });
    document.querySelectorAll('input[name="import-mode"]').forEach((r) => {
      r.addEventListener('change', syncImportModeUI);
    });
    document.querySelectorAll('input[name="import-header-mode"]').forEach((r) => {
      r.addEventListener('change', syncHeaderModeUI);
    });
    $('import-custom-skip-first').addEventListener('change', refreshImportPreview);
    $('btn-custom-hdr-from-row1').addEventListener('click', () => {
      state.importCustomHeaders = state.importFirstRowRaw.slice();
      renderCustomHeaderInputs(state.importCustomHeaders.length);
      refreshImportPreview();
    });
    $('btn-custom-hdr-from-table').addEventListener('click', () => {
      const targetName = $('import-existing-table').value;
      const meta = state.tables.find((t) => t.tableName === targetName);
      if (!meta) return;
      const colCount = Math.max(
        meta.columns.length,
        state.importFirstRowRaw.length
      );
      state.importCustomHeaders = Array.from({ length: colCount }, (_, i) =>
        meta.columns[i] ? meta.columns[i].name : ''
      );
      renderCustomHeaderInputs(colCount);
      refreshImportPreview();
    });
    $('btn-custom-hdr-reset').addEventListener('click', () => {
      const count = state.importCustomHeaders.length;
      state.importCustomHeaders = Array.from({ length: count }, () => '');
      syncCustomHeaderInputsValues();
      refreshImportPreview();
    });
    $('btn-import-submit').addEventListener('click', submitImport);
    $('btn-import-cancel').addEventListener('click', () => {
      if (!state.importing) $('dialog-import').close();
    });
    $('btn-import-close-x').addEventListener('click', () => {
      if (!state.importing) $('dialog-import').close();
    });

    // Export dialog submit
    $('dialog-export').addEventListener('close', () => {
      const dlg = $('dialog-export');
      const action = dlg.returnValue;
      dlg.returnValue = '';
      if (action === 'export') {
        performExportCsv();
      }
    });
    $('form-export').addEventListener('submit', (e) => {
      const submitter = e.submitter;
      $('dialog-export').returnValue = submitter ? submitter.value : '';
    });

    // Saved Views controls
    $('btn-save-view').addEventListener('click', () => saveCurrentView());
    $('view-name-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        saveCurrentView();
      }
    });

    // Row inspector filter, navigation & copy buttons
    $('btn-row-prev').addEventListener('click', () => navigateRowDetail(-1));
    $('btn-row-next').addEventListener('click', () => navigateRowDetail(1));
    $('row-detail-filter').addEventListener('input', (e) => {
      renderRowDetailList(e.target.value);
    });
    $('btn-copy-row-json').addEventListener('click', () => {
      if (!state.activeDetailRow) return;
      const obj = {};
      state.activeDetailRow.columns.forEach((c) => {
        obj[c.label || c.name] = state.activeDetailRow.rowObj[c.name] ?? '';
      });
      copyText(JSON.stringify(obj, null, 2), t('row_detail.json_label'));
    });
    $('btn-copy-row-tsv').addEventListener('click', () => {
      if (!state.activeDetailRow) return;
      const line = state.activeDetailRow.columns
        .map((c) => String(state.activeDetailRow.rowObj[c.name] ?? '').replace(/[\t\r\n]+/g, ' '))
        .join('\t');
      copyText(line, t('row_detail.tsv_label'));
    });

    // Settings dialog
    $('btn-check-update-now').addEventListener('click', () => checkForUpdate(true));
    $('form-settings').addEventListener('submit', (e) => {
      $('dialog-settings').returnValue = e.submitter ? e.submitter.value : '';
    });
    $('dialog-settings').addEventListener('close', () => {
      const dlg = $('dialog-settings');
      const action = dlg.returnValue;
      dlg.returnValue = '';
      if (action === 'save') {
        saveSettingsFromDialog();
      }
    });

    // Rename dialog
    $('form-rename').addEventListener('submit', (e) => {
      $('dialog-rename').returnValue = e.submitter ? e.submitter.value : '';
    });
    $('dialog-rename').addEventListener('close', async () => {
      const dlg = $('dialog-rename');
      const action = dlg.returnValue;
      dlg.returnValue = '';
      if (action === 'save') {
        const meta = getActiveTableMeta();
        const newName = $('rename-input').value.trim();
        if (meta && newName) {
          try {
            const res = await state.worker.call('renameTable', {
              tableName: meta.tableName,
              displayName: newName
            });
            state.tables = res.tables;
            $('active-table-title').textContent = res.table.displayName;
            markDirty(true);
            renderSidebar();
            showToast(t('rename.done_toast'), 'ok');
          } catch (err) {
            showToast(t('rename.err_toast', { msg: err.message }), 'error');
          }
        }
      }
    });

    // Delete dialog
    $('form-delete').addEventListener('submit', (e) => {
      $('dialog-delete').returnValue = e.submitter ? e.submitter.value : '';
    });
    $('dialog-delete').addEventListener('close', async () => {
      const dlg = $('dialog-delete');
      const action = dlg.returnValue;
      dlg.returnValue = '';
      if (action === 'delete') {
        const meta = getActiveTableMeta();
        if (!meta) return;
        try {
          const res = await state.worker.call('deleteTable', { tableName: meta.tableName });
          state.tables = res.tables;
          state.stats = res.stats;
          markDirty(true);
          if (state.tables.length > 0) {
            await selectTable(state.tables[0].tableName, false);
          } else {
            state.activeTable = '';
            renderSidebar();
            updateVisibility();
          }
          showToast(t('delete.done_toast', { name: meta.displayName }), 'ok');
        } catch (err) {
          showToast(t('delete.err_toast', { msg: err.message }), 'error');
        }
      }
    });

    $('dialog-import').addEventListener('close', () => {
      $('dialog-import').returnValue = '';
    });
    $('dialog-row-detail').addEventListener('close', () => {
      $('dialog-row-detail').returnValue = '';
    });

    // --- Phase 2: Workspace Tabs, Observasi, Pivot & Chart, SQL Console ---
    const tabs = Array.from(document.querySelectorAll('#workspace-tablist [role="tab"]'));
    tabs.forEach((tab, idx) => {
      tab.addEventListener('click', () => switchWorkspaceTab(tab.id));
      tab.addEventListener('keydown', (e) => {
        let nextIdx = -1;
        if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
        else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
        else if (e.key === 'Home') nextIdx = 0;
        else if (e.key === 'End') nextIdx = tabs.length - 1;
        if (nextIdx !== -1) {
          e.preventDefault();
          tabs[nextIdx].focus();
          switchWorkspaceTab(tabs[nextIdx].id);
        }
      });
    });

    // Observasi events
    $('observe-scope').addEventListener('change', loadProfile);
    $('btn-observe-refresh').addEventListener('click', loadProfile);
    $('observe-col-filter').addEventListener('input', () => {
      if (state.lastProfile) renderProfile(state.lastProfile);
    });

    // Pivot & Chart events
    ['pivot-scope', 'pivot-row-col', 'pivot-row-grain', 'pivot-col-col', 'pivot-col-grain', 'pivot-agg', 'pivot-val-col', 'pivot-sort', 'pivot-top-rows'].forEach((id) => {
      $(id).addEventListener('change', () => {
        syncPivotFormVisibility();
        runPivot();
      });
    });
    document.querySelectorAll('.chart-type-switch .seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.pivotChartType = btn.getAttribute('data-chart') || 'bar';
        document.querySelectorAll('.chart-type-switch .seg-btn').forEach((b) => {
          b.setAttribute('aria-pressed', String(b === btn));
        });
        renderPivotChartView();
      });
    });
    $('btn-save-pivot').addEventListener('click', savePivotPreset);
    $('pivot-preset-name').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); savePivotPreset(); }
    });
    const pivotExportMenu = $('pivot-export-menu');
    const pivotExportCaret = $('btn-pivot-export-more');
    if (pivotExportMenu) {
      pivotExportMenu.addEventListener('toggle', (e) => {
        const isOpen = e.newState === 'open';
        if (isOpen) positionPivotExportMenu();
        if (pivotExportCaret) pivotExportCaret.setAttribute('aria-expanded', String(isOpen));
      });
    }

    function getPivotExportPrefix() {
      const meta = getActiveTableMeta();
      return meta ? meta.displayName.replace(/[^a-z0-9_-]+/gi, '_').toLowerCase() : 'pivot';
    }

    $('btn-pivot-copy').addEventListener('click', async () => {
      if (!window.LocalSqlAnalytics || !state.lastPivotSvg) {
        showToast(t('pivot.no_chart_to_copy'), 'info');
        return;
      }
      const btn = $('btn-pivot-copy');
      try {
        await window.LocalSqlAnalytics.copyPngToClipboard(state.lastPivotSvg);
        showToast(t('pivot.copied_png_toast'), 'ok');
        btn.textContent = t('pivot.copied_btn');
        clearTimeout(pivotCopyLabelTimer);
        pivotCopyLabelTimer = setTimeout(() => {
          btn.textContent = t('pivot.copy_chart');
          pivotCopyLabelTimer = null;
        }, 1500);
      } catch (_err) {
        try {
          await window.LocalSqlAnalytics.downloadPng(state.lastPivotSvg, `${getPivotExportPrefix()}-chart.png`);
          showToast(t('pivot.clipboard_blocked_fallback'), 'info');
        } catch (dlErr) {
          showToast(t('pivot.copy_or_dl_err', { msg: dlErr.message }), 'error');
        }
      }
    });

    $('btn-pivot-png').addEventListener('click', async () => {
      closePivotExportMenu();
      if (window.LocalSqlAnalytics && state.lastPivotSvg) {
        try {
          await window.LocalSqlAnalytics.downloadPng(state.lastPivotSvg, `${getPivotExportPrefix()}-chart.png`);
        } catch (err) {
          showToast(t('pivot.dl_png_err', { msg: err.message }), 'error');
        }
      }
    });

    $('btn-pivot-svg').addEventListener('click', () => {
      closePivotExportMenu();
      if (window.LocalSqlAnalytics && state.lastPivotSvg) {
        window.LocalSqlAnalytics.downloadSvg(state.lastPivotSvg, `${getPivotExportPrefix()}-chart.svg`);
      }
    });

    $('btn-pivot-copy-svg').addEventListener('click', () => {
      closePivotExportMenu();
      if (!window.LocalSqlAnalytics || !state.lastPivotSvg) return;
      const svgMarkup = window.LocalSqlAnalytics.getSvgMarkup(state.lastPivotSvg);
      copyText(svgMarkup, t('pivot.svg_code_label'));
    });
    $('btn-pivot-csv').addEventListener('click', exportCurrentPivotCsv);
    $('btn-toggle-pivot-chart').addEventListener('click', () => {
      const box = $('pivot-chart-box');
      const nextHidden = !box.hidden;
      box.hidden = nextHidden;
      const btn = $('btn-toggle-pivot-chart');
      btn.setAttribute('aria-expanded', String(!nextHidden));
      btn.textContent = nextHidden ? t('pivot.show_chart') : t('pivot.hide_chart');
      syncPivotChartExportButtons();
    });
    $('panel-pivot').addEventListener('scroll', closePivotExportMenu, { passive: true });

    // Scroll outer #panel-pivot until #pivot-table-wrap hits top, then scroll inner table
    $('pivot-table-wrap').addEventListener(
      'wheel',
      (e) => {
        if (Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
        const panel = $('panel-pivot');
        const wrap = $('pivot-table-wrap');
        if (!panel || !wrap) return;
        if (e.deltaY > 0) {
          const remaining = panel.scrollHeight - panel.clientHeight - panel.scrollTop;
          if (remaining > 2) {
            e.preventDefault();
            panel.scrollTop += e.deltaY;
          }
        }
      },
      { passive: false }
    );

    // SQL Console events
    $('btn-sql-run').addEventListener('click', runSqlConsole);
    $('sql-editor').addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        runSqlConsole();
      }
    });
    $('btn-sql-export').addEventListener('click', exportSqlConsoleCsv);
    $('btn-sql-save-table').addEventListener('click', openSqlToTableDialog);
    $('form-sql-to-table').addEventListener('submit', (e) => {
      $('dialog-sql-to-table').returnValue = e.submitter ? e.submitter.value : '';
    });
    $('dialog-sql-to-table').addEventListener('close', () => {
      const dlg = $('dialog-sql-to-table');
      const action = dlg.returnValue;
      dlg.returnValue = '';
      if (action === 'save') {
        submitSqlToTable();
      }
    });

    // Visual Join Builder events
    $('join-output-name').addEventListener('input', () => {
      if (state.joinDraft) state.joinDraft.customNameEdited = true;
    });
    $('join-base-table').addEventListener('change', (e) => {
      if (!state.joinDraft) return;
      const nextBase = e.target.value;
      state.joinDraft.baseTable = nextBase;
      const baseMeta = getTableByName(nextBase);
      if (baseMeta) {
        const colSet = new Set(baseMeta.columns.map((c) => c.name));
        state.joinDraft.joins.forEach((step) => {
          step.keys.forEach((k) => {
            if (k.leftSourceIndex === 0 && !colSet.has(k.leftColumn)) {
              const rMeta = getTableByName(step.rightTable);
              const sugg = rMeta ? suggestJoinKeyPair(baseMeta, rMeta) : null;
              k.leftColumn = sugg ? sugg.leftColumn : (baseMeta.columns[0] ? baseMeta.columns[0].name : '');
            }
          });
        });
      }
      cleanJoinExcludedCols();
      updateDefaultJoinOutputName();
      renderJoinSteps();
      renderJoinColumnPicker();
      scheduleJoinPreview(80);
    });
    $('join-base-prefix').addEventListener('input', (e) => {
      if (!state.joinDraft) return;
      state.joinDraft.basePrefix = e.target.value;
      renderJoinColumnPicker();
      scheduleJoinPreview(250);
    });
    $('btn-join-add-step').addEventListener('click', addJoinStep);
    $('btn-join-refresh-preview').addEventListener('click', () => runJoinPreview());
    $('btn-join-open-sql').addEventListener('click', openGeneratedJoinInSql);
    $('btn-join-submit').addEventListener('click', submitJoinDialog);
    $('btn-join-cancel').addEventListener('click', () => {
      if (!state.joinDraft || !state.joinDraft.submitting) $('dialog-join').close();
    });
    $('btn-join-close-x').addEventListener('click', () => {
      if (!state.joinDraft || !state.joinDraft.submitting) $('dialog-join').close();
    });
    $('dialog-join').addEventListener('close', () => {
      $('dialog-join').returnValue = '';
      clearTimeout(joinPreviewTimer);
    });

    $('btn-sql-save').addEventListener('click', saveCurrentQuery);
    $('sql-save-name').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); saveCurrentQuery(); }
    });
    document.querySelectorAll('.sql-tpl-btn').forEach((btn) => {
      btn.addEventListener('click', () => applySqlTemplate(btn.getAttribute('data-tpl')));
    });

    // Cross-tab theme sync
    window.addEventListener('storage', (e) => {
      if (e.key === STORAGE_THEME_KEY) {
        applyColorScheme(e.newValue || 'system');
      }
    });

    window.addEventListener('resize', () => {
      closePivotExportMenu();
      closeTableActionsMenu();
      schedulePivotChartResize();
    });

    if (window.matchMedia) {
      const mqDark = window.matchMedia('(prefers-color-scheme: dark)');
      if (typeof mqDark.addEventListener === 'function') {
        mqDark.addEventListener('change', () => {
          if ((state.settings.theme || 'system') === 'system') {
            applyColorScheme('system');
          }
        });
      }
    }

    // Warn before closing tab with unsaved DB changes
    window.addEventListener('beforeunload', (e) => {
      if (state.dirty && state.tables.length > 0) {
        e.preventDefault();
        e.returnValue = '';
      }
    });
  }

  // --- Boot ---
  async function boot() {
    I18N.applyDomTranslations(document);
    $('app-version-pill').textContent = 'v' + APP_VERSION;
    setupDialogFallbacks();
    bindEvents();

    try {
      state.worker = new WorkerClient();
      const summary = await state.worker.call('initEmpty');
      state.tables = summary.tables;
      state.stats = summary.stats;
      applyLoadedSettings(summary.settings);
      renderSidebar();
      updateVisibility();

      if (state.settings.auto_check_update === 'true' && state.settings.github_repo) {
        checkForUpdate(false);
      }
    } catch (err) {
      showToast(t('toast.boot_err', { msg: err.message }), 'error');
    }
  }

  // --- Phase 2: Tabs, Observasi, Pivot & Chart, SQL Console ---
  function switchWorkspaceTab(tabId) {
    state.activeTab = tabId;
    const panelMap = {
      'tab-data': 'panel-data',
      'tab-observe': 'panel-observe',
      'tab-pivot': 'panel-pivot',
      'tab-sql': 'panel-sql'
    };
    document.querySelectorAll('#workspace-tablist [role="tab"]').forEach((tab) => {
      const selected = tab.id === tabId;
      tab.setAttribute('aria-selected', String(selected));
      tab.setAttribute('tabindex', selected ? '0' : '-1');
    });
    Object.entries(panelMap).forEach(([tId, pId]) => {
      const panel = $(pId);
      if (panel) panel.hidden = tId !== tabId;
    });

    if (tabId === 'tab-observe') {
      loadProfile();
    } else if (tabId === 'tab-pivot') {
      const scope = $('pivot-scope').value || 'filtered';
      const expectedKey = scope === 'filtered' ? currentPivotFilterKey() : '__all__';
      if (!state.lastPivot || state.pivotQueryKey !== expectedKey) runPivot();
      else renderPivotChartView();
    }
  }

  function currentFilterPayload() {
    return {
      search: state.search,
      searchColumn: state.searchColumn,
      searchOptions: state.searchOptions,
      filters: state.filters,
      filterLogic: state.filterLogic,
      visibleColumnsOnly: state.settings.search_visible_only === 'true'
    };
  }

  function drillDownToDataWithFilters(newFilters) {
    state.filters = newFilters.map((f) => ({
      id: state.filterIdCounter++,
      column: f.column,
      operator: f.operator || 'exact',
      value: f.value == null ? '' : f.value,
      caseSensitive: f.caseSensitive !== false
    }));
    state.filterLogic = 'AND';
    $('filter-logic-select').value = 'AND';
    $('filter-panel').hidden = false;
    $('btn-toggle-filters').setAttribute('aria-expanded', 'true');
    renderFilterRows();
    state.page = 1;
    switchWorkspaceTab('tab-data');
    runQuery();
  }

  // --- Observasi ---
  async function loadProfile() {
    const meta = getActiveTableMeta();
    if (!meta) return;
    $('observe-meta').textContent = t('observe.loading');
    try {
      const res = await state.worker.call('profileTable', {
        tableName: meta.tableName,
        scope: $('observe-scope').value || 'filtered',
        ...currentFilterPayload()
      });
      state.lastProfile = res;
      renderProfile(res);
    } catch (err) {
      $('observe-meta').textContent = t('common.error');
      showToast(t('observe.load_err', { msg: err.message }), 'error');
    }
  }

  function renderProfile(prof) {
    $('observe-meta').textContent = t('observe.meta', { rows: formatNumber(prof.rowCount), ms: prof.elapsedMs });
    const kpi = $('observe-kpi-strip');
    kpi.textContent = '';
    [
      [t('observe.kpi_rows'), formatNumber(prof.rowCount)],
      [t('observe.kpi_cols'), formatNumber(prof.columnCount)],
      [t('observe.kpi_completeness'), prof.completenessPct + '%'],
      [t('observe.kpi_empty'), formatNumber(prof.emptyCells)]
    ].forEach(([lbl, val]) => {
      kpi.appendChild(
        el('div', { className: 'kpi-card' }, [
          el('span', { className: 'kpi-label', textContent: lbl }),
          el('strong', { className: 'kpi-value', textContent: val })
        ])
      );
    });

    const grid = $('observe-grid');
    grid.textContent = '';
    const filterQ = ($('observe-col-filter').value || '').trim().toLowerCase();
    const fmt = (n) => (window.LocalSqlAnalytics ? window.LocalSqlAnalytics.formatExact(n) : String(n));

    for (const col of prof.columns) {
      if (filterQ && !col.label.toLowerCase().includes(filterQ) && !col.name.toLowerCase().includes(filterQ)) {
        continue;
      }

      const bodyChildren = [];
      if (col.numericStats) {
        const s = col.numericStats;
        bodyChildren.push(
          el('div', { className: 'num-stats-grid' }, [
            el('div', { className: 'num-stat-box' }, [el('span', { textContent: t('observe.stat_min') }), el('strong', { textContent: fmt(s.min) })]),
            el('div', { className: 'num-stat-box' }, [el('span', { textContent: t('observe.stat_avg') }), el('strong', { textContent: fmt(s.avg) })]),
            el('div', { className: 'num-stat-box' }, [el('span', { textContent: t('observe.stat_max') }), el('strong', { textContent: fmt(s.max) })]),
            el('div', { className: 'num-stat-box' }, [el('span', { textContent: t('observe.stat_median') }), el('strong', { textContent: fmt(s.median) })]),
            el('div', { className: 'num-stat-box' }, [el('span', { textContent: t('observe.stat_p95') }), el('strong', { textContent: fmt(s.p95) })]),
            el('div', { className: 'num-stat-box' }, [el('span', { textContent: t('observe.stat_total') }), el('strong', { textContent: fmt(s.sum) })])
          ])
        );
        if (col.histogram && col.histogram.length && window.LocalSqlAnalytics) {
          bodyChildren.push(window.LocalSqlAnalytics.renderMiniHistogram(col.histogram));
        }
      } else if (col.dateRange) {
        bodyChildren.push(
          el('div', {
            className: 'muted mono',
            style: { fontSize: '11.5px' },
            textContent: t('observe.date_range', {
              min: col.dateRange.minDate,
              max: col.dateRange.maxDate,
              grain: col.dateRange.grain
            })
          })
        );
        if (col.trend && col.trend.length && window.LocalSqlAnalytics) {
          bodyChildren.push(window.LocalSqlAnalytics.renderMiniTrend(col.trend));
        }
      } else if (col.topValues && col.topValues.length > 0) {
        const maxCnt = Math.max(1, col.topValues[0].count);
        const bars = el('div', { className: 'profile-bars' });
        col.topValues.forEach((tv) => {
          const wPct = Math.max(3, Math.round((tv.count / maxCnt) * 100));
          const btn = el(
            'button',
            {
              type: 'button',
              className: 'profile-bar-btn',
              title: t('observe.filter_title', { col: col.label, val: tv.value }),
              onClick: () => drillDownToDataWithFilters([{ column: col.name, operator: 'exact', value: tv.value }])
            },
            [
              el('span', { className: 'profile-bar-fill', style: { width: wPct + '%' } }),
              el('span', { className: 'profile-bar-label', textContent: tv.value }),
              el('span', { className: 'profile-bar-count', textContent: `${formatNumber(tv.count)} (${tv.pct}%)` })
            ]
          );
          bars.appendChild(btn);
        });
        bodyChildren.push(bars);
      } else {
        bodyChildren.push(el('p', { className: 'muted', style: { margin: 0, fontSize: '12px' }, textContent: t('observe.all_empty') }));
      }

      grid.appendChild(
        el('article', { className: 'profile-card' }, [
          el('div', { className: 'profile-card-head' }, [
            el('span', { className: 'profile-card-title', textContent: col.label, title: col.label }),
            el('span', { className: 'type-pill', textContent: col.type })
          ]),
          el('div', { className: 'profile-card-meta' }, [
            el('span', { textContent: t('observe.unique', { count: formatNumber(col.distinctCount) }) }),
            el('span', { textContent: t('observe.filled', { count: formatNumber(col.nonEmptyCount) }) }),
            el('span', { textContent: t('observe.empty', { count: formatNumber(col.emptyCount) }) })
          ]),
          ...bodyChildren
        ])
      );
    }
  }

  // --- Pivot & Chart ---
  function populatePivotControls(meta) {
    const rowSel = $('pivot-row-col');
    const colSel = $('pivot-col-col');
    const valSel = $('pivot-val-col');
    rowSel.textContent = '';
    colSel.textContent = '';
    valSel.textContent = '';

    colSel.appendChild(el('option', { value: '', textContent: t('pivot.cols_none') }));

    meta.columns.forEach((c) => {
      rowSel.appendChild(el('option', { value: c.name, textContent: `${c.label || c.name} (${c.type})` }));
      colSel.appendChild(el('option', { value: c.name, textContent: `${c.label || c.name} (${c.type})` }));
      valSel.appendChild(el('option', { value: c.name, textContent: `${c.label || c.name} (${c.type})` }));
    });

    const preferredRow = meta.columns.find((c) => c.type === 'text' || c.type === 'boolean') || meta.columns[0];
    if (preferredRow) rowSel.value = preferredRow.name;
    const preferredNum = meta.columns.find((c) => c.type === 'number') || meta.columns[0];
    if (preferredNum) valSel.value = preferredNum.name;

    syncPivotFormVisibility();
  }

  function syncPivotFormVisibility() {
    const meta = getActiveTableMeta();
    if (!meta) return;
    const rowColMeta = meta.columns.find((c) => c.name === $('pivot-row-col').value);
    const colColMeta = meta.columns.find((c) => c.name === $('pivot-col-col').value);
    $('pivot-row-grain-wrap').hidden = !rowColMeta || rowColMeta.type !== 'date';
    $('pivot-col-grain-wrap').hidden = !colColMeta || colColMeta.type !== 'date';
    $('pivot-val-col-wrap').hidden = $('pivot-agg').value === 'count';
  }

  function getPivotConfigFromUI() {
    const meta = getActiveTableMeta();
    const rowColMeta = meta && meta.columns.find((c) => c.name === $('pivot-row-col').value);
    const colColMeta = meta && meta.columns.find((c) => c.name === $('pivot-col-col').value);
    return {
      scope: $('pivot-scope').value || 'filtered',
      rowColumn: $('pivot-row-col').value,
      rowDateGrain: rowColMeta && rowColMeta.type === 'date' ? $('pivot-row-grain').value : 'none',
      colColumn: $('pivot-col-col').value,
      colDateGrain: colColMeta && colColMeta.type === 'date' ? $('pivot-col-grain').value : 'none',
      agg: $('pivot-agg').value || 'count',
      valueColumn: $('pivot-val-col').value,
      sortBy: $('pivot-sort').value || 'total_desc',
      topRows: parseInt($('pivot-top-rows').value, 10) || 30,
      chartType: state.pivotChartType
    };
  }

  async function runPivot() {
    const meta = getActiveTableMeta();
    if (!meta || !meta.columns.length) return;
    const cfg = getPivotConfigFromUI();
    if (!cfg.rowColumn) return;

    $('pivot-meta').textContent = t('pivot.calculating');
    try {
      const res = await state.worker.call('runPivot', {
        tableName: meta.tableName,
        ...cfg,
        ...currentFilterPayload()
      });
      state.lastPivot = res;
      state.pivotQueryKey = cfg.scope === 'filtered' ? currentPivotFilterKey() : '__all__';
      $('pivot-meta').textContent = t('pivot.meta', { groups: formatNumber(res.rows.length), ms: res.elapsedMs });
      renderPivotChartView();
      renderPivotTable(res);
    } catch (err) {
      $('pivot-meta').textContent = t('common.error');
      showToast(t('pivot.run_err', { msg: err.message }), 'error');
    }
  }

  function handleChartTooltip(info, x, y) {
    const tip = $('chart-tooltip');
    if (!info) {
      tip.hidden = true;
      return;
    }
    const fmt = window.LocalSqlAnalytics ? window.LocalSqlAnalytics.formatExact : String;
    tip.textContent =
      (info.colKey ? `${displayBucket(info.rowKey)} / ${displayBucket(info.colKey)}` : displayBucket(info.rowKey)) +
      `: ${fmt(info.value)}` +
      (info.pct != null ? ` (${info.pct}%)` : '');
    tip.hidden = false;
    const tipW = tip.offsetWidth || 200;
    const tipH = tip.offsetHeight || 32;
    const left = x + 12 + tipW > window.innerWidth - 8 ? Math.max(8, x - tipW - 12) : Math.max(8, x + 12);
    const top = Math.max(8, Math.min(window.innerHeight - tipH - 8, y - tipH - 8));
    tip.style.left = left + 'px';
    tip.style.top = top + 'px';
  }

  function drillDownFromPivot(info) {
    if (!info || !state.lastPivot || info.isOther) return;
    const p = state.lastPivot;
    if (p.rowDateGrain !== 'none') return; // exact filter applies to ungrouped column values
    const filters = [];
    if (info.rowKey === '(Kosong)') {
      filters.push({ column: p.rowColumn, operator: 'is_empty', value: '' });
    } else {
      filters.push({ column: p.rowColumn, operator: 'exact', value: info.rowKey });
    }
    if (info.colKey && p.colColumn && p.colDateGrain === 'none' && info.colKey !== '(Lainnya)') {
      if (info.colKey === '(Kosong)') {
        filters.push({ column: p.colColumn, operator: 'is_empty', value: '' });
      } else {
        filters.push({ column: p.colColumn, operator: 'exact', value: info.colKey });
      }
    }
    drillDownToDataWithFilters(filters);
  }

  function renderPivotChartView() {
    if (!window.LocalSqlAnalytics) return;
    state.lastPivotSvg = window.LocalSqlAnalytics.renderPivotChart($('pivot-chart-box'), state.lastPivot, {
      chartType: state.pivotChartType,
      onHover: handleChartTooltip,
      onDrillDown: drillDownFromPivot
    });
    syncPivotChartExportButtons();
  }

  function renderPivotTable(pivot) {
    const thead = $('pivot-thead');
    const tbody = $('pivot-tbody');
    const tfoot = $('pivot-tfoot');
    thead.textContent = '';
    tbody.textContent = '';
    tfoot.textContent = '';

    const fmt = (n) => (window.LocalSqlAnalytics ? window.LocalSqlAnalytics.formatExact(n) : String(n));
    const headRow = el('tr');
    headRow.appendChild(el('th', { scope: 'col', textContent: pivot.rowColumn }));
    if (pivot.is2D) {
      pivot.colKeys.forEach((ck) => headRow.appendChild(el('th', { scope: 'col', className: 'pivot-cell-num', textContent: displayBucket(ck) })));
      headRow.appendChild(el('th', { scope: 'col', className: 'pivot-cell-num', textContent: t('pivot.total_col') }));
    } else {
      headRow.appendChild(
        el('th', {
          scope: 'col',
          className: 'pivot-cell-num',
          textContent: pivot.agg.toUpperCase() + (pivot.valueColumn && pivot.agg !== 'count' ? ` (${pivot.valueColumn})` : '')
        })
      );
    }
    headRow.appendChild(el('th', { scope: 'col', className: 'pivot-cell-num', textContent: '%' }));
    thead.appendChild(headRow);

    const canDrill = pivot.rowDateGrain === 'none';
    pivot.rows.forEach((r) => {
      const tr = el('tr');
      const rowTh = el('th', {
        scope: 'row',
        className: canDrill && !r.isOther ? 'pivot-drill' : null,
        textContent: displayBucket(r.rowKey),
        onClick: canDrill && !r.isOther ? () => drillDownFromPivot({ rowKey: r.rowKey }) : null
      });
      tr.appendChild(rowTh);
      if (pivot.is2D) {
        pivot.colKeys.forEach((ck) => {
          const val = r.values[ck] ?? 0;
          const canCellDrill = canDrill && !r.isOther && pivot.colDateGrain === 'none' && ck !== '(Lainnya)';
          tr.appendChild(
            el('td', {
              className: 'pivot-cell-num' + (canCellDrill ? ' pivot-drill' : ''),
              textContent: fmt(val),
              onClick: canCellDrill ? () => drillDownFromPivot({ rowKey: r.rowKey, colKey: ck }) : null
            })
          );
        });
      }
      tr.appendChild(el('td', { className: 'pivot-cell-num', textContent: fmt(r.total) }));
      tr.appendChild(el('td', { className: 'pivot-cell-num muted', textContent: r.pct + '%' }));
      tbody.appendChild(tr);
    });

    const footRow = el('tr');
    footRow.appendChild(el('th', { scope: 'row', textContent: t('pivot.grand_total') }));
    if (pivot.is2D) {
      pivot.colKeys.forEach((ck) => {
        footRow.appendChild(el('td', { className: 'pivot-cell-num', textContent: fmt(pivot.colTotals[ck] ?? 0) }));
      });
    }
    footRow.appendChild(el('td', { className: 'pivot-cell-num', textContent: fmt(pivot.grandTotal) }));
    footRow.appendChild(el('td', { className: 'pivot-cell-num', textContent: '100%' }));
    tfoot.appendChild(footRow);
  }

  async function exportCurrentPivotCsv() {
    if (!state.lastPivot) return;
    try {
      const res = await state.worker.call('exportPivotCsv', {
        pivotResult: state.lastPivot,
        includeBom: true
      });
      const meta = getActiveTableMeta();
      const name = meta ? meta.displayName.replace(/[^a-z0-9_-]+/gi, '_').toLowerCase() : 'pivot';
      triggerBlobDownload(new Blob([res.csv], { type: 'text/csv;charset=utf-8' }), `${name}-pivot.csv`);
      showToast(t('pivot.exported_toast', { rows: formatNumber(res.rowCount) }), 'ok');
    } catch (err) {
      showToast(t('pivot.export_err', { msg: err.message }), 'error');
    }
  }

  async function refreshSavedPivots(tableName) {
    if (!tableName) {
      state.pivots = [];
      renderSavedPivots();
      return;
    }
    try {
      state.pivots = await state.worker.call('listPivots', { tableName });
    } catch (_e) {
      state.pivots = [];
    }
    renderSavedPivots();
  }

  function renderSavedPivots() {
    const container = $('pivot-presets-list');
    if (!container) return;
    container.textContent = '';
    for (const p of state.pivots) {
      container.appendChild(
        el('span', { className: 'preset-chip' }, [
          el('button', {
            type: 'button',
            className: 'preset-chip-btn',
            textContent: p.name,
            onClick: () => applyPivotPreset(p)
          }),
          el('button', {
            type: 'button',
            className: 'icon-btn icon-btn-sm icon-btn-close',
            textContent: '×',
            'aria-label': t('pivot.preset_delete_aria', { name: p.name }),
            onClick: () => deletePivotPreset(p.pivotId)
          })
        ])
      );
    }
  }

  async function savePivotPreset() {
    const meta = getActiveTableMeta();
    if (!meta) return;
    const inp = $('pivot-preset-name');
    const name = inp.value.trim();
    if (!name) {
      showToast(t('pivot.preset_need_name'), 'error');
      inp.focus();
      return;
    }
    try {
      const res = await state.worker.call('savePivot', {
        tableName: meta.tableName,
        name,
        config: getPivotConfigFromUI()
      });
      state.pivots = res.pivots;
      inp.value = '';
      renderSavedPivots();
      markDirty(true);
      showToast(t('pivot.preset_saved', { name }), 'ok');
    } catch (err) {
      showToast(t('pivot.preset_save_err', { msg: err.message }), 'error');
    }
  }

  function applyPivotPreset(preset) {
    const cfg = preset && preset.config;
    if (!cfg) return;
    $('pivot-scope').value = cfg.scope || 'filtered';
    if (cfg.rowColumn) $('pivot-row-col').value = cfg.rowColumn;
    if (cfg.rowDateGrain) $('pivot-row-grain').value = cfg.rowDateGrain;
    $('pivot-col-col').value = cfg.colColumn || '';
    if (cfg.colDateGrain) $('pivot-col-grain').value = cfg.colDateGrain;
    $('pivot-agg').value = cfg.agg || 'count';
    if (cfg.valueColumn) $('pivot-val-col').value = cfg.valueColumn;
    $('pivot-sort').value = cfg.sortBy || 'total_desc';
    $('pivot-top-rows').value = String(cfg.topRows || 30);
    if (cfg.chartType) {
      state.pivotChartType = cfg.chartType;
      document.querySelectorAll('.chart-type-switch .seg-btn').forEach((b) => {
        b.setAttribute('aria-pressed', String(b.getAttribute('data-chart') === cfg.chartType));
      });
    }
    syncPivotFormVisibility();
    runPivot();
  }

  async function deletePivotPreset(pivotId) {
    try {
      const res = await state.worker.call('deletePivot', { pivotId });
      state.pivots = res.pivots;
      renderSavedPivots();
      markDirty(true);
    } catch (err) {
      showToast(t('pivot.preset_delete_err', { msg: err.message }), 'error');
    }
  }

  // --- Visual Join Builder & Materialized Recipes ---
  function getTableByName(tableName) {
    return state.tables.find((t) => t.tableName === tableName) || null;
  }

  function suggestJoinKeyPair(leftMeta, rightMeta) {
    const lCols = (leftMeta && leftMeta.columns) || [];
    const rCols = (rightMeta && rightMeta.columns) || [];
    if (!lCols.length || !rCols.length) return { leftColumn: '', rightColumn: '' };

    const rByLower = new Map();
    rCols.forEach((c) => rByLower.set(c.name.toLowerCase(), c.name));

    // 1. Exact case-insensitive column name match (preferring id / *_id / key / code)
    const exactMatches = [];
    for (const lc of lCols) {
      const lower = lc.name.toLowerCase();
      if (rByLower.has(lower)) {
        exactMatches.push({ leftColumn: lc.name, rightColumn: rByLower.get(lower), lower });
      }
    }
    if (exactMatches.length > 0) {
      const keyLike = exactMatches.find((m) => /(^id$|_id$|_key$|_code$|nomor|kode|ticket|tiket)/i.test(m.lower));
      if (keyLike) return { leftColumn: keyLike.leftColumn, rightColumn: keyLike.rightColumn };
      return { leftColumn: exactMatches[0].leftColumn, rightColumn: exactMatches[0].rightColumn };
    }

    return { leftColumn: lCols[0].name, rightColumn: rCols[0].name };
  }

  function joinColExclusionKey(sourceIndex, colName) {
    return `${sourceIndex}\0${colName}`;
  }

  function getJoinSourcesFromDraft(draft) {
    if (!draft) return [];
    const baseMeta = getTableByName(draft.baseTable);
    const sources = [];
    if (baseMeta) {
      sources.push({ index: 0, alias: 't0', meta: baseMeta, prefix: draft.basePrefix || '' });
    }
    draft.joins.forEach((step, idx) => {
      const rMeta = getTableByName(step.rightTable);
      if (rMeta) {
        sources.push({ index: idx + 1, alias: `t${idx + 1}`, meta: rMeta, prefix: step.prefix || '' });
      }
    });
    return sources;
  }

  function cleanJoinExcludedCols() {
    const draft = state.joinDraft;
    if (!draft) return;
    const sources = getJoinSourcesFromDraft(draft);
    const valid = new Set();
    for (const s of sources) {
      for (const c of s.meta.columns) {
        valid.add(joinColExclusionKey(s.index, c.name));
      }
    }
    for (const key of Array.from(draft.excludedCols)) {
      if (!valid.has(key)) draft.excludedCols.delete(key);
    }
  }

  function updateDefaultJoinOutputName() {
    const draft = state.joinDraft;
    if (!draft || draft.editingTableName || draft.customNameEdited) return;
    const sources = getJoinSourcesFromDraft(draft);
    $('join-output-name').value = sources.map((s) => s.meta.displayName).join(' + ');
  }

  function openJoinDialog({ baseTable, editMeta } = {}) {
    if (state.tables.length === 0) {
      showToast(t('join.need_table'), 'error');
      return;
    }

    let draft;
    if (editMeta && editMeta.recipe && editMeta.recipe.recipeType === 'join') {
      const cfg = editMeta.recipe.config || {};
      const joins = Array.isArray(cfg.joins) && cfg.joins.length
        ? cfg.joins.map((j) => ({
            joinType: j.joinType || 'LEFT',
            rightTable: j.rightTable,
            prefix: j.prefix || '',
            trimKeys: j.trimKeys !== false,
            ignoreCase: Boolean(j.ignoreCase),
            ignoreEmptyKeys: j.ignoreEmptyKeys !== false,
            keys: Array.isArray(j.keys) && j.keys.length
              ? j.keys.map((k) => ({
                  leftSourceIndex: Number.isInteger(k.leftSourceIndex) ? k.leftSourceIndex : 0,
                  leftColumn: k.leftColumn || '',
                  rightColumn: k.rightColumn || ''
                }))
              : [{ leftSourceIndex: 0, leftColumn: '', rightColumn: '' }]
          }))
        : [];
      draft = {
        editingTableName: editMeta.tableName,
        baseTable: cfg.baseTable || state.tables[0].tableName,
        basePrefix: cfg.basePrefix || '',
        joins,
        excludedCols: new Set(),
        customNameEdited: true,
        lastPreview: null,
        submitting: false
      };

      if (Array.isArray(cfg.selectedColumns) && cfg.selectedColumns.length > 0) {
        const included = new Set(
          cfg.selectedColumns.map((sc) => joinColExclusionKey(sc.sourceIndex, sc.column))
        );
        const sources = getJoinSourcesFromDraft(draft);
        for (const s of sources) {
          for (const c of s.meta.columns) {
            const k = joinColExclusionKey(s.index, c.name);
            if (!included.has(k)) draft.excludedCols.add(k);
          }
        }
      }
      $('join-output-name').value = editMeta.displayName;
      $('dialog-join-title').textContent = t('join.title_edit');
      $('btn-join-submit').textContent = t('join.submit_update');
    } else {
      const startBase = (baseTable && getTableByName(baseTable))
        ? baseTable
        : (state.activeTable && getTableByName(state.activeTable))
          ? state.activeTable
          : state.tables[0].tableName;
      const other = state.tables.find((tbl) => tbl.tableName !== startBase);
      const rightTable = other ? other.tableName : startBase;
      const pair = suggestJoinKeyPair(getTableByName(startBase), getTableByName(rightTable));

      draft = {
        editingTableName: '',
        baseTable: startBase,
        basePrefix: '',
        joins: [
          {
            joinType: 'LEFT',
            rightTable,
            prefix: '',
            trimKeys: true,
            ignoreCase: false,
            ignoreEmptyKeys: true,
            keys: [{ leftSourceIndex: 0, leftColumn: pair.leftColumn, rightColumn: pair.rightColumn }]
          }
        ],
        excludedCols: new Set(),
        customNameEdited: false,
        lastPreview: null,
        submitting: false
      };
      $('dialog-join-title').textContent = t('join.title');
      $('btn-join-submit').textContent = t('join.submit_create');
    }

    state.joinDraft = draft;
    populateJoinBaseSelect();
    $('join-base-prefix').value = draft.basePrefix;
    updateDefaultJoinOutputName();
    renderJoinSteps();
    renderJoinColumnPicker();

    $('join-preview-warning').hidden = true;
    $('join-preview-error').hidden = true;
    $('join-preview-table').textContent = '';
    $('join-sql-preview').textContent = '';
    $('btn-join-submit').disabled = true;

    const dlg = $('dialog-join');
    if (!dlg.open) dlg.showModal();
    scheduleJoinPreview(0);
  }

  function populateJoinBaseSelect() {
    const draft = state.joinDraft;
    const sel = $('join-base-table');
    sel.textContent = '';
    for (const tbl of state.tables) {
      if (draft && draft.editingTableName && tbl.tableName === draft.editingTableName) continue;
      sel.appendChild(
        el('option', {
          value: tbl.tableName,
          textContent: `${tbl.displayName} (${formatNumber(tbl.rowCount)})`
        })
      );
    }
    if (draft) sel.value = draft.baseTable;
  }

  function addJoinStep() {
    const draft = state.joinDraft;
    if (!draft) return;
    const allowedTables = state.tables.filter(
      (tbl) => !draft.editingTableName || tbl.tableName !== draft.editingTableName
    );
    const used = new Set([draft.baseTable, ...draft.joins.map((j) => j.rightTable)]);
    const nextTbl = allowedTables.find((tbl) => !used.has(tbl.tableName)) || allowedTables[0];
    if (!nextTbl) return;
    const baseMeta = getTableByName(draft.baseTable);
    const pair = suggestJoinKeyPair(baseMeta, nextTbl);

    draft.joins.push({
      joinType: 'LEFT',
      rightTable: nextTbl.tableName,
      prefix: '',
      trimKeys: true,
      ignoreCase: false,
      ignoreEmptyKeys: true,
      keys: [{ leftSourceIndex: 0, leftColumn: pair.leftColumn, rightColumn: pair.rightColumn }]
    });
    updateDefaultJoinOutputName();
    renderJoinSteps();
    renderJoinColumnPicker();
    scheduleJoinPreview(80);
  }

  function renderJoinSteps() {
    const draft = state.joinDraft;
    const container = $('join-steps-list');
    container.textContent = '';
    if (!draft) return;

    const allowedTables = state.tables.filter(
      (tbl) => !draft.editingTableName || tbl.tableName !== draft.editingTableName
    );

    draft.joins.forEach((step, stepIdx) => {
      const rightMeta = getTableByName(step.rightTable);
      const rightCols = (rightMeta && rightMeta.columns) || [];

      const typeSel = el(
        'select',
        {
          className: 'field-input field-input-sm',
          onChange: () => {
            step.joinType = typeSel.value;
            scheduleJoinPreview(60);
          }
        },
        [
          el('option', { value: 'LEFT', textContent: t('join.type_left') }),
          el('option', { value: 'INNER', textContent: t('join.type_inner') }),
          el('option', { value: 'RIGHT', textContent: t('join.type_right') }),
          el('option', { value: 'FULL', textContent: t('join.type_full') })
        ]
      );
      typeSel.value = step.joinType || 'LEFT';

      const rightSel = el(
        'select',
        {
          className: 'field-input field-input-sm',
          'aria-label': t('join.right_table_label'),
          onChange: () => {
            step.rightTable = rightSel.value;
            const newRightMeta = getTableByName(step.rightTable);
            const firstLeftSrc = step.keys[0] ? step.keys[0].leftSourceIndex : 0;
            const leftMeta = firstLeftSrc === 0
              ? getTableByName(draft.baseTable)
              : getTableByName(draft.joins[firstLeftSrc - 1] && draft.joins[firstLeftSrc - 1].rightTable);
            const pair = suggestJoinKeyPair(leftMeta, newRightMeta);
            step.keys = [{ leftSourceIndex: firstLeftSrc, leftColumn: pair.leftColumn, rightColumn: pair.rightColumn }];
            cleanJoinExcludedCols();
            updateDefaultJoinOutputName();
            renderJoinSteps();
            renderJoinColumnPicker();
            scheduleJoinPreview(80);
          }
        },
        allowedTables.map((tbl) =>
          el('option', { value: tbl.tableName, textContent: `${tbl.displayName} (${formatNumber(tbl.rowCount)})` })
        )
      );
      rightSel.value = step.rightTable;

      const prefixInp = el('input', {
        type: 'text',
        className: 'field-input field-input-sm mono',
        placeholder: t('join.prefix_placeholder'),
        value: step.prefix || '',
        onInput: () => {
          step.prefix = prefixInp.value;
          renderJoinColumnPicker();
          scheduleJoinPreview(250);
        }
      });

      const removeStepBtn = el('button', {
        type: 'button',
        className: 'icon-btn icon-btn-sm icon-btn-close',
        textContent: '×',
        'aria-label': t('join.remove_step_aria', { num: stepIdx + 1 }),
        disabled: draft.joins.length <= 1,
        onClick: () => {
          if (draft.joins.length <= 1) return;
          draft.joins.splice(stepIdx, 1);
          // Fix any leftSourceIndex references pointing beyond available previous tables
          draft.joins.forEach((laterStep, li) => {
            laterStep.keys.forEach((k) => {
              if (k.leftSourceIndex > li) {
                k.leftSourceIndex = 0;
                const bm = getTableByName(draft.baseTable);
                k.leftColumn = bm && bm.columns[0] ? bm.columns[0].name : '';
              }
            });
          });
          cleanJoinExcludedCols();
          updateDefaultJoinOutputName();
          renderJoinSteps();
          renderJoinColumnPicker();
          scheduleJoinPreview(80);
        }
      });

      // Key rows
      const keysList = el('div', { className: 'join-keys-list' });
      const prevSources = [];
      const baseMeta = getTableByName(draft.baseTable);
      if (baseMeta) prevSources.push({ index: 0, alias: 't0', meta: baseMeta });
      for (let pi = 0; pi < stepIdx; pi++) {
        const pm = getTableByName(draft.joins[pi].rightTable);
        if (pm) prevSources.push({ index: pi + 1, alias: `t${pi + 1}`, meta: pm });
      }

      step.keys.forEach((keyPair, keyIdx) => {
        if (keyPair.leftSourceIndex > stepIdx) keyPair.leftSourceIndex = 0;
        const leftSrc = prevSources.find((s) => s.index === keyPair.leftSourceIndex) || prevSources[0];
        const leftCols = (leftSrc && leftSrc.meta && leftSrc.meta.columns) || [];

        const leftSrcControl = stepIdx > 0
          ? (() => {
              const sel = el(
                'select',
                {
                  className: 'field-input field-input-sm',
                  'aria-label': t('join.left_source_aria'),
                  onChange: () => {
                    keyPair.leftSourceIndex = parseInt(sel.value, 10) || 0;
                    const newLSrc = prevSources.find((s) => s.index === keyPair.leftSourceIndex);
                    const pair = suggestJoinKeyPair(newLSrc && newLSrc.meta, rightMeta);
                    keyPair.leftColumn = pair.leftColumn;
                    renderJoinSteps();
                    renderJoinColumnPicker();
                    scheduleJoinPreview(80);
                  }
                },
                prevSources.map((s) =>
                  el('option', { value: String(s.index), textContent: `${s.alias}: ${s.meta.displayName}` })
                )
              );
              sel.value = String(keyPair.leftSourceIndex);
              return sel;
            })()
          : el('span', { className: 'muted mono', style: { fontSize: '11.5px' }, textContent: t('join.left_base_tag') });

        const leftColSel = el(
          'select',
          {
            className: 'field-input field-input-sm mono',
            'aria-label': t('join.left_col_aria'),
            onChange: () => {
              keyPair.leftColumn = leftColSel.value;
              renderJoinColumnPicker();
              scheduleJoinPreview(80);
            }
          },
          leftCols.map((c) => el('option', { value: c.name, textContent: c.name }))
        );
        if (leftCols.some((c) => c.name === keyPair.leftColumn)) {
          leftColSel.value = keyPair.leftColumn;
        } else if (leftCols[0]) {
          keyPair.leftColumn = leftCols[0].name;
          leftColSel.value = keyPair.leftColumn;
        }

        const rightColSel = el(
          'select',
          {
            className: 'field-input field-input-sm mono',
            'aria-label': t('join.right_col_aria'),
            onChange: () => {
              keyPair.rightColumn = rightColSel.value;
              renderJoinColumnPicker();
              scheduleJoinPreview(80);
            }
          },
          rightCols.map((c) => el('option', { value: c.name, textContent: c.name }))
        );
        if (rightCols.some((c) => c.name === keyPair.rightColumn)) {
          rightColSel.value = keyPair.rightColumn;
        } else if (rightCols[0]) {
          keyPair.rightColumn = rightCols[0].name;
          rightColSel.value = keyPair.rightColumn;
        }

        const rmKeyBtn = el('button', {
          type: 'button',
          className: 'icon-btn icon-btn-sm icon-btn-close',
          textContent: '×',
          'aria-label': t('join.remove_key_aria'),
          disabled: step.keys.length <= 1,
          onClick: () => {
            if (step.keys.length <= 1) return;
            step.keys.splice(keyIdx, 1);
            renderJoinSteps();
            renderJoinColumnPicker();
            scheduleJoinPreview(80);
          }
        });

        keysList.appendChild(
          el('div', { className: 'join-key-row' + (stepIdx > 0 ? ' has-left-source' : '') }, [
            leftSrcControl,
            leftColSel,
            el('span', { className: 'join-key-eq', textContent: '=' }),
            rightColSel,
            rmKeyBtn
          ])
        );
      });

      const mkOptCheckbox = (checked, labelText, onToggle) => {
        const cb = el('input', { type: 'checkbox', onChange: () => onToggle(cb.checked) });
        cb.checked = Boolean(checked);
        return el('label', { className: 'checkbox-row' }, [cb, el('span', { textContent: labelText })]);
      };

      container.appendChild(
        el('div', { className: 'join-step-card' }, [
          el('div', { className: 'join-step-head' }, [
            el('div', { className: 'join-step-head-left' }, [
              el('span', { className: 'join-card-label', textContent: t('join.step_title', { num: stepIdx + 1, alias: `t${stepIdx + 1}` }) }),
              typeSel
            ]),
            removeStepBtn
          ]),
          el('div', { className: 'form-grid' }, [
            el('label', { className: 'field' }, [
              el('span', { className: 'field-label', textContent: t('join.right_table_label') }),
              rightSel
            ]),
            el('label', { className: 'field' }, [
              el('span', { className: 'field-label', textContent: t('join.prefix_label') }),
              prefixInp
            ])
          ]),
          el('div', { className: 'join-step-head' }, [
            el('span', { className: 'field-label', textContent: t('join.keys_label') }),
            el('button', {
              type: 'button',
              className: 'btn btn-xs',
              textContent: t('join.add_key_btn'),
              onClick: () => {
                step.keys.push({
                  leftSourceIndex: 0,
                  leftColumn: baseMeta && baseMeta.columns[0] ? baseMeta.columns[0].name : '',
                  rightColumn: rightCols[0] ? rightCols[0].name : ''
                });
                renderJoinSteps();
                renderJoinColumnPicker();
                scheduleJoinPreview(80);
              }
            })
          ]),
          keysList,
          el('div', { className: 'join-step-options' }, [
            mkOptCheckbox(step.trimKeys !== false, t('join.opt_trim'), (v) => { step.trimKeys = v; scheduleJoinPreview(80); }),
            mkOptCheckbox(Boolean(step.ignoreCase), t('join.opt_ignore_case'), (v) => { step.ignoreCase = v; scheduleJoinPreview(80); }),
            mkOptCheckbox(step.ignoreEmptyKeys !== false, t('join.opt_ignore_empty'), (v) => { step.ignoreEmptyKeys = v; scheduleJoinPreview(80); })
          ])
        ])
      );
    });
  }

  function renderJoinColumnPicker() {
    const draft = state.joinDraft;
    const picker = $('join-cols-picker');
    const summary = $('join-cols-summary');
    picker.textContent = '';
    if (!draft) return;

    const sources = getJoinSourcesFromDraft(draft);
    const keyColSet = new Set();
    draft.joins.forEach((step, si) => {
      step.keys.forEach((k) => {
        keyColSet.add(joinColExclusionKey(k.leftSourceIndex, k.leftColumn));
        keyColSet.add(joinColExclusionKey(si + 1, k.rightColumn));
      });
    });

    let totalCols = 0;
    let selectedCols = 0;

    for (const s of sources) {
      const chipsWrap = el('div', { className: 'join-col-chips' });
      for (const col of s.meta.columns) {
        totalCols++;
        const exKey = joinColExclusionKey(s.index, col.name);
        const isChecked = !draft.excludedCols.has(exKey);
        if (isChecked) selectedCols++;

        const cb = el('input', {
          type: 'checkbox',
          onChange: () => {
            if (cb.checked) draft.excludedCols.delete(exKey);
            else draft.excludedCols.add(exKey);
            renderJoinColumnPicker();
            scheduleJoinPreview(120);
          }
        });
        cb.checked = isChecked;

        const outPreview = s.prefix ? `${s.prefix}${col.name}` : col.name;
        chipsWrap.appendChild(
          el('label', { className: 'join-col-chip', title: outPreview }, [
            cb,
            el('span', { className: 'mono', textContent: outPreview }),
            keyColSet.has(exKey) ? el('span', { className: 'join-key-tag', textContent: t('join.key_tag') }) : null
          ])
        );
      }

      picker.appendChild(
        el('div', { className: 'join-col-group' }, [
          el('div', { className: 'join-col-group-head' }, [
            el('span', { textContent: `${s.alias}: ${s.meta.displayName}` }),
            el('div', { className: 'join-col-group-actions' }, [
              el('button', {
                type: 'button',
                className: 'btn btn-xs',
                textContent: t('join.cols_all'),
                onClick: () => {
                  s.meta.columns.forEach((c) => draft.excludedCols.delete(joinColExclusionKey(s.index, c.name)));
                  renderJoinColumnPicker();
                  scheduleJoinPreview(120);
                }
              }),
              el('button', {
                type: 'button',
                className: 'btn btn-xs',
                textContent: t('join.cols_none'),
                onClick: () => {
                  s.meta.columns.forEach((c) => draft.excludedCols.add(joinColExclusionKey(s.index, c.name)));
                  renderJoinColumnPicker();
                  scheduleJoinPreview(120);
                }
              })
            ])
          ]),
          chipsWrap
        ])
      );
    }

    summary.textContent = t('join.cols_summary', { selected: selectedCols, total: totalCols });
  }

  function buildJoinConfigFromDraft() {
    const draft = state.joinDraft;
    if (!draft) return null;
    const sources = getJoinSourcesFromDraft(draft);
    let selectedColumns = null;
    if (draft.excludedCols.size > 0) {
      selectedColumns = [];
      for (const s of sources) {
        for (const c of s.meta.columns) {
          if (!draft.excludedCols.has(joinColExclusionKey(s.index, c.name))) {
            selectedColumns.push({ sourceIndex: s.index, column: c.name });
          }
        }
      }
    }
    return {
      baseTable: draft.baseTable,
      basePrefix: draft.basePrefix || '',
      joins: draft.joins.map((j) => ({
        joinType: j.joinType,
        rightTable: j.rightTable,
        prefix: j.prefix || '',
        trimKeys: j.trimKeys !== false,
        ignoreCase: Boolean(j.ignoreCase),
        ignoreEmptyKeys: j.ignoreEmptyKeys !== false,
        keys: j.keys.map((k) => ({
          leftSourceIndex: k.leftSourceIndex,
          leftColumn: k.leftColumn,
          rightColumn: k.rightColumn
        }))
      })),
      selectedColumns
    };
  }

  function scheduleJoinPreview(delay = 220) {
    clearTimeout(joinPreviewTimer);
    joinPreviewTimer = setTimeout(() => runJoinPreview(), delay);
  }

  async function runJoinPreview() {
    const draft = state.joinDraft;
    if (!draft) return;
    const config = buildJoinConfigFromDraft();
    const seq = ++state.joinPreviewSeq;

    const metaEl = $('join-preview-meta');
    const warnEl = $('join-preview-warning');
    const errEl = $('join-preview-error');
    const tableEl = $('join-preview-table');
    const submitBtn = $('btn-join-submit');

    errEl.hidden = true;
    errEl.textContent = '';
    warnEl.hidden = true;
    metaEl.textContent = t('join.preview_loading');
    submitBtn.disabled = true;

    try {
      const res = await state.worker.call('previewJoin', config);
      if (seq !== state.joinPreviewSeq || !state.joinDraft) return;
      draft.lastPreview = res;

      metaEl.textContent = res.outputCountCapped
        ? t('join.preview_meta_capped', {
            rows: formatNumber(res.outputRowCount),
            cols: res.columns.length,
            ms: res.elapsedMs
          })
        : t('join.preview_meta', {
            rows: formatNumber(res.outputRowCount),
            cols: res.columns.length,
            size: formatBytes(res.estimatedBytes),
            ms: res.elapsedMs
          });

      const warnings = [];
      let isDanger = false;
      if (res.outputCountCapped) {
        warnings.push(t('join.warn_capped', { rows: formatNumber(res.outputRowCount) }));
        isDanger = true;
      } else {
        if (res.fanoutWarning) {
          warnings.push(t('join.warn_fanout', {
            out: formatNumber(res.outputRowCount),
            base: formatNumber(res.baseRowCount)
          }));
        }
        if (res.estimatedBytes >= HIGH_DB_BYTES) {
          warnings.push(t('join.warn_ram_high', { size: formatBytes(res.estimatedBytes) }));
          isDanger = true;
        } else if (res.estimatedBytes >= WARN_BYTES) {
          warnings.push(t('join.warn_ram_warn', { size: formatBytes(res.estimatedBytes) }));
        }
        if (res.outputRowCount === 0) {
          warnings.push(t('join.warn_empty'));
        }
      }
      if (warnings.length > 0) {
        warnEl.hidden = false;
        warnEl.className = 'alert-box' + (isDanger ? ' alert-danger' : '');
        warnEl.textContent = warnings.join(' ');
      }

      tableEl.textContent = '';
      const thead = el('thead');
      thead.appendChild(el('tr', null, res.columns.map((h) => el('th', { textContent: h }))));
      const tbody = el('tbody');
      res.previewRows.forEach((row) => {
        tbody.appendChild(el('tr', null, row.map((v) => el('td', { textContent: v == null ? '' : String(v) }))));
      });
      tableEl.appendChild(thead);
      tableEl.appendChild(tbody);

      $('join-sql-preview').textContent = res.sql || '';
      submitBtn.disabled = res.outputCountCapped || res.columns.length === 0;
    } catch (err) {
      if (seq !== state.joinPreviewSeq) return;
      metaEl.textContent = t('common.error');
      errEl.hidden = false;
      errEl.textContent = err.message || String(err);
      tableEl.textContent = '';
      $('join-sql-preview').textContent = '';
    }
  }

  async function submitJoinDialog() {
    const draft = state.joinDraft;
    if (!draft || draft.submitting) return;
    const joinConfig = buildJoinConfigFromDraft();
    const displayName = $('join-output-name').value.trim();
    const submitBtn = $('btn-join-submit');
    const cancelBtn = $('btn-join-cancel');

    draft.submitting = true;
    submitBtn.disabled = true;
    cancelBtn.disabled = true;
    submitBtn.textContent = t('join.submitting');

    try {
      const res = await state.worker.call('executeJoin', {
        joinConfig,
        displayName,
        targetTableName: draft.editingTableName || undefined
      });
      state.tables = res.tables;
      state.stats = res.stats;
      markDirty(true);
      $('dialog-join').close();
      await selectTable(res.table.tableName, Boolean(draft.editingTableName));
      showToast(
        t(draft.editingTableName ? 'join.updated_toast' : 'join.done_toast', {
          table: res.table.displayName,
          rows: formatNumber(res.rowCount)
        }),
        'ok'
      );
    } catch (err) {
      showToast(t('join.failed_toast', { msg: err.message }), 'error');
    } finally {
      if (state.joinDraft) state.joinDraft.submitting = false;
      cancelBtn.disabled = false;
      submitBtn.disabled = false;
      submitBtn.textContent = draft.editingTableName ? t('join.submit_update') : t('join.submit_create');
    }
  }

  function openGeneratedJoinInSql() {
    const preview = state.joinDraft && state.joinDraft.lastPreview;
    if (!preview || !preview.sql) return;
    $('dialog-join').close();
    switchWorkspaceTab('tab-sql');
    $('sql-editor').value = preview.sql;
    runSqlConsole();
  }

  async function refreshActiveDerivedTable() {
    const meta = getActiveTableMeta();
    if (!meta || !meta.recipe) return;
    const btn = $('btn-refresh-recipe');
    const bannerBtn = $('btn-banner-refresh');
    const prevLabel = btn.textContent;
    btn.disabled = true;
    bannerBtn.disabled = true;
    btn.textContent = t('recipe.refreshing');

    try {
      const res = await state.worker.call('refreshDerivedTable', { tableName: meta.tableName });
      state.tables = res.tables;
      state.stats = res.stats;
      markDirty(true);
      await selectTable(res.table.tableName, true);
      showToast(t('recipe.refreshed_toast', {
        table: res.table.displayName,
        rows: formatNumber(res.rowCount)
      }), 'ok');
    } catch (err) {
      showToast(t('recipe.refresh_err', { msg: err.message }), 'error');
    } finally {
      btn.textContent = prevLabel;
      bannerBtn.disabled = false;
      syncRecipeUI(getActiveTableMeta());
    }
  }

  function openSqlToTableDialog() {
    const sql = state.lastSqlText || $('sql-editor').value.trim();
    if (!sql) return;
    $('sql-to-table-name').value = '';
    $('sql-to-table-limit-note').hidden = !/\bLIMIT\b/i.test(sql);
    $('dialog-sql-to-table').showModal();
  }

  async function submitSqlToTable() {
    const sql = state.lastSqlText || $('sql-editor').value.trim();
    const displayName = $('sql-to-table-name').value.trim();
    if (!sql || !displayName) return;

    try {
      const res = await state.worker.call('materializeSqlQuery', { sql, displayName });
      state.tables = res.tables;
      state.stats = res.stats;
      markDirty(true);
      await selectTable(res.table.tableName, false);
      switchWorkspaceTab('tab-data');
      showToast(t('sql.save_table_done_toast', {
        table: res.table.displayName,
        rows: formatNumber(res.rowCount)
      }), 'ok');
    } catch (err) {
      showToast(t('sql.save_table_err', { msg: err.message }), 'error');
    }
  }

  // --- SQL Console ---
  function populateSqlHelper(meta) {
    const chips = $('sql-col-chips');
    chips.textContent = '';
    if (state.tables.length > 1) {
      chips.appendChild(
        el('span', { className: 'muted', style: { fontSize: '11px', alignSelf: 'center', flex: 'none' }, textContent: t('sql.tables_label') })
      );
      state.tables.forEach((tbl) => {
        chips.appendChild(
          el('button', {
            type: 'button',
            className: 'sql-table-chip',
            textContent: tbl.displayName,
            title: t('sql.insert_table_title', { table: tbl.tableName }),
            onClick: () => insertIntoSqlEditor(`"${tbl.tableName.replace(/"/g, '""')}"`)
          })
        );
      });
    }
    meta.columns.forEach((c) => {
      chips.appendChild(
        el('button', {
          type: 'button',
          className: 'sql-col-chip',
          textContent: c.name,
          title: t('sql.insert_col_title', { col: c.name }),
          onClick: () => insertIntoSqlEditor(`"${c.name.replace(/"/g, '""')}"`)
        })
      );
    });
    if (!$('sql-editor').value.trim()) {
      $('sql-editor').value = `SELECT *\nFROM "${meta.tableName}"\nLIMIT 100;`;
    }
  }

  function insertIntoSqlEditor(snippet) {
    const ta = $('sql-editor');
    const start = ta.selectionStart || 0;
    const end = ta.selectionEnd || 0;
    ta.value = ta.value.slice(0, start) + snippet + ta.value.slice(end);
    ta.focus();
    ta.selectionStart = ta.selectionEnd = start + snippet.length;
  }

  function applySqlTemplate(tpl) {
    const meta = getActiveTableMeta();
    if (!meta) return;
    const firstCol = (meta.columns[0] && meta.columns[0].name) || 'col_1';
    const qt = `"${meta.tableName}"`;
    const qc = `"${firstCol.replace(/"/g, '""')}"`;

    if (tpl === 'sample') {
      $('sql-editor').value = `SELECT *\nFROM ${qt}\nLIMIT 100;`;
    } else if (tpl === 'group') {
      $('sql-editor').value = `SELECT ${qc}, COUNT(*) AS jumlah\nFROM ${qt}\nGROUP BY ${qc}\nORDER BY jumlah DESC\nLIMIT 50;`;
    } else if (tpl === 'dupes') {
      $('sql-editor').value = `SELECT ${qc}, COUNT(*) AS duplikat\nFROM ${qt}\nWHERE TRIM(COALESCE(${qc}, '')) <> ''\nGROUP BY ${qc}\nHAVING duplikat > 1\nORDER BY duplikat DESC;`;
    } else if (tpl === 'join') {
      const other = state.tables.find((tbl) => tbl.tableName !== meta.tableName) || meta;
      const pair = suggestJoinKeyPair(meta, other);
      const lk = `"${(pair.leftColumn || firstCol).replace(/"/g, '""')}"`;
      const rk = `"${(pair.rightColumn || firstCol).replace(/"/g, '""')}"`;
      $('sql-editor').value =
        `SELECT a.*, b.*\nFROM ${qt} AS a\nLEFT JOIN "${other.tableName}" AS b\n  ON NULLIF(TRIM(COALESCE(a.${lk}, '')), '') = NULLIF(TRIM(COALESCE(b.${rk}, '')), '')\nLIMIT 100;`;
    } else if (tpl === 'tables') {
      $('sql-editor').value = `SELECT table_name, display_name, row_count\nFROM "_lsql_tables"\nORDER BY updated_at DESC;`;
    }
    runSqlConsole();
  }

  async function runSqlConsole() {
    const sql = $('sql-editor').value;
    const errEl = $('sql-error');
    errEl.hidden = true;
    errEl.textContent = '';

    try {
      const res = await state.worker.call('runReadOnlySql', { sql, maxRows: 1000 });
      state.lastSqlText = sql;
      $('btn-sql-export').disabled = res.columns.length === 0;
      $('btn-sql-save-table').disabled = res.columns.length === 0;
      $('sql-meta').textContent = t('sql.meta_rows', {
        rows: formatNumber(res.rowCount),
        truncated: res.truncated ? t('sql.truncated') : '',
        ms: res.elapsedMs
      });
      renderSqlResultTable(res);
    } catch (err) {
      errEl.hidden = false;
      errEl.textContent = err.message || t('sql.run_err');
      $('btn-sql-save-table').disabled = true;
      $('sql-meta').textContent = t('common.error');
    }
  }

  function renderSqlResultTable(res) {
    const thead = $('sql-result-head');
    const tbody = $('sql-result-body');
    const empty = $('sql-empty-state');
    thead.textContent = '';
    tbody.textContent = '';

    if (!res.columns.length) {
      empty.hidden = false;
      return;
    }
    empty.hidden = true;

    const hr = el('tr');
    res.columns.forEach((c) => hr.appendChild(el('th', { scope: 'col', textContent: c })));
    thead.appendChild(hr);

    const frag = document.createDocumentFragment();
    res.rows.forEach((row) => {
      const tr = el('tr');
      row.forEach((val) => {
        tr.appendChild(el('td', { textContent: val == null ? '' : String(val) }));
      });
      frag.appendChild(tr);
    });
    tbody.appendChild(frag);
  }

  async function exportSqlConsoleCsv() {
    const sql = state.lastSqlText || $('sql-editor').value;
    if (!sql.trim()) return;
    try {
      const res = await state.worker.call('exportSqlResultCsv', { sql, includeBom: true });
      triggerBlobDownload(new Blob([res.csv], { type: 'text/csv;charset=utf-8' }), 'sql-result.csv');
      showToast(t('sql.exported_toast', { rows: formatNumber(res.rowCount) }), 'ok');
    } catch (err) {
      showToast(t('sql.export_err', { msg: err.message }), 'error');
    }
  }

  async function refreshSavedQueries() {
    try {
      state.savedQueries = await state.worker.call('listQueries');
    } catch (_e) {
      state.savedQueries = [];
    }
    renderSavedQueries();
  }

  function renderSavedQueries() {
    const list = $('sql-saved-list');
    if (!list) return;
    list.textContent = '';
    if (state.savedQueries.length === 0) {
      list.appendChild(el('p', { className: 'sidebar-empty', textContent: t('sql.saved_empty') }));
      return;
    }
    for (const q of state.savedQueries) {
      list.appendChild(
        el('div', { className: 'view-item' }, [
          el('button', {
            type: 'button',
            className: 'view-apply-btn',
            textContent: q.name,
            title: q.sqlText,
            onClick: () => {
              $('sql-editor').value = q.sqlText;
              runSqlConsole();
            }
          }),
          el('button', {
            type: 'button',
            className: 'icon-btn icon-btn-sm icon-btn-close',
            textContent: '×',
            'aria-label': t('sql.delete_query_aria', { name: q.name }),
            onClick: () => deleteSavedQuery(q.queryId)
          })
        ])
      );
    }
  }

  async function saveCurrentQuery() {
    const nameInp = $('sql-save-name');
    const name = nameInp.value.trim();
    const sqlText = $('sql-editor').value.trim();
    if (!name || !sqlText) {
      showToast(t('sql.need_name_and_query'), 'error');
      return;
    }
    try {
      const res = await state.worker.call('saveQuery', { name, sqlText });
      state.savedQueries = res.queries;
      nameInp.value = '';
      renderSavedQueries();
      markDirty(true);
      showToast(t('sql.saved_toast', { name }), 'ok');
    } catch (err) {
      showToast(t('sql.save_err', { msg: err.message }), 'error');
    }
  }

  async function deleteSavedQuery(queryId) {
    try {
      const res = await state.worker.call('deleteQuery', { queryId });
      state.savedQueries = res.queries;
      renderSavedQueries();
      markDirty(true);
    } catch (err) {
      showToast(t('sql.delete_err', { msg: err.message }), 'error');
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
