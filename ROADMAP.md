# Roadmap — Tahap 3 (`v2.0.0`, Catatan Pengembangan)

Aplikasi `v1.4.0` (`dist/localsql.html`) sudah optimal untuk dataset **≤ 100 MB** via `file:///`. Catatan di bawah disiapkan bila suatu saat perlu naik skala kapasitas atau terhubung ke AI agent.

## 1. Opsi Skala Menengah (~1–2 GB): PWA + OPFS
- **Bentuk:** Hosting statis di GitHub Pages / Cloudflare Pages (HTTPS + Service Worker PWA, tetap 100% offline setelah dibuka sekali & zero-install).
- **Mesin:** `@sqlite.org/sqlite-wasm` dengan **OPFS** (atau **DuckDB-WASM**).
- **Keuntungan:** Database dibaca-tulis per halaman langsung di SSD browser (tidak memuat seluruh file ke RAM), auto-load saat dibuka, dan mendukung FTS5 penuh.

## 2. Opsi Skala Besar (10 GB+): Single Local Binary (`Go` / `Rust`)
- **Bentuk:** 1 file executable tunggal (`localsql` / `localsql.exe`, ~15–35 MB) yang menyalakan server lokal di `127.0.0.1:<port>` dan membuka UI HTML yang sama (`~90%` kode UI di `src/` tetap dipakai ulang dengan mengganti transport `WorkerClient` ke HTTP/IPC).
- **Mesin:** **DuckDB** (kolumnar, multi-core, *out-of-core* di SSD; 10 GB CSV menyusut jadi ~1,5–3 GB dan query Pivot/Group-By jutaan baris < 1 detik) atau **SQLite Native + FTS5** (unggul untuk full-text search).
- **Peningkatan teknis skala besar:** *query cancellation* saat mengetik, *keyset pagination* berbasis `rowid`, dan penghitungan total secara asinkron.

## 3. Mode MCP Server (`--mcp` di Binary Lokal)
- Binary lokal yang sama dapat dijalankan dalam mode **MCP Server (*read-only* secara default)**, misalnya `localsql --mcp --db data.duckdb`, agar AI agent (Antigravity / Claude Desktop / Cursor) bisa menganalisis dataset lokal tanpa mengunggah file CSV mentah:
  - `list_tables` & `describe_table` (skema, tipe kolom, sampel)
  - `search_rows` (cari / regex / filter)
  - `column_stats` (profil & *Top N* kategori)
  - `query_sql` (*read-only* dengan batas baris otomatis)
