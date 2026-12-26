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
cocok. Ranking: relevansi bm25 + recency (half-life 60 hari) + reinforcement
pakai (0.15/use, cap 1.5).

### `memory_forget`

Menghapus satu memori.

```json
{ "id": "8f3a..." }
```

Mengembalikan `Removed <id>.` atau `No memory with id <id>.`

Memori yang salah lebih buruk daripada tidak ada memori. Kalau sebuah temuan
ternyata keliru, hapus — jangan dibiarkan.

## 5. Yang disuntik ke prompt

Tiap request ke model, plugin menambah satu bagian `## Memory` ke system
prompt, berisi maksimal 6 memori yang paling relevan dengan pesan user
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
4. **Forget** kalau memori ternyata keliru.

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
  { name: "memory_forget", input: { id: "uuid" } },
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
- `aimem feedback <id> useful` → `memory_write` dengan `kind: "lesson"` (tulis
  pembelajarannya sebagai memori baru)

Format entri tetap sama: judul satu kalimat, body berisi detail, tag 2-5.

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
