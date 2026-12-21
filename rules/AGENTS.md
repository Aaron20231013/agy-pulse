# agy-pulse tool routing & cache hygiene

Follow workspace rules first; get `/plan` approval before edits. Never call `apply_edits` or write-side `run_checks` in read-only Plan Mode.

- `read_file` vs `agy-pulse_pulse`: 1-2 small files (`<=24 KiB`) or known `<=400`-line ranges -> parallel built-in `read_file` (each has 45 KiB cap; unranged `24-45 KiB` head-caps at 250 lines; `>45 KiB` or `>16 KiB` noise blocks with outline); unknown large files -> `read_slices({ outlines })` first, or pack `>=3` short slices; `>=2` searches -> `batch_search`; `>=2` hunks/files or edit+`verify` -> `apply_edits`; `>=2` short commands -> `run_checks` (`cwd` required). Keep automatic output budgets (<=10000 UTF-8 bytes). Larger explicit `maxChars` up to 16000 may trigger host truncation.
- Reuse unchanged reads already in context; filter verbose logs/tests/diffs at source instead of dumping full files.
- Subagent cache hygiene: delegate routine read-only log/code scans and bulk or `>150k`-token image checks to subagents returning concise text findings with `Model: "flash"` (use `"inherit"` only for complex reasoning or pixel-level OCR), keep batches and slice output bounded, and avoid letting a long serial subagent (`>3-4 min`) expire a warm high-context main session.
- Cache stability: avoid unnecessary mid-session model/effort toggling; suggest `/compact` or a fresh window past ~150k-250k tokens.
