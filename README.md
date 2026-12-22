# portfolio-auto-cli

CLI lokal berbasis **Node.js + `puppeteer-core` (Chrome DevTools Protocol)** untuk menarik riwayat lamaran kerja lengkap dari **Glints**, **Jobstreet Indonesia**, dan **LinkedIn Job Tracker** menggunakan sesi Google Chrome lokal yang sudah login — lalu opsional menyinkronkannya secara anti-duplikat ke REST API Job Application Tracker beserta auto-translate deskripsi ke Bahasa Indonesia via Google Gemini API.

---

## Fitur Utama

- **Menggunakan Sesi Chrome Lokal (`DevToolsActivePort`):** Tidak menyimpan password portal lowongan kerja dan tidak menjalankan login headless terpisah.
- **Multi-Platform Extractor:**
  - **Glints:** Menelusuri seluruh halaman pagination + mengambil detail terstruktur dari Schema.org `JobPosting` JSON-LD (`job_url` publik `/opportunities/jobs/<jobId>`, gaji, tipe kerja, sistem kerja, lokasi, deskripsi pekerjaan).
  - **Jobstreet Indonesia:** Menelusuri seluruh lamaran, membaca drawer ID lowongan, dan mengambil detail dari `data-automation` + `window.SEEK_APOLLO_DATA`.
  - **LinkedIn Job Tracker (`/jobs-tracker/`):** Menelusuri stage (`applied`, `interview`, `clicked_apply`, `saved`), deduplikasi dual-DOM, dan mengambil deskripsi lengkap dari `[data-testid="expandable-text-box"]`.
- **Incremental Detail Cache:** Snapshot disimpan di `data/latest.json` (gitignored). Run berikutnya hanya membuka halaman detail untuk lowongan **baru**, sehingga eksekusi harian selesai dalam hitungan detik.
- **Auto-Mapping Wilayah Indonesia (`province_id` / `city_id`):** Jika `TRACKER_ORIGIN` dikonfigurasi dan menyediakan endpoint `/api/regions`, lokasi teks otomatis dipetakan ke ID provinsi & kabupaten/kota Kemendagri (di-cache di `data/regions-cache.json`).
- **Sinkronisasi Anti-Duplikat (`sync:dry` & `sync`):**
  - Pencocokan 3 lapis: URL kanonik -> ID lowongan per portal -> pasangan `company_name + position` ter-normalisasi.
  - Status di tracker tidak pernah diturunkan mundur (hanya maju, misal `APPLIED -> SCREENING` atau `APPLIED -> REJECTED`), deskripsi lama tidak ditimpa, dan deskripsi yang masih kosong otomatis di-backfill dari `latest.json`.
  - Loker **baru** dan backfill deskripsi kosong opsional diterjemahkan & dirapikan ke HTML Bahasa Indonesia standar melalui **Google Gemini API** dengan auto-failover multi-key dari `gemini-keys.json`.
  - LinkedIn hanya disinkronkan jika sudah berada pada stage `applied` atau `interview`.

---

## Prasyarat

1. **Node.js >= 22.12.0**
2. **Google Chrome** terbuka dengan **Remote Debugging aktif**:
   - Buka `chrome://inspect/#remote-debugging` di Chrome lalu aktifkan opsi Remote Debugging.
3. Sudah login secara normal di Chrome pada portal yang ingin ditarik (Glints / Jobstreet / LinkedIn) dan pada aplikasi tracker jika menggunakan fitur `sync`.

---

## Instalasi & Konfigurasi

```bash
npm install
```

Salin `.env.example` menjadi `.env` (opsional jika hanya ingin `npm run pull` ke JSON lokal; wajib jika ingin menggunakan `npm run sync` atau auto-translate Gemini):

```bash
cp .env.example .env
```

Isi variabel sesuai kebutuhan di `.env`:

| Variabel | Wajib? | Deskripsi |
| :--- | :---: | :--- |
| `TRACKER_ORIGIN` | Untuk `sync` | Origin aplikasi Job Tracker (contoh: `https://your-tracker.example.com`) |
| `TRACKER_API_BASE` | Opsional | Override base URL API (default: `${TRACKER_ORIGIN}/api`) |
| `TRACKER_TOKEN` | Opsional | Bearer token manual; jika kosong otomatis mengambil via sesi Chrome |
| `CHROME_WS_URL` | Opsional | Override WebSocket CDP; jika kosong auto-detect dari `DevToolsActivePort` |
| `GEMINI_KEYS_FILE` | Opsional | Override path file JSON daftar Gemini API key (default: `gemini-keys.json`) |
| `EXPECTED_SALARY_MIN` | Opsional | Default ekspektasi gaji minimal IDR saat create (default: `7000000`) |
| `EXPECTED_SALARY_MAX` | Opsional | Default ekspektasi gaji maksimal IDR saat create (default: `8000000`) |

Untuk mengaktifkan auto-translate dengan rotasi multi-key Gemini, salin `gemini-keys.example.json` menjadi `gemini-keys.json` lalu isi daftar key:

```bash
cp gemini-keys.example.json gemini-keys.json
```

```json
{
  "model": "gemini-flash-lite-latest",
  "keys": [
    { "label": "akun-1", "apiKey": "AIzaSy..." },
    { "label": "akun-2", "apiKey": "AIzaSy..." }
  ]
}
```

Jika satu key mencapai batas kuota (`429`) atau tidak valid (`401`/`403`), CLI otomatis berpindah ke key berikutnya tanpa mengulang key yang sudah habis pada sesi yang sama. Jika seluruh key habis, CLI akan berhenti sementara dan memberi pilihan untuk menambah key baru lalu menekan `Enter` (reload & lanjut), `F` (lanjut pakai deskripsi asli), atau `Esc`/`Backspace` (berhenti).

---

## Daftar Perintah CLI

Jalankan `npm run help` kapan saja untuk melihat ringkasan perintah di terminal:

| Perintah | Deskripsi |
| :--- | :--- |
| `npm run help` | Menampilkan panduan singkat seluruh perintah dan flag CLI |
| `npm run pull` | Tarik Glints + LinkedIn + Jobstreet (ambil detail secara incremental) |
| `npm run pull:fast` | Tarik list & update status saja tanpa membuka halaman detail |
| `npm run pull:refresh` | Paksa ambil ulang detail seluruh lowongan yang ada |
| `npm run pull:glints` | Tarik khusus Glints |
| `npm run pull:linkedin` | Tarik khusus LinkedIn Job Tracker |
| `npm run pull:jobstreet` | Tarik khusus Jobstreet Indonesia |
| `npm run sync:dry` | Preview rencana `CREATE` / `UPDATE` / `SKIP` ke Tracker API (read-only) |
| `npm run sync` | Eksekusi auto-translate Gemini + `POST`/`PATCH` ke Tracker API |

### Flag Tambahan

```bash
node src/index.js pull --source=glints --no-details
node src/index.js pull --refresh-details --ws=ws://127.0.0.1:9222/devtools/browser/...
node src/index.js sync --apply --no-translate
```

---

## Struktur Direktori

```text
src/
├── index.js              # Entrypoint tunggal CLI (pull | sync | help)
├── commands/
│   ├── pull.js           # Orkestrasi pull, snapshot, dan diff
│   └── sync.js           # Client Tracker API, anti-duplikat 3 lapis, POST/PATCH
├── extractors/
│   ├── glints.js         # Scraper Glints + JSON-LD JobPosting
│   ├── jobstreet.js      # Scraper Jobstreet Indonesia + Apollo data
│   └── linkedin.js       # Scraper LinkedIn Job Tracker
└── lib/
    ├── browser.js        # Koneksi Chrome CDP lokal (DevToolsActivePort)
    ├── config.js         # Env loader, path terpusat, dan konstanta global
    ├── gemini.js         # Terjemahan & format HTML deskripsi via Gemini API
    ├── regions.js        # Loader/cache wilayah Kemendagri & pencocokan lokasi
    └── shared.js         # Helper & normalizer bersama lintas modul
```

---

## Struktur Output (`data/latest.json`)

Seluruh data hasil tarik disimpan secara lokal di `data/latest.json` (otomatis diabaikan oleh `.gitignore`):

```json
{
  "syncedAt": "2026-12-03T03:47:00.000Z",
  "schemaVersion": "job-application-v1",
  "counts": {
    "glints": 28,
    "linkedin": 3,
    "jobstreet": 7
  },
  "items": [
    {
      "id": "glints:228ce890-...",
      "payload": {
        "company_name": "PT Example Indonesia",
        "position": "Back-End Developer",
        "job_url": "https://glints.com/id/opportunities/jobs/...",
        "source": "Glints",
        "employment_type": "FULL_TIME",
        "location_type": "ON_SITE",
        "province_id": 11,
        "city_id": 159,
        "offered_salary_min": 8000000,
        "offered_salary_max": 10000000,
        "expected_salary_min": 7000000,
        "expected_salary_max": 8000000,
        "salary_currency": "IDR",
        "status": "APPLIED",
        "applied_at": "2026-12-01",
        "deadline_at": null,
        "company_description": null,
        "job_description": "<p>...</p>",
        "personal_notes": null
      },
      "meta": {
        "source": "Glints",
        "jobId": "...",
        "statusRaw": "Chat Dimulai",
        "locationRaw": "Jakarta Selatan, DKI Jakarta",
        "detailsFetchedAt": "2026-12-03T03:20:00.000Z"
      }
    }
  ]
}
```

---

## Privasi & Keamanan

- Folder `data/` (berisi riwayat lamaran pribadi `latest.json` & `regions-cache.json`), berkas `.env`, dan `gemini-keys.json` **wajib tetap berada di `.gitignore`** agar tidak pernah ter-commit ke repositori publik.
- CLI hanya membuka tab sementara di Chrome lokal lalu menutup tab tersebut dan memanggil `browser.disconnect()` tanpa menutup browser kamu.
