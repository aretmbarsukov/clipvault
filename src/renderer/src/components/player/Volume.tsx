import { t } from '@shared/i18n'
import { Volume2, VolumeX } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { IconButton } from '../ui'

export interface Sound {
  volume: number
  muted: boolean
}

const savedSound = (): Sound => {
  const volume = Number(localStorage.getItem('playerVolume') ?? 1)
  return { volume: volume >= 0 && volume <= 1 ? volume : 1, muted: localStorage.getItem('playerMuted') === '1' }
}

/** Гучність одна на всі плеєри й переживає перезапуск. */
export function useSound(): [Sound, (patch: Partial<Sound>) => void] {
  const [sound, setSound] = useState(savedSound)
  return [
    sound,
    (patch) => {
      const next = { ...sound, ...patch }
      setSound(next)
      localStorage.setItem('playerVolume', String(next.volume))
      localStorage.setItem('playerMuted', next.muted ? '1' : '0')
    }
  ]
}

export function Volume({ sound, onChange }: { sound: Sound; onChange: (patch: Partial<Sound>) => void }): ReactNode {
  return (
    <span className="flex items-center gap-2">
      <IconButton
        icon={sound.muted || !sound.volume ? VolumeX : Volume2}
        label={sound.muted ? t('Увімкнути звук') : t('Вимкнути звук')}
        className="size-8"
        onClick={() => onChange({ muted: !sound.muted })}
      />
      <input
        type="range"
        min={0}
        max={1}
        step={0.05}
        value={sound.muted ? 0 : sound.volume}
        aria-label={t('Гучність')}
        onChange={(event) => onChange({ volume: Number(event.target.value), muted: false })}
        onPointerUp={(event) => event.currentTarget.blur()}
        className="h-8 w-20 cursor-pointer accent-[#fafafa]"
      />
    </span>
  )
}
