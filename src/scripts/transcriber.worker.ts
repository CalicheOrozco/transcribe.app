// Dedicated Web Worker that hosts the Whisper ASR pipeline (adapted from subvid.app).
// Loading and running inference is heavy CPU/WASM work that would otherwise
// freeze the UI.
//
// Protocol (main ⇄ worker):
//   → { id, type: "ensure-asr", payload: { model, forceWasm? } }
//   → { id, type: "transcribe", payload: { audio, language } }   // audio transferred
//   ← { type: "progress", key: "asr", payload }        // model-download progress
//   ← { type: "language", language }                    // detected/forced language
//   → { type: "pause" } / { type: "resume" }            // no reply; pauses between windows
//   ← { type: "chunk-start", index, total, offset }     // a 30 s window starts decoding
//   ← { type: "partial", index, event, time?, text? }   // live text of that window; times
//                                                       // are seconds from the window start
//   ← { type: "chunk-end", index, total }               // a window finished
//   ← { type: "paused" } / { type: "resumed" }          // a pause took effect / ended
//   ← { id, type: "done", result? }
//   ← { id, type: "error", error, gpuFailed }

import { env, pipeline, Tensor, WhisperTextStreamer } from "@huggingface/transformers"
import { LANGS } from "@/scripts/languages.ts"
import { CHUNK_LENGTH_S, STRIDE_LENGTH_S, windowCount } from "@/scripts/windows.ts"

env.allowLocalModels = false
env.useBrowserCache = true

type Device = "webgpu" | "wasm"

// whisper-base on WebGPU (fp16 encoder + q4f16 decoder): ~110 MB, ~2x faster
// than CPU. CPU uses q8 (q4 trips an ONNX Runtime WASM bug).
const DTYPES = {
  webgpu: { encoder_model: "fp16", decoder_model_merged: "q4f16" },
  wasm: "q8",
} as const

let recognizer: any = null
let recognizerModel = ""
let recognizerDevice: Device = "wasm"
let loading: Promise<void> | null = null
let loadingModel = ""
let runtimeConfigured = false

const post = (msg: any, transfer: Transferable[] = []) =>
  (self as any).postMessage(msg, transfer)

// Firefox's WebGPU stalls ONNX Runtime's Whisper decoding loop; WASM works.
const IS_FIREFOX = /firefox/i.test(navigator.userAgent)

async function preferredDevice(): Promise<Device> {
  if (IS_FIREFOX) return "wasm"
  const gpu = (navigator as any).gpu
  const adapter = await gpu?.requestAdapter?.().catch(() => null)
  return adapter?.features?.has("shader-f16") ? "webgpu" : "wasm"
}

// Without WebGPU, the plain ONNX Runtime build is enough and ~12 MB smaller.
function configureRuntime(device: Device) {
  if (runtimeConfigured) return
  runtimeConfigured = true
  const onnx = env.backends.onnx as any
  const version = onnx?.versions?.web
  if (device !== "wasm" || !version || !onnx.wasm) return
  const base = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${version}/dist/`
  onnx.wasm.wasmPaths = {
    mjs: `${base}ort-wasm-simd-threaded.mjs`,
    wasm: `${base}ort-wasm-simd-threaded.wasm`,
  }
}

async function loadRecognizer(model: string, device: Device) {
  configureRuntime(device)
  if (recognizer) {
    await recognizer.dispose?.().catch(() => {})
    recognizer = null
    recognizerModel = ""
  }
  console.info(`[ASR] loading ${model} (${device})`)
  recognizer = await pipeline("automatic-speech-recognition", model, {
    device,
    dtype: DTYPES[device] as any,
    progress_callback: (p: any) => post({ type: "progress", key: "asr", payload: p }),
  })
  recognizerModel = model
  console.info(`[ASR] ${model} loaded (${device})`)
}

// Requests may arrive while a model is loading, so they share that load.
// Asking for a different model waits for the current load, then swaps models.
function ensureRecognizer(payload: any): Promise<void> {
  if (!loading && recognizer && recognizerModel === payload.model) return Promise.resolve()
  if (loading && loadingModel === payload.model) return loading
  const previous = loading ?? Promise.resolve()
  loadingModel = payload.model
  const current: Promise<void> = previous
    .catch(() => {})
    .then(async () => {
      if (recognizer && recognizerModel === payload.model) return
      recognizerDevice = payload.forceWasm ? "wasm" : await preferredDevice()
      await loadRecognizer(payload.model, recognizerDevice)
    })
    .finally(() => {
      if (loading === current) {
        loading = null
        loadingModel = ""
      }
    })
  loading = current
  return current
}

// transformers.js doesn't implement Whisper's language detection and falls back
// to English. This runs one decoder step after <|startoftranscript|> over the
// first 30 s and keeps the most likely language among the ones the app offers.
async function detectLanguage(audio: Float32Array): Promise<string | null> {
  const { model, processor } = recognizer
  const config = model.generation_config
  const langToId: Record<string, number> | undefined = config?.lang_to_id
  if (!langToId) return null

  const { input_features } = await processor(audio.subarray(0, 30 * 16000))
  const decoder_input_ids = new Tensor(
    "int64",
    BigInt64Array.from([BigInt(config.decoder_start_token_id)]),
    [1, 1],
  )
  const { logits } = await model({ input_features, decoder_input_ids })
  const scores = (logits.type === "float32" ? logits : logits.to("float32"))
    .data as Float32Array

  const ranked = Object.entries(langToId)
    .map(([token, id]) => ({ lang: token.slice(2, -2), score: scores[id] }))
    .filter(({ lang }) => lang in LANGS)
    .sort((a, b) => b.score - a.score)
  return ranked[0]?.lang ?? null
}

async function transcribe(payload: any) {
  const audio: Float32Array = payload.audio
  const language = payload.language || (await detectLanguage(audio)) || null
  post({ type: "language", language })

  const total = windowCount(audio.length)
  const jumpSeconds = CHUNK_LENGTH_S - 2 * STRIDE_LENGTH_S
  let index = -1

  // Whisper decodes each 30 s window in one or more passes (a "seek" loop):
  // when a pass stops mid-sentence, the next one starts again at the end of
  // its last complete segment, and its timestamps restart at 0. The streamer
  // ends after every pass, so passes are not windows. Times sent to the page
  // are relative to the window: `seekOffset` adds where the current pass began.
  let seekOffset = 0
  let passEnd = 0
  let newPass = false
  const startPassIfNeeded = () => {
    if (!newPass) return
    newPass = false
    seekOffset += passEnd
    passEnd = 0
    // The unfinished segment of the previous pass is decoded again.
    post({ type: "partial", index, event: "reseek" })
  }
  const streamer: any = new WhisperTextStreamer(recognizer.tokenizer, {
    skip_prompt: true,
    on_chunk_start: (time: number) => {
      startPassIfNeeded()
      post({ type: "partial", index, event: "start", time: seekOffset + time })
    },
    callback_function: (text: string) => {
      startPassIfNeeded()
      post({ type: "partial", index, event: "text", text })
    },
    on_chunk_end: (time: number) => {
      passEnd = time
      post({ type: "partial", index, event: "end", time: seekOffset + time })
    },
    on_finalize: () => {
      streamer.waiting_for_timestamp = false
      newPass = true
    },
  })

  // The pipeline calls model.generate() exactly once per window: that marks
  // the window boundaries, and it is where a pause waits.
  const model = recognizer.model
  const generate = model.generate
  model.generate = async function (...args: any[]) {
    if (pauseGate) {
      post({ type: "paused" })
      await pauseGate
      post({ type: "resumed" })
    }
    index += 1
    seekOffset = 0
    passEnd = 0
    newPass = false
    post({ type: "chunk-start", index, total, offset: index * jumpSeconds })
    try {
      return await generate.apply(this, args)
    } finally {
      post({ type: "chunk-end", index, total })
    }
  }

  try {
    const output = await recognizer(audio, {
      chunk_length_s: CHUNK_LENGTH_S,
      stride_length_s: STRIDE_LENGTH_S,
      return_timestamps: true,
      language,
      streamer,
    })
    return { output, language, device: recognizerDevice }
  } finally {
    model.generate = generate
    setPaused(false)
  }
}

// Pausing takes effect when the current window finishes.
let pauseGate: Promise<void> | null = null
let releasePause: (() => void) | null = null
function setPaused(on: boolean) {
  if (on && !pauseGate) {
    pauseGate = new Promise((resolve) => (releasePause = resolve))
  } else if (!on && pauseGate) {
    releasePause?.()
    pauseGate = null
    releasePause = null
  }
}

self.onmessage = async (event: MessageEvent) => {
  const { id, type, payload } = event.data || {}
  if (type === "pause" || type === "resume") {
    setPaused(type === "pause")
    return
  }
  try {
    if (type === "ensure-asr") {
      await ensureRecognizer(payload)
      post({ id, type: "done", result: { device: recognizerDevice } })
    } else if (type === "transcribe") {
      await loading
      if (!recognizer) throw new Error("Whisper model is not loaded")
      post({ id, type: "done", result: await transcribe(payload) })
    } else {
      post({ id, type: "error", error: `Unknown message type: ${type}` })
    }
  } catch (err: any) {
    // A failed WebGPU attempt leaves ONNX Runtime unable to start WASM in this
    // worker, so the client replaces it with a fresh one pinned to WASM.
    post({
      id,
      type: "error",
      error: String(err?.message || err),
      gpuFailed: recognizerDevice === "webgpu",
    })
  }
}
