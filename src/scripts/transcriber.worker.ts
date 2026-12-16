// Dedicated Web Worker that hosts the Whisper ASR pipeline (adapted from subvid.app).
// Loading and running inference is heavy CPU/WASM work that would otherwise
// freeze the UI.
//
// Protocol (main ⇄ worker):
//   → { id, type: "ensure-asr", payload: { model, forceWasm? } }
//   → { id, type: "transcribe", payload: { audio, language } }   // audio transferred
//   ← { type: "progress", key: "asr", payload }        // model-download progress
//   ← { type: "language", language }                    // detected/forced language
//   ← { type: "chunk-start", index, total, offset }     // a 30 s window starts decoding
//   ← { type: "partial", index, event, time?, text? }   // live text of that window
//   ← { type: "chunk-end", index, total }               // a window finished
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
  let index = 0
  post({ type: "chunk-start", index, total, offset: 0 })

  // The pipeline calls generate() once per window and generate() ends the
  // streamer after each one: that drives the live text and the progress.
  const streamer: any = new WhisperTextStreamer(recognizer.tokenizer, {
    skip_prompt: true,
    on_chunk_start: (time: number) => post({ type: "partial", index, event: "start", time }),
    callback_function: (text: string) => post({ type: "partial", index, event: "text", text }),
    on_chunk_end: (time: number) => post({ type: "partial", index, event: "end", time }),
    on_finalize: () => {
      post({ type: "chunk-end", index, total })
      streamer.waiting_for_timestamp = false
      index += 1
      if (index < total)
        post({ type: "chunk-start", index, total, offset: index * jumpSeconds })
    },
  })

  const output = await recognizer(audio, {
    chunk_length_s: CHUNK_LENGTH_S,
    stride_length_s: STRIDE_LENGTH_S,
    return_timestamps: true,
    language,
    streamer,
  })
  return { output, language, device: recognizerDevice }
}

self.onmessage = async (event: MessageEvent) => {
  const { id, type, payload } = event.data || {}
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
