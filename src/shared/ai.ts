/** Дані AI-розбору. Спільні для main, який їх створює, і renderer, який їх миттєво фільтрує. */

export const SHOT_TYPES = ['drift_action', 'rolling', 'exhaust_rev', 'static_beauty', 'detail_closeup', 'interior', 'talking_vlog', 'other'] as const
export type ShotType = (typeof SHOT_TYPES)[number]
export const ANGLES = ['front', 'rear', 'side', 'interior', 'mixed'] as const
export type Angle = (typeof ANGLES)[number]

/** Змінюється разом із форматом кешу або промптом: старі розбори тоді не підхоплюються. */
export const ANALYSIS_VERSION = 1

export type AiProvider = 'gemini' | 'openrouter' | 'custom'

/** Ключів тут немає й не може бути: renderer знає лише, що підключено. */
export interface AiAccount {
  provider: AiProvider
  /** Моделі за пріоритетом: якщо першу вичерпано, працює наступна. */
  models: string[]
  /** Лише для custom. */
  baseUrl: string | null
}

export interface AiStatus {
  accounts: AiAccount[]
  main: AiProvider | null
  /** Хто перевіряє спірні кадри; null означає основного. */
  second: AiProvider | null
}

export interface AnalysisParams {
  /** Поріг зміни сцени для scdet, 0–100. */
  sceneThreshold: number
  /** Подвійна перевірка спірних кадрів. */
  review: boolean
}

export const DEFAULT_PARAMS: AnalysisParams = { sceneThreshold: 10, review: true }

export interface PrimaryCar {
  clusterKey: string
  label: string
  makeModelGuess: string
  color: string
  /** 0..1 */
  confidence: number
}

export interface Verdict {
  hasCar: boolean
  isTalkingOrVlog: boolean
  peopleVisible: boolean
  carCount: number
  primaryCar: PrimaryCar | null
  allVisibleCars: string[]
  shotType: ShotType
  angle: Angle
  hypeScore: number
  qualityOk: boolean
  shortNote: string
}

/** Чому кадр викинули. Один клік, і причина йде в пам'ять ШІ. */
export const REASONS = ['vlog', 'boring', 'blurry', 'wrong_car', 'people'] as const
export type Reason = (typeof REASONS)[number]

/** Рішення людини про кадр. Має пріоритет над відповіддю моделі. */
export interface Mark {
  kind: 'kept' | 'top' | 'dropped'
  reason: Reason | null
}

export interface Shot {
  id: number
  /** Справжні межі сцени, без внутрішнього відступу. */
  startMs: number
  endMs: number
  loudnessDb: number | null
  peakDb: number | null
  isSilent: boolean
  /** Частка низів мотора проти смуги голосу, 0..1. Лише підказка. */
  lowBandRatio: number | null
  /** 0..100 */
  motionScore: number
  /** Чорний або одноколірний кадр: у хмару не надсилається. */
  blank: boolean
  /** Скільки ключових кадрів збережено. */
  keyframes: number
  sheetIndex: number | null
  verdict: Verdict | null
  /** confirmed: друга перевірка погодилась; doubt: варто глянути самому. */
  review: 'confirmed' | 'doubt' | null
  /** Група, яку вибрали вручну. Має пріоритет над відповіддю моделі. */
  manualKey: string | null
  mark: Mark | null
}

export interface CutClip {
  /** Номери сцен через дефіс, тож той самий момент завжди має той самий id. */
  id: string
  shotIds: number[]
  startMs: number
  endMs: number
}

/** Чорнова нарізка: те, що переглядають і підганяють до скачування. */
export interface Cut {
  clips: CutClip[]
  /** Ручні межі переживають зміну фільтрів. */
  trims: Record<string, { startMs: number; endMs: number }>
  /** Таймкоди, які затвердили й відправили на скачування. */
  approved: string[] | null
}

export interface Car {
  key: string
  label: string
  model: string
  color: string
}

export interface Analysis {
  version: number
  videoId: string
  params: AnalysisParams
  durationMs: number
  vertical: boolean
  hasAudio: boolean
  shots: Shot[]
  sheets: number
  doneSheets: number[]
  cars: Car[]
  /** Синонім групи -> основний ключ. */
  aliases: Record<string, string>
  merged: boolean
  reviewed: number[]
  finished: boolean
  cut: Cut | null
  /** Легка копія 480p для перегляду. null: прибрана, її можна завантажити знову без запитів до ШІ. */
  proxy: { file: string; bytes: number } | null
}

export type AnalysisStage = 'proxy' | 'scenes' | 'frames' | 'vision' | 'merge' | 'review' | 'photo' | 'calibrate'

/** key: ключ не діє; quota: добовий ліміт; region: сервіс недоступний у країні; video: YouTube не віддав відео. */
export type AiProblemKind = 'key' | 'quota' | 'region' | 'model' | 'network' | 'busy' | 'video' | 'other'

export interface AnalysisRun {
  videoId: string
  /** null, якщо розбір зараз не йде. */
  stage: AnalysisStage | null
  done: number
  total: number
  /** Коли скінчиться пауза через хвилинний ліміт, мс від epoch. */
  waitUntil: number | null
  problem: { kind: AiProblemKind; message: string } | null
}

export interface PhotoMatch {
  /** null: такої машини у відео не знайдено. */
  key: string | null
  /** Кадри, де модель упізнала машину, якщо цілої групи для неї немає. */
  shotIds: number[]
  note: string
}

// ---------- Пам'ять правок ----------

export const MAX_EXAMPLES = 30
export const MAX_RULES = 20
export const MAX_RULE_LENGTH = 200

export interface MemoryRule {
  id: string
  text: string
  enabled: boolean
}

/** Одна правка людини: що сказала модель і що було насправді. */
export interface MemoryExample {
  id: string
  at: number
  videoId: string
  shotId: number
  /** top: сподобалось; dropped: викинуто з причиною; car: модель помилилась машиною. */
  kind: 'top' | 'dropped' | 'car'
  reason: Reason | null
  /** Що модель думала про кадр. */
  aiCar: string
  shotType: ShotType
  angle: Angle
  hypeScore: number
  note: string
  /** Правильна машина для kind: 'car'. */
  car: string
  /** JPEG ~320 px у base64. */
  crop: string | null
}

export interface AiMemory {
  enabled: boolean
  rules: MemoryRule[]
  /** Від найновішого. */
  examples: MemoryExample[]
}

/** Відсотки; null, якщо порівнювати нема з чим. */
export interface EvalScore {
  /** Скільки вдалих кадрів модель відкинула або недооцінила. */
  missed: number | null
  /** Скільки серед узятого моделлю виявилось сміттям. */
  junk: number | null
  /** Скільки кадрів опинилося в правильній групі машин. */
  cars: number | null
}

export interface Calibration {
  shots: number
  /** Відповіді, збережені під час розбору. */
  before: EvalScore
  /** Нові відповіді, вже з пам'яттю правок. */
  after: EvalScore
}

const SECONDS_PER_TILE = 6
/** Приблизно, доки сцени ще не пораховано. */
export const estimateRequests = (durationSec: number, review: boolean): number =>
  Math.max(1, Math.ceil(durationSec / SECONDS_PER_TILE / 16)) + 1 + (review ? 4 : 0)

export const proxyUrl = (videoId: string): string => `clipvault-media://media/proxy/${videoId}`
export const keyframeUrl = (videoId: string, shotId: number, index = 0): string => `clipvault-media://media/keyframe/${videoId}/${shotId}/${index}`
