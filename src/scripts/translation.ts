// Segment translation. Engines, in order:
//   1. Chrome's built-in Translator API (on-device, no download from this page)
//   2. MarianMT (opus-mt) for the common pairs it covers (~110 MB, fast)
//   3. NLLB-200 for everything else (~600 MB-900 MB the first time)
// The local models run in translation.worker.ts. Cleanup helpers and decoding
// settings come from subvid.app.
import { LANGS, MARIAN_TRANSLATION_MODELS, TRANSLATION_MODEL } from "@/scripts/languages.ts"

export type TranslationEngine = "chrome" | "marian" | "nllb"
export type TranslationStatus =
  | { phase: "download"; engine: TranslationEngine; ratio: number | null }
  | { phase: "translate"; engine: TranslationEngine; done: number; total: number }

type Client = { call: (type: string, payload?: unknown) => Promise<unknown> }

const MARIAN_BATCH_SIZE = 1
const NLLB_BATCH_SIZE = 16
const NOISY_PUNCTUATION_RUN = /(?:[.!?…]\s*){4,}/gu
const NOISY_TRANSLATION_TAIL = /[.!?…](?:\s*[.!?…¡¿,;:>]){3,}.*$/u
const REPEATED_TRAILING_SYMBOLS = /(?:[^\p{L}\p{N}\s])(?:\s*[^\p{L}\p{N}\s]){3,}\s*$/u
const hasWebGPU = typeof navigator !== "undefined" && "gpu" in navigator

// ── Chrome Translator API (not yet in the DOM typings) ──
type ChromeTranslator = { translate(text: string): Promise<string>; destroy?(): void }
type TranslatorApi = {
  availability(o: { sourceLanguage: string; targetLanguage: string }): Promise<string>
  create(o: {
    sourceLanguage: string
    targetLanguage: string
    monitor?(m: EventTarget): void
  }): Promise<ChromeTranslator>
}
const translatorApi = () => (globalThis as { Translator?: TranslatorApi }).Translator

export function hasChromeTranslator() {
  return !!translatorApi()
}

async function chromeTranslator(
  source: string,
  target: string,
  onStatus: (s: TranslationStatus) => void,
): Promise<ChromeTranslator | null> {
  const api = translatorApi()
  if (!api) return null
  try {
    const availability = await api.availability({ sourceLanguage: source, targetLanguage: target })
    if (availability === "unavailable") return null
    if (availability !== "available") onStatus({ phase: "download", engine: "chrome", ratio: null })
    return await api.create({
      sourceLanguage: source,
      targetLanguage: target,
      monitor(m) {
        m.addEventListener("downloadprogress", (e) => {
          const loaded = (e as Event & { loaded?: number }).loaded
          onStatus({ phase: "download", engine: "chrome", ratio: typeof loaded === "number" ? loaded : null })
        })
      },
    })
  } catch (error) {
    console.warn("[translate] Chrome Translator unavailable, using a local model", error)
    return null
  }
}

// ── Output cleanup for the local models ──
function terminalPunctuationForSource(sourceText = "", fallbackRun = "") {
  const source = sourceText.trim()
  if (/[?？]\s*$/.test(source)) return "?"
  if (/[!！]\s*$/.test(source)) return "!"
  if (/[.…]\s*$/.test(source)) return "."
  if (fallbackRun.includes("?")) return "?"
  if (fallbackRun.includes("!")) return "!"
  return "."
}

function cleanTranslationArtifacts(text: string, sourceText = "") {
  let cleaned = String(text || "").trim()
  let previous = ""
  while (cleaned && cleaned !== previous) {
    previous = cleaned
    cleaned = cleaned
      .replace(NOISY_TRANSLATION_TAIL, (tail, offset, fullText) => {
        const prefix = fullText.slice(0, offset).trimEnd()
        if (!prefix) return ""
        if (/[.!?…]\s*$/.test(prefix)) return prefix
        return `${prefix}${terminalPunctuationForSource(sourceText, tail)}`
      })
      .replace(NOISY_PUNCTUATION_RUN, (run) => terminalPunctuationForSource(sourceText, run))
      .replace(/\s+([,.;:!?])/g, "$1")
      .replace(/([¿¡])\s+/g, "$1")
      .replace(REPEATED_TRAILING_SYMBOLS, "")
      .trimEnd()
  }
  return cleaned
}

// Bounded greedy decoding: caps the output length to the input and blocks
// repeated trigrams, which otherwise make quantized models loop.
function generationOptions(texts: string[]) {
  const maxChars = texts.reduce((max, text) => Math.max(max, text.length), 0)
  const maxNewTokens = Math.max(8, Math.min(160, Math.ceil(maxChars / 3) + 8))
  return {
    do_sample: false,
    early_stopping: true,
    max_length: maxNewTokens,
    max_new_tokens: maxNewTokens,
    no_repeat_ngram_size: 3,
    num_beams: 1,
    repetition_penalty: 1.15,
  }
}

function rawText(value: any, fallback: string) {
  if (value == null) return fallback
  if (typeof value === "string") return value
  return value.translation_text || value.generated_text || fallback
}

export function createTranslationService(client: Client) {
  let loaded = "" // "<backend>:<model>" currently loaded in the worker

  async function ensureLocal(backend: "marian" | "nllb", model: string, onStatus: (s: TranslationStatus) => void) {
    const key = `${backend}:${model}`
    if (loaded === key) return
    loaded = ""
    onStatus({ phase: "download", engine: backend, ratio: null })
    await client.call("ensure-translation", { backend, model, webgpu: hasWebGPU })
    loaded = key
  }

  async function translateLocal(
    texts: string[],
    source: string,
    target: string,
    onStatus: (s: TranslationStatus) => void,
  ) {
    const marian = MARIAN_TRANSLATION_MODELS[`${source}:${target}`]
    if (marian) {
      try {
        await ensureLocal("marian", marian, onStatus)
        const translated = await runBatches(texts, MARIAN_BATCH_SIZE, "marian", onStatus, (batch) =>
          client.call("translate", { backend: "marian", texts: batch, generation: generationOptions(batch) }),
        )
        return { texts: translated, engine: "marian" as const }
      } catch (error) {
        console.warn("[translate] MarianMT failed, falling back to NLLB", error)
      }
    }
    await ensureLocal("nllb", TRANSLATION_MODEL, onStatus)
    const out = await runBatches(texts, NLLB_BATCH_SIZE, "nllb", onStatus, (batch) =>
      client.call("translate", {
        texts: batch,
        src: (LANGS as any)[source].nllb,
        tgt: (LANGS as any)[target].nllb,
        generation: generationOptions(batch),
      }),
    )
    return { texts: out, engine: "nllb" as const }
  }

  async function runBatches(
    texts: string[],
    size: number,
    engine: TranslationEngine,
    onStatus: (s: TranslationStatus) => void,
    run: (batch: string[]) => Promise<unknown>,
  ) {
    const out: string[] = []
    onStatus({ phase: "translate", engine, done: 0, total: texts.length })
    for (let i = 0; i < texts.length; i += size) {
      const batch = texts.slice(i, i + size)
      const result: any = await run(batch)
      const items = Array.isArray(result) ? result : [result]
      batch.forEach((text, j) => out.push(cleanTranslationArtifacts(rawText(items[j], text), text) || text))
      onStatus({ phase: "translate", engine, done: out.length, total: texts.length })
    }
    return out
  }

  /** Translates each text; returns them in the same order. */
  async function translate(
    texts: string[],
    source: string,
    target: string,
    onStatus: (s: TranslationStatus) => void,
  ): Promise<{ texts: string[]; engine: TranslationEngine }> {
    if (source === target) return { texts: [...texts], engine: "chrome" }

    const chrome = await chromeTranslator(source, target, onStatus)
    if (chrome) {
      try {
        const out: string[] = []
        onStatus({ phase: "translate", engine: "chrome", done: 0, total: texts.length })
        for (const text of texts) {
          out.push((await chrome.translate(text)).trim() || text)
          onStatus({ phase: "translate", engine: "chrome", done: out.length, total: texts.length })
        }
        return { texts: out, engine: "chrome" }
      } catch (error) {
        console.warn("[translate] Chrome Translator failed, using a local model", error)
      } finally {
        chrome.destroy?.()
      }
    }
    return translateLocal(texts, source, target, onStatus)
  }

  return { translate }
}
