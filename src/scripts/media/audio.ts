// Decodes any video/audio file into 16 kHz mono PCM for Whisper (adapted from
// subvid.app). WebCodecs (through mediabunny) first; FFmpeg WASM as fallback.
import ffmpegWorkerURL from "@ffmpeg/ffmpeg/worker?worker&url"

export type AudioStep = "extracting" | "loadingFfmpeg" | "decoding"

type AudioServiceOptions = {
  /** Which sub-step is running. */
  onStep: (step: AudioStep) => void
  /** 0–1 progress of the extraction, or null when unknown. */
  onProgress: (ratio: number | null) => void
  /** FFmpeg core download progress (bytes). */
  onDownload?: (loaded: number, total: number) => void
}

const SAMPLE_RATE = 16_000
const FFMPEG_CORE = "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm"
const FFMPEG_WASM_SIZE = 32_232_419

export function createAudioService(options: AudioServiceOptions) {
  let ffmpeg: any = null
  let ffmpegLoading: Promise<any> | null = null

  async function fetchWithProgress(url: string, mimeType: string, fallbackTotal: number) {
    const response = await fetch(url)
    if (!response.ok) throw new Error(`Download failed: ${response.status}`)
    const total = Number(response.headers.get("content-length")) || fallbackTotal
    if (!response.body) {
      return URL.createObjectURL(new Blob([await response.blob()], { type: mimeType }))
    }
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let loaded = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      loaded += value.length
      options.onDownload?.(loaded, total)
    }
    return URL.createObjectURL(new Blob(chunks as BlobPart[], { type: mimeType }))
  }

  async function ensureFfmpeg() {
    if (ffmpeg) return ffmpeg
    ffmpegLoading ??= loadFfmpeg().finally(() => (ffmpegLoading = null))
    ffmpeg = await ffmpegLoading
    return ffmpeg
  }

  async function loadFfmpeg() {
    const wasmURL = await fetchWithProgress(
      `${FFMPEG_CORE}/ffmpeg-core.wasm`,
      "application/wasm",
      FFMPEG_WASM_SIZE,
    )
    const { FFmpeg } = await import("@ffmpeg/ffmpeg")
    const instance = new FFmpeg()
    try {
      await instance.load({
        classWorkerURL: ffmpegWorkerURL,
        coreURL: `${FFMPEG_CORE}/ffmpeg-core.js`,
        wasmURL,
      })
    } catch (err) {
      instance.terminate()
      throw err
    } finally {
      URL.revokeObjectURL(wasmURL)
    }
    return instance
  }

  async function decodeWavPcm16(bytes: Uint8Array, onProgress?: (ratio: number) => void) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    if (view.byteLength < 44) return null
    if (view.getUint32(0, false) !== 0x52494646) return null // RIFF
    if (view.getUint32(8, false) !== 0x57415645) return null // WAVE

    let offset = 12
    let channels = 0
    let audioFormat = 0
    let bitsPerSample = 0
    let dataOffset = -1
    let dataLength = 0
    while (offset + 8 <= view.byteLength) {
      const id = view.getUint32(offset, false)
      const size = view.getUint32(offset + 4, true)
      const body = offset + 8
      if (id === 0x666d7420 /* 'fmt ' */) {
        audioFormat = view.getUint16(body, true)
        channels = view.getUint16(body + 2, true)
        bitsPerSample = view.getUint16(body + 14, true)
      } else if (id === 0x64617461 /* 'data' */) {
        dataOffset = body
        dataLength = Math.min(size, view.byteLength - body)
      }
      offset = body + size + (size & 1)
    }
    if (audioFormat !== 1 || bitsPerSample !== 16 || dataOffset < 0) return null

    const stride = 2 * Math.max(1, channels)
    const frames = Math.floor(dataLength / stride)
    const out = new Float32Array(frames)
    // Yield to the UI every ~8 ms of work.
    const BLOCK = 96_000
    let deadline = performance.now() + 8
    for (let i = 0; i < frames; i += BLOCK) {
      const end = Math.min(frames, i + BLOCK)
      for (let f = i; f < end; f++) out[f] = view.getInt16(dataOffset + f * stride, true) / 32768
      if (end < frames && performance.now() >= deadline) {
        onProgress?.(end / frames)
        await new Promise((resolve) => setTimeout(resolve, 0))
        deadline = performance.now() + 8
      }
    }
    onProgress?.(1)
    return out
  }

  /** 16 kHz mono PCM of the file's main audio track. */
  async function extractAudio(file: File): Promise<Float32Array> {
    try {
      const audio = await extractWithWebCodecs(file)
      if (audio) return audio
    } catch (error) {
      if (error instanceof NoAudioError) throw error
      console.warn("[audio] WebCodecs extraction failed, using FFmpeg", error)
    }
    return extractWithFfmpeg(file)
  }

  // Native WebCodecs decoding: reads the file in chunks, no 32 MB FFmpeg
  // download. Returns null whenever FFmpeg should handle the file instead.
  async function extractWithWebCodecs(file: File) {
    if (typeof AudioDecoder === "undefined") return null
    options.onStep("extracting")
    options.onProgress(0)
    const {
      ALL_FORMATS,
      AudioSampleSink,
      BlobSource,
      BufferTarget,
      Conversion,
      Input,
      Output,
      WavOutputFormat,
    } = await import("@/scripts/media/mediabunny.ts")
    const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS })
    try {
      const track = await input.getPrimaryAudioTrack()
      if (!track) throw new NoAudioError()
      if (!(await track.canDecode())) return null
      // WebCodecs decodes HE-AAC (SBR/PS) inconsistently across browsers.
      if ((await track.getCodec()) === "aac" && (await track.getCodecParameterString()) !== "mp4a.40.2")
        return null
      // Some AAC streams with implicit SBR are labelled AAC-LC but decode at twice
      // the declared rate: the audio comes out stretched while its total length
      // still matches the track, so the duration check below can't catch it.
      if (!(await decodesAtDeclaredRate(track, AudioSampleSink))) return null

      const target = new BufferTarget()
      const conversion = await Conversion.init({
        input,
        output: new Output({ format: new WavOutputFormat(), target }),
        video: { discard: true },
        audio: { numberOfChannels: 1, sampleRate: SAMPLE_RATE, codec: "pcm-s16" },
        showWarnings: false,
      })
      if (!conversion.isValid) return null
      conversion.onProgress = (progress) => options.onProgress(progress * 0.9)
      await conversion.execute()
      if (!target.buffer) return null

      options.onStep("decoding")
      const audio = await decodeWavPcm16(new Uint8Array(target.buffer), (r) =>
        options.onProgress(0.9 + r * 0.1),
      )
      if (!audio) return null

      // A decoder reporting the wrong sample rate would skew every timestamp.
      const duration = await track.computeDuration()
      const decoded = audio.length / SAMPLE_RATE
      if (duration > 0 && Math.abs(decoded - duration) > Math.max(0.5, duration * 0.02)) {
        console.warn("[audio] decoded duration mismatch", { decoded, duration })
        return null
      }
      return audio
    } finally {
      input.dispose()
    }
  }

  async function extractWithFfmpeg(file: File) {
    const inputName = "input-media"
    const outputName = "audio.wav"
    options.onStep("loadingFfmpeg")
    options.onProgress(null)
    const worker = await ensureFfmpeg()
    options.onStep("extracting")
    let outputData
    try {
      await worker.writeFile(inputName, new Uint8Array(await file.arrayBuffer()))
      await worker.exec(["-i", inputName, "-vn", "-ac", "1", "-ar", String(SAMPLE_RATE), "-f", "wav", outputName])
      outputData = await worker.readFile(outputName)
    } finally {
      await worker.deleteFile(inputName).catch(() => {})
      await worker.deleteFile(outputName).catch(() => {})
    }
    const bytes = outputData instanceof Uint8Array ? outputData : new Uint8Array(outputData as ArrayBuffer)

    options.onStep("decoding")
    const decoded = await decodeWavPcm16(bytes, (r) => options.onProgress(r))
    if (decoded) return decoded
    if (bytes.byteLength <= 44) throw new NoAudioError()
    const context = new AudioContext({ sampleRate: SAMPLE_RATE })
    try {
      return (await context.decodeAudioData(bytes.slice().buffer)).getChannelData(0)
    } finally {
      await context.close()
    }
  }

  return { extractAudio }
}

/**
 * Decodes about a second of the track and checks the decoder's output against
 * the container: the same sample rate, and as many seconds of audio as the
 * timestamps span. False means FFmpeg should decode the file instead.
 */
async function decodesAtDeclaredRate(track: any, AudioSampleSink: any): Promise<boolean> {
  try {
    const declared: number = track.sampleRate
    const start: number = (await track.getFirstTimestamp?.()) ?? 0
    const sink = new AudioSampleSink(track)
    let first: number | null = null
    let lastStart = 0
    let lastSeconds = 0
    let seconds = 0
    let count = 0
    for await (const sample of sink.samples(start, start + 1)) {
      try {
        if (declared && sample.sampleRate !== declared) {
          console.warn("[audio] decoder sample rate differs from the track", {
            declared,
            decoded: sample.sampleRate,
          })
          return false
        }
        first ??= sample.timestamp
        lastStart = sample.timestamp
        lastSeconds = sample.numberOfFrames / sample.sampleRate
        seconds += lastSeconds
        count++
      } finally {
        sample.close()
      }
    }
    if (first === null || count < 3) return true
    const span = lastStart - first
    const decoded = seconds - lastSeconds
    if (span > 0 && Math.abs(decoded - span) > span * 0.05) {
      console.warn("[audio] decoded audio doesn't match its timestamps", { decoded, span })
      return false
    }
    return true
  } catch (error) {
    console.warn("[audio] sample-rate probe failed, using FFmpeg", error)
    return false
  }
}

export class NoAudioError extends Error {
  readonly noAudio = true
  constructor() {
    super("The file has no audio track")
  }
}
