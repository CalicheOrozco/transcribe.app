import { CHUNK_LENGTH_S, JUMP_S, STRIDE_LENGTH_S } from "./windows.ts"

export type Segment = {
  start: number
  end: number
  text: string
  /** Translated text, when a translation exists. */
  translation?: string
  /** Edited after it was translated: its translation is out of date. */
  stale?: boolean
}

export type ExportContent = "original" | "translation" | "both"
export type ViewMode = "timed" | "plain"

type AsrChunk = { timestamp?: [number | null, number | null]; text?: string }

const clean = (text: string) => text.replace(/\s+/g, " ").trim()

/** Turns Whisper's `{ chunks: [{ timestamp: [start, end], text }] }` into segments. */
export function segmentsFromOutput(output: any, duration = Infinity): Segment[] {
  const chunks: AsrChunk[] = Array.isArray(output?.chunks) ? output.chunks : []
  if (!chunks.length) {
    const text = clean(String(output?.text ?? ""))
    return text ? [{ start: 0, end: Number.isFinite(duration) ? duration : 0, text }] : []
  }
  const segments: Segment[] = []
  chunks.forEach((chunk, i) => {
    const text = clean(chunk.text ?? "")
    if (!text) return
    const start = Math.max(0, chunk.timestamp?.[0] ?? segments.at(-1)?.end ?? 0)
    let end = chunk.timestamp?.[1]
    if (end == null || end < start) {
      const next = chunks[i + 1]?.timestamp?.[0]
      end = next != null && next >= start ? next : Number.isFinite(duration) ? duration : start + 2
    }
    segments.push({ start, end: Math.min(end, Number.isFinite(duration) ? duration : end), text })
  })
  return segments
}

export type LiveWindow = {
  index: number
  offset: number
  parts: { start: number; end?: number; text: string }[]
}

/**
 * Live text while Whisper runs. Windows overlap, so each one keeps only the
 * parts that start inside its own (non-overlapping) slice of the audio.
 */
export function liveSegments(windows: LiveWindow[], total: number): Segment[] {
  const out: Segment[] = []
  for (const w of windows) {
    const from = w.index === 0 ? 0 : STRIDE_LENGTH_S
    const isLast = w.index >= total - 1
    const until = isLast ? Infinity : CHUNK_LENGTH_S - STRIDE_LENGTH_S
    for (const part of w.parts) {
      const text = clean(part.text)
      if (!text || part.start < from || part.start >= until) continue
      out.push({
        start: w.offset + part.start,
        end: w.offset + (part.end ?? part.start),
        text,
      })
    }
  }
  return out
}

/** Offset of window `index` in seconds. */
export const windowOffset = (index: number) => index * JUMP_S

/** `1:23`, `12:05` or `1:02:03` (hours only when the media is that long). */
export function formatTimestamp(seconds: number, withHours = false) {
  const s = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = String(s % 60).padStart(2, "0")
  if (withHours || h > 0) return `${h}:${String(m).padStart(2, "0")}:${sec}`
  return `${String(m).padStart(2, "0")}:${sec}`
}

/** `3 min 05 s`-style durations for elapsed/remaining time. */
export function formatDuration(seconds: number) {
  const s = Math.max(0, Math.round(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  if (h) return `${h} h ${String(m).padStart(2, "0")} min`
  if (m) return `${m} min ${String(sec).padStart(2, "0")} s`
  return `${sec} s`
}

const SENTENCE_END = /[.!?…。！？]["'”»)]*$/

/**
 * Groups segment indices into paragraphs for the plain view: a new paragraph
 * starts after a long pause, or after a sentence once it is long enough.
 */
export function paragraphs(
  segments: Segment[],
  { pause = 2, minChars = 280, maxChars = 700 } = {},
): number[][] {
  const groups: number[][] = []
  let current: number[] = []
  let chars = 0
  segments.forEach((segment, i) => {
    if (current.length) {
      const prev = segments[i - 1]
      const endsSentence = SENTENCE_END.test(prev.text)
      const gap = segment.start - prev.end
      if (
        gap >= pause ||
        (endsSentence && chars >= minChars) ||
        chars >= maxChars
      ) {
        groups.push(current)
        current = []
        chars = 0
      }
    }
    current.push(i)
    chars += segment.text.length + 1
  })
  if (current.length) groups.push(current)
  return groups
}

const pick = (segment: Segment, content: "original" | "translation") =>
  content === "translation" ? segment.translation || segment.text : segment.text

/** A block of text per paragraph (plain) or per segment (timed). */
export function transcriptBlocks(
  segments: Segment[],
  view: ViewMode,
  content: ExportContent,
): { time?: string; lines: string[] }[] {
  const withHours = (segments.at(-1)?.end ?? 0) >= 3600
  const variants: ("original" | "translation")[] =
    content === "both" ? ["original", "translation"] : [content]

  if (view === "timed") {
    return segments.map((segment) => ({
      time: formatTimestamp(segment.start, withHours),
      lines: variants.map((v) => pick(segment, v)),
    }))
  }
  return paragraphs(segments).map((group) => ({
    lines: variants.map((v) => group.map((i) => pick(segments[i], v)).join(" ")),
  }))
}

/** Plain-text export (also used for "copy"). */
export function transcriptToText(
  segments: Segment[],
  view: ViewMode,
  content: ExportContent,
) {
  return transcriptBlocks(segments, view, content)
    .map(({ time, lines }) => {
      if (!time) return lines.join("\n")
      const [first, ...rest] = lines
      return [`[${time}] ${first}`, ...rest.map((line) => `${" ".repeat(time.length + 3)}${line}`)].join("\n")
    })
    .join(view === "timed" && content !== "both" ? "\n" : "\n\n")
}
