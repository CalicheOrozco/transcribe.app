import { test } from "node:test"
import assert from "node:assert/strict"
import {
  formatTimestamp,
  liveSegments,
  paragraphs,
  segmentsFromOutput,
  transcriptToText,
} from "../src/scripts/transcript.ts"
import { windowCount } from "../src/scripts/windows.ts"

test("segmentsFromOutput cleans text and fills missing end times", () => {
  const segments = segmentsFromOutput(
    {
      chunks: [
        { timestamp: [0, 2.5], text: "  Hola,   mundo. " },
        { timestamp: [2.5, null], text: "Adiós." },
        { timestamp: [4, 5], text: "   " },
      ],
    },
    6,
  )
  assert.deepEqual(segments, [
    { start: 0, end: 2.5, text: "Hola, mundo." },
    { start: 2.5, end: 4, text: "Adiós." },
  ])
})

test("segmentsFromOutput falls back to the full text", () => {
  assert.deepEqual(segmentsFromOutput({ text: " solo texto " }, 3), [
    { start: 0, end: 3, text: "solo texto" },
  ])
})

test("formatTimestamp adds hours only when needed", () => {
  assert.equal(formatTimestamp(83), "01:23")
  assert.equal(formatTimestamp(3723), "1:02:03")
  assert.equal(formatTimestamp(5, true), "0:00:05")
})

test("windowCount matches 30 s windows that advance 20 s", () => {
  assert.equal(windowCount(16000 * 10), 1)
  assert.equal(windowCount(16000 * 30), 1)
  assert.equal(windowCount(16000 * 31), 2)
  assert.equal(windowCount(16000 * 50), 2)
  assert.equal(windowCount(16000 * 51), 3)
})

test("liveSegments drops the overlapping edges of each window", () => {
  const segments = liveSegments(
    [
      { index: 0, offset: 0, parts: [{ start: 1, end: 4, text: "uno" }, { start: 26, end: 29, text: "repetido" }] },
      { index: 1, offset: 20, parts: [{ start: 6, end: 9, text: "dos" }, { start: 12, end: 14, text: "tres" }] },
    ],
    2,
  )
  assert.deepEqual(segments.map((s) => [s.start, s.text]), [[1, "uno"], [26, "dos"], [32, "tres"]])
})

test("paragraphs break on long pauses and long runs of sentences", () => {
  const segments = [
    { start: 0, end: 1, text: "Uno." },
    { start: 1, end: 2, text: "Dos." },
    { start: 5, end: 6, text: "Tres." },
  ]
  assert.deepEqual(paragraphs(segments), [[0, 1], [2]])
})

test("transcriptToText renders timed and plain views with translations", () => {
  const segments = [
    { start: 0, end: 1, text: "Hola.", translation: "Hello." },
    { start: 65, end: 66, text: "Adiós." },
  ]
  assert.equal(
    transcriptToText(segments, "timed", "original"),
    "[00:00] Hola.\n[01:05] Adiós.",
  )
  assert.equal(
    transcriptToText(segments, "timed", "both"),
    "[00:00] Hola.\n        Hello.\n\n[01:05] Adiós.\n        Adiós.",
  )
  assert.equal(transcriptToText(segments, "plain", "translation"), "Hello.\n\nAdiós.")
})
