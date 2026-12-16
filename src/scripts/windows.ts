// Whisper reads audio in 30 s windows that overlap by 5 s on each side, so
// each window advances 20 s. Shared by the worker and the live preview.
export const SAMPLE_RATE = 16_000
export const CHUNK_LENGTH_S = 30
export const STRIDE_LENGTH_S = 5
export const JUMP_S = CHUNK_LENGTH_S - 2 * STRIDE_LENGTH_S

export function windowCount(samples: number, rate = SAMPLE_RATE) {
  const window = CHUNK_LENGTH_S * rate
  if (samples <= window) return 1
  return Math.ceil((samples - window) / (JUMP_S * rate)) + 1
}
