import { t } from './i18n'
import { shortSide, tierOf } from './quality'

/** Монтажний лист: що, звідки й у якому порядку. Усі точки в секундах ролика, бо fps копії та оригіналу різний. */
export interface EdlSlot {
  /** `<sourceId>/<clipId>` */
  id: string
  sourceId: string
  clipId: string
  videoId: string
  sourceStart: number
  sourceEnd: number
  speed: 1 | 0.5
  enabled: boolean
}

export type ExportSize = '1080' | '1440' | '2160' | 'source'
export type ExportFps = 'auto' | '30' | '60'
export type Aspect = '9:16' | '16:9'
export type BitrateMode = 'tiktok' | 'high' | 'custom'
/** both: звук мотора й музика разом. */
export type SoundMode = 'both' | 'music' | 'original'

export interface ExportOptions {
  size: ExportSize
  fps: ExportFps
  aspect: Aspect
  fit: 'crop' | 'blur'
  bitrate: BitrateMode
  customMbps: number
  sound: SoundMode
  /** Музика стишується, коли реве мотор. */
  duck: boolean
}

export interface Music {
  path: string
  name: string
}

export interface Montage {
  slots: EdlSlot[]
  export: ExportOptions
  music: Music | null
}

export interface Frame {
  width: number
  height: number
  fps: number
}

export interface ExportPlan extends Frame {
  mbps: number
}

export const DEFAULT_EXPORT: ExportOptions = { size: '1080', fps: 'auto', aspect: '9:16', fit: 'crop', bitrate: 'tiktok', customMbps: 25, sound: 'both', duck: true }

export const slotSeconds = ({ sourceStart, sourceEnd, speed }: EdlSlot): number => (sourceEnd - sourceStart) / speed

/** Кадри кожного слота. Межі округлюються від початку ролика, тому похибка не накопичується. */
export function frameCounts(slots: EdlSlot[], fps: number): number[] {
  let passed = 0
  let edge = 0
  return slots.map((slot) => {
    passed += slotSeconds(slot)
    const next = Math.round(passed * fps)
    const count = Math.max(1, next - edge)
    edge += count
    return count
  })
}

interface ClipLike {
  id: string
  startMs: number
  endMs: number
  fileName: string | null
  orphan: boolean
}

/** Узгоджує монтажний лист зі списком кліпів: порядок і правки людини лишаються. */
export function syncSlots(slots: EdlSlot[], sources: { id: string; videoId: string | null; clips: ClipLike[] }[]): EdlSlot[] {
  const clips = new Map<string, { source: { id: string; videoId: string | null }; clip: ClipLike }>(
    sources.flatMap((source) => (source.videoId ? source.clips.filter((c) => !c.orphan).map((clip) => [`${source.id}/${clip.id}`, { source, clip }] as const) : []))
  )
  const kept = slots.filter((slot) => clips.has(slot.id))
  const known = new Set(kept.map((slot) => slot.id))
  const added = [...clips].flatMap(([id, { source, clip }]): EdlSlot[] =>
    known.has(id) || !clip.fileName ? [] : [{ id, sourceId: source.id, clipId: clip.id, videoId: source.videoId!, sourceStart: clip.startMs / 1000, sourceEnd: clip.endMs / 1000, speed: 1, enabled: true }]
  )
  return added.length || kept.length !== slots.length ? [...kept, ...added] : slots
}

const canvasOf = (tier: number, aspect: Aspect): { width: number; height: number } => {
  const long = (tier * 16) / 9
  return aspect === '9:16' ? { width: tier, height: long } : { width: long, height: tier }
}

/** У скільки разів кадр довелося б розтягнути. До 1: пікселів вистачає. */
export const upscaleFactor = (source: { width: number; height: number }, canvas: { width: number; height: number; fit: 'crop' | 'blur' }): number => {
  const sides = [canvas.width / source.width, canvas.height / source.height]
  return canvas.fit === 'crop' ? Math.max(...sides) : Math.min(...sides)
}

/** Кілька відсотків розтягування око не бачить. */
const UPSCALE_LIMIT = 1.05
const SIZES = [2160, 1440, 1080]

export function bitrateMbps({ bitrate, customMbps }: ExportOptions, tier: number, fps: number): number {
  if (bitrate === 'custom') return Math.min(200, Math.max(2, Math.round(customMbps)))
  const [slow, fast] = tier >= 2160 ? [45, 65] : tier >= 1440 ? [30, 40] : [18, 24]
  return Math.round((fps > 31 ? fast : slow) * (bitrate === 'high' ? 1.6 : 1))
}

/** Готові числа для рендеру з вибору користувача та справжніх вихідників. */
export function exportPlan(options: ExportOptions, sources: Frame[]): ExportPlan {
  // Найкраще джерело визначає розмір: слабші кліпи однаково доведеться розтягнути.
  const best = [...sources].sort((a, b) => shortSide(b) - shortSide(a))[0]
  const fits = (tier: number): boolean => best !== undefined && upscaleFactor(best, { ...canvasOf(tier, options.aspect), fit: options.fit }) <= UPSCALE_LIMIT
  const tier = options.size === 'source' ? (SIZES.find(fits) ?? 1080) : Number(options.size)
  const film = [...new Set(sources.map((s) => Math.round(s.fps)))]
  const auto = sources.some((s) => s.fps >= 48) ? 60 : film.length === 1 && (film[0] === 24 || film[0] === 25) ? film[0] : 30
  const fps = options.fps === 'auto' ? auto : Number(options.fps)
  return { ...canvasOf(tier, options.aspect), fps, mbps: bitrateMbps(options, tier, fps) }
}

/** Скільки різних кадрів побачить глядач за секунду сповільненого кліпу. */
export function slowMotion(sourceFps: number, exportFps: number, speed: number): 'smooth' | 'fair' | 'choppy' {
  if (speed === 1) return 'smooth'
  const unique = sourceFps * speed
  return unique >= exportFps - 1 ? 'smooth' : unique >= 29 ? 'fair' : 'choppy'
}

/** best: найвища якість, яку YouTube має для цього відео. Без неї радимо те, що потрібно кадру. */
export function exportWarnings(plan: ExportPlan, options: ExportOptions, used: { slot: EdlSlot; media: Frame; best?: number }[]): string[] {
  const warnings: string[] = []
  const canvas = { ...plan, fit: options.fit }
  const stretched = used.filter(({ media }) => upscaleFactor(media, canvas) > UPSCALE_LIMIT)
  const blurry = stretched.sort((a, b) => shortSide(a.media) - shortSide(b.media))[0]
  if (blurry) {
    const { media: worst, best = Infinity } = blurry
    const ratio = plan.width / plan.height
    const cropped = options.fit === 'crop' && tierOf(worst) >= shortSide(plan) && Math.abs(worst.width / worst.height - ratio) > 0.05
    if (cropped) {
      const width = Math.round(Math.min(worst.width, worst.height * ratio))
      const height = Math.round(Math.min(worst.height, worst.width / ratio))
      const need = [1440, 2160].find((tier) => tier > tierOf(worst) && upscaleFactor({ width: (tier * 16) / 9, height: tier }, canvas) <= UPSCALE_LIMIT)
      const lost = t('Після обрізки {0} від {1}p лишається {2}×{3} пікселів', options.aspect, tierOf(worst), width, height)
      const advice =
        need && need <= best
          ? t('Для різкого кадру скачайте {0}p', need)
          : best > tierOf(worst) && best < Infinity
            ? t('Краще буде з {0}p, більшого в цьому відео немає', best)
            : best < Infinity && t('Кращої якості в цьому відео немає')
      warnings.push(advice ? `${lost}. ${advice}` : lost)
    } else warnings.push(t('Експорт більший за вихідники ({0}p): це розтягування без нових деталей', tierOf(worst)))
  }
  const slow = used.filter(({ slot }) => slot.speed !== 1)
  const choppy = slow.filter(({ slot, media }) => slowMotion(media.fps, plan.fps, slot.speed) === 'choppy')
  if (choppy.length) warnings.push(t('Сповільнених кліпів із рваним рухом: {0}. Їхнє джерело має лише {1} fps, зніміть 0,5× або скачайте 60 fps', choppy.length, Math.round(Math.min(...choppy.map((u) => u.media.fps)))))
  else if (slow.some(({ slot, media }) => slowMotion(media.fps, plan.fps, slot.speed) === 'fair')) warnings.push(t('Сповільнення 0,5× у 60 fps дає 30 різних кадрів на секунду. Плавніше буде в 30 fps'))
  return warnings
}

export const EXPORT_SIZES: { value: ExportSize; label: string }[] = [
  { value: '1080', label: '1080p, рекомендовано для TikTok' },
  { value: '1440', label: '1440p (2K)' },
  { value: '2160', label: '2160p (4K)' },
  { value: 'source', label: 'Як у вихідниках' }
]
export const EXPORT_FPS: { value: ExportFps; label: string }[] = [
  { value: 'auto', label: 'Авто' },
  { value: '30', label: '30 fps' },
  { value: '60', label: '60 fps' }
]
export const BITRATES: { value: BitrateMode; label: string }[] = [
  { value: 'tiktok', label: 'TikTok Оптимум' },
  { value: 'high', label: 'Високий' },
  { value: 'custom', label: 'Свій' }
]
export const SOUND_MODES: { value: SoundMode; label: string }[] = [
  { value: 'both', label: 'Звук кліпів і музика' },
  { value: 'music', label: 'Лише музика' },
  { value: 'original', label: 'Лише звук кліпів' }
]
