# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).

## Unreleased

Diff:
[`0.1.7...HEAD`](https://github.com/aviatesk/obsidian-sonar/compare/0.1.7...HEAD)

### Changed

- Models are now stored in the Hugging Face cache (`~/.cache/huggingface/hub/`
  by default), which llama.cpp has used for `-hf` downloads since March 2026
  (ggml-org/llama.cpp#20775). Models downloaded by Sonar and by a recent
  `llama-server -hf` or `llama download` are now shared. Sonar loads models by
  path, so older llama.cpp builds keep working; only the sharing of downloads
  needs a recent build. Models in the previous location
  (`~/Library/Caches/llama.cpp/` on macOS) are no longer used and are downloaded
  again on first use; the old files can be deleted.

- Default chat model updated from Qwen3.5-9B to Qwen4-35B-A3B
  (`unsloth/Qwen4-35B-A3B-GGUF`,
  `UD-IQ4_XS/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf`). It is a
  mixture-of-experts model with about 3B active parameters per token, so it
  generates quickly, but it needs about 21 GB of GPU memory. The download is 32
  GB in two parts: the model (20.5 GB) and its n-gram table (11.5 GB), which
  llama.cpp reads from disk as needed. It needs a llama.cpp build that supports
  Qwen4. On machines with less memory, set a smaller model in Settings → Sonar.

- Models split into several GGUF files (`<name>-00001-of-00002.gguf`) can now be
  used: set the first part as the model file, and Sonar downloads all parts.

### Fixed

- An interrupted model download no longer leaves a truncated file that is
  treated as a cached model. The download is resumed on the next attempt.

## 0.1.7

Diff:
[`0.1.6...0.1.7`](https://github.com/aviatesk/obsidian-sonar/compare/0.1.6...0.1.7)

### Added

- Related Notes View now uses the editor's text selection as the search query
  when in auto-follow mode. Works in both editing and reading modes; clearing
  the selection returns to the existing context-following behavior. A small
  "from selection" badge is shown next to the query header while a selection
  drives the query. For selection-driven queries the token budget is widened
  from `maxQueryTokens` to the embedder's actual context window (`n_ctx`
  reported by llama-server's `/props` endpoint), so an explicit selection can
  use the full model context.
- Related Notes View toggle button (and matching `Include title in query`
  setting) for prepending the active note's title to the search query. The title
  is included by default, matching previous behavior.

### Changed

- Frontmatter is now always stripped from the active note before building the
  related notes search query, so YAML fields no longer leak into the query when
  the cursor or viewport is near the top of a note. To include frontmatter
  content in the query, select it explicitly.

- Default chat model updated from Qwen3-8B to Qwen3.5-9B
  (`unsloth/Qwen3.5-9B-GGUF`). Users may need to upgrade llama.cpp to the latest
  version for Qwen3.5 support.

## 0.1.6

Diff:
[`0.1.5...0.1.6`](https://github.com/aviatesk/obsidian-sonar/compare/0.1.5...0.1.6)

### Added

- Vault context file support: specify a markdown file in settings to provide
  context about your vault (structure, conventions, preferences) to the chat
  assistant via the system prompt.
- Related Notes View now follows audio playback position. As audio plays, the
  view automatically updates based on the transcription segment at the current
  timestamp, similar to how PDF page following works.
- The chat `search_vault` tool exposes `exclude_folder` so the model can exclude
  specific folders from results.

## 0.1.5

Diff:
[`0.1.4...0.1.5`](https://github.com/aviatesk/obsidian-sonar/compare/0.1.4...0.1.5)

### Changed

- Added folder auto-suggest to the "Extension tools folder" path setting.
- Replaced the "Excluded paths" textarea with a list UI where each entry has a
  remove button and new paths can be added via folder auto-suggest input.
- Setting UI text is now copyable.

## 0.1.4

Diff:
[`0.1.3...0.1.4`](https://github.com/aviatesk/obsidian-sonar/compare/0.1.3...0.1.4)

### Added

- Related Notes View now follows the current page when viewing PDFs. Scrolling
  to a different page automatically updates the related notes view based on that
  page's content.

## 0.1.3

Diff:
[`0.1.2...0.1.3`](https://github.com/aviatesk/obsidian-sonar/compare/0.1.2...0.1.3)

### Changed

- Sonar now auto-disables tools when chat model doesn't support tool calling.
  The model's capabilities are detected via llama.cpp's `/props` endpoint at
  initialization. (Fixed https://github.com/aviatesk/obsidian-sonar/issues/44)

## 0.1.2

Diff:
[`0.1.1...0.1.2`](https://github.com/aviatesk/obsidian-sonar/compare/0.1.1...0.1.2)

### Fixed

- Fixed chat view input box being hidden behind status bar in default theme
  (Fixed https://github.com/aviatesk/obsidian-sonar/issues/45)

## 0.1.1

Diff:
[`0.1.0...0.1.1`](https://github.com/aviatesk/obsidian-sonar/compare/0.1.0...0.1.1)

### Changed

- Improve agent loop to skip tool execution when context budget is exhausted
- Improve `read_file` to guide the model to use retrieved content directly
  without further tool calls
- Restrict `edit_note` to explicit editing requests only

## 0.1.0

Initial public release.

See [README](./README.md) for installation and usage instructions.
