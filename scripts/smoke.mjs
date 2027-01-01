// Запускає зібраний застосунок і перевіряє, що вікно, IPC, сховище та вихід справді працюють.
// Використання: node scripts/smoke.mjs <шлях до ClipVault.exe> [аргументи]
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron } from 'playwright-core'

const dir = mkdtempSync(join(tmpdir(), 'clipvault-smoke-'))
const app = await _electron.launch({
  executablePath: process.argv[2],
  args: [...process.argv.slice(3), `--user-data-dir=${join(dir, 'data')}`, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])]
})
const page = await app.firstWindow()
const errors = []
page.on('pageerror', (error) => errors.push(error.message))
await page.getByRole('button', { name: 'Налаштування', exact: true }).click()
await page.getByLabel('Коренева папка для проєктів').fill(join(dir, 'root'))
await page.getByRole('button', { name: 'Зберегти' }).click()
await page.getByRole('dialog').waitFor({ state: 'detached' })
await page.keyboard.press('Control+n')
await page.getByLabel('Назва', { exact: true }).fill('Перевірка: тест?')
await page.keyboard.press('Enter')
await page.getByLabel('Таймкоди').fill('02:13-03:06\n0:20-0:10')
await page.getByText('Рядок 2: початок має бути раніше за кінець').waitFor()
await app.close()

const folder = join(dir, 'root', 'Перевірка тест')
const saved = JSON.parse(readFileSync(join(dir, 'data', 'projects.json'), 'utf8'))
if (!existsSync(folder)) throw new Error(`Немає папки ${folder}`)
if (saved.projects[0].sources[0].clips[0].id !== '133000-186000') throw new Error('Таймкоди не збереглися')
if (errors.length) throw new Error(errors.join('\n'))
console.log('Застосунок працює')
