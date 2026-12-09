import crypto from 'crypto'
import type { IClientColumn } from './campaign.model'

// Judul yang sudah dipakai kolom tetap sheet client: duplikat bikin baris sheet (judul → nilai) ambigu
const RESERVED_CLIENT_HEADERS = ['id', 'status', 'catatan client', 'catatan revisi draft', 'catatan revisi posting']
export function sanitizeClientColumns(input: unknown): IClientColumn[] {
  if (!Array.isArray(input)) return []
  const seen = new Set<string>()
  return input.slice(0, 20).flatMap((c): IClientColumn[] => {
    const label = String(c?.label ?? '').trim().slice(0, 60)
    const key = label.toLowerCase()
    if (!label || RESERVED_CLIENT_HEADERS.includes(key) || seen.has(key)) return []
    seen.add(key)
    // id dipakai sebagai path Mongo (clientFields.<id>): cuma huruf/angka/-/_ (tanpa '.' atau '$')
    const id = String(c.id ?? '').replace(/[^\w-]/g, '').slice(0, 40) || crypto.randomUUID()
    return [{ id, label, tab: c.tab === 'tracker' ? 'tracker' : 'listing' }]
  })
}
