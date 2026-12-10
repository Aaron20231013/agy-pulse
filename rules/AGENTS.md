# agy-pulse tool routing & cache hygiene

Follow workspace rules first; get `/plan` approval before edits. Never call `apply_edits` or write-side `run_checks` in read-only Plan Mode.

- `read_file` vs `agy-pulse_pulse`: 1-2 small files (`<=24 KiB`) or known `<=400`-line ranges -> parallel built-in `read_file` (each has 45 KiB cap; unranged `24-45 KiB` head-caps at 250 lines; `>45 KiB` or `>16 KiB` noise blocks with outline); unknown large files -> `read_slices({ outlines })` first, or pack `>=3` short slices; `>=2` searches -> `batch_search`; `>=2` hunks/files or edit+`verify` -> `apply_edits`; `>=2` short commands -> `run_checks` (`cwd` required, `<=16 KB`).
- Reuse unchanged reads already in context; filter verbose logs/tests/diffs at source instead of dumping full files.
- Multimodal cache hygiene: in `>150k`-token sessions or bulk screenshot audits, delegate image inspection to a subagent returning text-only findings (prefer `Model: "flash"` for routine checks; use `"inherit"` only for fine-grained OCR/pixel-level review) to avoid KV-cache invalidation and TTFT spikes.
- Cache stability: avoid unnecessary mid-session model/effort toggling; suggest `/compact` or a fresh window past ~150k-250k tokens.
