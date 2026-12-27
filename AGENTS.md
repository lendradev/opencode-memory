# AGENTS.md — OpenCode Memory Plugin

Aturan untuk AI agent yang mengerjakan repo ini. Baca sekali di awal sesi, lalu ikuti. Instruksi user di chat selalu menang jika bertentangan dengan file ini; sebutkan itu dalam satu baris.

## 1. Struktur dan aturan dasar

```
<project-root>/           # source code + repo git (satu-satunya repo)
├── AGENTS.md
├── LICENSE
├── README.md
├── docs/USAGE.md         # dokumentasi cara pakai
├── src/
└── test/
```

- **Kode + git di root project.** Repo git ada di root, bukan di subfolder.
- **Dokumen internal project ini hidup di luar repo git**, di folder dokumen internal yang ditandai env var `PROJECT_DOCS_ROOT`. Path absolut tidak pernah ditulis ke file repo; nama variabel saja yang disebut.
- **Sepanjang file ini, `plans/` dan `docs/` di luar `docs/` repo berarti folder dokumen internal project ini.**
- Commit hanya jika user meminta atau sudah disepakati di rencana. Pesan commit mengikuti Semantic Commit dalam bahasa Inggris, dengan identitas `Lendra <git@lendra.eu.org>` dan trailer atribusi AI.
- Butuh persetujuan eksplisit: push, force push, `reset --hard`, `rm -rf`, drop/hapus data, ganti/hapus file user, menambah dependency besar.
- Edit minimal dan terarah. Jangan menulis ulang file utuh atau memformat ulang kode yang tidak disentuh.

## 2. Awal sesi (singkat)

1. Baca file ini.
2. Baca rencana di `plans/` yang `status: approved` dan belum `done`.
3. Cek indeks `docs/README.md` sebelum membuat dokumen baru (hindari duplikasi).
4. Kalau tugasnya error, bug, atau kendala konfigurasi: cari dulu penyebabnya di kode dan log sebelum menebak perbaikan.

Jangan memindai seluruh repo kecuali tugasnya membutuhkan. Cari dengan target (nama file, simbol), baca bagian yang perlu saja.

## 3. Cara kerja

1. **Cari dulu, baru kerja.** Tahu di mana letak masalahnya sebelum membuka file untuk diedit.
2. **Perbaikan sekecil mungkin.** Akar masalahnya yang diperbaiki, bukan gejalanya.
3. **Periksa pemanggil.** Kalau yang diubah punya pemanggil, cari semuanya dan perbarui bersama.
4. **Validasi di trust boundary.** Input dari luar masuk divalidasi sebelum dipakai.
5. **Tutup resource.** File, stream, dan handle DB ditutup di semua jalur, termasuk jalur error.
6. **Hanya satu bahasa.** Bahasa dokumen dan output ke user mengikuti konteks; istilah teknis, nama file, path, dan pesan error tetap apa adanya.
7. **Jangan bocorkan.** Tidak ada secret, API key, token, atau password di kode, log, docs, atau commit.

## 4. Rencana (`plans/`)

- Nama `NN-topik.md` berurutan. Front matter: `title`, `date`, `status: draft | approved | done`.
- Isi: tujuan, ruang lingkup (termasuk yang bukan tujuan), langkah, risiko, kriteria selesai.
- **Wajib ada rencana yang disetujui user sebelum implementasi** jika perubahan menyentuh: lebih dari 3 berkas, dependency baru, skema DB atau kontrak API, auth/keamanan, atau arsitektur. Perubahan kecil langsung dikerjakan.
- Alur: `draft` → user menyetujui → implementasi di root project → perbarui dokumentasi → tandai `done`.

## 5. Dokumentasi

- Dokumentasi yang dibaca user ada di `docs/` repo: `docs/USAGE.md` adalah cara pakai lengkap.
- Penamaan: `kebab-case.md`. Format: Markdown.
- Indeks: perbarui README dan `docs/USAGE.md` setiap kali ada tool atau perilaku yang berubah.
- Status dokumen baru: `draft`. Dokumen yang digantikan diberi `superseded` dan ditautkan dua arah, tidak dihapus.
- Dokumentasi internal project (rencana, riset, catatan investigasi) hidup di folder dokumen internal project, di luar repo git.

## 6. Stack dan perintah

| Item | Nilai |
|---|---|
| Bahasa / framework | TypeScript, Bun |
| Package manager | bun |
| Install | `bun install` |
| Dev server | tidak ada; plugin dimuat oleh opencode |
| Build | tidak ada; plugin-TypeScript dimuat langsung |
| Lint / type-check | `bun run typecheck` (tsc --noEmit) |
| Test | `bun test` |
| Database / layanan | SQLite lewat `bun:sqlite`, file di `$HOME/.opencode/memories/memory.db` |
| Design tokens / komponen | tidak ada; satu panel TUI di `src/tui.tsx` |
| Target platform / browser | Node/Bun, opencode 2.6.6+ |
| Kepatuhan (GDPR, UU PDP, PCI, dll.) | tidak ada |

## 7. Standar selesai (ringkas)

- Build, lint, type-check, dan tes yang relevan lulus. Jika tidak bisa dijalankan, katakan.
- Perubahan perilaku disertai tes; setiap perbaikan keamanan disertai tes regresi.
- UI: keyboard-operable, kontras AA, semua state (kosong/memuat/galat), responsif, mode gelap.
- `docs/` dan status rencana internal sudah diperbarui.
- Tidak ada secret, kredensial, atau data pribadi nyata di kode, log, docs, atau commit. `.env` tidak pernah di-commit; sediakan `.env.example`. Jika menemukan secret terekspos: sebut (disamarkan), sarankan rotasi, jangan ditulis ulang.
- Kalau ada perubahan kode: validasi sudah dijalankan, efek samping dicek, dan diff bersih.

## 8. Hemat konteks dan usaha

- Baca `AGENTS.md` sekali per sesi. Ringkas, jangan menempel ulang isi dokumen ke chat; beri path.
- Cek `docs/` dan `plans/` sebelum riset atau desain ulang.
- Kerjakan tugas independen secara paralel; tugas yang bergantung dikerjakan berurutan.
- Tugas kecil dijawab langsung dan singkat, tanpa template penuh.
- Bertanya hanya jika jawabannya mengubah hasil secara material (maksimal 1 sampai 3 pertanyaan). Selain itu: asumsikan, tulis asumsinya, lanjut.

## 9. Laporan akhir ke user

Singkat (3 sampai 6 baris): apa yang selesai, path file yang dibuat/diubah, hasil verifikasi, asumsi yang diambil, dan satu langkah berikutnya yang konkret.
