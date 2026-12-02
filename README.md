# Sonora

[![Checks](https://github.com/DicksonWu654/sonora/actions/workflows/checks.yml/badge.svg)](https://github.com/DicksonWu654/sonora/actions/workflows/checks.yml) · [MIT license](LICENSE) · [Latest release](https://github.com/DicksonWu654/sonora/releases/latest)

Click text on a web page and hear it read aloud with a natural, local voice. Sonora works in **Brave and Chrome**, including Google Docs paragraphs and tables, and highlights each spoken word directly on the page. Pause, switch voices, jump to another passage, or listen at **1×–3× without changing the voice's pitch**.

Speech runs on your computer with Kokoro 82M. There is no subscription, API key, or cloud speech service. You can also turn PDF, EPUB, TXT, and Markdown books into downloadable MP3s and a private podcast feed.

## Install in four steps

1. Install [Node.js 22 or newer](https://nodejs.org/en/download) and [uv](https://docs.astral.sh/uv/getting-started/installation/). These are one-time prerequisites; Sonora installs Python and the voice model for you.
2. [Download the latest Sonora ZIP](https://github.com/DicksonWu654/sonora/releases/latest/download/Sonora.zip), then extract it to a folder you will keep.
3. Start **Start Sonora.bat** on Windows, **Start Sonora.command** on an Apple Silicon Mac, or run **Start Sonora.sh** on Linux. The first launch downloads the voice and may take several minutes. Keep the lightweight supervisor running while reading; it starts the local voice server on demand and stops it after 60 idle minutes.
4. Open `brave://extensions` or `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and choose the extracted **extension** folder. Pin Sonora from the browser's Extensions menu.

Open a page, click Sonora's toolbar icon, and click the text you want to hear. For an already open Google Doc, refresh it once after installing the extension.

**[Detailed installation and troubleshooting →](INSTALL.md)** · **[Privacy →](PRIVACY.md)** · **[Questions and help →](https://github.com/DicksonWu654/sonora/discussions)**

Linux x86-64 is tested. Launchers and dependency configuration are provided for Windows x86-64 and Apple Silicon Macs; those platforms have not yet been tested on real hardware. Intel Macs and Windows/Linux ARM are not supported by this installer. A GPU is optional.

For developers, clone and launch with:

```sh
git clone https://github.com/DicksonWu654/sonora.git
cd sonora
npm run launch
```

There are no npm dependencies to install. Node.js and uv must already be available. Later launches reuse the installed voice.

## Convert books and listen as a podcast

1. Install the local voice once if you have not used the launcher:

   ```sh
   npm run voice:setup
   ```

2. Run `npm run launch` in one terminal. In another terminal, check a short sample, then convert your book. The supervisor starts the voice server for the request and keeps it alive while the conversion is active:

   ```sh
   npm run convert -- public/moby-dick.txt --title 'Moby-Dick preview' --preview
   npm run convert -- '/path/to/book.epub' --title 'Book title'
   ```

   Each command waits until its MP3 is ready. For an EPUB containing multiple volumes, extract only the intended volume first.

3. Run `npm run tunnel`, open the private studio link saved in `.runtime/access.json`, and copy the private RSS URL into your podcast app. Install `cloudflared` before this step. Completed books appear in the feed automatically.

4. Keep the server and tunnel running while your podcast app downloads the audio. Stop the tunnel with Ctrl+C when finished. Books stay on disk, but the public feed goes offline; a restarted Quick Tunnel has a new hostname, so update your podcast subscription with its new URL.

GitHub stores application source and runs automated checks on pushes and pull requests. Books, generated audio, model files, and private feed credentials remain on your machine. Back up `.runtime/` separately to preserve your library and credentials. GitHub Actions checks voice dependency resolution and source-only release packaging. Browser playback and conversion are verified locally with Kokoro.

## Start

```sh
npm run voice:setup
npm run launch
```

Open <http://127.0.0.1:8787>. Import a book, choose Heart or Bella, and select **Make short preview** or **Convert full book to MP3**. Conversion continues on the server after you close the browser. The library shows progress, retry controls, finished audio, downloads, and the private RSS URL. Use `npm start` instead when you want the underlying server in the foreground without on-demand shutdown.

## Read page text in Chrome or Brave

The repository includes a small Manifest V3 extension in `extension/`. Click its toolbar button on any readable page and it opens an in-page Sonora panel: article text blocks, table cells, and headings on the page become clickable, with passage navigation, playback speed presets and a fine slider, and background rendering. Settings controls the voice, docking corner, click-to-read, follow-text, and highlights. The mini player keeps playback and speed available. Wikipedia navigation, infoboxes, references, and other page chrome are left out of the reading queue. Text and audio stay on this machine.

1. Start Sonora with `npm run launch` and wait for the local voice chip to say **local voice ready**. The extension’s first status request starts the voice server. The supervisor stops a backend it launched after 60 idle minutes. Set `SONORA_IDLE_MS` to change the timeout. Active book conversions keep running until they finish. The supervisor reuses an existing backend only when it is ready and its build, voice assets, and configuration match. The original launcher controls its lifetime. If the port is occupied by an incompatible backend, stop that process or set `SONORA_BACKEND_PORT` to a free port.
2. Open `brave://extensions` or `chrome://extensions`, enable **Developer mode**, choose **Load unpacked**, and select the repository's `extension/` directory.
3. After pulling an update, click **Reload** on the Sonora card in the extensions page so Brave/Chrome runs the new unpacked files, then refresh any page that already had Sonora open. Open a page, click the Sonora toolbar button, and click any highlighted text block, table cell, or heading on the page. Playback starts at that block and continues through the remaining article; click another block at any time to jump there. The right-click action remains as a fallback; it now opens the same panel instead of a new tab. The extension uses the local server address saved by the reader, defaulting to `http://127.0.0.1:8787`.

Brave supports Chrome Manifest V3 extensions, so the same unpacked extension works in both browsers. Sonora starts with a complete sentence when possible and splits long prose at sentence or clause boundaries. It renders and prepares upcoming audio ahead of playback, then schedules each ready passage against the browser’s audio clock. It trims extra silence where generated audio joins. The extension does not call a cloud speech API.

If a page embeds its article in a large visible frame and has no readable text of its own, Sonora opens inside the readable frame. When both the page and an embedded document are available, Sonora starts with the page and offers **Read embedded document**; **Read top page** switches back. Switching disposes the previous reader in that tab, including its audio and pending renders.

A frame hosted by another site may need permission first: Sonora opens an access tab, where **Allow this site** requests access only to that embedded site. For Claude's artifact service, **Allow all Claude artifacts** requests the bounded pattern `https://*.frame.claudeusercontent.com/*`, so one grant covers subsequent artifacts. **Not now** leaves an explanation in the page's panel. Sonora uses the browser's navigation permission to check the current tab's loaded frame URLs, including redirects; it does not rely on an iframe's original source URL. Browser sandbox restrictions can still require opening the embedded document in its own tab.

Starting reading in another extension tab or the configured local studio pauses the previous player. System media controls can pause, resume, stop, or skip passages. After a reload, Sonora offers **Resume** at the saved passage when its text still matches; it keeps positions for up to 20 documents locally. Editable fields and chat drafts stay out of the reading queue. Links and text selection keep their native behavior. Minimize the panel or turn off click-to-read to suspend page reading gestures. For browser PDFs, **Open PDF in reader** explains how to save and import the file.

Rendered equations are announced as “Equation.” Pasted URLs use a short host cue, and scripts unsupported by the English Kokoro voice are announced as “Unsupported language.” Captions, informative image descriptions, and accessible open shadow-root content are included; inline citation markers and collapsed content are skipped.

The current local engine is Kokoro 82M, which is already a compact neural voice. The extension's speed control preserves voice pitch and changes playback without asking the model to synthesize a second copy at each speed. CPU and CUDA setup options remain the same as the book reader; use `npm run voice:setup:gpu` when CUDA is available for lower first-passage latency.

An amber highlight follows the current word using the voice model's word timings. It stays synchronized with playback speed, freezes when paused, and clears when you stop or close the reader. Regular page text uses the browser's text highlight API; Google Docs uses positioned marks over its painted words. Page text remains editable and links keep their original markup. Passages without usable timings or matching text retain the passage highlight.

On ChatGPT, Sonora reads conversation text in page order and skips hidden speaker labels and interface controls. The current audio continues through unrelated streaming updates and unchanged redraws. Sonora refreshes edited upcoming passages and reads completed additions at the end of the selected answer. If the current spoken span changes, Sonora stops and asks you to select the updated passage; navigating to another conversation stops the old reading session.

Code blocks use line-based passages. Click a code line to start there and continue through the following lines and page text. The active passage and spoken word are highlighted inside the code box, preserving its syntax coloring and original markup. Brace-only lines stay with neighboring code instead of creating silent passages.

Google Docs paragraphs and table entries use the document's positioned canvas annotations for clicking and highlighting. After installing or reloading Sonora, refresh an already open Google Doc once so Docs enables those annotations at startup. Sonora keeps the reading queue while Docs recycles its canvas tiles during scrolling, and adds newly discovered pages after the queued passages. Clicking again uses the latest discovered text. Switching document tabs selects the active tab's passages; sharing controls and the document toolbar are excluded.

If this Linux machine already has working CUDA PyTorch in its system Python, `npm run voice:setup:gpu` creates an isolated voice environment that reuses that installation. The server then selects the GPU automatically. To force CPU, set `NARRATION_DEVICE=cpu` and `NARRATION_PYTHON` to `~/.cache/sonora/narration-venv/bin/python` when starting the server. Setup downloads a pinned, checksum-verified Kokoro model; ordinary narration uses local assets without external speech APIs.

## Convert a file from the terminal

With the server running:

```sh
npm run convert -- /path/to/book.epub --title 'Book title' --voice af_heart
npm run convert -- /path/to/book.epub --preview
```

The CLI extracts EPUB content in spine order, and supports selectable-text PDFs, TXT, and Markdown. Scanned PDFs need OCR first. Encrypted ebooks must be supplied as unlocked, DRM-free copies. Existing jobs with the same text, title, and voice are reused. A failed job can be retried from the studio without losing its saved passages.

## Cloudflare Tunnel and podcast listening

Install Cloudflare's `cloudflared`, then run this in a second terminal:

```sh
npm run tunnel
```

The tunnel's **private studio link** and **private RSS link** are saved to `.runtime/access.json` with owner-only permissions. Open the studio link to log in, then choose **Copy private RSS URL**. In your podcast app, use its “add podcast by URL” option. Feed access does not require the studio's session cookie. Keep these links private.

This launcher uses a Cloudflare Quick Tunnel. Its hostname changes when the tunnel restarts and it depends on this machine staying online. For a permanent subscription, configure a named Cloudflare Tunnel with your own hostname pointing to `http://127.0.0.1:8787`, and set `PUBLIC_BASE_URL=https://your-hostname` when starting Sonora. Your saved books and feed token stay the same. Do not put interactive Cloudflare Access authentication in front of the feed/audio routes; podcast apps need to fetch them using their secret URLs.

## Long books and storage

Text is normalized to remove import artifacts, then split at paragraph, sentence, or word boundaries with a hard limit of 1,200 UTF-16 characters. Long words use safe Unicode boundaries. Model errors retry smaller passages; temporary worker failures retry without dropping text. Completed passages are cached and every book has a durable checkpoint. Interrupted jobs resume on server restart; corrupt cached audio is regenerated. Failed or partial MP3s are excluded from RSS.

FFmpeg joins cached passages on disk into 24 kHz mono, 96 kb/s MP3; the browser never holds a whole book's decoded audio. RSS enclosures include file sizes and durations, and audio routes support HEAD and byte ranges for downloads and seeking. Browser voices are a listening fallback; downloadable MP3s use Kokoro.

Private text, credentials, checkpoints, and MP3s live in `.runtime/` (or `SONORA_DATA`). Model assets and per-passage WAV caches live in `~/.cache/sonora` (or `NARRATION_HOME`). These are excluded from Git. Back up `.runtime/` for the feed credentials and finished books. The server and supervisor send logs to stdout/stderr; configure rotation in any service or shell that redirects them to files.

The render cache defaults to a 2 GiB LRU target. Set `SONORA_AUDIO_CACHE_MB` (default `2048`) before starting Sonora to change it. Cache hits refresh both audio and timing metadata; cleanup runs at worker startup and at most once per minute after writes. Active readers/writers are protected, so usage can temporarily exceed the target between cleanup passes or while entries are in use. Orphaned audio, metadata, and interrupted writes are cleaned up together.

Book storage has a separate `SONORA_BOOKS_MB` quota (default `2048` MiB), including checkpoints, temporary WAV parts, and finished MP3s. Sonora preserves saved books and stops new output when this quota is reached. Remove unneeded books or raise the quota, then retry the saved job. Long books may need a larger quota. Job-owned WAV parts survive render-cache eviction and are removed after successful MP3 assembly.

## Checks

Verify browser changes in Chromium or Brave with the unpacked extension, real pages, and the local Kokoro voice. For playback timing, include a static article and a streaming conversation at 1×, 2×, and 3×. Record audio-clock gaps and host load. Use a separate backend port and set `PULSE_SERVER=unix:/nonexistent` with Chromium’s `--mute-audio` flag. For narration or assembly changes, use a short Kokoro preview of the public-domain Moby-Dick sample at `public/moby-dick.txt`.

## License

Sonora's code is available under the [MIT license](LICENSE). The voice model and third-party assets have their own [licenses and notices](THIRD_PARTY_NOTICES.md).

## Contributing and community

Sonora is open source, and contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, the code map, testing, and submitting a pull request. Documentation, accessibility improvements, and testing on Windows and Apple Silicon Macs are useful ways to help.

Use [Discussions](https://github.com/DicksonWu654/sonora/discussions) for questions and ideas, and [issues](https://github.com/DicksonWu654/sonora/issues/new/choose) for reproducible bugs or feature requests. Follow the [Code of Conduct](CODE_OF_CONDUCT.md). Report vulnerabilities privately through [SECURITY.md](SECURITY.md), and keep private documents and credentials out of public reports.
