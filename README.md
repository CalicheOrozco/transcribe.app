# Transcribe

Get the transcript of any video or audio file right in your browser, with timestamps and optional translation. Your files never leave your device: there's no server, no account and no API key.

Based on [subvid.app](https://github.com/midudev/subvid.app). It reuses its Whisper transcription, language detection, audio extraction and translation, without the subtitle editor or the video export.

## What it does

1. **Pick a file**: MP4, MOV, WebM, MKV, MP3, WAV, M4A, OGG… Drop it in or browse for it.
2. **Options**:
   - **Audio language**: detected automatically, or chosen by hand if detection gets it wrong.
   - **Model**: **Base** (faster) or **Small** (more accurate, but about 3 times larger and slower).
3. **Follow the progress**: extract the audio → download the model (MB and %) → detect the language → transcribe (chunk N of M, %). It also shows the elapsed time, roughly how long is left, and whether it runs on the GPU (WebGPU) or the CPU. The text appears live while it transcribes.
4. **Pause or cancel** with the buttons next to **Transcribe**:
   - **Pause** (‖) stops once the current 30 s chunk finishes, and **Resume** (▶) picks up from there. The elapsed time and the estimate don't count the time spent paused.
   - **Cancel** (✕) asks for confirmation first, so a stray click doesn't throw away the run.
5. **Two views**, without transcribing again:
   - **With timestamps**: `[01:23] text…`. Click a timestamp to jump to that moment in the video or audio.
   - **Plain text**: grouped into paragraphs. Click a sentence to jump to that moment.
6. **Fix the text**: in the timestamped view, click a sentence and edit it (Enter to finish). If it was already translated, its translation is marked as out of date and a **Translate edits** button appears.
7. **Translate**: choose a language and press **Translate**. The translation appears in a column alongside, and **Show translation** hides or shows it.
8. **Export**: **Copy**, **.txt** or **.docx**, with the original, the translation or both, in the view you have selected (timestamps or plain text).

> There's no history. Anything you don't export is lost when you reload or close the page; the app warns you before you leave.

## Requirements

| You need | Version | How to check |
| --- | --- | --- |
| [Node.js](https://nodejs.org) | 24 or later | `node -v` |
| [pnpm](https://pnpm.io) | Recent (tested with 12) | `pnpm -v` |
| Browser | Recent Chrome or Edge (recommended) | — |
| Internet | Only the first time you use each model | — |

If you don't have pnpm, install it with:

```sh
npm install -g pnpm
```

### About the browser

- **Chrome or Edge**: use the GPU (WebGPU), which is about 2 times faster. Chrome also has a **built-in translator**, so the app doesn't need to download translation models.
- **Firefox**: works, but transcribes on the CPU (slower) and translates with the local models.
- **Safari**: not tested.

## Running it

### 1. Install the dependencies (first time only)

Open a terminal in the project folder:

```sh
pnpm install
```

### 2. Start the app

```sh
pnpm dev
```

Open it in your browser:

- English: <http://localhost:4321/en/>
- Spanish: <http://localhost:4321/>

To stop it, press `Ctrl + C` in the terminal.

### 3. Use it

1. Drop a video or audio file on the area at the top left.
2. Choose the audio language (or leave it on "Detect automatically") and the model.
3. Press **Transcribe** and follow along in the **Progress** panel.
4. When it finishes, switch views, fix the text, translate or export.

### The first run takes longer

The first transcription downloads a few things, which then stay in the browser cache:

| What | From | When |
| --- | --- | --- |
| Whisper base model (~190 MB on the GPU) or small (about 3 times larger) | Hugging Face | The first time you use each model |
| ONNX Runtime engine | jsDelivr | The first time |
| FFmpeg (~32 MB) | jsDelivr | Only if the browser can't read the file on its own |
| Translator | Chrome, or a local model from Hugging Face (from ~110 MB to almost 900 MB depending on the language pair) | The first time you translate between those languages |

After that, transcribing is much faster. For example, a 53 s clip took 49 s the first time (download included) and 30 s afterwards, on the GPU.

## Other commands

```sh
pnpm test                    # tests for the transcript logic
pnpm check                   # type check
pnpm build                   # build the final version into dist/
pnpm preview                 # serve dist/ at http://localhost:4321
pnpm dev --port 4400         # use another port if 4321 is taken
```

## Common problems

| Problem | Fix |
| --- | --- |
| `pnpm` isn't recognized | Install it with `npm install -g pnpm` and open a new terminal. |
| Error about the Node version | Update Node.js to version 24 or later. |
| Port 4321 is taken | Run `pnpm dev --port 4400` and open <http://localhost:4400/en/>. |
| Stuck on "Download the model" | Check your connection: the first run downloads the model from Hugging Face. |
| "The GPU failed, retrying on the CPU…" appears | Nothing to do: the app starts over on the CPU by itself. |
| "This file has no audio track" | The video has no sound; try another file. |
| "Copy" doesn't work | Open the app on `localhost` (not your network IP): browsers only allow copying on `localhost` or `https`. |
| You want to free the space used by the models | In Chrome: Settings → Privacy and security → Site data → find `localhost` and delete it. |

## How it's built

A static site with [Astro](https://astro.build) and [Tailwind CSS](https://tailwindcss.com). The AI runs in the browser with [transformers.js](https://huggingface.co/docs/transformers.js).

| Part | File |
| --- | --- |
| Page and interface | `src/components/App.astro`, `src/scripts/main.ts` |
| Styles (dark mode, green accent) | `src/styles/global.css` |
| Interface text in Spanish and English | `src/i18n/ui.ts` |
| Audio extraction (WebCodecs through mediabunny; FFmpeg WASM as fallback) | `src/scripts/media/audio.ts` |
| Whisper in a Web Worker (language detection, live text, pause) | `src/scripts/transcriber.worker.ts` |
| Worker client (CPU retry when the GPU fails, pause, cancel) | `src/scripts/transformersClient.ts` |
| Segments, paragraphs, live view and text export | `src/scripts/transcript.ts` |
| Translation (Chrome's translator → MarianMT → NLLB) | `src/scripts/translation.ts`, `src/scripts/translation.worker.ts` |
| Word export | `src/scripts/exportDocx.ts` |
| Languages and models | `src/scripts/languages.ts` |
| Tests | `tests/transcript.test.ts` |

## License

Contains code from subvid.app, released under the [PolyForm Noncommercial License 1.0.0](LICENSE): you may use it for personal and noncommercial purposes, but not for commercial ones.

Required Notice: Copyright (c) 2026 midudev and contributors.
