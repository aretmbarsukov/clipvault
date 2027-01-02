/**
 * Де насправді починається скачаний шматок. Контейнер може скинути час у нуль або почати з попереднього
 * ключового кадру, тому початок звіряємо з легкою копією: спершу за звуком, потім за кадрами.
 */

/** Частота звуку для порівняння: один відлік це 0,25 мс. */
export const PCM_RATE = 4000
export const FRAME_WIDTH = 64
export const FRAME_HEIGHT = 36
export const FRAME_BYTES = FRAME_WIDTH * FRAME_HEIGHT

/** Тихіше за це порівнювати нічого: шум кодека в різних потоках різний. */
const SILENCE_RMS = 0.002
const AUDIO_NEIGHBOUR = Math.round(PCM_RATE * 0.05)
const FRAME_NEIGHBOUR = 6

/** Перетворення Фур'є на місці, довжина має бути степенем двійки. */
function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) {
      ;[re[i], re[j]] = [re[j]!, re[i]!]
      ;[im[i], im[j]] = [im[j]!, im[i]!]
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1
    const step = (-2 * Math.PI) / size
    for (let k = 0; k < half; k++) {
      const cos = Math.cos(step * k)
      const sin = Math.sin(step * k)
      for (let a = k; a < n; a += size) {
        const b = a + half
        const x = re[b]! * cos - im[b]! * sin
        const y = re[b]! * sin + im[b]! * cos
        re[b] = re[a]! - x
        im[b] = im[a]! - y
        re[a]! += x
        im[a]! += y
      }
    }
  }
}

/** Різниця сусідніх відліків: рівний гул мотора інакше дає схожість у будь-якому місці. */
function sharpen(samples: Float32Array, length: number): Float64Array {
  const out = new Float64Array(length)
  for (let i = 1; i < samples.length; i++) out[i] = samples[i]! - 0.95 * samples[i - 1]!
  return out
}

/** Наскільки найкраще місце краще за друге. 0: місць кілька або схожості немає, 1: сумнівів немає. */
function certainty(scores: ArrayLike<number>, best: number, neighbour: number): number {
  let second = 0
  for (let i = 0; i < scores.length; i++) if (Math.abs(i - best) > neighbour) second = Math.max(second, scores[i]!)
  const top = Math.min(1, scores[best]!)
  return top <= second ? 0 : (top * (top - second)) / Math.max(0.1, 1 - second)
}

/** Де в reference звучить template. null, якщо порівнювати нічого. */
export function correlateAudio(reference: Float32Array, template: Float32Array): { offsetSec: number; confidence: number } | null {
  const count = reference.length - template.length + 1
  if (count < 2 || !template.length) return null
  let size = 1
  while (size < reference.length + template.length) size <<= 1
  const ref = sharpen(reference, size)
  const tpl = sharpen(template, size)

  const energy = new Float64Array(reference.length + 1)
  for (let i = 0; i < reference.length; i++) energy[i + 1] = energy[i]! + ref[i]! ** 2
  let own = 0
  let loudness = 0
  for (let i = 0; i < template.length; i++) {
    own += tpl[i]! ** 2
    loudness += template[i]! ** 2
  }
  if (Math.sqrt(loudness / template.length) < SILENCE_RMS || Math.sqrt(energy[reference.length]! / reference.length) < SILENCE_RMS / 10) return null

  const refIm = new Float64Array(size)
  const tplIm = new Float64Array(size)
  fft(ref, refIm)
  fft(tpl, tplIm)
  // Добуток зі спряженим, далі обернене перетворення через пряме.
  const re = new Float64Array(size)
  const im = new Float64Array(size)
  for (let i = 0; i < size; i++) {
    re[i] = ref[i]! * tpl[i]! + refIm[i]! * tplIm[i]!
    im[i] = -(refIm[i]! * tpl[i]! - ref[i]! * tplIm[i]!)
  }
  fft(re, im)

  const scores = new Float64Array(count)
  let best = 0
  for (let k = 0; k < count; k++) {
    const local = energy[k + template.length]! - energy[k]!
    scores[k] = local > own * 1e-6 ? re[k]! / size / Math.sqrt(own * local) : 0
    if (scores[k]! > scores[best]!) best = k
  }
  return { offsetSec: best / PCM_RATE, confidence: certainty(scores, best, AUDIO_NEIGHBOUR) }
}

/** Схожість двох кадрів від -1 до 1. Яскравість і контраст не важать: копія в SDR, а оригінал може бути в HDR. */
function similarity(a: Uint8Array, aAt: number, b: Uint8Array, bAt: number): number {
  let sumA = 0
  let sumB = 0
  for (let i = 0; i < FRAME_BYTES; i++) {
    sumA += a[aAt + i]!
    sumB += b[bAt + i]!
  }
  const meanA = sumA / FRAME_BYTES
  const meanB = sumB / FRAME_BYTES
  let ab = 0
  let aa = 0
  let bb = 0
  for (let i = 0; i < FRAME_BYTES; i++) {
    const x = a[aAt + i]! - meanA
    const y = b[bAt + i]! - meanB
    ab += x * y
    aa += x * x
    bb += y * y
  }
  return aa < FRAME_BYTES || bb < FRAME_BYTES ? 0 : ab / Math.sqrt(aa * bb)
}

/** Обидва уривки мають однакову частоту кадрів. Порівнюється кожен stride-й кадр: сусідні майже однакові. */
export function matchFrames(reference: Uint8Array, template: Uint8Array, stride: number): { offsetFrames: number; confidence: number } | null {
  const frames = Math.floor(template.length / FRAME_BYTES)
  const count = Math.floor(reference.length / FRAME_BYTES) - frames + 1
  if (frames <= stride || count < 2) return null
  const scores = Array.from({ length: count }, (_, k) => {
    let sum = 0
    for (let i = 0; i < frames; i += stride) sum += similarity(reference, (k + i) * FRAME_BYTES, template, i * FRAME_BYTES)
    return sum / Math.ceil(frames / stride)
  })
  const best = scores.indexOf(Math.max(...scores))
  return { offsetFrames: best, confidence: certainty(scores, best, FRAME_NEIGHBOUR) }
}

export type SyncMethod = 'audio' | 'frames' | 'container' | 'none'

interface Measured {
  /** Час ролика, з якого починається файл, за цим способом. */
  startSec: number
  confidence: number
}

const SURE = 0.35
/** Кодеки зсувають звук на частки кадру. У цих межах точніший час контейнера. */
const AUDIO_TOLERANCE_SEC = 0.08
const FRAME_TOLERANCE_SEC = 0.05
const MAX_GOP_SEC = 12

/** AAC і Opus починаються зі службових відліків: 21–23 мс або 6,5 мс. Довша пауза вже справжня. */
const PRIMING_MS = 30

/**
 * Момент ролика на початку файлу за його власним часом. MKV не зберігає від'ємного часу, тому службовий
 * початок звуку зсуває вперед усе відео: у 60 fps різ потрапив би на сусідній кадр.
 */
export function containerStart({ startMs, videoStartMs }: { startMs: number; videoStartMs: number }): number {
  const shift = videoStartMs - startMs
  return (Math.abs(startMs) < 1 && shift > 0 && shift <= PRIMING_MS ? -shift : startMs) / 1000
}

/** Час контейнера, якому можна вірити: не скинутий у нуль і не далі за один ключовий кадр від запиту. */
export const isPlausible = (containerSec: number, requestedSec: number): boolean =>
  containerSec <= requestedSec + 0.5 && containerSec >= requestedSec - MAX_GOP_SEC && (requestedSec < 1 || containerSec > 0.5)

/** Три способи за надійністю: звук, кадри, час контейнера. */
export function resolveOrigin({ requestedSec, containerSec, audio, frames }: { requestedSec: number; containerSec: number; audio: Measured | null; frames: Measured | null }): { originSec: number; method: SyncMethod } {
  const measured = [
    { found: audio, method: 'audio' as const, tolerance: AUDIO_TOLERANCE_SEC },
    { found: frames, method: 'frames' as const, tolerance: FRAME_TOLERANCE_SEC }
  ]
  for (const { found, method, tolerance } of measured) {
    if (!found || found.confidence < SURE) continue
    const agrees = Math.abs(found.startSec - containerSec) <= tolerance
    return { originSec: agrees ? containerSec : found.startSec, method }
  }
  return isPlausible(containerSec, requestedSec) ? { originSec: containerSec, method: 'container' } : { originSec: requestedSec, method: 'none' }
}
