(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.DatabaseEngine = factory().DatabaseEngine;
    root.LocalSqlHelpers = factory();
  }
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  const INTERNAL_PREFIX = '_lsql_';
  const SETTINGS_TABLE = '_lsql_settings';
  const TABLES_TABLE = '_lsql_tables';
  const VIEWS_TABLE = '_lsql_views';
  const ROWID_COL = '_lsql_rowid';
  const VALID_COLUMN_TYPES = new Set(['text', 'number', 'date', 'url', 'boolean']);
  const WARN_BYTES = 50 * 1024 * 1024;
  const HIGH_BYTES = 120 * 1024 * 1024;
  const DEFAULT_COL_WIDTH = 180;
  const SHRUNK_COL_WIDTH = 90;
  const REGEX_CACHE_LIMIT = 64;

  const DEFAULT_SETTINGS = {
    theme: 'system',
    github_repo: 'dipoengoro/localsql-search',
    github_branch: 'main',
    github_asset_name: 'localsql.html',
    auto_check_update: 'true',
    auto_save_sqlite: 'true',
    page_size: '100',
    highlight_matches: 'true',
    compact_mode: 'false',
    search_visible_only: 'false',
    active_table: ''
  };

  function quoteIdent(id) {
    return '"' + String(id).replace(/"/g, '""') + '"';
  }

  function stripBom(str) {
    if (typeof str === 'string' && str.charCodeAt(0) === 0xfeff) {
      return str.slice(1);
    }
    return str;
  }

  function escapeRegex(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function normalizeHeaders(rawHeaders) {
    const seen = new Map();
    const result = [];
    for (let i = 0; i < rawHeaders.length; i++) {
      let name = stripBom(rawHeaders[i] == null ? '' : String(rawHeaders[i])).trim();
      if (!name || name === ROWID_COL) {
        name = 'col_' + (i + 1);
      }
      const key = name.toLowerCase();
      if (!seen.has(key)) {
        seen.set(key, 1);
        result.push(name);
      } else {
        let count = seen.get(key) + 1;
        let candidate = name + '_' + count;
        while (seen.has(candidate.toLowerCase())) {
          count++;
          candidate = name + '_' + count;
        }
        seen.set(key, count);
        seen.set(candidate.toLowerCase(), 1);
        result.push(candidate);
      }
    }
    return result;
  }

  function resolveImportHeaders(firstRow, options) {
    const opts = options || {};
    const headerMode = opts.headerMode || 'first_row';
    const customHeaders = Array.isArray(opts.customHeaders) ? opts.customHeaders : [];
    const rowArr = Array.isArray(firstRow) ? firstRow : [];
    const colCount = Math.max(
      rowArr.length,
      headerMode === 'custom' ? customHeaders.length : 0
    );
    if (colCount === 0) return [];

    if (headerMode === 'default') {
      return Array.from({ length: colCount }, (_, i) => 'col_' + (i + 1));
    }
    if (headerMode === 'custom') {
      const raw = new Array(colCount);
      for (let i = 0; i < colCount; i++) {
        const val = customHeaders[i] == null ? '' : String(customHeaders[i]).trim();
        raw[i] = val || ('col_' + (i + 1));
      }
      return normalizeHeaders(raw);
    }
    return normalizeHeaders(rowArr);
  }

  function shouldSkipFirstRow(headerMode, skipFirstRow) {
    const mode = headerMode || 'first_row';
    if (mode === 'first_row') return true;
    if (mode === 'custom') return Boolean(skipFirstRow);
    return false;
  }

  const SEP_DIRECTIVE_RE = /^(sep=)(?:"([^"\r\n])"|([^\r\n]))\r?\n/i;

  function detectSepDirective(text) {
    if (typeof text !== 'string' || !text) return null;
    const hasBom = text.charCodeAt(0) === 0xfeff;
    const stripped = hasBom ? text.slice(1) : text;
    const m = stripped.match(SEP_DIRECTIVE_RE);
    if (!m) return null;
    const sepChar = m[2] != null ? m[2] : m[3];
    if (!sepChar || sepChar.length !== 1) return null;
    const bomBytes = hasBom ? 3 : 0;
    const encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
    const directiveBytes = encoder ? encoder.encode(m[0]).length : m[0].length;
    return {
      sepChar,
      charOffset: (hasBom ? 1 : 0) + m[0].length,
      byteOffset: bomBytes + directiveBytes
    };
  }

  async function preprocessCsvInput(fileOrText, userDelimiter) {
    const fallbackDelimiter = userDelimiter || '';
    if (typeof fileOrText === 'string') {
      const detected = detectSepDirective(fileOrText);
      if (!detected) {
        return { input: fileOrText, delimiter: fallbackDelimiter, sepDirective: null, byteOffset: 0 };
      }
      return {
        input: fileOrText.slice(detected.charOffset),
        delimiter: fallbackDelimiter || detected.sepChar,
        sepDirective: detected.sepChar,
        byteOffset: detected.byteOffset
      };
    }

    if (fileOrText && typeof fileOrText.slice === 'function') {
      const headBlob = fileOrText.slice(0, 64);
      let headBuf;
      if (typeof headBlob.arrayBuffer === 'function') {
        headBuf = await headBlob.arrayBuffer();
      } else if (typeof FileReaderSync !== 'undefined') {
        const reader = new FileReaderSync();
        headBuf = reader.readAsArrayBuffer(headBlob);
      } else {
        return { input: fileOrText, delimiter: fallbackDelimiter, sepDirective: null, byteOffset: 0 };
      }
      const decoder = new TextDecoder('utf-8');
      const headText = decoder.decode(new Uint8Array(headBuf));
      const detected = detectSepDirective(headText);
      if (!detected) {
        return { input: fileOrText, delimiter: fallbackDelimiter, sepDirective: null, byteOffset: 0 };
      }
      return {
        input: fileOrText.slice(detected.byteOffset),
        delimiter: fallbackDelimiter || detected.sepChar,
        sepDirective: detected.sepChar,
        byteOffset: detected.byteOffset
      };
    }

    return { input: fileOrText, delimiter: fallbackDelimiter, sepDirective: null, byteOffset: 0 };
  }

  function slugifyTableName(rawName, existingNames) {
    const existing = new Set(Array.from(existingNames || []).map((n) => String(n).toLowerCase()));
    let base = stripBom(String(rawName || 'dataset'))
      .replace(/\.(csv|tsv|txt|sqlite|db)$/i, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
    if (!base) base = 'dataset';
    if (/^[0-9]/.test(base) || base.startsWith('sqlite_') || base.startsWith(INTERNAL_PREFIX)) {
      base = 't_' + base;
    } else if (!base.startsWith('t_')) {
      base = 't_' + base;
    }
    if (base.length > 52) base = base.slice(0, 52).replace(/_+$/g, '');
    let candidate = base;
    let idx = 2;
    while (existing.has(candidate.toLowerCase())) {
      candidate = base + '_' + idx;
      idx++;
    }
    return candidate;
  }

  function createEngineError(code, message) {
    const err = new Error(message);
    err.errorCode = code;
    return err;
  }

  function parseDateToMs(str) {
    if (str == null) return null;
    const s = String(str).trim();
    if (!s || s.length < 8 || s.length > 40) return null;

    // YYYY-MM-DD or YYYY/MM/DD with optional time
    let m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i);
    if (m) {
      const y = Number(m[1]);
      const mo = Number(m[2]);
      const d = Number(m[3]);
      if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
      if (s.endsWith('Z') || /[+-]\d{2}:?\d{2}$/i.test(s)) {
        const ms = Date.parse(s);
        return Number.isFinite(ms) ? ms : null;
      }
      const hh = m[4] != null ? Number(m[4]) : 0;
      const mm = m[5] != null ? Number(m[5]) : 0;
      const ss = m[6] != null ? Number(m[6]) : 0;
      if (hh > 23 || mm > 59 || ss > 59) return null;
      const dt = new Date(Date.UTC(y, mo - 1, d, hh, mm, ss));
      if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
      return dt.getTime();
    }

    // DD/MM/YYYY or DD-MM-YYYY with optional time
    m = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
    if (m) {
      const d = Number(m[1]);
      const mo = Number(m[2]);
      const y = Number(m[3]);
      if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
      const hh = m[4] != null ? Number(m[4]) : 0;
      const mm = m[5] != null ? Number(m[5]) : 0;
      const ss = m[6] != null ? Number(m[6]) : 0;
      if (hh > 23 || mm > 59 || ss > 59) return null;
      const dt = new Date(Date.UTC(y, mo - 1, d, hh, mm, ss));
      if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
      return dt.getTime();
    }

    return null;
  }

  function detectColumnType(samples) {
    if (!Array.isArray(samples) || samples.length === 0) return 'text';
    const nonEmpty = [];
    for (let i = 0; i < samples.length && nonEmpty.length < 300; i++) {
      const v = samples[i] == null ? '' : String(samples[i]).trim();
      if (v) nonEmpty.push(v);
    }
    if (nonEmpty.length === 0) return 'text';

    const threshold = Math.ceil(nonEmpty.length * 0.9);
    let urlCount = 0;
    let boolCount = 0;
    let numCount = 0;
    let dateCount = 0;

    for (let i = 0; i < nonEmpty.length; i++) {
      const v = nonEmpty[i];
      if (/^https?:\/\/\S+$/i.test(v)) urlCount++;
      if (/^(true|false|yes|no|ya|tidak)$/i.test(v)) boolCount++;
      if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(v)) numCount++;
      if (parseDateToMs(v) !== null) dateCount++;
    }

    if (urlCount >= threshold) return 'url';
    if (boolCount >= threshold) return 'boolean';
    if (numCount >= threshold) return 'number';
    if (dateCount >= threshold) return 'date';
    return 'text';
  }

  function makeColumnsConfig(headers, existingConfig, detectedTypesMap) {
    const existingMap = new Map();
    if (Array.isArray(existingConfig)) {
      for (const col of existingConfig) {
        existingMap.set(col.name, col);
      }
    }
    return headers.map((name, idx) => {
      const prev = existingMap.get(name);
      const detectedType = detectedTypesMap && detectedTypesMap.get(name);
      const fallbackType = VALID_COLUMN_TYPES.has(detectedType) ? detectedType : 'text';
      if (prev) {
        return {
          name,
          label: prev.label || name,
          type: VALID_COLUMN_TYPES.has(prev.type) ? prev.type : fallbackType,
          visible: typeof prev.visible === 'boolean' ? prev.visible : true,
          width: Number.isFinite(prev.width) && prev.width >= 56 ? Math.round(prev.width) : DEFAULT_COL_WIDTH,
          order: Number.isFinite(prev.order) ? prev.order : idx
        };
      }
      return {
        name,
        label: name,
        type: fallbackType,
        visible: true,
        width: DEFAULT_COL_WIDTH,
        order: idx
      };
    });
  }

  function sortColumnsByOrder(columns) {
    return columns
      .slice()
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      .map((col, idx) => ({ ...col, order: idx }));
  }

  class DatabaseEngine {
    constructor(SQL, Papa) {
      if (!SQL || !SQL.Database) {
        throw new Error('SQL.js instance tidak valid.');
      }
      this.SQL = SQL;
      this.Papa = Papa;
      this.db = null;
      this._regexCache = new Map();
      this._wordCache = new Map();
    }

    _getCachedRegex(cache, key, factory) {
      if (cache.has(key)) {
        const compiled = cache.get(key);
        cache.delete(key);
        cache.set(key, compiled);
        return compiled;
      }
      const compiled = factory();
      if (cache.size >= REGEX_CACHE_LIMIT) {
        const oldestKey = cache.keys().next().value;
        cache.delete(oldestKey);
      }
      cache.set(key, compiled);
      return compiled;
    }

    _registerFunctions() {
      const self = this;
      this._regexCache.clear();
      this._wordCache.clear();

      this.db.create_function('lsql_regex', (pattern, value, caseSensitive) => {
        if (pattern == null || value == null) return 0;
        const p = String(pattern);
        const cs = caseSensitive ? 1 : 0;
        const key = cs + '\0' + p;
        let re;
        try {
          re = self._getCachedRegex(self._regexCache, key, () => new RegExp(p, cs ? '' : 'i'));
        } catch (_e) {
          return 0;
        }
        return re.test(String(value)) ? 1 : 0;
      });

      this.db.create_function('lsql_word', (needle, value, caseSensitive) => {
        if (needle == null || value == null) return 0;
        const n = String(needle);
        if (!n) return 1;
        const cs = caseSensitive ? 1 : 0;
        const key = cs + '\0' + n;
        const re = self._getCachedRegex(
          self._wordCache,
          key,
          () => new RegExp('\\b' + escapeRegex(n) + '\\b', cs ? '' : 'i')
        );
        return re.test(String(value)) ? 1 : 0;
      });

      this.db.create_function('lsql_date_ms', (value) => parseDateToMs(value));
    }

    _ensureInternalSchema() {
      this.db.run(
        `CREATE TABLE IF NOT EXISTS ${quoteIdent(SETTINGS_TABLE)} (` +
          `key TEXT PRIMARY KEY, ` +
          `value TEXT NOT NULL, ` +
          `updated_at TEXT NOT NULL` +
          `);`
      );
      this.db.run(
        `CREATE TABLE IF NOT EXISTS ${quoteIdent(TABLES_TABLE)} (` +
          `table_name TEXT PRIMARY KEY, ` +
          `display_name TEXT NOT NULL, ` +
          `source_files TEXT NOT NULL, ` +
          `columns_json TEXT NOT NULL, ` +
          `row_count INTEGER NOT NULL, ` +
          `approx_bytes INTEGER NOT NULL, ` +
          `created_at TEXT NOT NULL, ` +
          `updated_at TEXT NOT NULL` +
          `);`
      );
      this.db.run(
        `CREATE TABLE IF NOT EXISTS ${quoteIdent(VIEWS_TABLE)} (` +
          `view_id TEXT PRIMARY KEY, ` +
          `table_name TEXT NOT NULL, ` +
          `name TEXT NOT NULL, ` +
          `state_json TEXT NOT NULL, ` +
          `created_at TEXT NOT NULL, ` +
          `updated_at TEXT NOT NULL` +
          `);`
      );

      const now = new Date().toISOString();
      const stmt = this.db.prepare(
        `INSERT OR IGNORE INTO ${quoteIdent(SETTINGS_TABLE)} (key, value, updated_at) VALUES (?, ?, ?)`
      );
      try {
        for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
          stmt.run([k, v, now]);
        }
      } finally {
        stmt.free();
      }
    }

    _discoverExternalTables() {
      const userTables = this._queryAll(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE ? ORDER BY name`,
        [INTERNAL_PREFIX + '%']
      ).map((r) => r.name);

      const knownSet = new Set(
        this._queryAll(`SELECT table_name FROM ${quoteIdent(TABLES_TABLE)}`).map((r) => r.table_name)
      );

      const now = new Date().toISOString();
      for (const tableName of userTables) {
        const physicalCols = this._getPhysicalColumns(tableName);
        if (knownSet.has(tableName)) {
          continue;
        }
        const rowCount = this._countTableRows(tableName);
        const approxBytes = this._estimateTableBytes(tableName, physicalCols, rowCount);
        const detectedTypes = this._detectTableColumnTypes(tableName, physicalCols);
        const colsConfig = makeColumnsConfig(physicalCols, null, detectedTypes);
        const stmt = this.db.prepare(
          `INSERT INTO ${quoteIdent(TABLES_TABLE)} ` +
            `(table_name, display_name, source_files, columns_json, row_count, approx_bytes, created_at, updated_at) ` +
            `VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        );
        try {
          stmt.run([
            tableName,
            tableName,
            JSON.stringify(['imported.sqlite']),
            JSON.stringify(colsConfig),
            rowCount,
            approxBytes,
            now,
            now
          ]);
        } finally {
          stmt.free();
        }
      }

      // Clean up metadata entries pointing to dropped tables
      const existingSet = new Set(userTables);
      for (const known of knownSet) {
        if (!existingSet.has(known)) {
          const delStmt = this.db.prepare(`DELETE FROM ${quoteIdent(TABLES_TABLE)} WHERE table_name = ?`);
          try {
            delStmt.run([known]);
          } finally {
            delStmt.free();
          }
        }
      }
    }

    _getPhysicalColumns(tableName) {
      const rows = this._queryAll(`PRAGMA table_info(${quoteIdent(tableName)})`);
      return rows.map((r) => r.name).filter((name) => name !== ROWID_COL);
    }

    _hasCustomRowIdCol(tableName) {
      const rows = this._queryAll(`PRAGMA table_info(${quoteIdent(tableName)})`);
      return rows.some((r) => r.name === ROWID_COL);
    }

    _detectTableColumnTypes(tableName, cols) {
      const map = new Map();
      if (!Array.isArray(cols) || cols.length === 0) return map;
      const selectList = cols.map(quoteIdent).join(', ');
      const rows = this._queryAll(`SELECT ${selectList} FROM ${quoteIdent(tableName)} LIMIT 400`);
      for (const col of cols) {
        const samples = rows.map((r) => r[col]);
        map.set(col, detectColumnType(samples));
      }
      return map;
    }

    _countTableRows(tableName) {
      const res = this._queryOne(`SELECT COUNT(*) AS cnt FROM ${quoteIdent(tableName)}`);
      return res ? Number(res.cnt) : 0;
    }

    _estimateTableBytes(tableName, cols, rowCount) {
      if (!rowCount || !cols.length) return 0;
      const sampleLimit = Math.min(rowCount, 200);
      const sumExpr = cols.map((c) => `COALESCE(LENGTH(CAST(${quoteIdent(c)} AS TEXT)), 0)`).join(' + ');
      const res = this._queryOne(
        `SELECT AVG(len) AS avg_len FROM (SELECT (${sumExpr}) AS len FROM ${quoteIdent(tableName)} LIMIT ?)` ,
        [sampleLimit]
      );
      const avgLen = res && res.avg_len != null ? Number(res.avg_len) : 0;
      return Math.round((avgLen + cols.length * 2 + 12) * rowCount);
    }

    _queryAll(sql, params) {
      const stmt = this.db.prepare(sql);
      try {
        if (params && params.length) {
          stmt.bind(params);
        }
        const rows = [];
        while (stmt.step()) {
          rows.push(stmt.getAsObject());
        }
        return rows;
      } finally {
        stmt.free();
      }
    }

    _queryOne(sql, params) {
      const stmt = this.db.prepare(sql);
      try {
        if (params && params.length) {
          stmt.bind(params);
        }
        return stmt.step() ? stmt.getAsObject() : null;
      } finally {
        stmt.free();
      }
    }

    _requireDb() {
      if (!this.db) {
        throw createEngineError('NO_DB', 'Database belum diinisialisasi.');
      }
    }

    _getSummary() {
      return {
        tables: this.listTables(),
        settings: this.getSettings(),
        stats: this.getStats()
      };
    }

    close() {
      if (this.db) {
        this.db.close();
        this.db = null;
      }
    }

    initEmpty() {
      this.close();
      this.db = new this.SQL.Database();
      this._registerFunctions();
      this._ensureInternalSchema();
      return this._getSummary();
    }

    loadFromUint8Array(bytes) {
      this.close();
      const uint8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      this.db = new this.SQL.Database(uint8);
      this._registerFunctions();
      this._ensureInternalSchema();
      this._discoverExternalTables();
      return this._getSummary();
    }

    listTables() {
      this._requireDb();
      const rows = this._queryAll(
        `SELECT table_name, display_name, source_files, columns_json, row_count, approx_bytes, created_at, updated_at ` +
          `FROM ${quoteIdent(TABLES_TABLE)} ORDER BY updated_at DESC, display_name ASC`
      );
      return rows.map((row) => {
        let sourceFiles = [];
        let columns = [];
        try {
          sourceFiles = JSON.parse(row.source_files || '[]');
        } catch (_e) {
          sourceFiles = [];
        }
        try {
          columns = sortColumnsByOrder(JSON.parse(row.columns_json || '[]')).map((c) => ({
            ...c,
            type: VALID_COLUMN_TYPES.has(c.type) ? c.type : 'text'
          }));
        } catch (_e) {
          columns = [];
        }
        return {
          tableName: row.table_name,
          displayName: row.display_name,
          sourceFiles,
          columns,
          rowCount: Number(row.row_count) || 0,
          approxBytes: Number(row.approx_bytes) || 0,
          createdAt: row.created_at,
          updatedAt: row.updated_at
        };
      });
    }

    getTableMeta(tableName) {
      this._requireDb();
      const row = this._queryOne(
        `SELECT table_name, display_name, source_files, columns_json, row_count, approx_bytes, created_at, updated_at ` +
          `FROM ${quoteIdent(TABLES_TABLE)} WHERE table_name = ?`,
        [tableName]
      );
      if (!row) {
        throw createEngineError('TABLE_NOT_FOUND', `Tabel "${tableName}" tidak ditemukan.`);
      }
      let sourceFiles = [];
      let columns = [];
      try {
        sourceFiles = JSON.parse(row.source_files || '[]');
      } catch (_e) {
        sourceFiles = [];
      }
      try {
        columns = sortColumnsByOrder(JSON.parse(row.columns_json || '[]'));
      } catch (_e) {
        columns = [];
      }
      return {
        tableName: row.table_name,
        displayName: row.display_name,
        sourceFiles,
        columns,
        rowCount: Number(row.row_count) || 0,
        approxBytes: Number(row.approx_bytes) || 0,
        createdAt: row.created_at,
        updatedAt: row.updated_at
      };
    }

    getSettings() {
      this._requireDb();
      const rows = this._queryAll(`SELECT key, value FROM ${quoteIdent(SETTINGS_TABLE)}`);
      const settings = { ...DEFAULT_SETTINGS };
      for (const r of rows) {
        settings[r.key] = r.value;
      }
      return settings;
    }

    setSettings(patch) {
      this._requireDb();
      const now = new Date().toISOString();
      const stmt = this.db.prepare(
        `INSERT INTO ${quoteIdent(SETTINGS_TABLE)} (key, value, updated_at) VALUES (?, ?, ?) ` +
          `ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      );
      try {
        this.db.run('BEGIN TRANSACTION');
        for (const [k, v] of Object.entries(patch || {})) {
          stmt.run([String(k), String(v == null ? '' : v), now]);
        }
        this.db.run('COMMIT');
      } catch (err) {
        try {
          this.db.run('ROLLBACK');
        } catch (_e) {}
        throw err;
      } finally {
        stmt.free();
      }
      return this.getSettings();
    }

    getStats() {
      this._requireDb();
      const pc = this._queryOne('PRAGMA page_count');
      const ps = this._queryOne('PRAGMA page_size');
      const fl = this._queryOne('PRAGMA freelist_count');
      const pageCount = pc ? Number(Object.values(pc)[0]) : 0;
      const pageSize = ps ? Number(Object.values(ps)[0]) : 4096;
      const freelistCount = fl ? Number(Object.values(fl)[0]) : 0;
      const dbBytes = Math.max(0, (pageCount - freelistCount) * pageSize);
      const tables = this._queryAll(
        `SELECT COUNT(*) AS table_count, COALESCE(SUM(row_count), 0) AS total_rows FROM ${quoteIdent(TABLES_TABLE)}`
      )[0];
      let health = 'ok';
      if (dbBytes > HIGH_BYTES) {
        health = 'high';
      } else if (dbBytes >= WARN_BYTES) {
        health = 'warn';
      }
      return {
        dbBytes,
        pageSize,
        pageCount,
        freelistCount,
        tableCount: tables ? Number(tables.table_count) : 0,
        totalRows: tables ? Number(tables.total_rows) : 0,
        warnBytes: WARN_BYTES,
        highBytes: HIGH_BYTES,
        health
      };
    }

    async inspectCsvPreview(fileOrText, options) {
      this._requireDb();
      const opts = options || {};
      const delimiter = opts.delimiter || '';
      const compareTable = opts.compareTable || '';
      const headerMode = opts.headerMode || 'first_row';
      const customHeaders = Array.isArray(opts.customHeaders) ? opts.customHeaders : [];
      const skipFirst = shouldSkipFirstRow(headerMode, opts.skipFirstRow);

      const prep = await preprocessCsvInput(fileOrText, delimiter);

      return new Promise((resolve, reject) => {
        this.Papa.parse(prep.input, {
          header: false,
          skipEmptyLines: 'greedy',
          delimiter: prep.delimiter,
          preview: 6,
          complete: (results) => {
            const rawRows = Array.isArray(results.data) ? results.data : [];
            if (rawRows.length > 0 && Array.isArray(rawRows[0]) && typeof rawRows[0][0] === 'string') {
              rawRows[0] = rawRows[0].slice();
              rawRows[0][0] = stripBom(rawRows[0][0]);
            }
            const firstRowRaw = rawRows.length > 0 && Array.isArray(rawRows[0])
              ? rawRows[0].map((v) => (v == null ? '' : String(v)))
              : [];
            const headers = resolveImportHeaders(firstRowRaw, { headerMode, customHeaders });
            const start = skipFirst ? 1 : 0;
            const previewRows = rawRows.slice(start, start + 5).map((row) => {
              const padded = new Array(headers.length);
              for (let i = 0; i < headers.length; i++) {
                padded[i] = row[i] == null ? '' : String(row[i]);
              }
              return padded;
            });

            let schemaDiff = null;
            if (compareTable) {
              try {
                const existingCols = this._getPhysicalColumns(compareTable);
                const existingSet = new Set(existingCols);
                const incomingSet = new Set(headers);
                schemaDiff = {
                  tableName: compareTable,
                  matched: headers.filter((h) => existingSet.has(h)),
                  added: headers.filter((h) => !existingSet.has(h)),
                  missing: existingCols.filter((c) => !incomingSet.has(c))
                };
              } catch (_e) {
                schemaDiff = null;
              }
            }

            resolve({
              delimiter: (results.meta && results.meta.delimiter) || prep.delimiter || ',',
              sepDirective: prep.sepDirective,
              headers,
              firstRowRaw,
              columnCount: headers.length,
              skipFirst,
              previewRows,
              errors: (results.errors || []).slice(0, 5),
              schemaDiff
            });
          },
          error: (err) => {
            reject(createEngineError('CSV_PARSE_ERROR', err && err.message ? err.message : String(err)));
          }
        });
      });
    }

    async importCsv({
      fileOrText,
      fileName,
      fileSize,
      mode = 'new',
      tableName,
      displayName,
      delimiter = '',
      addMissingColumns = true,
      headerMode = 'first_row',
      customHeaders = [],
      skipFirstRow = false,
      dedupColumn = '',
      dedupStrategy = 'skip',
      onProgress
    }) {
      this._requireDb();
      const prep = await preprocessCsvInput(fileOrText, delimiter);
      const rawTotalBytes =
        Number.isFinite(fileSize) && fileSize > 0
          ? fileSize
          : typeof fileOrText === 'string'
            ? fileOrText.length
            : fileOrText && typeof fileOrText.size === 'number'
              ? fileOrText.size
              : 0;
      const totalBytes = Math.max(0, rawTotalBytes - prep.byteOffset);

      const existingTables = this.listTables().map((t) => t.tableName);
      let targetTable = tableName || '';
      let targetDisplay = (displayName || '').trim();
      let prevMeta = null;

      if (mode === 'new') {
        targetTable = slugifyTableName(targetDisplay || fileName || 'dataset', existingTables);
        if (!targetDisplay) {
          targetDisplay = stripBom(String(fileName || targetTable)).replace(/\.(csv|tsv|txt)$/i, '') || targetTable;
        }
      } else if (mode === 'append' || mode === 'replace') {
        if (!targetTable) {
          throw createEngineError('TABLE_REQUIRED', 'Pilih tabel tujuan terlebih dahulu.');
        }
        prevMeta = this.getTableMeta(targetTable);
        if (!targetDisplay) {
          targetDisplay = prevMeta.displayName;
        }
      } else {
        throw createEngineError('INVALID_MODE', `Mode import tidak dikenal: ${mode}`);
      }

      let headers = null;
      let targetCols = null;
      let insertColIndexes = null;
      let insertSql = '';
      let updateSql = '';
      let updateColIndexes = [];
      let dedupTargetIdx = -1;
      let existingKeyMap = null;
      let rowsInserted = 0;
      let rowsUpdated = 0;
      let rowsSkipped = 0;
      let bytesProcessed = 0;
      let replacedDropped = false;
      let parseError = null;
      let isPrepared = false;
      let useCustomRowId = true;
      let lastReportTime = 0;

      const prepareTargetSchema = (rawHeaderRow) => {
        headers = normalizeHeaders(rawHeaderRow);
        if (headers.length === 0) {
          throw createEngineError('EMPTY_CSV', 'File CSV tidak memiliki header kolom yang valid.');
        }

        if (mode === 'new') {
          const colDefs = [
            `${quoteIdent(ROWID_COL)} INTEGER PRIMARY KEY AUTOINCREMENT`,
            ...headers.map((h) => `${quoteIdent(h)} TEXT`)
          ].join(', ');
          this.db.run(`CREATE TABLE ${quoteIdent(targetTable)} (${colDefs})`);
          targetCols = headers.slice();
          insertColIndexes = headers.map((_, idx) => idx);
          useCustomRowId = true;
        } else if (mode === 'replace') {
          const oldSize = prevMeta.approxBytes || 0;
          this.db.run(`DROP TABLE IF EXISTS ${quoteIdent(targetTable)}`);
          replacedDropped = oldSize >= 5 * 1024 * 1024;
          const colDefs = [
            `${quoteIdent(ROWID_COL)} INTEGER PRIMARY KEY AUTOINCREMENT`,
            ...headers.map((h) => `${quoteIdent(h)} TEXT`)
          ].join(', ');
          this.db.run(`CREATE TABLE ${quoteIdent(targetTable)} (${colDefs})`);
          targetCols = headers.slice();
          insertColIndexes = headers.map((_, idx) => idx);
          useCustomRowId = true;
        } else if (mode === 'append') {
          const physicalCols = this._getPhysicalColumns(targetTable);
          useCustomRowId = this._hasCustomRowIdCol(targetTable);
          const colSet = new Set(physicalCols);
          const newCols = headers.filter((h) => !colSet.has(h));
          if (addMissingColumns && newCols.length > 0) {
            for (const nc of newCols) {
              this.db.run(`ALTER TABLE ${quoteIdent(targetTable)} ADD COLUMN ${quoteIdent(nc)} TEXT`);
              physicalCols.push(nc);
              colSet.add(nc);
            }
          }
          targetCols = physicalCols;
          const headerIdxMap = new Map();
          headers.forEach((h, i) => headerIdxMap.set(h, i));
          insertColIndexes = targetCols.map((col) => (headerIdxMap.has(col) ? headerIdxMap.get(col) : -1));
        }

        const placeholders = targetCols.map(() => '?').join(', ');
        insertSql = `INSERT INTO ${quoteIdent(targetTable)} (${targetCols.map(quoteIdent).join(', ')}) VALUES (${placeholders})`;

        if (mode === 'append' && dedupColumn && targetCols.includes(dedupColumn) && headers.includes(dedupColumn)) {
          dedupTargetIdx = targetCols.indexOf(dedupColumn);
          const rowIdColExpr = useCustomRowId ? quoteIdent(ROWID_COL) : `rowid AS ${quoteIdent(ROWID_COL)}`;
          const existingRows = this._queryAll(
            `SELECT ${rowIdColExpr}, COALESCE(${quoteIdent(dedupColumn)}, '') AS _dedup_key FROM ${quoteIdent(targetTable)}`
          );
          existingKeyMap = new Map();
          for (const er of existingRows) {
            const k = String(er._dedup_key || '');
            if (k !== '' && !existingKeyMap.has(k)) {
              existingKeyMap.set(k, Number(er[ROWID_COL]));
            }
          }
          if (dedupStrategy === 'update') {
            const updatableCols = [];
            updateColIndexes = [];
            for (let c = 0; c < targetCols.length; c++) {
              if (insertColIndexes[c] !== -1 && targetCols[c] !== dedupColumn) {
                updatableCols.push(targetCols[c]);
                updateColIndexes.push(c);
              }
            }
            if (updatableCols.length > 0) {
              const setClause = updatableCols.map((col) => `${quoteIdent(col)} = ?`).join(', ');
              const whereId = useCustomRowId ? quoteIdent(ROWID_COL) : 'rowid';
              updateSql = `UPDATE ${quoteIdent(targetTable)} SET ${setClause} WHERE ${whereId} = ?`;
            }
          }
        }

        isPrepared = true;
      };

      const insertBatchRows = (batchRows) => {
        if (!batchRows.length) return;
        const insertStmt = this.db.prepare(insertSql);
        const updateStmt = updateSql ? this.db.prepare(updateSql) : null;
        const colCount = targetCols.length;
        const rowBuf = new Array(colCount);
        const updateBuf = updateStmt ? new Array(updateColIndexes.length + 1) : null;
        try {
          this.db.run('BEGIN TRANSACTION');
          for (let r = 0; r < batchRows.length; r++) {
            const raw = batchRows[r];
            for (let c = 0; c < colCount; c++) {
              const srcIdx = insertColIndexes[c];
              if (srcIdx === -1 || srcIdx >= raw.length || raw[srcIdx] == null) {
                rowBuf[c] = '';
              } else {
                rowBuf[c] = String(raw[srcIdx]);
              }
            }

            if (existingKeyMap && dedupTargetIdx !== -1) {
              const keyVal = rowBuf[dedupTargetIdx];
              if (keyVal !== '' && existingKeyMap.has(keyVal)) {
                if (dedupStrategy === 'update') {
                  if (updateStmt) {
                    for (let u = 0; u < updateColIndexes.length; u++) {
                      updateBuf[u] = rowBuf[updateColIndexes[u]];
                    }
                    updateBuf[updateColIndexes.length] = existingKeyMap.get(keyVal);
                    updateStmt.run(updateBuf);
                  }
                  rowsUpdated++;
                } else {
                  rowsSkipped++;
                }
                continue;
              }
              insertStmt.run(rowBuf);
              rowsInserted++;
              if (keyVal !== '') {
                const ridRow = this._queryOne('SELECT last_insert_rowid() AS id');
                if (ridRow) existingKeyMap.set(keyVal, Number(ridRow.id));
              }
            } else {
              insertStmt.run(rowBuf);
              rowsInserted++;
            }
          }
          this.db.run('COMMIT');
        } catch (err) {
          try {
            this.db.run('ROLLBACK');
          } catch (_e) {}
          throw err;
        } finally {
          insertStmt.free();
          if (updateStmt) updateStmt.free();
        }
      };

      const reportProgress = (force) => {
        if (typeof onProgress !== 'function') return;
        const now = Date.now();
        if (force || now - lastReportTime >= 100) {
          lastReportTime = now;
          onProgress({
            rowsInserted,
            bytesProcessed: totalBytes ? Math.min(bytesProcessed, totalBytes) : bytesProcessed,
            totalBytes
          });
        }
      };

      return new Promise((resolve, reject) => {
        this.Papa.parse(prep.input, {
          header: false,
          skipEmptyLines: 'greedy',
          delimiter: prep.delimiter,
          chunkSize: 1024 * 1024,
          chunk: (results, parser) => {
            try {
              const data = Array.isArray(results.data) ? results.data : [];
              if (results.meta && typeof results.meta.cursor === 'number') {
                bytesProcessed = results.meta.cursor;
              }
              if (!data.length) return;

              let startIdx = 0;
              if (!isPrepared) {
                const firstRow = Array.isArray(data[0]) ? data[0].slice() : [];
                if (firstRow.length > 0 && typeof firstRow[0] === 'string') {
                  firstRow[0] = stripBom(firstRow[0]);
                }
                const resolved = resolveImportHeaders(firstRow, { headerMode, customHeaders });
                prepareTargetSchema(resolved);
                startIdx = shouldSkipFirstRow(headerMode, skipFirstRow) ? 1 : 0;
                if (startIdx === 0) {
                  data[0] = firstRow;
                }
              }
              const batch = startIdx > 0 ? data.slice(startIdx) : data;
              if (batch.length) {
                insertBatchRows(batch);
              }
              reportProgress(false);
            } catch (err) {
              parseError = err;
              parser.abort();
            }
          },
          complete: () => {
            if (parseError) {
              reject(parseError);
              return;
            }
            try {
              if (!isPrepared) {
                reject(createEngineError('EMPTY_CSV', 'File CSV kosong atau tidak memiliki header.'));
                return;
              }
              if (replacedDropped) {
                this.db.run('VACUUM');
              }

              const now = new Date().toISOString();
              const finalRowCount = this._countTableRows(targetTable);
              const finalCols = this._getPhysicalColumns(targetTable);
              const approxBytes = this._estimateTableBytes(targetTable, finalCols, finalRowCount);

              let colsConfig;
              let sourceFiles;
              let createdAt = now;
              if (mode === 'new') {
                const detectedTypes = this._detectTableColumnTypes(targetTable, finalCols);
                colsConfig = makeColumnsConfig(finalCols, null, detectedTypes);
                sourceFiles = [fileName || 'upload.csv'];
              } else if (mode === 'replace') {
                const detectedTypes = this._detectTableColumnTypes(targetTable, finalCols);
                colsConfig = makeColumnsConfig(finalCols, prevMeta.columns, detectedTypes);
                sourceFiles = [fileName || 'upload.csv'];
                createdAt = prevMeta.createdAt || now;
              } else {
                const prevColNames = new Set((prevMeta.columns || []).map((c) => c.name));
                const addedCols = finalCols.filter((c) => !prevColNames.has(c));
                const detectedTypes = addedCols.length ? this._detectTableColumnTypes(targetTable, addedCols) : null;
                colsConfig = makeColumnsConfig(finalCols, prevMeta.columns, detectedTypes);
                const prevFiles = Array.isArray(prevMeta.sourceFiles) ? prevMeta.sourceFiles.slice() : [];
                if (fileName && !prevFiles.includes(fileName)) {
                  prevFiles.push(fileName);
                }
                sourceFiles = prevFiles;
                createdAt = prevMeta.createdAt || now;
              }

              const metaStmt = this.db.prepare(
                `INSERT INTO ${quoteIdent(TABLES_TABLE)} ` +
                  `(table_name, display_name, source_files, columns_json, row_count, approx_bytes, created_at, updated_at) ` +
                  `VALUES (?, ?, ?, ?, ?, ?, ?, ?) ` +
                  `ON CONFLICT(table_name) DO UPDATE SET ` +
                  `display_name = excluded.display_name, ` +
                  `source_files = excluded.source_files, ` +
                  `columns_json = excluded.columns_json, ` +
                  `row_count = excluded.row_count, ` +
                  `approx_bytes = excluded.approx_bytes, ` +
                  `updated_at = excluded.updated_at`
              );
              try {
                metaStmt.run([
                  targetTable,
                  targetDisplay,
                  JSON.stringify(sourceFiles),
                  JSON.stringify(sortColumnsByOrder(colsConfig)),
                  finalRowCount,
                  approxBytes,
                  createdAt,
                  now
                ]);
              } finally {
                metaStmt.free();
              }

              if (totalBytes) {
                bytesProcessed = totalBytes;
              }
              reportProgress(true);

              resolve({
                table: this.getTableMeta(targetTable),
                rowsInserted,
                rowsUpdated,
                rowsSkipped,
                stats: this.getStats(),
                tables: this.listTables(),
                useCustomRowId,
                sepDirective: prep.sepDirective
              });
            } catch (err) {
              reject(err);
            }
          },
          error: (err) => {
            reject(createEngineError('CSV_PARSE_ERROR', err && err.message ? err.message : String(err)));
          }
        });
      });
    }

    _validateRegex(pattern, caseSensitive) {
      try {
        // Validate pattern syntax upfront
        new RegExp(pattern, caseSensitive ? '' : 'i');
      } catch (err) {
        throw createEngineError('INVALID_REGEX', `Regex tidak valid: ${err.message}`);
      }
    }

    _buildWhereClause(tableMeta, queryParams) {
      const allColNames = tableMeta.columns.map((c) => c.name);
      const colSet = new Set(allColNames);
      const conditions = [];
      const params = [];

      const search = queryParams.search == null ? '' : String(queryParams.search);
      const searchColumn = queryParams.searchColumn || '__all__';
      const searchOptions = queryParams.searchOptions || {};
      const visibleColumnsOnly = Boolean(queryParams.visibleColumnsOnly);

      if (search.length > 0) {
        const cs = Boolean(searchOptions.caseSensitive);
        const ww = Boolean(searchOptions.wholeWord);
        const exact = Boolean(searchOptions.exactMatch);
        const regex = Boolean(searchOptions.regex);

        let targetCols;
        if (searchColumn && searchColumn !== '__all__' && colSet.has(searchColumn)) {
          targetCols = [searchColumn];
        } else if (visibleColumnsOnly) {
          targetCols = tableMeta.columns.filter((c) => c.visible).map((c) => c.name);
          if (!targetCols.length) targetCols = allColNames;
        } else {
          targetCols = allColNames;
        }

        if (regex) {
          const finalPattern = exact ? `^(?:${search})$` : search;
          this._validateRegex(finalPattern, cs);
          const colExprs = targetCols.map((col) => {
            params.push(finalPattern, cs ? 1 : 0);
            return `lsql_regex(?, COALESCE(${quoteIdent(col)}, ''), ?) = 1`;
          });
          if (colExprs.length) {
            conditions.push(`(${colExprs.join(' OR ')})`);
          }
        } else if (exact) {
          const colExprs = targetCols.map((col) => {
            params.push(search);
            return cs
              ? `COALESCE(${quoteIdent(col)}, '') = ?`
              : `LOWER(COALESCE(${quoteIdent(col)}, '')) = LOWER(?)`;
          });
          if (colExprs.length) {
            conditions.push(`(${colExprs.join(' OR ')})`);
          }
        } else if (ww) {
          const colExprs = targetCols.map((col) => {
            params.push(search, cs ? 1 : 0);
            return `lsql_word(?, COALESCE(${quoteIdent(col)}, ''), ?) = 1`;
          });
          if (colExprs.length) {
            conditions.push(`(${colExprs.join(' OR ')})`);
          }
        } else {
          const colExprs = targetCols.map((col) => {
            params.push(search);
            return cs
              ? `INSTR(COALESCE(${quoteIdent(col)}, ''), ?) > 0`
              : `INSTR(LOWER(COALESCE(${quoteIdent(col)}, '')), LOWER(?)) > 0`;
          });
          if (colExprs.length) {
            conditions.push(`(${colExprs.join(' OR ')})`);
          }
        }
      }

      const filters = Array.isArray(queryParams.filters) ? queryParams.filters : [];
      const filterExprs = [];
      for (const f of filters) {
        if (!f || !colSet.has(f.column)) continue;
        const op = f.operator || 'contains';
        const val = f.value == null ? '' : String(f.value);
        const cs = Boolean(f.caseSensitive);
        const qCol = quoteIdent(f.column);
        const textCol = `COALESCE(${qCol}, '')`;

        if (op === 'is_empty') {
          filterExprs.push(`TRIM(${textCol}) = ''`);
          continue;
        }
        if (op === 'not_empty') {
          filterExprs.push(`TRIM(${textCol}) <> ''`);
          continue;
        }
        if (val === '') continue;

        switch (op) {
          case 'contains':
            filterExprs.push(cs ? `INSTR(${textCol}, ?) > 0` : `INSTR(LOWER(${textCol}), LOWER(?)) > 0`);
            params.push(val);
            break;
          case 'not_contains':
            filterExprs.push(cs ? `INSTR(${textCol}, ?) = 0` : `INSTR(LOWER(${textCol}), LOWER(?)) = 0`);
            params.push(val);
            break;
          case 'exact':
            filterExprs.push(cs ? `${textCol} = ?` : `LOWER(${textCol}) = LOWER(?)`);
            params.push(val);
            break;
          case 'not_exact':
            filterExprs.push(cs ? `${textCol} <> ?` : `LOWER(${textCol}) <> LOWER(?)`);
            params.push(val);
            break;
          case 'starts_with':
            filterExprs.push(
              cs
                ? `SUBSTR(${textCol}, 1, LENGTH(?)) = ?`
                : `LOWER(SUBSTR(${textCol}, 1, LENGTH(?))) = LOWER(?)`
            );
            params.push(val, val);
            break;
          case 'ends_with':
            filterExprs.push(
              cs
                ? `(LENGTH(${textCol}) >= LENGTH(?) AND SUBSTR(${textCol}, -LENGTH(?)) = ?)`
                : `(LENGTH(${textCol}) >= LENGTH(?) AND LOWER(SUBSTR(${textCol}, -LENGTH(?))) = LOWER(?))`
            );
            params.push(val, val, val);
            break;
          case 'regex':
            this._validateRegex(val, cs);
            filterExprs.push(`lsql_regex(?, ${textCol}, ?) = 1`);
            params.push(val, cs ? 1 : 0);
            break;
          case 'gt':
          case 'gte':
          case 'lt':
          case 'lte': {
            const num = Number(val);
            if (!Number.isFinite(num)) break;
            const sqlOp = op === 'gt' ? '>' : op === 'gte' ? '>=' : op === 'lt' ? '<' : '<=';
            filterExprs.push(
              `(TRIM(${textCol}) <> '' AND (CAST(${textCol} AS REAL) <> 0 OR TRIM(${textCol}) IN ('0', '0.0', '-0')) AND CAST(${textCol} AS REAL) ${sqlOp} ?)`
            );
            params.push(num);
            break;
          }
          default:
            break;
        }
      }

      if (filterExprs.length > 0) {
        const logic = queryParams.filterLogic === 'OR' ? ' OR ' : ' AND ';
        conditions.push(`(${filterExprs.join(logic)})`);
      }

      const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      return { whereSql, params };
    }

    _buildOrderClause(meta, sortColumn, sortDir, hasCustomRowId) {
      const defaultOrder = hasCustomRowId ? `ORDER BY ${quoteIdent(ROWID_COL)} ASC` : 'ORDER BY rowid ASC';
      if (!sortColumn) return defaultOrder;
      const colMeta = meta.columns.find((c) => c.name === sortColumn);
      if (!colMeta) return defaultOrder;

      const dir = String(sortDir || 'asc').toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
      const qCol = quoteIdent(sortColumn);
      const colType = VALID_COLUMN_TYPES.has(colMeta.type) ? colMeta.type : 'text';

      if (colType === 'number') {
        const trimmed = `TRIM(COALESCE(${qCol}, ''))`;
        const isInvalidNum = `(${trimmed} = '' OR (CAST(${trimmed} AS REAL) = 0 AND ${trimmed} NOT IN ('0', '0.0', '-0', '0.00')))`;
        return `ORDER BY CASE WHEN ${isInvalidNum} THEN 1 ELSE 0 END ASC, CAST(${trimmed} AS REAL) ${dir}, COALESCE(${qCol}, '') COLLATE NOCASE ${dir}`;
      }
      if (colType === 'date') {
        return `ORDER BY CASE WHEN lsql_date_ms(${qCol}) IS NULL THEN 1 ELSE 0 END ASC, lsql_date_ms(${qCol}) ${dir}, COALESCE(${qCol}, '') COLLATE NOCASE ${dir}`;
      }
      return `ORDER BY ${qCol} COLLATE NOCASE ${dir}`;
    }

    queryTable(queryParams) {
      this._requireDb();
      const startTime = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
      const tableName = queryParams.tableName;
      const meta = this.getTableMeta(tableName);
      const qTable = quoteIdent(tableName);
      const hasCustomRowId = this._hasCustomRowIdCol(tableName);
      const rowIdExpr = hasCustomRowId ? quoteIdent(ROWID_COL) : `rowid AS ${quoteIdent(ROWID_COL)}`;

      const { whereSql, params } = this._buildWhereClause(meta, queryParams);

      const countRow = this._queryOne(`SELECT COUNT(*) AS total FROM ${qTable} ${whereSql}`, params);
      const totalMatches = countRow ? Number(countRow.total) : 0;

      const pageSize = Math.max(1, Math.min(2000, Number(queryParams.pageSize) || 100));
      const totalPages = Math.max(1, Math.ceil(totalMatches / pageSize));
      const page = Math.max(1, Math.min(totalPages, Number(queryParams.page) || 1));
      const offset = (page - 1) * pageSize;

      const orderSql = this._buildOrderClause(meta, queryParams.sortColumn, queryParams.sortDir, hasCustomRowId);

      const colList = meta.columns.map((c) => quoteIdent(c.name)).join(', ');
      const selectCols = colList ? `${rowIdExpr}, ${colList}` : rowIdExpr;
      const rows = this._queryAll(
        `SELECT ${selectCols} FROM ${qTable} ${whereSql} ${orderSql} LIMIT ? OFFSET ?`,
        [...params, pageSize, offset]
      );

      const endTime = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
      return {
        tableName,
        rows,
        totalMatches,
        totalTableRows: meta.rowCount,
        columns: meta.columns,
        elapsedMs: Math.max(0, Math.round((endTime - startTime) * 10) / 10),
        page,
        pageSize,
        totalPages
      };
    }

    updateTableColumns(tableName, columnsConfig) {
      this._requireDb();
      const meta = this.getTableMeta(tableName);
      const physicalCols = new Set(this._getPhysicalColumns(tableName));
      const incomingMap = new Map();
      if (Array.isArray(columnsConfig)) {
        columnsConfig.forEach((c, idx) => {
          if (c && physicalCols.has(c.name)) {
            incomingMap.set(c.name, {
              name: c.name,
              label: c.label || c.name,
              type: VALID_COLUMN_TYPES.has(c.type) ? c.type : 'text',
              visible: typeof c.visible === 'boolean' ? c.visible : true,
              width: Number.isFinite(c.width) ? Math.max(56, Math.min(1200, Math.round(c.width))) : DEFAULT_COL_WIDTH,
              order: Number.isFinite(c.order) ? c.order : idx
            });
          }
        });
      }
      const nextCols = [];
      let fallbackOrder = incomingMap.size;
      for (const col of meta.columns) {
        if (incomingMap.has(col.name)) {
          nextCols.push(incomingMap.get(col.name));
        } else if (physicalCols.has(col.name)) {
          nextCols.push({ ...col, order: fallbackOrder++ });
        }
      }
      const normalized = sortColumnsByOrder(nextCols);
      const now = new Date().toISOString();
      const stmt = this.db.prepare(
        `UPDATE ${quoteIdent(TABLES_TABLE)} SET columns_json = ?, updated_at = ? WHERE table_name = ?`
      );
      try {
        stmt.run([JSON.stringify(normalized), now, tableName]);
      } finally {
        stmt.free();
      }
      return this.getTableMeta(tableName);
    }

    renameTable(tableName, newDisplayName) {
      this._requireDb();
      this.getTableMeta(tableName);
      const trimmed = String(newDisplayName || '').trim();
      if (!trimmed) {
        throw createEngineError('INVALID_NAME', 'Nama tabel tidak boleh kosong.');
      }
      const now = new Date().toISOString();
      const stmt = this.db.prepare(
        `UPDATE ${quoteIdent(TABLES_TABLE)} SET display_name = ?, updated_at = ? WHERE table_name = ?`
      );
      try {
        stmt.run([trimmed, now, tableName]);
      } finally {
        stmt.free();
      }
      return this.getTableMeta(tableName);
    }

    listViews(tableName) {
      this._requireDb();
      const rows = this._queryAll(
        `SELECT view_id, table_name, name, state_json, created_at, updated_at ` +
          `FROM ${quoteIdent(VIEWS_TABLE)} WHERE table_name = ? ORDER BY updated_at DESC, name ASC`,
        [tableName]
      );
      return rows.map((r) => {
        let stateObj = {};
        try {
          stateObj = JSON.parse(r.state_json || '{}');
        } catch (_e) {
          stateObj = {};
        }
        return {
          viewId: r.view_id,
          tableName: r.table_name,
          name: r.name,
          state: stateObj,
          createdAt: r.created_at,
          updatedAt: r.updated_at
        };
      });
    }

    saveView({ tableName, viewId, name, state }) {
      this._requireDb();
      this.getTableMeta(tableName);
      const trimmed = String(name || '').trim();
      if (!trimmed) {
        throw createEngineError('INVALID_NAME', 'Nama view tidak boleh kosong.');
      }
      const id = viewId || ('v_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7));
      const now = new Date().toISOString();
      const stateJson = JSON.stringify(state || {});
      const stmt = this.db.prepare(
        `INSERT INTO ${quoteIdent(VIEWS_TABLE)} (view_id, table_name, name, state_json, created_at, updated_at) ` +
          `VALUES (?, ?, ?, ?, ?, ?) ` +
          `ON CONFLICT(view_id) DO UPDATE SET ` +
          `name = excluded.name, state_json = excluded.state_json, updated_at = excluded.updated_at`
      );
      try {
        stmt.run([id, tableName, trimmed, stateJson, now, now]);
      } finally {
        stmt.free();
      }
      const views = this.listViews(tableName);
      return {
        view: views.find((v) => v.viewId === id) || null,
        views
      };
    }

    deleteView(viewId) {
      this._requireDb();
      const row = this._queryOne(
        `SELECT table_name FROM ${quoteIdent(VIEWS_TABLE)} WHERE view_id = ?`,
        [viewId]
      );
      const tableName = row ? row.table_name : '';
      const stmt = this.db.prepare(`DELETE FROM ${quoteIdent(VIEWS_TABLE)} WHERE view_id = ?`);
      try {
        stmt.run([viewId]);
      } finally {
        stmt.free();
      }
      return {
        views: tableName ? this.listViews(tableName) : []
      };
    }

    deleteTable(tableName) {
      this._requireDb();
      this.getTableMeta(tableName);
      this.db.run(`DROP TABLE IF EXISTS ${quoteIdent(tableName)}`);
      const stmt = this.db.prepare(`DELETE FROM ${quoteIdent(TABLES_TABLE)} WHERE table_name = ?`);
      try {
        stmt.run([tableName]);
      } finally {
        stmt.free();
      }
      const vStmt = this.db.prepare(`DELETE FROM ${quoteIdent(VIEWS_TABLE)} WHERE table_name = ?`);
      try {
        vStmt.run([tableName]);
      } finally {
        vStmt.free();
      }
      this.db.run('VACUUM');
      return this._getSummary();
    }

    exportSqliteBytes() {
      this._requireDb();
      return this.db.export();
    }

    exportQueryCsv(queryParams) {
      this._requireDb();
      const tableName = queryParams.tableName;
      const meta = this.getTableMeta(tableName);
      const qTable = quoteIdent(tableName);
      const exportAllRows = Boolean(queryParams.exportAllRows);
      const visibleColumnsOnly = Boolean(queryParams.visibleColumnsOnly);
      const includeBom = Boolean(queryParams.includeBom);

      const selectedCols = visibleColumnsOnly
        ? meta.columns.filter((c) => c.visible)
        : meta.columns.slice();
      const colNames = (selectedCols.length ? selectedCols : meta.columns).map((c) => c.name);
      const headers = (selectedCols.length ? selectedCols : meta.columns).map((c) => c.label || c.name);

      let whereSql = '';
      let params = [];
      if (!exportAllRows) {
        const built = this._buildWhereClause(meta, queryParams);
        whereSql = built.whereSql;
        params = built.params;
      }

      const hasCustomRowId = this._hasCustomRowIdCol(tableName);
      const orderSql = this._buildOrderClause(meta, queryParams.sortColumn, queryParams.sortDir, hasCustomRowId);

      const sql = `SELECT ${colNames.map(quoteIdent).join(', ')} FROM ${qTable} ${whereSql} ${orderSql}`;
      const stmt = this.db.prepare(sql);
      const dataRows = [];
      try {
        if (params.length) stmt.bind(params);
        while (stmt.step()) {
          dataRows.push(stmt.get());
        }
      } finally {
        stmt.free();
      }

      let csv = this.Papa.unparse({ fields: headers, data: dataRows });
      if (includeBom) {
        csv = '\uFEFF' + csv;
      }
      return {
        csv,
        rowCount: dataRows.length,
        columnCount: colNames.length
      };
    }
  }

  return {
    DatabaseEngine,
    DEFAULT_SETTINGS,
    DEFAULT_COL_WIDTH,
    SHRUNK_COL_WIDTH,
    WARN_BYTES,
    HIGH_BYTES,
    INTERNAL_PREFIX,
    SETTINGS_TABLE,
    TABLES_TABLE,
    VIEWS_TABLE,
    ROWID_COL,
    VALID_COLUMN_TYPES,
    quoteIdent,
    stripBom,
    normalizeHeaders,
    resolveImportHeaders,
    shouldSkipFirstRow,
    preprocessCsvInput,
    parseDateToMs,
    detectColumnType,
    slugifyTableName,
    escapeRegex
  };
});
