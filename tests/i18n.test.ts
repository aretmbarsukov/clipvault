import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { setLanguage, t, translate } from '@shared/i18n'
import { RU } from '@shared/ru'
import { parseTimecodes } from '@shared/timecodes'
import { BITRATES, EXPORT_FPS, EXPORT_SIZES, SOUND_MODES } from '@shared/edl'
import { COLOR_MODES, FPS_CAPS, QUALITIES } from '@shared/quality'
import { COOKIES, ENCODERS, FRAMES } from '@shared/types'
import { explainError } from '../src/main/services/ytdlp'
import { files, formatBytes } from '../src/renderer/src/lib/format'

const slots = (text: string): string[] => (text.match(/\{\d\}/g) ?? []).sort()

describe('мова інтерфейсу', () => {
  afterEach(() => setLanguage('uk'))

  it('переклад повний: зберігає всі значення й не містить українських літер', () => {
    for (const [key, value] of Object.entries(RU)) {
      expect(slots(value), key).toEqual(slots(key))
      expect(value, key).not.toMatch(/[іїєґІЇЄҐ’]/)
    }
    for (const { label } of [...QUALITIES, ...FPS_CAPS, ...COLOR_MODES, ...EXPORT_SIZES, ...EXPORT_FPS, ...BITRATES, ...SOUND_MODES, ...COOKIES, ...ENCODERS, ...FRAMES]) if (/[а-яіїє]/i.test(label)) expect(RU).toHaveProperty([label])
  })

  it('у коді немає українського тексту поза t()', () => {
    const root = join(import.meta.dirname, '../src')
    const allowed = new Set([...Object.keys(RU), 'Українська', 'Русский'])
    for (const name of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
      if (!/\.tsx?$/.test(name) || name.endsWith('ru.ts') || name.endsWith('car-words.ts')) continue
      const code = readFileSync(join(root, name), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
      const bare = code.replace(/'((?:\\.|[^'\\\n])*)'/g, (_, text: string) => (allowed.has(text.replaceAll('\\n', '\n').replaceAll('\\\\', '\\')) ? '' : text))
      expect(bare.match(/.*[а-яіїєґ].*/i)?.[0].replace(/.*Помилка\|Ошибка.*/, '') ?? '', name).toBe('')
    }
  })

  it('перекладає тексти, числа й помилки', () => {
    setLanguage('ru')
    expect(t('{0} з {1} на диску', 2, 5)).toBe('2 из 5 на диске')
    expect([1, 3, 5].map(files)).toEqual(['1 файл', '3 файла', '5 файлов'])
    expect(formatBytes(1.5 * 1024 ** 3)).toBe('1,5 GB')
    expect(translate('Chrome')).toBe('Chrome')
    expect(explainError(['ERROR: Private video']).message).toBe('Это приватное видео')
    expect(parseTimecodes('0:10-0:05').issues[0]!.message).toBe('начало должно быть раньше конца')
    setLanguage('uk')
    expect(t('{0} з {1} на диску', 2, 5)).toBe('2 з 5 на диску')
  })
})
