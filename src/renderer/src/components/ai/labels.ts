import type { Reason, ShotType } from '@shared/ai'
import type { SoundBadge } from '@shared/cut'
import type { TextKey } from '@shared/i18n'

export const TYPES: Record<ShotType, TextKey> = {
  drift_action: 'дрифт',
  rolling: 'їзда',
  exhaust_rev: 'вихлоп',
  static_beauty: 'статика',
  detail_closeup: 'деталь',
  interior: 'салон',
  talking_vlog: 'влог',
  other: 'інше'
}

export const REASON_LABELS: Record<Reason, TextKey> = {
  vlog: 'Розмови / влог',
  boring: 'Нудний кадр',
  blurry: 'Розмито / криво',
  wrong_car: 'Не та машина',
  people: 'Зайві люди в кадрі'
}

export const SOUNDS: Record<SoundBadge, TextKey> = {
  exhaust: 'Вихлоп',
  loud: 'Гучно',
  quiet: 'Тихо',
  speech: 'Можлива мова'
}
