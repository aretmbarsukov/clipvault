import { t } from '@shared/i18n'
import { useState, type ReactNode } from 'react'
import { parseTimecodes } from '@shared/timecodes'

const LINE_HEIGHT = 22

export function TimecodeEditor({
  initial,
  durationSec,
  onChange
}: {
  initial: string
  durationSec: number | null
  onChange: (text: string) => void
}): ReactNode {
  // Текст живе тут, щоб відповіді main-процесу не збивали курсор під час набору.
  const [text, setText] = useState(initial)
  const { issues } = parseTimecodes(text, durationSec)
  const badLines = new Map(issues.map((issue) => [issue.line, issue.message]))
  const lineCount = text.split('\n').length
  const height = Math.max(6, lineCount + 1) * LINE_HEIGHT + 16

  return (
    <div>
      <div className="border-line bg-bg hover:border-line-strong overflow-hidden rounded-lg border transition-colors focus-within:border-[#71717a]">
        {/* Поле росте разом із текстом, тому номери рядків прокручуються разом із ним. */}
        <div className="flex max-h-90 overflow-y-auto font-mono text-[13px]" style={{ lineHeight: `${LINE_HEIGHT}px` }}>
          <div aria-hidden className="text-faint w-11 shrink-0 py-2 pr-3 text-right tabular-nums">
            {Array.from({ length: lineCount }, (_, index) => (
              <div key={index} title={badLines.get(index + 1)} className={badLines.has(index + 1) ? 'bg-bad/15 text-bad -mr-3 pr-3' : ''}>
                {index + 1}
              </div>
            ))}
          </div>
          <textarea
            value={text}
            wrap="off"
            spellCheck={false}
            aria-label={t('Таймкоди')}
            aria-invalid={issues.length > 0}
            placeholder={t('01:20-01:45 entry drift\n02:10-02:18\n# рядок із # ігнорується')}
            onChange={(event) => {
              setText(event.target.value)
              onChange(event.target.value)
            }}
            style={{ height, lineHeight: `${LINE_HEIGHT}px` }}
            className="min-w-0 flex-1 resize-none overflow-x-auto overflow-y-hidden bg-transparent py-2 pr-3 pl-1 select-text focus:outline-none"
          />
        </div>
      </div>
      {issues.length > 0 && (
        <ul className="text-bad mt-2 max-h-32 space-y-0.5 overflow-y-auto text-xs select-text" aria-live="polite">
          {issues.map((issue) => (
            <li key={issue.line}>{t('Рядок {0}: {1}', issue.line, issue.message)}</li>
          ))}
        </ul>
      )}
    </div>
  )
}
