const HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtube-nocookie.com', 'www.youtube-nocookie.com'])
const ID = /^[\w-]{11}$/

/** Повертає ID відео або null, якщо це не посилання на конкретне відео YouTube. */
export function parseYouTubeId(input: string): string | null {
  const text = input.trim()
  if (!text) return null
  let url: URL
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`)
  } catch {
    return null
  }
  const host = url.hostname.toLowerCase()
  const parts = url.pathname.split('/').filter(Boolean)
  let id: string | null | undefined = null
  if (host === 'youtu.be') id = parts[0]
  else if (HOSTS.has(host)) {
    id = parts[0] === 'watch' ? url.searchParams.get('v') : ['shorts', 'live', 'embed', 'v'].includes(parts[0] ?? '') ? parts[1] : null
  }
  return id && ID.test(id) ? id : null
}

/** У yt-dlp передається лише канонічна адреса, а не довільний текст користувача. */
export const watchUrl = (videoId: string): string => `https://www.youtube.com/watch?v=${videoId}`
