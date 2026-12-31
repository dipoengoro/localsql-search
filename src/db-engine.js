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
  const PIVOTS_TABLE = '_lsql_pivots';
  const QUERIES_TABLE = '_lsql_queries';
  const RECIPES_TABLE = '_lsql_recipes';
  const ROWID_COL = '_lsql_rowid';
  const VALID_COLUMN_TYPES = new Set(['text', 'number', 'date', 'url', 'boolean']);
  const VALID_JOIN_TYPES = new Set(['LEFT', 'INNER', 'RIGHT', 'FULL']);
  const JOIN_SQL_KEYWORDS = {
    LEFT: 'LEFT JOIN',
    INNER: 'INNER JOIN',
    RIGHT: 'RIGHT JOIN',
    FULL: 'FULL OUTER JOIN'
  };
  const JOIN_PREVIEW_COUNT_CAP = 500000;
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

  function formatDateBucket(val, grain) {
    const ms = parseDateToMs(val);
    if (ms === null) return null;
    const dt = new Date(ms);
    const y = dt.getUTCFullYear();
    const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const d = String(dt.getUTCDate()).padStart(2, '0');

    switch (grain) {
      case 'year':
        return String(y);
      case 'month':
        return `${y}-${m}`;
      case 'day':
        return `${y}-${m}-${d}`;
      case 'week': {
        // ISO week date: Thursday of current week determines the ISO year
        const tmp = new Date(Date.UTC(y, dt.getUTCMonth(), dt.getUTCDate()));
        const dayNum = tmp.getUTCDay() || 7;
        tmp.setUTCDate(tmp.getUTCDate() + 4 - dayNum);
        const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1));
        const weekNo = Math.ceil(((tmp - yearStart) / 86400000 + 1) / 7);
        return `${tmp.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
      }
      default:
        return `${y}-${m}-${d}`;
    }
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
      this._lastTimestampMs = 0;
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
      this.db.create_function('lsql_date_bucket', (value, grain) => formatDateBucket(value, grain));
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
      this.db.run(
        `CREATE TABLE IF NOT EXISTS ${quoteIdent(PIVOTS_TABLE)} (` +
          `pivot_id TEXT PRIMARY KEY, ` +
          `table_name TEXT NOT NULL, ` +
          `name TEXT NOT NULL, ` +
          `config_json TEXT NOT NULL, ` +
          `created_at TEXT NOT NULL, ` +
          `updated_at TEXT NOT NULL` +
          `);`
      );
      this.db.run(
        `CREATE TABLE IF NOT EXISTS ${quoteIdent(QUERIES_TABLE)} (` +
          `query_id TEXT PRIMARY KEY, ` +
          `name TEXT NOT NULL, ` +
          `sql_text TEXT NOT NULL, ` +
          `created_at TEXT NOT NULL, ` +
          `updated_at TEXT NOT NULL` +
          `);`
      );
      this.db.run(
        `CREATE TABLE IF NOT EXISTS ${quoteIdent(RECIPES_TABLE)} (` +
          `table_name TEXT PRIMARY KEY, ` +
          `recipe_type TEXT NOT NULL, ` +
          `config_json TEXT NOT NULL, ` +
          `source_tables_json TEXT NOT NULL, ` +
          `last_refreshed_at TEXT NOT NULL, ` +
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
      const recipeTableRows = this._queryAll(`SELECT table_name FROM ${quoteIdent(RECIPES_TABLE)}`);
      for (const r of recipeTableRows) {
        if (!existingSet.has(r.table_name)) {
          const delRStmt = this.db.prepare(`DELETE FROM ${quoteIdent(RECIPES_TABLE)} WHERE table_name = ?`);
          try {
            delRStmt.run([r.table_name]);
          } finally {
            delRStmt.free();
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
      this._lastTimestampMs = 0;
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

    _nextIsoTimestamp(minIso) {
      let maxMs = this._lastTimestampMs || 0;
      if (minIso) {
        const minMs = Date.parse(minIso);
        if (Number.isFinite(minMs) && minMs > maxMs) {
          maxMs = minMs;
        }
      }
      if (this.db) {
        const tblMax = this._queryOne(`SELECT MAX(updated_at) AS m FROM ${quoteIdent(TABLES_TABLE)}`);
        if (tblMax && tblMax.m) {
          const tMs = Date.parse(tblMax.m);
          if (Number.isFinite(tMs) && tMs > maxMs) maxMs = tMs;
        }
        const recMax = this._queryOne(`SELECT MAX(last_refreshed_at) AS m FROM ${quoteIdent(RECIPES_TABLE)}`);
        if (recMax && recMax.m) {
          const rMs = Date.parse(recMax.m);
          if (Number.isFinite(rMs) && rMs > maxMs) maxMs = rMs;
        }
      }
      let ms = Date.now();
      if (ms <= maxMs) {
        ms = maxMs + 1;
      }
      this._lastTimestampMs = ms;
      return new Date(ms).toISOString();
    }

    _getRecipesMap() {
      const rows = this._queryAll(
        `SELECT table_name, recipe_type, config_json, source_tables_json, last_refreshed_at, created_at, updated_at ` +
          `FROM ${quoteIdent(RECIPES_TABLE)}`
      );
      const map = new Map();
      for (const r of rows) {
        map.set(r.table_name, r);
      }
      return map;
    }

    _getTableUpdatedAtMap() {
      const rows = this._queryAll(`SELECT table_name, updated_at FROM ${quoteIdent(TABLES_TABLE)}`);
      const map = new Map();
      for (const r of rows) {
        map.set(r.table_name, r.updated_at);
      }
      return map;
    }

    _formatRecipeMeta(recipeRow, updatedAtMap) {
      if (!recipeRow) return null;
      let config = {};
      let sourceTables = [];
      try {
        config = JSON.parse(recipeRow.config_json || '{}');
      } catch (_e) {
        config = {};
      }
      try {
        const parsed = JSON.parse(recipeRow.source_tables_json || '[]');
        sourceTables = Array.isArray(parsed) ? parsed : [];
      } catch (_e) {
        sourceTables = [];
      }
      const lastRefreshedAt = recipeRow.last_refreshed_at || '';
      const isStale = sourceTables.some((src) => {
        const u = updatedAtMap.get(src);
        return Boolean(u && lastRefreshedAt && u > lastRefreshedAt);
      });
      const missingSources = sourceTables.filter((src) => !updatedAtMap.has(src));
      return {
        recipeType: recipeRow.recipe_type,
        config,
        sourceTables,
        lastRefreshedAt,
        isStale,
        missingSources
      };
    }

    listTables() {
      this._requireDb();
      const rows = this._queryAll(
        `SELECT table_name, display_name, source_files, columns_json, row_count, approx_bytes, created_at, updated_at ` +
          `FROM ${quoteIdent(TABLES_TABLE)} ORDER BY updated_at DESC, display_name ASC`
      );
      const recipesMap = this._getRecipesMap();
      const updatedAtMap = new Map();
      for (const row of rows) {
        updatedAtMap.set(row.table_name, row.updated_at);
      }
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
        const recipeRow = recipesMap.get(row.table_name);
        return {
          tableName: row.table_name,
          displayName: row.display_name,
          sourceFiles,
          columns,
          rowCount: Number(row.row_count) || 0,
          approxBytes: Number(row.approx_bytes) || 0,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          recipe: recipeRow ? this._formatRecipeMeta(recipeRow, updatedAtMap) : null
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
      const recipeRow = this._queryOne(
        `SELECT table_name, recipe_type, config_json, source_tables_json, last_refreshed_at, created_at, updated_at ` +
          `FROM ${quoteIdent(RECIPES_TABLE)} WHERE table_name = ?`,
        [tableName]
      );
      const recipe = recipeRow ? this._formatRecipeMeta(recipeRow, this._getTableUpdatedAtMap()) : null;
      return {
        tableName: row.table_name,
        displayName: row.display_name,
        sourceFiles,
        columns,
        rowCount: Number(row.row_count) || 0,
        approxBytes: Number(row.approx_bytes) || 0,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        recipe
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

              const now = this._nextIsoTimestamp(prevMeta ? prevMeta.updatedAt : null);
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
      const pStmt = this.db.prepare(`DELETE FROM ${quoteIdent(PIVOTS_TABLE)} WHERE table_name = ?`);
      try {
        pStmt.run([tableName]);
      } finally {
        pStmt.free();
      }
      const rStmt = this.db.prepare(`DELETE FROM ${quoteIdent(RECIPES_TABLE)} WHERE table_name = ?`);
      try {
        rStmt.run([tableName]);
      } finally {
        rStmt.free();
      }
      this.db.run('VACUUM');
      return this._getSummary();
    }

    // --- Phase 2: Data Profiling ---
    profileTable(params) {
      this._requireDb();
      const startTime = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
      const tableName = params.tableName;
      const meta = this.getTableMeta(tableName);
      const qTable = quoteIdent(tableName);
      const scope = params.scope === 'all' ? 'all' : 'filtered';

      let whereSql = '';
      let sqlParams = [];
      if (scope === 'filtered') {
        const built = this._buildWhereClause(meta, params);
        whereSql = built.whereSql;
        sqlParams = built.params;
      }

      const countRow = this._queryOne(`SELECT COUNT(*) AS total FROM ${qTable} ${whereSql}`, sqlParams);
      const rowCount = countRow ? Number(countRow.total) : 0;
      const columnCount = meta.columns.length;
      const totalCells = rowCount * columnCount;
      let totalEmptyCells = 0;

      const columns = meta.columns.map((col) => {
        const qCol = quoteIdent(col.name);
        const trimmed = `TRIM(COALESCE(${qCol}, ''))`;
        const statsRow = this._queryOne(
          `SELECT COUNT(CASE WHEN ${trimmed} <> '' THEN 1 END) AS non_empty, ` +
            `COUNT(DISTINCT CASE WHEN ${trimmed} <> '' THEN ${trimmed} END) AS distinct_cnt ` +
            `FROM ${qTable} ${whereSql}`,
          sqlParams
        );
        const nonEmptyCount = statsRow ? Number(statsRow.non_empty) : 0;
        const emptyCount = Math.max(0, rowCount - nonEmptyCount);
        const distinctCount = statsRow ? Number(statsRow.distinct_cnt) : 0;
        totalEmptyCells += emptyCount;

        const profile = {
          name: col.name,
          label: col.label || col.name,
          type: VALID_COLUMN_TYPES.has(col.type) ? col.type : 'text',
          nonEmptyCount,
          emptyCount,
          distinctCount,
          topValues: [],
          numericStats: null,
          histogram: null,
          dateRange: null,
          trend: null
        };

        if (profile.type === 'number' && nonEmptyCount > 0) {
          const isNumExpr = `(${trimmed} <> '' AND (CAST(${trimmed} AS REAL) <> 0 OR ${trimmed} IN ('0', '0.0', '-0', '0.00')))`;
          const numWhere = whereSql ? `${whereSql} AND ${isNumExpr}` : `WHERE ${isNumExpr}`;
          const numRows = this._queryAll(
            `SELECT CAST(${trimmed} AS REAL) AS v FROM ${qTable} ${numWhere} ORDER BY v ASC`,
            sqlParams
          );
          if (numRows.length > 0) {
            const vals = numRows.map((r) => Number(r.v)).filter((n) => Number.isFinite(n));
            if (vals.length > 0) {
              const n = vals.length;
              const min = vals[0];
              const max = vals[n - 1];
              let sum = 0;
              for (let i = 0; i < n; i++) sum += vals[i];
              const avg = sum / n;
              const median = n % 2 === 1 ? vals[(n - 1) >> 1] : (vals[(n >> 1) - 1] + vals[n >> 1]) / 2;
              const p95Idx = Math.min(n - 1, Math.floor(0.95 * (n - 1)));
              const p95 = vals[p95Idx];
              profile.numericStats = { count: n, min, max, sum, avg, median, p95 };

              const binCount = min === max ? 1 : 10;
              const span = max - min;
              const step = span / binCount;
              const bins = Array.from({ length: binCount }, (_, idx) => {
                const bMin = min + idx * step;
                const bMax = idx === binCount - 1 ? max : min + (idx + 1) * step;
                return {
                  label: min === max ? String(min) : `${Math.round(bMin * 100) / 100}–${Math.round(bMax * 100) / 100}`,
                  min: bMin,
                  max: bMax,
                  count: 0
                };
              });
              for (let i = 0; i < n; i++) {
                if (binCount === 1) {
                  bins[0].count++;
                } else {
                  let bIdx = Math.floor((vals[i] - min) / step);
                  if (bIdx >= binCount) bIdx = binCount - 1;
                  if (bIdx < 0) bIdx = 0;
                  bins[bIdx].count++;
                }
              }
              profile.histogram = bins;
            }
          }
        } else if (profile.type === 'date' && nonEmptyCount > 0) {
          const dateExpr = `lsql_date_ms(${qCol})`;
          const dateWhere = whereSql ? `${whereSql} AND ${dateExpr} IS NOT NULL` : `WHERE ${dateExpr} IS NOT NULL`;
          const rangeRow = this._queryOne(
            `SELECT MIN(${dateExpr}) AS min_ms, MAX(${dateExpr}) AS max_ms FROM ${qTable} ${dateWhere}`,
            sqlParams
          );
          if (rangeRow && rangeRow.min_ms != null && rangeRow.max_ms != null) {
            const minMs = Number(rangeRow.min_ms);
            const maxMs = Number(rangeRow.max_ms);
            const spanDays = (maxMs - minMs) / 86400000;
            const grain = spanDays <= 90 ? 'day' : spanDays <= 1825 ? 'month' : 'year';
            profile.dateRange = {
              minDate: formatDateBucket(new Date(minMs).toISOString(), 'day'),
              maxDate: formatDateBucket(new Date(maxMs).toISOString(), 'day'),
              grain
            };
            const trendRows = this._queryAll(
              `SELECT lsql_date_bucket(${qCol}, ?) AS bucket, COUNT(*) AS cnt ` +
                `FROM ${qTable} ${dateWhere} GROUP BY bucket ORDER BY bucket ASC LIMIT 60`,
              [grain, ...sqlParams]
            );
            profile.trend = trendRows.map((r) => ({ bucket: r.bucket, count: Number(r.cnt) }));
          }
        }

        if (nonEmptyCount > 0 && profile.type !== 'number' && profile.type !== 'date') {
          const topRows = this._queryAll(
            `SELECT ${trimmed} AS val, COUNT(*) AS cnt FROM ${qTable} ${whereSql} ` +
              (whereSql ? `AND ${trimmed} <> '' ` : `WHERE ${trimmed} <> '' `) +
              `GROUP BY val ORDER BY cnt DESC, val COLLATE NOCASE ASC LIMIT 10`,
            sqlParams
          );
          profile.topValues = topRows.map((r) => ({
            value: String(r.val),
            count: Number(r.cnt),
            pct: rowCount > 0 ? Math.round((Number(r.cnt) / rowCount) * 1000) / 10 : 0
          }));
        }

        return profile;
      });

      const endTime = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
      return {
        tableName,
        scope,
        rowCount,
        columnCount,
        totalCells,
        emptyCells: totalEmptyCells,
        completenessPct: totalCells > 0 ? Math.round(((totalCells - totalEmptyCells) / totalCells) * 1000) / 10 : 100,
        columns,
        elapsedMs: Math.max(0, Math.round((endTime - startTime) * 10) / 10)
      };
    }

    // --- Phase 2: Pivot Table (1D & 2D Cross-Tab) ---
    _buildPivotKeyExpr(colName, grain, paramsOut) {
      const qCol = quoteIdent(colName);
      if (grain && grain !== 'none') {
        paramsOut.push(grain);
        return `COALESCE(lsql_date_bucket(${qCol}, ?), '(Kosong)')`;
      }
      return `CASE WHEN TRIM(COALESCE(${qCol}, '')) = '' THEN '(Kosong)' ELSE TRIM(${qCol}) END`;
    }

    _buildPivotAggExpr(agg, valueColumn) {
      if (agg === 'count') return 'COUNT(*)';
      const qVal = quoteIdent(valueColumn);
      const trimmed = `TRIM(COALESCE(${qVal}, ''))`;
      if (agg === 'count_distinct') {
        return `COUNT(DISTINCT NULLIF(${trimmed}, ''))`;
      }
      const numExpr = `CASE WHEN ${trimmed} <> '' AND (CAST(${trimmed} AS REAL) <> 0 OR ${trimmed} IN ('0', '0.0', '-0', '0.00')) THEN CAST(${trimmed} AS REAL) END`;
      const fn = agg === 'sum' ? 'SUM' : agg === 'avg' ? 'AVG' : agg === 'min' ? 'MIN' : 'MAX';
      return `${fn}(${numExpr})`;
    }

    runPivot(params) {
      this._requireDb();
      const startTime = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
      const tableName = params.tableName;
      const meta = this.getTableMeta(tableName);
      const qTable = quoteIdent(tableName);
      const colSet = new Set(meta.columns.map((c) => c.name));

      const rowColumn = params.rowColumn;
      if (!rowColumn || !colSet.has(rowColumn)) {
        throw createEngineError('INVALID_PIVOT', 'Pilih kolom Rows yang valid.');
      }
      const colColumn = params.colColumn && colSet.has(params.colColumn) && params.colColumn !== rowColumn
        ? params.colColumn
        : '';
      const rowDateGrain = params.rowDateGrain || 'none';
      const colDateGrain = params.colDateGrain || 'none';
      const agg = ['count', 'count_distinct', 'sum', 'avg', 'min', 'max'].includes(params.agg)
        ? params.agg
        : 'count';
      let valueColumn = params.valueColumn && colSet.has(params.valueColumn) ? params.valueColumn : '';
      if (agg !== 'count' && !valueColumn) {
        const numCol = meta.columns.find((c) => c.type === 'number');
        valueColumn = numCol ? numCol.name : rowColumn;
      }

      const scope = params.scope === 'all' ? 'all' : 'filtered';
      let whereSql = '';
      let whereParams = [];
      if (scope === 'filtered') {
        const built = this._buildWhereClause(meta, params);
        whereSql = built.whereSql;
        whereParams = built.params;
      }

      const topRows = Math.max(5, Math.min(200, Number(params.topRows) || 50));
      const topCols = Math.max(2, Math.min(30, Number(params.topCols) || 12));
      const sortBy = params.sortBy || (rowDateGrain !== 'none' ? 'label_asc' : 'total_desc');
      const isAdditive = agg === 'count' || agg === 'sum';

      const exprParams = [];
      const rowExpr = this._buildPivotKeyExpr(rowColumn, rowDateGrain, exprParams);
      const valExpr = this._buildPivotAggExpr(agg, valueColumn);

      let grandTotal = 0;
      const grandRow = this._queryOne(`SELECT ${valExpr} AS gt FROM ${qTable} ${whereSql}`, whereParams);
      if (grandRow && grandRow.gt != null) {
        grandTotal = Number(grandRow.gt) || 0;
      }

      let colKeys = [];
      let rows = [];
      const colTotals = {};

      if (!colColumn) {
        const sql =
          `SELECT ${rowExpr} AS rk, ${valExpr} AS val ` +
          `FROM ${qTable} ${whereSql} GROUP BY rk`;
        const raw = this._queryAll(sql, [...exprParams, ...whereParams]);

        const entries = raw.map((r) => ({
          rowKey: String(r.rk),
          val: r.val == null ? 0 : Number(r.val)
        }));

        this._sortPivotEntries(entries, sortBy);
        const sliced = entries.slice(0, topRows);
        if (entries.length > topRows && isAdditive) {
          let otherSum = 0;
          for (let i = topRows; i < entries.length; i++) otherSum += entries[i].val;
          sliced.push({ rowKey: '(Lainnya)', val: otherSum, isOther: true });
        }

        const pctDenom = isAdditive && grandTotal > 0 ? grandTotal : sliced.reduce((a, b) => a + Math.max(0, b.val), 0);
        rows = sliced.map((e) => ({
          rowKey: e.rowKey,
          values: { Total: e.val },
          total: e.val,
          pct: pctDenom > 0 ? Math.round((e.val / pctDenom) * 1000) / 10 : 0,
          isOther: Boolean(e.isOther)
        }));
        colKeys = ['Total'];
        colTotals.Total = grandTotal;
      } else {
        const colExprParams = [];
        const colExpr = this._buildPivotKeyExpr(colColumn, colDateGrain, colExprParams);
        const sql =
          `SELECT ${rowExpr} AS rk, ${colExpr} AS ck, ${valExpr} AS val ` +
          `FROM ${qTable} ${whereSql} GROUP BY rk, ck`;
        const raw = this._queryAll(sql, [...exprParams, ...colExprParams, ...whereParams]);

        // Compute row totals & column totals independently for accuracy across avg/min/max/count_distinct
        const rowTotalsRaw = this._queryAll(
          `SELECT ${rowExpr} AS rk, ${valExpr} AS val FROM ${qTable} ${whereSql} GROUP BY rk`,
          [...exprParams, ...whereParams]
        );
        const colTotalsRaw = this._queryAll(
          `SELECT ${colExpr} AS ck, ${valExpr} AS val FROM ${qTable} ${whereSql} GROUP BY ck`,
          [...colExprParams, ...whereParams]
        );

        const colEntries = colTotalsRaw.map((c) => ({
          colKey: String(c.ck),
          val: c.val == null ? 0 : Number(c.val)
        }));
        if (colDateGrain !== 'none') {
          colEntries.sort((a, b) => a.colKey.localeCompare(b.colKey, undefined, { numeric: true }));
        } else {
          colEntries.sort((a, b) => b.val - a.val || a.colKey.localeCompare(b.colKey));
        }

        const visibleColEntries = colEntries.slice(0, topCols);
        const hasOtherCol = colEntries.length > topCols && isAdditive;
        colKeys = visibleColEntries.map((c) => c.colKey);
        if (hasOtherCol) colKeys.push('(Lainnya)');

        const visibleColSet = new Set(visibleColEntries.map((c) => c.colKey));
        for (const c of visibleColEntries) colTotals[c.colKey] = c.val;
        if (hasOtherCol) {
          let otherColSum = 0;
          for (let i = topCols; i < colEntries.length; i++) otherColSum += colEntries[i].val;
          colTotals['(Lainnya)'] = otherColSum;
        }

        const matrix = new Map();
        for (const r of raw) {
          const rk = String(r.rk);
          const ckRaw = String(r.ck);
          const ck = visibleColSet.has(ckRaw) ? ckRaw : hasOtherCol ? '(Lainnya)' : null;
          if (!ck) continue;
          if (!matrix.has(rk)) matrix.set(rk, {});
          const cellMap = matrix.get(rk);
          const numVal = r.val == null ? 0 : Number(r.val);
          cellMap[ck] = (cellMap[ck] || 0) + numVal;
        }

        const rowEntries = rowTotalsRaw.map((r) => ({
          rowKey: String(r.rk),
          val: r.val == null ? 0 : Number(r.val)
        }));
        this._sortPivotEntries(rowEntries, sortBy);

        const slicedRows = rowEntries.slice(0, topRows);
        const pctDenom = isAdditive && grandTotal > 0 ? grandTotal : slicedRows.reduce((a, b) => a + Math.max(0, b.val), 0);

        rows = slicedRows.map((re) => {
          const cellMap = matrix.get(re.rowKey) || {};
          const values = {};
          for (const ck of colKeys) {
            values[ck] = cellMap[ck] || 0;
          }
          return {
            rowKey: re.rowKey,
            values,
            total: re.val,
            pct: pctDenom > 0 ? Math.round((re.val / pctDenom) * 1000) / 10 : 0,
            isOther: false
          };
        });

        if (rowEntries.length > topRows && isAdditive) {
          const otherValues = {};
          for (const ck of colKeys) otherValues[ck] = 0;
          let otherRowTotal = 0;
          for (let i = topRows; i < rowEntries.length; i++) {
            const re = rowEntries[i];
            otherRowTotal += re.val;
            const cellMap = matrix.get(re.rowKey) || {};
            for (const ck of colKeys) {
              otherValues[ck] += cellMap[ck] || 0;
            }
          }
          rows.push({
            rowKey: '(Lainnya)',
            values: otherValues,
            total: otherRowTotal,
            pct: pctDenom > 0 ? Math.round((otherRowTotal / pctDenom) * 1000) / 10 : 0,
            isOther: true
          });
        }
      }

      const endTime = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
      return {
        tableName,
        scope,
        rowColumn,
        rowDateGrain,
        colColumn,
        colDateGrain,
        valueColumn,
        agg,
        is2D: Boolean(colColumn),
        colKeys,
        rows,
        colTotals,
        grandTotal,
        elapsedMs: Math.max(0, Math.round((endTime - startTime) * 10) / 10)
      };
    }

    _sortPivotEntries(entries, sortBy) {
      const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
      entries.sort((a, b) => {
        if (sortBy === 'total_asc') return a.val - b.val || collator.compare(a.rowKey, b.rowKey);
        if (sortBy === 'label_asc') return collator.compare(a.rowKey, b.rowKey);
        if (sortBy === 'label_desc') return collator.compare(b.rowKey, a.rowKey);
        return b.val - a.val || collator.compare(a.rowKey, b.rowKey);
      });
    }

    exportPivotCsv({ pivotResult, includeBom = true }) {
      if (!pivotResult || !Array.isArray(pivotResult.rows)) {
        throw createEngineError('INVALID_PIVOT', 'Belum ada hasil pivot untuk diekspor.');
      }
      const is2D = Boolean(pivotResult.is2D);
      const fields = is2D
        ? [pivotResult.rowColumn, ...pivotResult.colKeys, 'Total', '%']
        : [pivotResult.rowColumn, `${pivotResult.agg.toUpperCase()}${pivotResult.valueColumn ? ` (${pivotResult.valueColumn})` : ''}`, '%'];

      const data = pivotResult.rows.map((r) => {
        if (is2D) {
          return [
            r.rowKey,
            ...pivotResult.colKeys.map((ck) => r.values[ck] ?? 0),
            r.total,
            r.pct + '%'
          ];
        }
        return [r.rowKey, r.total, r.pct + '%'];
      });

      if (is2D) {
        data.push([
          'Grand Total',
          ...pivotResult.colKeys.map((ck) => pivotResult.colTotals[ck] ?? 0),
          pivotResult.grandTotal,
          '100%'
        ]);
      } else {
        data.push(['Grand Total', pivotResult.grandTotal, '100%']);
      }

      let csv = this.Papa.unparse({ fields, data });
      if (includeBom) csv = '\uFEFF' + csv;
      return { csv, rowCount: pivotResult.rows.length };
    }

    // --- Phase 2: Pivot Presets ---
    listPivots(tableName) {
      this._requireDb();
      const rows = this._queryAll(
        `SELECT pivot_id, table_name, name, config_json, created_at, updated_at ` +
          `FROM ${quoteIdent(PIVOTS_TABLE)} WHERE table_name = ? ORDER BY updated_at DESC, name ASC`,
        [tableName]
      );
      return rows.map((r) => {
        let config = {};
        try { config = JSON.parse(r.config_json || '{}'); } catch (_e) { config = {}; }
        return {
          pivotId: r.pivot_id,
          tableName: r.table_name,
          name: r.name,
          config,
          createdAt: r.created_at,
          updatedAt: r.updated_at
        };
      });
    }

    savePivot({ tableName, pivotId, name, config }) {
      this._requireDb();
      this.getTableMeta(tableName);
      const trimmed = String(name || '').trim();
      if (!trimmed) throw createEngineError('INVALID_NAME', 'Nama preset pivot tidak boleh kosong.');
      const id = pivotId || ('p_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7));
      const now = new Date().toISOString();
      const stmt = this.db.prepare(
        `INSERT INTO ${quoteIdent(PIVOTS_TABLE)} (pivot_id, table_name, name, config_json, created_at, updated_at) ` +
          `VALUES (?, ?, ?, ?, ?, ?) ` +
          `ON CONFLICT(pivot_id) DO UPDATE SET name = excluded.name, config_json = excluded.config_json, updated_at = excluded.updated_at`
      );
      try {
        stmt.run([id, tableName, trimmed, JSON.stringify(config || {}), now, now]);
      } finally {
        stmt.free();
      }
      const pivots = this.listPivots(tableName);
      return { pivot: pivots.find((p) => p.pivotId === id) || null, pivots };
    }

    deletePivot(pivotId) {
      this._requireDb();
      const row = this._queryOne(`SELECT table_name FROM ${quoteIdent(PIVOTS_TABLE)} WHERE pivot_id = ?`, [pivotId]);
      const tableName = row ? row.table_name : '';
      const stmt = this.db.prepare(`DELETE FROM ${quoteIdent(PIVOTS_TABLE)} WHERE pivot_id = ?`);
      try { stmt.run([pivotId]); } finally { stmt.free(); }
      return { pivots: tableName ? this.listPivots(tableName) : [] };
    }

    // --- Phase 2: Read-Only SQL Console & Saved Queries ---
    _validateReadOnlySql(sqlText) {
      const raw = String(sqlText || '').trim();
      if (!raw) {
        throw createEngineError('INVALID_SQL', 'Query SQL tidak boleh kosong.');
      }

      // Strip comments and string literals to safely inspect statement structure & keywords
      const strippedComments = raw
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/--[^\r\n]*/g, ' ')
        .trim();

      if (!strippedComments) {
        throw createEngineError('INVALID_SQL', 'Query SQL tidak boleh hanya berisi komentar.');
      }

      const withoutStrings = strippedComments
        .replace(/'(?:''|[^'])*'/g, "''")
        .replace(/"(?:""|[^"])*"/g, '""');

      // Allow trailing semicolon, forbid multiple statements
      const withoutTrailingSemi = withoutStrings.replace(/;\s*$/, '');
      if (withoutTrailingSemi.includes(';')) {
        throw createEngineError('FORBIDDEN_SQL', 'Hanya satu query SELECT/WITH/PRAGMA per eksekusi yang diizinkan.');
      }

      const firstWordMatch = withoutTrailingSemi.trim().match(/^([a-zA-Z_]+)/);
      const firstWord = firstWordMatch ? firstWordMatch[1].toUpperCase() : '';
      if (!['SELECT', 'WITH', 'EXPLAIN', 'PRAGMA'].includes(firstWord)) {
        throw createEngineError('FORBIDDEN_SQL', `SQL Console bersifat read-only (hanya SELECT / WITH / PRAGMA, bukan ${firstWord || 'perintah ini'}).`);
      }

      if (/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|ATTACH|DETACH|VACUUM|REINDEX)\b/i.test(withoutTrailingSemi)) {
        throw createEngineError('FORBIDDEN_SQL', 'Perintah modifikasi data/skema tidak diizinkan di SQL Console read-only.');
      }

      if (firstWord === 'PRAGMA' && /=/.test(withoutTrailingSemi)) {
        throw createEngineError('FORBIDDEN_SQL', 'PRAGMA hanya diizinkan untuk membaca informasi, bukan mengubah pengaturan.');
      }

      return raw.replace(/;\s*$/, '');
    }

    runReadOnlySql({ sql, maxRows = 1000 }) {
      this._requireDb();
      const startTime = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
      const cleanSql = this._validateReadOnlySql(sql);
      const limit = Math.max(1, Math.min(100000, Number(maxRows) || 1000));

      const stmt = this.db.prepare(cleanSql);
      const columns = stmt.getColumnNames();
      const rows = [];
      let truncated = false;
      try {
        while (stmt.step()) {
          if (rows.length >= limit) {
            truncated = true;
            break;
          }
          rows.push(stmt.get());
        }
      } finally {
        stmt.free();
      }

      const endTime = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
      return {
        columns,
        rows,
        rowCount: rows.length,
        truncated,
        elapsedMs: Math.max(0, Math.round((endTime - startTime) * 10) / 10)
      };
    }

    exportSqlResultCsv({ sql, includeBom = true, maxRows = 100000 }) {
      const res = this.runReadOnlySql({ sql, maxRows });
      let csv = this.Papa.unparse({ fields: res.columns, data: res.rows });
      if (includeBom) csv = '\uFEFF' + csv;
      return { csv, rowCount: res.rowCount, columnCount: res.columns.length, truncated: res.truncated };
    }

    listQueries() {
      this._requireDb();
      const rows = this._queryAll(
        `SELECT query_id, name, sql_text, created_at, updated_at FROM ${quoteIdent(QUERIES_TABLE)} ORDER BY updated_at DESC, name ASC`
      );
      return rows.map((r) => ({
        queryId: r.query_id,
        name: r.name,
        sqlText: r.sql_text,
        createdAt: r.created_at,
        updatedAt: r.updated_at
      }));
    }

    saveQuery({ queryId, name, sqlText }) {
      this._requireDb();
      const trimmedName = String(name || '').trim();
      const trimmedSql = String(sqlText || '').trim();
      if (!trimmedName) throw createEngineError('INVALID_NAME', 'Nama query tidak boleh kosong.');
      if (!trimmedSql) throw createEngineError('INVALID_SQL', 'Query SQL tidak boleh kosong.');
      const id = queryId || ('q_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7));
      const now = new Date().toISOString();
      const stmt = this.db.prepare(
        `INSERT INTO ${quoteIdent(QUERIES_TABLE)} (query_id, name, sql_text, created_at, updated_at) ` +
          `VALUES (?, ?, ?, ?, ?) ` +
          `ON CONFLICT(query_id) DO UPDATE SET name = excluded.name, sql_text = excluded.sql_text, updated_at = excluded.updated_at`
      );
      try {
        stmt.run([id, trimmedName, trimmedSql, now, now]);
      } finally {
        stmt.free();
      }
      const queries = this.listQueries();
      return { query: queries.find((q) => q.queryId === id) || null, queries };
    }

    deleteQuery(queryId) {
      this._requireDb();
      const stmt = this.db.prepare(`DELETE FROM ${quoteIdent(QUERIES_TABLE)} WHERE query_id = ?`);
      try { stmt.run([queryId]); } finally { stmt.free(); }
      return { queries: this.listQueries() };
    }

    // --- Join Builder & Materialized Derived Tables ---
    _buildJoinKeyExpr(alias, colName, opts) {
      const ref = alias ? `${alias}.${quoteIdent(colName)}` : quoteIdent(colName);
      let expr = `COALESCE(${ref}, '')`;
      if (!opts || opts.trimKeys !== false) {
        expr = `TRIM(${expr})`;
      }
      if (opts && opts.ignoreCase) {
        expr = `LOWER(${expr})`;
      }
      if (!opts || opts.ignoreEmptyKeys !== false) {
        expr = `NULLIF(${expr}, '')`;
      }
      return expr;
    }

    _shortTablePrefix(meta) {
      return (
        String((meta && (meta.displayName || meta.tableName)) || 'tbl')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '_')
          .replace(/^_+|_+$/g, '')
          .slice(0, 20) || 'tbl'
      );
    }

    _withTransientIndexes(indexSpecs, fn) {
      const dedup = new Map();
      for (const spec of indexSpecs || []) {
        if (!spec || !spec.tableName || !Array.isArray(spec.exprs) || !spec.exprs.length) continue;
        const key = spec.tableName + '\0' + spec.exprs.join('\0');
        if (!dedup.has(key)) dedup.set(key, spec);
      }

      const created = [];
      let idxNum = 0;
      try {
        for (const spec of dedup.values()) {
          idxNum++;
          const idxName = `_lsql_tmp_idx_${idxNum}`;
          this.db.run(
            `CREATE INDEX ${quoteIdent(idxName)} ON ${quoteIdent(spec.tableName)} (${spec.exprs.join(', ')})`
          );
          created.push(idxName);
        }
        return fn();
      } finally {
        for (const idxName of created) {
          try {
            this.db.run(`DROP INDEX IF EXISTS ${quoteIdent(idxName)}`);
          } catch (_e) {}
        }
      }
    }

    buildJoinPlan(joinConfig) {
      this._requireDb();
      if (!joinConfig || typeof joinConfig !== 'object') {
        throw createEngineError('INVALID_JOIN', 'Konfigurasi join tidak valid.');
      }
      const baseTable = joinConfig.baseTable;
      if (!baseTable) {
        throw createEngineError('INVALID_JOIN', 'Tabel utama (base table) harus dipilih.');
      }
      const baseMeta = this.getTableMeta(baseTable);
      const basePhysicalCols = this._getPhysicalColumns(baseTable);
      const baseColSet = new Set(basePhysicalCols);
      const sources = [
        {
          index: 0,
          alias: 't0',
          tableName: baseTable,
          meta: baseMeta,
          physicalCols: basePhysicalCols,
          colSet: baseColSet,
          prefix: joinConfig.basePrefix == null ? '' : String(joinConfig.basePrefix)
        }
      ];

      const joins = Array.isArray(joinConfig.joins) ? joinConfig.joins : [];
      if (joins.length === 0) {
        throw createEngineError('INVALID_JOIN', 'Tambahkan minimal satu tabel untuk di-join.');
      }

      const joinClauses = [];
      const transientIndexes = [];
      const sourceTablesSet = new Set([baseTable]);

      for (let i = 0; i < joins.length; i++) {
        const step = joins[i] || {};
        const joinType = String(step.joinType || 'LEFT').toUpperCase();
        if (!VALID_JOIN_TYPES.has(joinType)) {
          throw createEngineError('INVALID_JOIN', `Jenis join tidak valid: ${joinType}`);
        }
        const rightTable = step.rightTable;
        if (!rightTable) {
          throw createEngineError('INVALID_JOIN', `Tabel join #${i + 1} belum dipilih.`);
        }
        const rightMeta = this.getTableMeta(rightTable);
        const rightPhysicalCols = this._getPhysicalColumns(rightTable);
        const rightColSet = new Set(rightPhysicalCols);
        const rightAlias = `t${i + 1}`;
        const keyOpts = {
          trimKeys: step.trimKeys !== false,
          ignoreCase: Boolean(step.ignoreCase),
          ignoreEmptyKeys: step.ignoreEmptyKeys !== false
        };

        const keys = Array.isArray(step.keys) ? step.keys : [];
        if (keys.length === 0) {
          throw createEngineError('INVALID_JOIN', `Langkah join #${i + 1} membutuhkan minimal satu pasang kolom kunci.`);
        }

        const onExprs = [];
        const rightIdxExprs = [];
        const leftIdxExprsByTable = new Map();

        for (const k of keys) {
          const leftIdx = Number.isInteger(k && k.leftSourceIndex) ? k.leftSourceIndex : 0;
          if (leftIdx < 0 || leftIdx > i) {
            throw createEngineError('INVALID_JOIN', `Sumber tabel kiri tidak valid pada join #${i + 1}.`);
          }
          const leftSource = sources[leftIdx];
          const leftCol = k && k.leftColumn;
          const rightCol = k && k.rightColumn;
          if (!leftCol || !leftSource.colSet.has(leftCol)) {
            throw createEngineError(
              'JOIN_KEY_MISSING',
              `Kolom kunci kiri "${leftCol || ''}" tidak ditemukan di tabel "${leftSource.meta.displayName}".`
            );
          }
          if (!rightCol || !rightColSet.has(rightCol)) {
            throw createEngineError(
              'JOIN_KEY_MISSING',
              `Kolom kunci kanan "${rightCol || ''}" tidak ditemukan di tabel "${rightMeta.displayName}".`
            );
          }

          const leftExpr = this._buildJoinKeyExpr(leftSource.alias, leftCol, keyOpts);
          const rightExpr = this._buildJoinKeyExpr(rightAlias, rightCol, keyOpts);
          onExprs.push(`${leftExpr} = ${rightExpr}`);
          rightIdxExprs.push(this._buildJoinKeyExpr('', rightCol, keyOpts));

          if (joinType === 'RIGHT' || joinType === 'FULL') {
            if (!leftIdxExprsByTable.has(leftSource.tableName)) {
              leftIdxExprsByTable.set(leftSource.tableName, []);
            }
            leftIdxExprsByTable.get(leftSource.tableName).push(this._buildJoinKeyExpr('', leftCol, keyOpts));
          }
        }

        if (rightIdxExprs.length > 0) {
          transientIndexes.push({ tableName: rightTable, exprs: rightIdxExprs });
        }
        for (const [ltName, exprs] of leftIdxExprsByTable.entries()) {
          transientIndexes.push({ tableName: ltName, exprs });
        }

        joinClauses.push(
          `${JOIN_SQL_KEYWORDS[joinType]} ${quoteIdent(rightTable)} AS ${rightAlias}\n  ON ${onExprs.join(' AND ')}`
        );
        sourceTablesSet.add(rightTable);
        sources.push({
          index: i + 1,
          alias: rightAlias,
          tableName: rightTable,
          meta: rightMeta,
          physicalCols: rightPhysicalCols,
          colSet: rightColSet,
          prefix: step.prefix == null ? '' : String(step.prefix)
        });
      }

      // Resolve output columns
      let candidateItems = [];
      if (Array.isArray(joinConfig.selectedColumns) && joinConfig.selectedColumns.length > 0) {
        for (const entry of joinConfig.selectedColumns) {
          if (!entry || !Number.isInteger(entry.sourceIndex)) continue;
          const src = sources[entry.sourceIndex];
          if (!src || !src.colSet.has(entry.column)) continue;
          candidateItems.push({
            source: src,
            column: entry.column,
            alias: entry.alias == null ? '' : String(entry.alias).trim()
          });
        }
      } else {
        for (const src of sources) {
          for (const col of src.physicalCols) {
            candidateItems.push({ source: src, column: col, alias: '' });
          }
        }
      }

      if (candidateItems.length === 0) {
        throw createEngineError('INVALID_JOIN', 'Pilih minimal satu kolom output untuk hasil join.');
      }

      const usedLower = new Set();
      const rawOutNames = candidateItems.map((item) => {
        let name;
        if (item.alias) {
          name = item.alias;
        } else if (item.source.prefix) {
          name = `${item.source.prefix}${item.column}`;
        } else if (usedLower.has(item.column.toLowerCase())) {
          name = `${this._shortTablePrefix(item.source.meta)}_${item.column}`;
        } else {
          name = item.column;
        }
        usedLower.add(name.toLowerCase());
        return name;
      });
      const outputColumns = normalizeHeaders(rawOutNames);

      const fromSql = `FROM ${quoteIdent(baseTable)} AS t0\n${joinClauses.join('\n')}`;
      const displaySelectLines = candidateItems.map(
        (item, idx) => `  ${item.source.alias}.${quoteIdent(item.column)} AS ${quoteIdent(outputColumns[idx])}`
      );
      const displaySql = `SELECT\n${displaySelectLines.join(',\n')}\n${fromSql};`;
      const matSelectExprs = candidateItems.map(
        (item) => `COALESCE(CAST(${item.source.alias}.${quoteIdent(item.column)} AS TEXT), '')`
      );
      const materializeSelectSql = `SELECT ${matSelectExprs.join(', ')} ${fromSql}`;

      return {
        displaySql,
        materializeSelectSql,
        fromSql,
        outputColumns,
        transientIndexes,
        sourceTables: Array.from(sourceTablesSet),
        sources,
        baseRowCount: baseMeta.rowCount
      };
    }

    previewJoin(joinConfig) {
      this._requireDb();
      const startTime = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
      const plan = this.buildJoinPlan(joinConfig);

      let rawCount = 0;
      let previewRows = [];
      this._withTransientIndexes(plan.transientIndexes, () => {
        const cntRow = this._queryOne(
          `SELECT COUNT(*) AS cnt FROM (SELECT 1 ${plan.fromSql} LIMIT ${JOIN_PREVIEW_COUNT_CAP + 1})`
        );
        rawCount = cntRow ? Number(cntRow.cnt) : 0;

        const stmt = this.db.prepare(`${plan.materializeSelectSql} LIMIT 10`);
        try {
          while (stmt.step()) {
            previewRows.push(stmt.get());
          }
        } finally {
          stmt.free();
        }
      });

      const outputCountCapped = rawCount > JOIN_PREVIEW_COUNT_CAP;
      const outputRowCount = Math.min(rawCount, JOIN_PREVIEW_COUNT_CAP);

      let avgRowBytes = 64;
      if (previewRows.length > 0) {
        let totalChars = 0;
        for (const r of previewRows) {
          for (let c = 0; c < r.length; c++) {
            totalChars += String(r[c] == null ? '' : r[c]).length;
          }
        }
        avgRowBytes = totalChars / previewRows.length + plan.outputColumns.length * 2 + 12;
      }
      const estimatedBytes = Math.round(avgRowBytes * outputRowCount);
      const joinsArr = Array.isArray(joinConfig.joins) ? joinConfig.joins : [];
      const onlyLeftOrInner = joinsArr.every((j) => {
        const jt = String((j && j.joinType) || 'LEFT').toUpperCase();
        return jt === 'LEFT' || jt === 'INNER';
      });
      const fanoutWarning =
        !outputCountCapped &&
        plan.baseRowCount > 0 &&
        ((onlyLeftOrInner && outputRowCount > plan.baseRowCount) || outputRowCount > plan.baseRowCount * 1.5);

      const endTime = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
      return {
        sql: plan.displaySql,
        columns: plan.outputColumns,
        previewRows,
        outputRowCount,
        outputCountCapped,
        baseRowCount: plan.baseRowCount,
        fanoutWarning,
        estimatedBytes,
        elapsedMs: Math.max(0, Math.round((endTime - startTime) * 10) / 10)
      };
    }

    _finalizeMaterializedTable({
      targetTable,
      displayName,
      isOverwrite,
      prevMeta,
      stagingTable,
      finalCols,
      sourceFiles,
      recipeType,
      recipeConfig,
      sourceTables
    }) {
      const oldSize = isOverwrite && prevMeta ? prevMeta.approxBytes || 0 : 0;
      if (isOverwrite) {
        this.db.run(`DROP TABLE IF EXISTS ${quoteIdent(targetTable)}`);
      }
      this.db.run(`ALTER TABLE ${quoteIdent(stagingTable)} RENAME TO ${quoteIdent(targetTable)}`);
      if (oldSize >= 5 * 1024 * 1024) {
        this.db.run('VACUUM');
      }

      const finalRowCount = this._countTableRows(targetTable);
      const approxBytes = this._estimateTableBytes(targetTable, finalCols, finalRowCount);
      const detectedTypes = this._detectTableColumnTypes(targetTable, finalCols);
      const colsConfig = makeColumnsConfig(finalCols, isOverwrite && prevMeta ? prevMeta.columns : null, detectedTypes);

      const updatedAtMap = this._getTableUpdatedAtMap();
      let maxTs = prevMeta ? prevMeta.updatedAt : '';
      for (const src of sourceTables || []) {
        const u = updatedAtMap.get(src);
        if (u && (!maxTs || u > maxTs)) maxTs = u;
      }
      const now = this._nextIsoTimestamp(maxTs || null);
      const createdAt = isOverwrite && prevMeta && prevMeta.createdAt ? prevMeta.createdAt : now;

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
          displayName,
          JSON.stringify(sourceFiles || []),
          JSON.stringify(sortColumnsByOrder(colsConfig)),
          finalRowCount,
          approxBytes,
          createdAt,
          now
        ]);
      } finally {
        metaStmt.free();
      }

      let recipeCreatedAt = createdAt;
      if (isOverwrite) {
        const existingRecipe = this._queryOne(
          `SELECT created_at FROM ${quoteIdent(RECIPES_TABLE)} WHERE table_name = ?`,
          [targetTable]
        );
        if (existingRecipe && existingRecipe.created_at) {
          recipeCreatedAt = existingRecipe.created_at;
        }
      }

      const recipeStmt = this.db.prepare(
        `INSERT INTO ${quoteIdent(RECIPES_TABLE)} ` +
          `(table_name, recipe_type, config_json, source_tables_json, last_refreshed_at, created_at, updated_at) ` +
          `VALUES (?, ?, ?, ?, ?, ?, ?) ` +
          `ON CONFLICT(table_name) DO UPDATE SET ` +
          `recipe_type = excluded.recipe_type, ` +
          `config_json = excluded.config_json, ` +
          `source_tables_json = excluded.source_tables_json, ` +
          `last_refreshed_at = excluded.last_refreshed_at, ` +
          `updated_at = excluded.updated_at`
      );
      try {
        recipeStmt.run([
          targetTable,
          recipeType,
          JSON.stringify(recipeConfig || {}),
          JSON.stringify(sourceTables || []),
          now,
          recipeCreatedAt,
          now
        ]);
      } finally {
        recipeStmt.free();
      }

      return {
        table: this.getTableMeta(targetTable),
        tables: this.listTables(),
        stats: this.getStats(),
        rowCount: finalRowCount
      };
    }

    executeJoin({ joinConfig, displayName, targetTableName, maxRows }) {
      this._requireDb();
      const plan = this.buildJoinPlan(joinConfig);
      const isOverwrite = Boolean(targetTableName);
      let prevMeta = null;
      let targetTable = targetTableName || '';
      let targetDisplay = String(displayName || '').trim();

      if (isOverwrite) {
        prevMeta = this.getTableMeta(targetTable);
        if (plan.sourceTables.includes(targetTable)) {
          throw createEngineError('INVALID_JOIN', 'Tabel hasil tidak boleh mereferensikan dirinya sendiri sebagai sumber.');
        }
        if (!targetDisplay) targetDisplay = prevMeta.displayName;
      } else {
        const existingTables = this.listTables().map((t) => t.tableName);
        if (!targetDisplay) {
          targetDisplay = plan.sources.map((s) => s.meta.displayName).join(' + ');
        }
        targetTable = slugifyTableName(targetDisplay || 'join_result', existingTables);
      }

      const rowLimit = Math.max(1, Number(maxRows) || JOIN_PREVIEW_COUNT_CAP);
      const stagingTable = `_lsql_tmp_mat_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const colDefs = [
        `${quoteIdent(ROWID_COL)} INTEGER PRIMARY KEY AUTOINCREMENT`,
        ...plan.outputColumns.map((c) => `${quoteIdent(c)} TEXT`)
      ].join(', ');

      this._withTransientIndexes(plan.transientIndexes, () => {
        const cntRow = this._queryOne(
          `SELECT COUNT(*) AS cnt FROM (SELECT 1 ${plan.fromSql} LIMIT ${rowLimit + 1})`
        );
        const rawCount = cntRow ? Number(cntRow.cnt) : 0;
        if (rawCount > rowLimit) {
          throw createEngineError(
            'JOIN_ROW_LIMIT',
            `Hasil join melebihi batas ${rowLimit.toLocaleString('id-ID')} baris.`
          );
        }

        let inTx = false;
        try {
          this.db.run('BEGIN TRANSACTION');
          inTx = true;
          this.db.run(`CREATE TABLE ${quoteIdent(stagingTable)} (${colDefs})`);
          this.db.run(
            `INSERT INTO ${quoteIdent(stagingTable)} (${plan.outputColumns.map(quoteIdent).join(', ')}) ${plan.materializeSelectSql}`
          );
          this.db.run('COMMIT');
          inTx = false;
        } catch (err) {
          if (inTx) {
            try {
              this.db.run('ROLLBACK');
            } catch (_e) {}
          }
          try {
            this.db.run(`DROP TABLE IF EXISTS ${quoteIdent(stagingTable)}`);
          } catch (_e) {}
          throw err;
        }
      });

      const sourceDisplayNames = plan.sources.map((s) => s.meta.displayName);
      return this._finalizeMaterializedTable({
        targetTable,
        displayName: targetDisplay,
        isOverwrite,
        prevMeta,
        stagingTable,
        finalCols: plan.outputColumns,
        sourceFiles: ['[JOIN] ' + sourceDisplayNames.join(' + ')],
        recipeType: 'join',
        recipeConfig: joinConfig,
        sourceTables: plan.sourceTables
      });
    }

    _detectReferencedTables(sqlText, excludeTableName) {
      const stripped = String(sqlText || '')
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/--[^\r\n]*/g, ' ')
        .replace(/'(?:''|[^'])*'/g, "''");
      const allTables = this.listTables();
      const refs = [];
      for (const tbl of allTables) {
        if (excludeTableName && tbl.tableName === excludeTableName) continue;
        const re = new RegExp(`(?:"${escapeRegex(tbl.tableName)}"|\\b${escapeRegex(tbl.tableName)}\\b)`, 'i');
        if (re.test(stripped)) {
          refs.push(tbl.tableName);
        }
      }
      return refs;
    }

    materializeSqlQuery({ sql, displayName, targetTableName, maxRows }) {
      this._requireDb();
      const cleanSql = this._validateReadOnlySql(sql);
      const isOverwrite = Boolean(targetTableName);
      let prevMeta = null;
      let targetTable = targetTableName || '';
      let targetDisplay = String(displayName || '').trim();

      if (isOverwrite) {
        prevMeta = this.getTableMeta(targetTable);
        if (!targetDisplay) targetDisplay = prevMeta.displayName;
      } else {
        const existingTables = this.listTables().map((t) => t.tableName);
        if (!targetDisplay) targetDisplay = 'SQL Result';
        targetTable = slugifyTableName(targetDisplay, existingTables);
      }

      const sourceTables = this._detectReferencedTables(cleanSql, isOverwrite ? targetTable : '');
      const rowLimit = Math.max(1, Number(maxRows) || JOIN_PREVIEW_COUNT_CAP);
      const stagingTable = `_lsql_tmp_mat_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

      const selectStmt = this.db.prepare(cleanSql);
      let insertStmt = null;
      let finalCols = [];
      let inTx = false;
      try {
        const rawCols = selectStmt.getColumnNames();
        if (!rawCols || rawCols.length === 0) {
          throw createEngineError('INVALID_SQL', 'Query SQL tidak menghasilkan kolom.');
        }
        finalCols = normalizeHeaders(rawCols);
        const colDefs = [
          `${quoteIdent(ROWID_COL)} INTEGER PRIMARY KEY AUTOINCREMENT`,
          ...finalCols.map((c) => `${quoteIdent(c)} TEXT`)
        ].join(', ');
        const placeholders = finalCols.map(() => '?').join(', ');

        this.db.run('BEGIN TRANSACTION');
        inTx = true;
        this.db.run(`CREATE TABLE ${quoteIdent(stagingTable)} (${colDefs})`);
        insertStmt = this.db.prepare(
          `INSERT INTO ${quoteIdent(stagingTable)} (${finalCols.map(quoteIdent).join(', ')}) VALUES (${placeholders})`
        );

        let count = 0;
        const rowBuf = new Array(finalCols.length);
        while (selectStmt.step()) {
          count++;
          if (count > rowLimit) {
            throw createEngineError(
              'JOIN_ROW_LIMIT',
              `Hasil query melebihi batas ${rowLimit.toLocaleString('id-ID')} baris.`
            );
          }
          const raw = selectStmt.get();
          for (let i = 0; i < finalCols.length; i++) {
            rowBuf[i] = raw[i] == null ? '' : String(raw[i]);
          }
          insertStmt.run(rowBuf);
        }
        this.db.run('COMMIT');
        inTx = false;
      } catch (err) {
        if (inTx) {
          try {
            this.db.run('ROLLBACK');
          } catch (_e) {}
        }
        try {
          this.db.run(`DROP TABLE IF EXISTS ${quoteIdent(stagingTable)}`);
        } catch (_e) {}
        throw err;
      } finally {
        if (insertStmt) insertStmt.free();
        selectStmt.free();
      }

      return this._finalizeMaterializedTable({
        targetTable,
        displayName: targetDisplay,
        isOverwrite,
        prevMeta,
        stagingTable,
        finalCols,
        sourceFiles: ['[SQL]'],
        recipeType: 'sql',
        recipeConfig: { sql: cleanSql },
        sourceTables
      });
    }

    refreshDerivedTable({ tableName }) {
      this._requireDb();
      const meta = this.getTableMeta(tableName);
      if (!meta.recipe) {
        throw createEngineError('NO_RECIPE', `Tabel "${meta.displayName}" bukan tabel hasil join atau query SQL.`);
      }
      if (meta.recipe.missingSources && meta.recipe.missingSources.length > 0) {
        throw createEngineError(
          'MISSING_SOURCE',
          `Tabel sumber tidak ditemukan: ${meta.recipe.missingSources.join(', ')}.`
        );
      }
      if (meta.recipe.recipeType === 'join') {
        return this.executeJoin({
          joinConfig: meta.recipe.config,
          displayName: meta.displayName,
          targetTableName: tableName
        });
      }
      if (meta.recipe.recipeType === 'sql') {
        return this.materializeSqlQuery({
          sql: meta.recipe.config.sql,
          displayName: meta.displayName,
          targetTableName: tableName
        });
      }
      throw createEngineError('INVALID_RECIPE', `Tipe resep tidak dikenal: ${meta.recipe.recipeType}`);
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
    PIVOTS_TABLE,
    QUERIES_TABLE,
    RECIPES_TABLE,
    ROWID_COL,
    VALID_COLUMN_TYPES,
    VALID_JOIN_TYPES,
    quoteIdent,
    stripBom,
    normalizeHeaders,
    resolveImportHeaders,
    shouldSkipFirstRow,
    preprocessCsvInput,
    parseDateToMs,
    formatDateBucket,
    detectColumnType,
    slugifyTableName,
    escapeRegex
  };
});
