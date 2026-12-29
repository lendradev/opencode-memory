# opencode-memory

Plugin memory untuk opencode. Dua lapis memori dalam **satu file SQLite**:
memori jangka pendek (working notes yang agent tulis sendiri, TTL hitungan jam)
dan memori jangka panjang (fakta/pelajaran yang bertahan berbulan-bulan, TTL
bertahun). Plugin menyuntik ringkasan memori ke prompt tiap turn, memberi
agent tool untuk menulis/membaca/menghapus memorinya sendiri, dan menampilkan
statistik memori di sidebar TUI.

Dokumentasi lengkap cara pakai: [`docs/USAGE.md`](docs/USAGE.md).

## Ringkas

| | |
|---|---|
| File memori | `$HOME/.opencode/memories/memory.db` (SQLite + FTS5) |
| Short tier | working notes, 12 jam |
| Long tier | fakta & pelajaran, 365 hari |
| Knowledge (`fact`, `lesson`, `decision`, `procedure`, `cache`) | minimal 7 hari, apa pun tier-nya |
| Habit (`habit`) | instruksi kerja yang ikut(task), minimal 7 hari, body dipotong 240 karakter |
| Scope | project id opencode (hash lokasi workspace) |
| Tool | `memory_guides`, `memory_habit`, `memory_write`, `memory_recall`, `memory_feedback`, `memory_forget` |
| Tool bulk | `memory_write_bulk`, `memory_feedback_bulk`, `memory_forget_bulk` |

## Pasang

```bash
git clone https://github.com/lendradev/opencode-memory.git \
  ~/.config/opencode/plugins/opencode-memory
cd ~/.config/opencode/plugins/opencode-memory && bun install
```

Daftarkan di dua tempat, karena plugin punya dua entrypoint:

```json
// ~/.config/opencode/opencode.json
{ "plugins": [{ "package": "<plugin-dir>" }] }

// ~/.config/opencode/cli.json
{ "plugins": [{ "package": "<plugin-dir>" }] }
```

`<plugin-dir>` = folder tempat plugin dipasang, absolute path di mesin itu.

`opencode.json` → tool + injeksi prompt. `cli.json` → panel sidebar.

Restart opencode.

## Develop

```bash
bun install
bun test          # 62 test
bun run typecheck # tsc --noEmit
```

## Lisensi

MIT
