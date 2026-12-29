# Cara Pakai opencode-memory

Dokumentasi lengkap untuk agent dan manusia.

## 1. Konsep

Plugin menyimpan dua lapis memori dalam **satu file** (`$HOME/.opencode/memories/memory.db`):

| Tier | Untuk apa | TTL default |
|---|---|---|
| `short` | Working notes: rencana jalan, path yang sudah dicari, pertanyaan terbuka | 12 jam |
| `long` | Fakta yang bertahan: API sebuah library, layout project, hasil scan yang mahal | 365 hari |

**Semua memori punya TTL.** Tidak ada memori abadi. Seekor memori yang tidak
pernah dipanggil akan kedaluwarsa dan dihapus dari file. Yang membuat memori
bertahan adalah **dipakai**, bukan flag: setiap kali memori ditemukan,
tenggat waktunya digeser ke depan sebesar TTL-nya.

## 2. Tier, kind, dan TTL

`kind` menentukan lifetime minimum, karena knowledge outlive task:

| `kind` | Untuk apa | TTL minimum |
|---|---|---|
| `note` | Catatan kerja sementara | ikut tier (12 jam di short) |
| `fact` | Fakta tentang sistem, API, konfigurasi | 7 hari |
| `lesson` | Pelajaran dari kesalahan | 7 hari |
| `decision` | Keputusan beserta alasannya | 7 hari |
| `procedure` | Langkah yang bisa diulang | 7 hari |
| `cache` | Hasil pemeriksaan yang mahal (mis. OSV scan) | 7 hari |

TTL final = `max(ttl_hours, minimum kind, default tier)`.

Contoh: `memory_write` dengan `tier: "short"`, `kind: "fact"` → TTL 7 hari,
bukan 12 jam. `tier: "long"`, `kind: "note"` → TTL 365 hari.

## 3. Scope: supaya tidak salah sasaran

Setiap memori punya `project_id`. Scope diambil dari `location.project.id`
opencode, yang merupakan hash dari lokasi workspace. Dua project dengan lokasi
berbeda punya id berbeda, jadi memori satu project tidak pernah muncul di
project lain.

`scope: "global"` (hanya untuk tier `long`) menaruh memori di scope global:
memo itu tersaji di semua project. Pakai ini hanya untuk fakta yang berlaku
di mana saja — hasil OSV scan sebuah package, misalnya.

Query selalu: `WHERE project_id = <project ini> OR project_id = 'global'`.

## 4. Tool

Ada tool tunggal dan tool bulk. Tool tunggal untuk satu memori, tool bulk
untuk banyak memori sekaligus — batch masuk satu transaksi.

| Tool | Untuk |
|---|---|
| `memory_guides` | membaca cara pakai plugin ini |
| `memory_habit` | melihat habit yang ikut dengan task |
| `memory_write` | menyimpan satu memori |
| `memory_write_bulk` | menyimpan banyak memori sekaligus |
| `memory_recall` | mencari memori |
| `memory_feedback` | melaporkan hasil satu memori |
| `memory_feedback_bulk` | melaporkan hasil banyak memori |
| `memory_forget` | menghapus satu memori |
| `memory_forget_bulk` | menghapus banyak memori sekaligus |

### `memory_guides`

Membaca cara pakai plugin ini. Isinya kebijakan yang diimplementasikan tool:
kapan recall, kapan write, tier dan kind mana yang dipakai, apa yang dicari
ranking, dan bagaimana feedback mengubahnya.

```json
{ "topic": "tiers" }
```

| Field | Wajib | Arti |
|---|---|---|
| `topic` | tidak | `workflow` (default), `tiers`, `scope`, `search`, `feedback`, `habits`, `bulk`, `all` |

Topic yang tidak dikenal jatuh ke `workflow` — bagian yang paling dibutuhkan
pertama.

### `memory_habit`

Melihat habit yang ikut dengan task: instruksi singkat cara kerja.

```json
{ "query": "commit the branch" }
```

| Field | Wajib | Arti |
|---|---|---|
| `query` | tidak | Task-nya, untuk melihat habit mana yang cocok. Kosongkan untuk semua. |

Habit otomatis disuntik ke prompt setiap request yang cocok, sebelum blok
memory. Yang bawaan:

| Habit | Kapan | Isi |
|---|---|---|
| Memory loop | selalu | Recall dulu sebelum kerja mahal yang pernah dikerjakan, tulis hanya yang mahal dipelajari, tutup loop dengan feedback |
| Light task | task ringan | Task ringan dijawab lalu berhenti — tidak ada write, tidak ada feedback, tidak ada cleanup |
| Git workflow | task menyebut git | Branch, commit semantic message, jangan push tanpa diminta |
| Verify before done | task menyebut fix/bug/test/build | Jangan bilang selesai tanpa tool result setelah edit terakhir |

Maksimal tiga habit per request, totalnya dibatasi 600 karakter. Habis itu
habit yang paling tidak cocok dibuang.

Menulis habit sendiri: memori dengan `kind: "habit"`. Title-nya nama
habitnya, body-nya instruksinya, tags-nya kata yang membuatnya cocok.

```json
{
  "title": "Run the OSV gate first",
  "body": "Never install before the OSV scan passes.",
  "tier": "long",
  "kind": "habit",
  "tags": ["osv", "install"]
}
```

Body habit dipotong 240 karakter, jadi instruksi yang butuh paragraf bukan
habit — itu dokumen yang biayanya dibayar tiap request.

### `memory_write`

Menyimpan satu memori.

```json
{
  "title": "OSV scan: modernc.org/sqlite",
  "body": "v1.62.0, no advisory reported. Do not rescan.",
  "tier": "long",
  "kind": "cache",
  "tags": ["osv", "sqlite"],
  "scope": "global",
  "ttl_hours": 8760
}
```

| Field | Wajib | Arti |
|---|---|---|
| `title` | ya | Satu baris, nama memory itu |
| `body` | ya | Isi memory: fakta, temuan, atau catatan |
| `tier` | tidak | `short` (default) atau `long` |
| `kind` | tidak | `note` (default), `fact`, `lesson`, `decision`, `procedure`, `cache` |
| `tags` | tidak | Kata yang akan dipakai pencarian berikutnya |
| `ttl_hours` | tidak | Menimpa TTL; minimum kind tetap berlaku |
| `scope` | tidak | `project` (default) atau `global` (tier `long` saja) |

Kalau memori dengan isi yang sama sudah ada, tool mengembalikan
`Already remembered as <id>. Nothing was written twice.` — tidak ada duplikat.

### `memory_recall`

Mencari memori.

```json
{ "query": "sqlite osv", "tier": "long", "limit": 5 }
```

| Field | Wajib | Arti |
|---|---|---|
| `query` | tidak | Kata kunci. Kosongkan untuk melihat memori terbaru |
| `tier` | tidak | `short` atau `long`; kosongkan untuk keduanya |
| `limit` | tidak | Default 5, maksimum 20 |

Output:

```
- [long] OSV scan: modernc.org/sqlite (2026-12-26) id=8f3a...
  v1.62.0, no advisory reported. Do not rescan.
```

**`id` selalu ada di baris output.** `memory_forget` butuh id itu, dan agent
yang tidak bisa mendapatkan id tidak bisa menghapus memori yang salah.

Pencarian: FTS5 dengan token `porter unicode61` (cocok kata utuh), dengan
fallback trigram (cocok substring ≥3 karakter) kalau tidak ada kata utuh yang
cocok.

Ranking: `relevansi bm25 + recency (half-life 60 hari) + reinforcement pakai
(0.15 per pakai, half-life 45 hari, cap 12) + bobot feedback (half-life 90
hari)`.

Cap reinforcement sengaja tinggi (12, bukan 1.5). Dengan cap rendah, item
yang dipanggil 20 kali skornya sama dengan item yang dipanggil 10 kali —
sinyal "ini terus berguna" hilang, dan memori yang salah bisa tetap di ranking
atas hanya karena sering muncul. Cap 12 membuat reinforce berarti, tapi
pakai tidak pernah mengalahkan kecocokan itu sendiri.

### `memory_feedback`

Melaporkan bagaimana sebuah memori berakhir. Ini yang membuat memori membaik
seiring waktu: memori yang salah didemoti, bukan dibiarkan menduduki ranking.

```json
{ "id": "8f3a...", "outcome": "corrected", "correction": "the parser lives in internal/parser" }
```

| Field | Wajib | Arti |
|---|---|---|
| `id` | ya | Id memori yang diberiumasukan |
| `outcome` | ya | `useful`, `dead_end`, atau `corrected` |
| `correction` | tidak | Jawaban yang benar, saat outcome `corrected`. Dicatat di balasan tool, **tidak** disimpan di store — tulis jawaban yang benar sebagai memori baru. |

| Outcome | Efek |
|---|---|
| `useful` | menaikkan bobot +1.0 |
| `dead_end` | menurunkan bobot -1.0 |
| `corrected` | menurunkan bobot -3.0, menandai memori sebagai dikoreksi, dan **mengubah TTL-nya jadi 7 hari** |

Bobot koreksi menua: semakin lama sejak dikoreksi, semakin kecil pengaruhnya,
karena dunia bisa sudah berubah dan memorinya bisa jadi benar lagi. TTL 7 hari
memastikan memori yang dikoreksi tidak langsung kedaluwarsa — tapi juga tidak
bertahan tahun di posisi lamanya.

**Field `correction` tidak disimpan.** Store menyimpan demotasi dan TTL
pendek, bukan teks koreksinya. Kalau jawaban yang benar itu penting, tulis
sebagai memori baru (`kind: "fact"`) — itu yang dibaca sesi berikutnya.

### `memory_forget`

Menghapus satu memori.

```json
{ "id": "8f3a..." }
```

Mengembalikan `Removed <id>.` atau `No memory with id <id>.`

Memori yang salah lebih buruk daripada tidak ada memori. Kalau sebuah temuan
ternyata keliru, hapus — jangan dibiarkan.

### Tool bulk

Tiga tool bulk: satu untuk menulis banyak memori sekaligus, satu untuk
menghapus banyak, satu untuk melaporkan hasil banyak memori. Alasan_existsnya:
agent yang menemukan lima fakta memanggil tool ini **satu kali**, bukan lima
kali — seluruh batch masuk dalam **satu transaksi**, jadi biayanya satu
tulis, bukan satu per memori.

#### `memory_write_bulk`

```json
{
  "items": [
    { "title": "OSV scan: modernc.org/sqlite", "body": "v1.62.0, no advisory", "tier": "long", "kind": "cache", "scope": "global" },
    { "title": "layout project", "body": "parser lives in internal/parser", "tier": "long", "kind": "fact" }
  ]
}
```

| Field | Wajib | Arti |
|---|---|---|
| `items` | ya | Array item; tiap item punya field yang sama dengan `memory_write` |

Hasilnya:

```
Stored 2 memories in one transaction.
- 8f3a...
- 91c2...
- 4d7b... was already remembered, not written again
```

Item yang sudah ada tidak ditulis dua kali — dan deteksi duplikat juga
berjalan di dalam satu batch, jadi dua item yang sama-sama dalam batch itu
tidak dua-dua masuk.

#### `memory_forget_bulk`

```json
{ "ids": ["8f3a...", "91c2...", "no-such-id"] }
```

Hasilnya:

```
Removed 2 memories in one transaction.
1 id was not found.
```

Id yang tidak ada tidak menghentikan sisa batch.

#### `memory_feedback_bulk`

```json
{
  "items": [
    { "id": "8f3a...", "outcome": "useful" },
    { "id": "91c2...", "outcome": "corrected", "correction": "the parser lives in internal/parser" }
  ]
}
```

Hasilnya:

```
Recorded 2 outcomes in one transaction.
- 8f3a...: 1
- 91c2...: -3
```

Id yang tidak ada dilaporkan balik (`no memory with that id`) tanpa
menghentikan sisa batch. Efek tiap outcome sama dengan `memory_feedback`
tunggal: `useful` +1.0, `dead_end` -1.0, `corrected` -3.0 dan TTL item jadi
7 hari.

## 5. Yang disuntik ke prompt

Tiap request ke model, plugin menambah dua bagian ke system prompt.

**Habit** dulu, karena itu cara kerja sebelum isi:

```
## Habits

- Memory loop: Recall before work that was done before and cost something. Write only what was expensive to learn. Close the loop with feedback.
- Git workflow: Git: work on a branch, commit with a semantic message, and never push without being asked.
```

Baris `## Habits` hanya muncul kalau ada habit yang cocok. Maksimal tiga
baris, 600 karakter total.

Lalu **memori** — maksimal 6 memori yang paling relevan dengan pesan user
terakhir:

```
## Memory

- [mem] OSV scan: modernc.org/sqlite: v1.62.0, no advisory reported. Do not rescan…
- [note] plan in progress: read the schema first before touching the query
```

`[mem]` = tier long, `[note]` = tier short. Penanda itu supaya model tahu
mana yang berlaku besok dan mana yang hanya untuk sekarang.

Query untuk injection adalah **pesan user terakhir**, jadi memori yang
disuntikkan adalah yang relevan dengan apa yang sedang ditanyakan.

## 6. Panel sidebar

Satu baris di footer sidebar:

```
🧠 12 mem · 3 note · 84K
```

`mem` = item tier long yang belum kedaluwarsa, `note` = tier short, angka
terakhir = ukuran file. Panel read-only: ia membuka file yang sama tanpa
menulis, jadi tidak bisa lock tulisan server.

## 7. Kapan recall, kapan write

Aturan praktis untuk agent:

1. **Recall dulu** sebelum operasi mahal yang pernah dikerjakan:
   scan dependensi, baca API docs, cari file besar, jalankan test suite
   panjang. Kalau memory-nya ada, pakai — jangan ulangi.
2. **Write setelah** finding yang mahal selesai. `tier: "long"`,
   `kind: "cache"`, `scope: "global"` kalau faktanya berlaku lintas project.
3. **Write note** kalau sedang jalan dan perlu ingat sesuatu 12 jam ke depan:
   rencana, path yang sudah dicek, pertanyaan yang belum terjawab.
4. **Feedback** kalau sebuah memori ternyata berguna (`useful`), lead
   nowhere (`dead_end`), atau salah (`corrected`). Memory yang salah lebih
   buruk daripada tidak ada memori — laporkan, jangan dibiarkan.
5. **Forget** kalau memori sudah tidak berlaku sama sekali.
6. **Bulk** kalau lebih dari satu memori berubah: `memory_write_bulk`,
   `memory_forget_bulk`, `memory_feedback_bulk`. Satu panggilan, satu
   transaksi — lebih murah daripada tool tunggal yang dipanggil berulang.

## 8. Integrasi ke skill pack atau agent lain

Plugin ini bukan MCP — tidak ada server MCP yang perlu dijalankan. Yang
dibutuhkan agent lain hanya nama tool dan bentuk inputnya.

### Daftarkan tool

```ts
const tools = [
  {
    name: "memory_recall",
    input: { query: "string", tier: '"short" | "long"', limit: "number" },
    // -> "- [long] title (date) id=uuid\n  body"
  },
  {
    name: "memory_write",
    input: {
      title: "string",
      body: "string",
      tier: '"short" | "long"',
      kind: '"note" | "fact" | "lesson" | "decision" | "procedure" | "cache"',
      tags: "string[]",
      ttl_hours: "number",
      scope: '"project" | "global"',
    },
    // -> "Stored as <uuid> in the <tier> tier."
  },
  {
    name: "memory_forget",
    input: { id: "uuid" },
  },
  {
    name: "memory_feedback",
    input: {
      id: "uuid",
      outcome: '"useful" | "dead_end" | "corrected"',
      correction: "string",
    },
    // -> "Recorded corrected on <id>. Its net feedback is now -3. Correction noted: ..."
  },
  {
    name: "memory_write_bulk",
    input: { items: "Array<{ title, body, tier, kind, tags, ttl_hours, scope }>" },
    // -> "Stored 2 memories in one transaction.\n- <uuid>\n- <uuid>"
  },
  {
    name: "memory_forget_bulk",
    input: { ids: "string[]" },
    // -> "Removed 2 memories in one transaction."
  },
  {
    name: "memory_feedback_bulk",
    input: { items: "Array<{ id, outcome, correction }>" },
    // -> "Recorded 2 outcomes in one transaction.\n- <id>: 1"
  },
]
```

### Kalau pakai MCP (untuk agent di luar opencode)

Tool ini hidup di dalam plugin opencode, jadi tidak bisa dipanggil sebagai
MCP. Kalau agent lain butuh akses yang sama, dua jalan:

- **Dalam opencode**: pakai `memory_recall` / `memory_write` langsung.
- **Di luar opencode**: pakai store yang ada (`aimem`), atau expose file
  SQLite ini read-only lewat query SQL biasa:

```bash
sqlite3 ~/.opencode/memories/memory.db \
  "SELECT tier, kind, title, body FROM items WHERE expires_at > unixepoch() AND project_id = 'global' LIMIT 10"
```

### Skill pack devcode

Aturan "recall dulu" di `agentic-memory.md` dan `aimem-knowledge-rule.md` bisa
diarahkan ke tool ini:

- `aimem recall "<query>" --scope all` → `memory_recall({ query: "<query>" })`
- `aimem remember "<title>" --body "<detail>"` → `memory_write({ title, body, tier: "long", kind: "fact" })`
- `aimem feedback <id> useful` → `memory_feedback({ id, outcome: "useful" })`
- `aimem feedback <id> dead_end` → `memory_feedback({ id, outcome: "dead_end" })`
- `aimem feedback <id> corrected --correction "..."` →
  `memory_feedback({ id, outcome: "corrected", correction: "..." })`

Format entri tetap sama: judul satu kalimat, body berisi detail, tag 2-5.

Perbedaan penting dari `aimem`: di sini `useful` dan `dead_end` **langsung
menggeser ranking**, dan `corrected` juga mengubah TTL memori jadi 7 hari.
Jadi `aimem feedback` tidak sekadar catatan historis — di sini itu menjadi
sinyal yang dipakai.

### Untuk agent yang menulis plugin sendiri

```ts
import type { Plugin } from "@opencode/plugin"

export const myPlugin: Plugin.Plugin = {
  id: "my-plugin",
  async setup(ctx) {
    // ctx.location.project.id - hash lokasi workspace, scope untuk memory
    // ctx.session.hook("context", ...) - tempat menyuntik konteks ke prompt
    // ctx.tool.transform((editor) => editor.add(...)) - mendaftarkan tool
    // ctx.ui.slot({ append: "sidebar.footer" }) - panel TUI
  },
}
```

## 9. Env var

| Variabel | Default | Arti |
|---|---|---|
| `OPENCODE_MEMORY_PATH` | `$HOME/.opencode/memories` | Folder tempat file memori berada |

## 10. Yang tidak ada (sengaja)

- Embedding / vector search. FTS5 + trigram cukup, dan tidak perlu model
  eksternal yang menambah dependensi.
- Sinkronisasi antar mesin.
- Panel TUI interaktif. Counter-nya read-only.
- Integrasi ke store `aimem` yang sudah ada. Plugin ini punya file sendiri,
  jadi store yang sudah ada tidak tersentuh.
- Memori abadi. Semua item punya TTL; yang dipakai tetap hidup, yang tidak
  dipakai dibersihkan.
