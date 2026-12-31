# LocalSQL Search

Aplikasi pencarian CSV **100% offline** berbentuk **1 file HTML tunggal** (`dist/localsql.html`) dengan **SQLite WASM** (`sql.js`) di dalam browser. Dirancang untuk langsung dibuka lewat **`file:///`** (double-click) di satu laptop tanpa perlu install server atau backend.

## Cara Pakai (`file:///`)

1. Double-click file [`dist/localsql.html`](dist/localsql.html) di Chrome/Edge/Firefox.
2. **Upload CSV** (drag-and-drop atau klik **Import CSV**):
   - Pilih mode **Tabel Baru**, **Append ke Tabel**, atau **Timpa (Replace)**.
   - Semua kolom bersifat dinamis (aplikasi agnostik terhadap isi dan struktur data).
3. Klik **Simpan `.sqlite`** untuk menyimpan seluruh dataset, pengaturan, dan ukuran/visibilitas kolom menjadi 1 file `.sqlite`.
4. Besok saat membuka `localsql.html` lagi, cukup seret file `.sqlite` tersebut → semua data & pengaturan langsung siap dalam **< 1 detik**.

## Fitur Utama

- **Multi-CSV / Multi-Tabel:** Simpan banyak dataset CSV dalam 1 file `.sqlite`. Saat *append*, kolom baru dari CSV dapat ditambahkan otomatis.
- **Visual Join Multi-Tabel & Refresh Resep:** Gabungkan dua atau lebih tabel (`LEFT`, `INNER`, `RIGHT`, `FULL OUTER`) dengan banyak kolom kunci (*multi-key*), normalisasi `TRIM`/case-insensitive/abaikan kunci kosong, prefix kolom, pemilih kolom output, *preview* langsung + deteksi *fan-out*, indeks ekspresi sementara untuk performa cepat, serta deteksi perubahan sumber dengan tombol **Refresh** 1-klik yang mempertahankan konfigurasi kolom.
- **Info Batas Ukuran RAM:** Monitor kapasitas real-time di sidebar dan peringatan otomatis saat upload file besar (`50 MB` waspada, `> 120–150 MB` batas tinggi di mode `file:///`).
- **Advanced Search ala Kode Editor:**
  - Cari di **Semua Kolom** atau **1 Kolom Spesifik**.
  - Toggle cepat: `Aa` (Case-Sensitive, `Alt+C`), `\b` (Whole Word, `Alt+W`), `==` (Exact Cell Match, `Alt+E`), `.*` (Regex, `Alt+R`).
  - Pintasan keyboard: `Ctrl+F` atau `/` untuk fokus ke kotak pencarian.
- **Filter Multi-Kolom (`AND` / `OR`):** Mendukung operator mengandung, tidak mengandung, sama persis, diawali, diakhiri, regex, kosong/tidak kosong, dan perbandingan angka (`>`, `>=`, `<`, `<=`).
- **Atur & Shrink Kolom:** Sembunyikan/tampilkan kolom, ubah urutan, seret tepi header untuk resize (double-click untuk toggle shrink `90px` vs `200px`), tombol cepat *Shrink Semua* / *Normal*. Tersimpan di dalam `.sqlite`.
- **Deteksi Otomatis Tipe Data & Sort Natural:** Mengenali `number`, `date`, `url`, `boolean`, dan `text` secara otomatis (bisa diubah manual di *Atur Kolom*). Kolom angka dan tanggal diurutkan secara natural.
- **Observasi Data:** Profil otomatis per kolom (nilai unik, sel kosong, statistik `Min/Avg/Max/Median/P95` + histogram, tren tanggal, dan *Top 10* kategori klik-untuk-filter).
- **Pivot Table 1D/2D & Pivot Chart SVG:** Rekap `COUNT`, `COUNT DISTINCT`, `SUM`, `AVG`, `MIN`, `MAX`, grouping tanggal (Hari/Minggu/Bulan/Tahun), grafik **Bar / Horizontal / Line / Donut** interaktif (klik untuk *drill-down*), **Download PNG/SVG**, **Export Pivot CSV**, dan **Preset Pivot**.
- **SQL Console (Read-Only) & Saved Views:** Jalankan query `SELECT` bebas (termasuk template `JOIN Tabel` dan chip nama tabel klik-untuk-sisip), **Simpan jadi Tabel** (materialisasi dengan resep refresh), serta simpan query favorit dan preset tampilan (*Views*) langsung di `.sqlite`.
- **Inspektor Baris:** Klik baris mana pun untuk melihat semua kolom (termasuk yang tersembunyi/shrink) dengan navigasi `Prev/Next`, tautan URL yang bisa diklik, tombol cepat **Filter nilai ini**, Copy per field, Copy JSON, dan Copy TSV.
- **Export CSV:** Export hasil pencarian saat ini atau seluruh tabel, pilihan kolom terlihat atau semua kolom, dengan opsi UTF-8 BOM (kompatibel Excel).
- **Hak Tulis Langsung & Auto-Save `.sqlite`:** Di Chrome/Edge/Brave, gunakan **Buka `.sqlite`** atau **Simpan `.sqlite`** (`Ctrl+S`, atau `Ctrl+Shift+S` / `Shift+Klik` untuk *Simpan Sebagai*) agar aplikasi memegang hak tulis langsung (`File System Access API`) dan dapat **auto-save** setiap ada perubahan tanpa membuat duplikat di folder *Downloads*. Di browser lain (misal Firefox), otomatis *fallback* ke download biasa.
- **Pengaturan Tersimpan di SQLite:** Tema (`Sistem`, `Terang`, `Gelap`), ukuran halaman, highlight hasil, mode compact, auto-save `.sqlite`, dan konfigurasi GitHub Auto-Update.

## Build & Testing

```bash
npm install
npm run build   # menghasilkan dist/localsql.html + dist/localsql-{id,en,zh,es,ja,de}.html
npm test        # menjalankan unit test engine, i18n, dan validasi bundle
```

## File Rilis Multi-Bahasa (`dist/`)

Setiap bahasa dirilis sebagai file HTML tunggal agar ukuran tetap ringan (±1,3 MB) dan bekerja penuh secara offline via `file:///`:

| Bahasa | File Rilis |
| --- | --- |
| Bahasa Indonesia (default / kompatibilitas auto-update lama) | [`dist/localsql.html`](dist/localsql.html), [`dist/localsql-id.html`](dist/localsql-id.html) |
| English | [`dist/localsql-en.html`](dist/localsql-en.html) |
| 简体中文 (Chinese Simplified) | [`dist/localsql-zh.html`](dist/localsql-zh.html) |
| Español | [`dist/localsql-es.html`](dist/localsql-es.html) |
| 日本語 (Japanese) | [`dist/localsql-ja.html`](dist/localsql-ja.html) |
| Deutsch (German) | [`dist/localsql-de.html`](dist/localsql-de.html) |

## Setup Auto-Update dari Repo GitHub Publik

Aplikasi dapat mengecek versi terbaru otomatis saat laptop online (dan tetap bekerja penuh saat offline). Default repository sudah diarahkan ke `dipoengoro/localsql-search`. Karena browser membatasi `file:///` menimpa dirinya sendiri secara diam-diam, saat update tersedia akan muncul banner dengan tombol **Download Update (.html)** — file `.sqlite` Anda tidak terpengaruh sama sekali.

1. Push proyek ini (termasuk `version.json` dan `dist/localsql.html`) ke repository GitHub publik (default: `dipoengoro/localsql-search`).
2. Untuk merilis versi baru:
   - Naikkan `version` di `package.json` dan `version.json`.
   - Jalankan `npm run build` lalu commit & push.
   - *(Opsional tapi disarankan)* Buat GitHub Release dengan tag `v1.0.1` dan lampirkan `dist/localsql.html`.
3. Di aplikasi, buka **Pengaturan → Auto-Update GitHub**, repo sudah terisi `dipoengoro/localsql-search` (bisa diubah jika di-fork), simpan pengaturan (ikut tersimpan di `.sqlite`), lalu klik **Cek Update Sekarang**.
