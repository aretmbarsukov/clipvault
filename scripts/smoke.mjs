// Запускає зібраний застосунок і перевіряє, що вікно, IPC, сховище та вихід справді працюють.
// Використання: node scripts/smoke.mjs <шлях до ClipVault.exe> [аргументи]
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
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
await page.getByRole('tab', { name: 'Текст' }).click()
await page.getByLabel('Таймкоди').fill('02:13-03:06\n0:20-0:10')
await page.getByText('Рядок 2: початок має бути раніше за кінець').waitFor()

// Плеєр: чи грає ця збірка відео з локальної адреси та які кодеки вона справді знає.
let seenKey
const server = createServer((request, response) => {
  if (request.url === '/v1/models') {
    seenKey = request.headers.authorization
    return response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"data":[{"id":"vision-test"}]}')
  }
  const body = readFileSync(join(import.meta.dirname, request.url === '/mp4' ? 'sample.mp4' : 'sample.webm'))
  response.writeHead(200, { 'Content-Type': request.url === '/mp4' ? 'video/mp4' : 'video/webm', 'Content-Length': body.length }).end(body)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const playable = (path) =>
  page.evaluate(
    (src) =>
      new Promise((resolve) => {
        const video = Object.assign(document.createElement('video'), { src, muted: true })
        video.onended = () => resolve('грає')
        video.onerror = () => resolve(`помилка ${video.error.code}: ${video.error.message}`)
        video.play().catch(() => {})
      }),
    `http://127.0.0.1:${server.address().port}/${path}`
  )
const [webm, mp4] = [await playable('webm'), await playable('mp4')]
console.log(`VP9 + Opus: ${webm}\nH.264 + AAC: ${mp4}`)
if (webm !== 'грає') throw new Error('Плеєр не відтворює VP9 + Opus')

// Ключ ШІ: справжнє шифрування системи. У Linux без сховища ключів його немає, тому лише Windows.
const key = 'sk-smoke-0123456789abcdef'
if (process.platform === 'win32') {
  const ai = await page.evaluate(
    ([secret, baseUrl]) => window.clipvault.api.connectAi({ provider: 'custom', key: secret, baseUrl, model: '' }),
    [key, `http://127.0.0.1:${server.address().port}/v1`]
  )
  console.log(`Ключ ШІ: ${JSON.stringify(ai)}`)
  if (!ai.ok || JSON.stringify(ai).includes(key)) throw new Error('Ключ не підключився або потрапив у вікно')
  if (seenKey !== `Bearer ${key}`) throw new Error('Сервіс отримав не той ключ')
}
// Пам'ять правок має пережити закриття застосунку.
const rule = await page.evaluate(() => window.clipvault.api.saveRule({ id: null, text: 'Тестове правило', enabled: true }))
if (!rule.ok) throw new Error(rule.error)
server.close()
server.closeAllConnections()
await app.close()

const folder = join(dir, 'root', 'Перевірка тест')
const saved = JSON.parse(readFileSync(join(dir, 'data', 'projects.json'), 'utf8'))
if (!existsSync(folder)) throw new Error(`Немає папки ${folder}`)
if (saved.projects[0].sources[0].clips[0].id !== '133000-186000') throw new Error('Таймкоди не збереглися')
if (process.platform === 'win32' && readFileSync(join(dir, 'data', 'ai.json'), 'utf8').includes(key)) throw new Error('Ключ лежить на диску незашифрованим')
if (JSON.parse(readFileSync(join(dir, 'data', 'ai_feedback.json'), 'utf8')).rules?.[0]?.text !== 'Тестове правило') throw new Error('Пам’ять ШІ не збереглася')
if (errors.length) throw new Error(errors.join('\n'))
console.log('Застосунок працює')
