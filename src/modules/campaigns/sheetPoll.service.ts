import Campaign from './campaign.model'
import { getDefaultTenant } from '../tenants/defaultTenant'
import { readWorkbookTabs } from '../../lib/googleSheets'
import { applySheetRow, type SheetRow } from './sheetEdit.service'
import { financeSheetTargets } from '../finance/financeSheet.service'
import { lastWritten, WORKBOOK_TABS, CLIENT_TABS, ID_HEADER, RECAP_BY_PIC } from './campaignWorkbook.service'

/**
 * Cadangan sinkron sheet → platform kalau pemicu Apps Script tidak ada (lewat batas 20 pemicu, skrip belum
 * dipasang) atau tidak jalan (mis. edit anonim lewat link). Spreadsheet tanpa pemicu dicek tiap 20 dtk,
 * yang berpemicu tiap 2 menit (jaring pengaman). Sel dianggap diedit orang kalau beda dari isi terakhir
 * yang ditulis server (lastWritten), bukan beda dari database.
 */
const FAST_MS = 20_000
const SAFETY_MS = 120_000
const MAX_POLLS_PER_TICK = 8
const lastPolled = new Map<string, number>()

const str = (v: unknown) => String(v ?? '').trim()
/** Server menulis angka mentah (1000), sheet dibaca balik berformat ("1,000"): anggap sama kalau nilainya sama */
const same = (a: unknown, b: unknown) => {
  const x = str(a), y = str(b)
  if (x === y) return true
  const nx = Number(x.replace(/,/g, '')), ny = Number(y.replace(/,/g, ''))
  return x !== '' && y !== '' && !Number.isNaN(nx) && nx === ny
}

/** true kalau ada baris yang diedit orang (beda dari isi terakhir yang ditulis server). */
async function pollSpreadsheet(spreadsheetId: string, tabs: string[]): Promise<boolean> {
  const read = await readWorkbookTabs(spreadsheetId, tabs)
  let edited = false
  for (const tab of tabs) {
    const now = read[tab]
    if (!now?.length) continue
    const key = `${spreadsheetId}:${tab}`
    const before = lastWritten.get(key)
    if (!before) { lastWritten.set(key, now); continue } // patokan pertama (mis. setelah restart)
    const headers = now[0]
    const idCol = headers.indexOf(ID_HEADER)
    if (idCol < 0) continue
    const beforeById = new Map(before.slice(1).map((r) => [str(r[idCol]), r]))
    for (const r of now.slice(1)) {
      if (!str(r[idCol])) continue // baris total / kosong
      const old = beforeById.get(str(r[idCol]))
      if (!old) continue
      // Beda dari isi terakhir yang ditulis server = diedit orang; server yang memilah kolom mana yang diterapkan
      const changed = headers.some((_h, i) => i !== idCol && !same(r[i], old[i]))
      if (!changed) continue
      edited = true
      const row: SheetRow = Object.fromEntries(headers.map((h, i) => [h, r[i]]))
      const result = await applySheetRow(spreadsheetId, tab, row).catch((err) => `error: ${(err as Error).message}`)
      console.log(`Sheet poll [${tab}] ${str(r[idCol])}: ${result}`)
    }
    lastWritten.set(key, now)
  }
  return edited
}

/**
 * Dipanggil sync campaign SEBELUM menulis ulang sheet dari database: edit di sheet yang belum sempat
 * terbaca polling (20 dtk / 2 mnt) diterapkan dulu, kalau tidak tulis ulang itu menimpanya dan edit
 * client (status, catatan revisi) hilang. true = ada edit yang barusan diterapkan.
 */
export async function pullCampaignSheetEdits(c: { spreadsheetId?: string; clientSpreadsheetId?: string }): Promise<boolean> {
  let edited = false
  for (const [id, tabs] of campaignTargets(c)) {
    if (!id) continue
    lastPolled.set(id, Date.now())
    if (await pollSpreadsheet(id, tabs)) edited = true
  }
  return edited
}

const campaignTargets = (c: { spreadsheetId?: string; clientSpreadsheetId?: string }): [string | undefined, string[]][] => [
  [c.spreadsheetId, [WORKBOOK_TABS.applicants, WORKBOOK_TABS.master, WORKBOOK_TABS.recap, RECAP_BY_PIC]],
  [c.clientSpreadsheetId, [CLIENT_TABS.listing, CLIENT_TABS.tracker]],
]

async function pollOnce(): Promise<void> {
  const tenant = await getDefaultTenant()
  const campaigns = await Campaign.find({ tenantId: tenant._id, status: { $nin: ['completed', 'cancelled'] }, spreadsheetId: { $exists: true } })
    .select('spreadsheetId clientSpreadsheetId sheetHooks')
  const now = Date.now()
  const due: { id: string; tabs: string[]; label: string }[] = []
  for (const finance of await financeSheetTargets(String(tenant._id))) {
    if (now - (lastPolled.get(finance.id) ?? 0) >= (finance.hooked ? SAFETY_MS : FAST_MS)) due.push({ id: finance.id, tabs: finance.tabs, label: 'rekap keuangan' })
  }
  for (const c of campaigns) {
    for (const [id, tabs] of campaignTargets(c)) {
      if (!id) continue
      const every = c.sheetHooks?.includes(id) ? SAFETY_MS : FAST_MS
      if (now - (lastPolled.get(id) ?? 0) >= every) due.push({ id, tabs, label: id })
    }
  }
  // Kuota baca Sheets API 60/menit per service account, dipakai juga oleh sync tulis: polling dibatasi
  // MAX_POLLS_PER_TICK per 20 dtk (~24 baca/menit), yang paling lama belum dicek duluan.
  // ponytail: banyak sheet tanpa pemicu = jeda polling per sheet makin panjang; pasang pemicu Apps Script kalau perlu cepat.
  due.sort((a, b) => (lastPolled.get(a.id) ?? 0) - (lastPolled.get(b.id) ?? 0))
  for (const t of due.slice(0, MAX_POLLS_PER_TICK)) {
    lastPolled.set(t.id, now)
    await pollSpreadsheet(t.id, t.tabs).catch((err) => console.error(`Sheet poll error [${t.label}]:`, (err as Error).message))
  }
}

let started = false
export function startSheetPolling(): void {
  if (started) return
  started = true
  let running = false
  setInterval(() => {
    if (running) return
    running = true
    pollOnce().catch((err) => console.error('Sheet poll error:', (err as Error).message)).finally(() => { running = false })
  }, FAST_MS)
}
