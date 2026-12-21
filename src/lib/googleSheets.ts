// Paket Sheets saja (<1MB), BUKAN `googleapis` (209MB, berisi klien ratusan API Google yang tidak dipakai)
import { auth as googleAuth, sheets, sheets_v4 } from '@googleapis/sheets'

/**
 * Sync satu arah (database → Sheet) real-time, dipanggil fire-and-forget dari route
 * setiap kali Creator/Application/Submission dibuat/diubah, sama seperti pola
 * `sendEmail(...).catch(...)` yang sudah dipakai di modul lain. Kalau kredensial belum
 * di-setup (env kosong), semua fungsi di sini jadi no-op diam-diam, supaya dev/deploy
 * tanpa kredensial Google tidak ikut rusak.
 *
 * Creator dan campaign memakai dua spreadsheet tetap: GOOGLE_SHEETS_SPREADSHEET_ID untuk tab
 * "Creators", dan GOOGLE_SHEETS_CAMPAIGN_SPREADSHEET_ID untuk satu tab gabungan per campaign.
 * BUKAN file terpisah per campaign, service account non-Workspace (akun Google
 * gratis) punya kuota storage Drive 0, jadi tidak bisa bikin FILE baru sama sekali (dicoba & gagal
 * dgn "storage quota exceeded" walau file diletakkan di folder yang di-share), tapi MENAMBAH TAB
 * ke file yang sudah ada (dan sudah di-share Editor ke service account) tidak kena batasan itu.
 *
 * Setup: docs/superpowers/specs/2026-09-15-google-sheets-sync-design.md
 */

// SENGAJA fungsi, BUKAN const top-level, const top-level dievaluasi saat modul ini di-load,
// yang bisa kejadian SEBELUM dotenv.config() di index.ts sempat jalan (urutan resolusi modul,
// bukan urutan baris kode yang kelihatan). Ini persis alasan config/env.ts pakai `get mongodbUri()`
// (getter), bukan const biasa, untuk env var yang sama-sama krusial. Dibaca ulang tiap dipanggil.
export function creds() {
  const spreadsheetId = process.env.GOOGLE_SHEETS_SPREADSHEET_ID
  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL
  // Private key di .env biasanya satu baris dengan literal "\n", perlu diganti ke newline asli
  // (JWT signing gagal diam-diam/berisik kalau formatnya masih literal \n, bukan newline sungguhan).
  const key = process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY?.replace(/\\n/g, '\n')
  return { spreadsheetId, email, key }
}

function sheetsEnabled(): boolean {
  const { email, key } = creds()
  return !!(email && key)
}

let sheetsClient: sheets_v4.Sheets | null = null
let auth: InstanceType<typeof googleAuth.JWT> | null = null

export function getSheetsClient(): sheets_v4.Sheets | null {
  if (!sheetsEnabled()) return null
  if (!auth) {
    const { email, key } = creds()
    auth = new googleAuth.JWT({ email, key, scopes: ['https://www.googleapis.com/auth/spreadsheets', 'https://www.googleapis.com/auth/drive.file'] })
  }
  if (!sheetsClient) sheetsClient = sheets({ version: 'v4', auth })
  return sheetsClient
}

// Google tab name: max 100 char, tidak boleh [ ] * ? / \ :, campaign apa saja bisa jadi nama tab aman.
export function campaignTabPrefix(campaignName: string): string {
  return campaignName.replace(/[[\]*?/\\:]/g, ' ').trim().slice(0, 80)
}

// Tab yang sudah dipastikan ada + punya header, dicek sekali per (spreadsheet, tab), bukan
// tiap panggilan (hemat 1-2 API call per sync, tab tidak akan hilang sendiri selama proses jalan).
const ensuredTabs = new Set<string>()

async function ensureTab(
  sheets: sheets_v4.Sheets,
  spreadsheetId: string,
  tab: string,
  headers: string[],
  keyHeader: string = 'ID',
  strict: boolean = false
): Promise<void> {
  // Header ikut jadi bagian key: kolom campaign bisa berubah (form kustom / kolom progress),
  // jadi baris header harus ditulis ulang begitu susunannya beda, bukan cuma sekali per proses.
  const key = `${spreadsheetId}:${tab}:${headers.join('\u0001')}`
  if (ensuredTabs.has(key)) return
  const meta = await sheets.spreadsheets.get({ spreadsheetId })
  const existing = meta.data.sheets?.find((s) => s.properties?.title === tab)
  // Di spreadsheet milik orang lain (jalur ekstensi), tab dengan nama yang sama
  // bisa saja sudah dipakai untuk hal lain, dan `values.update` di bawah menimpa
  // baris 1-nya tanpa tanya. Di mode strict: header asing = berhenti, jangan
  // sentuh apa pun. Tab kosong/baru tetap boleh, itu memang milik kita.
  if (strict && existing) {
    const baris1 = await sheets.spreadsheets.values.get({ spreadsheetId, range: `${tab}!1:1` })
    const a1 = baris1.data.values?.[0]?.[0]
    if (a1 && a1 !== keyHeader) {
      throw new Error(`Tab "${tab}" di spreadsheet itu sudah dipakai untuk data lain. Ganti nama tab itu dulu, atau pakai spreadsheet lain.`)
    }
  }
  let sheetId = existing?.properties?.sheetId
  if (sheetId === undefined || sheetId === null) {
    const added = await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: { requests: [{ addSheet: { properties: { title: tab } } }] },
    })
    sheetId = added.data.replies?.[0]?.addSheet?.properties?.sheetId ?? undefined
  }
  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `${tab}!A1`,
    valueInputOption: 'RAW',
    requestBody: { values: [[keyHeader, ...headers]] },
  })
  // Samakan dengan tab Creators: baris header dibekukan + kolom auto-lebar sesuai isi header.
  if (sheetId !== undefined) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [
          {
            updateSheetProperties: {
              properties: { sheetId, gridProperties: { frozenRowCount: 1 } },
              fields: 'gridProperties.frozenRowCount',
            },
          },
          {
            autoResizeDimensions: {
              dimensions: { sheetId, dimension: 'COLUMNS', startIndex: 0, endIndex: headers.length + 1 },
            },
          },
        ],
      },
    }).catch((err) => console.error(`Sheets format error [${tab}]:`, (err as Error).message))
  }
  ensuredTabs.add(key)
}

/** Cari baris existing lewat kolom A (ID) → update kalau ketemu, append kalau belum ada.
 * ponytail: baca-lalu-tulis ini bukan atomik (race kalau 2 sync utk ID sama nyaris bersamaan),
 * risiko rendah untuk data campaign/creator yang jarang berubah sub-detik, tidak ditambah locking. */
async function upsertRow(
  spreadsheetId: string | undefined,
  tab: string,
  headers: string[],
  id: string,
  row: (string | number)[],
  opts: { keyHeader?: string; valueInputOption?: 'RAW' | 'USER_ENTERED'; strict?: boolean } = {}
): Promise<void> {
  const sheets = getSheetsClient()
  if (!sheets || !spreadsheetId) {
    // Sync internal memang no-op diam-diam tanpa kredensial. Tapi kalau seseorang
    // menempel link spreadsheet dan menekan Kirim, diam = dia mengira tercatat.
    if (opts.strict) throw new Error('Sync Google Sheets belum dikonfigurasi di server AzeraKOL.')
    return
  }
  const valueInputOption = opts.valueInputOption ?? 'RAW'
  try {
    await ensureTab(sheets, spreadsheetId, tab, headers, opts.keyHeader, opts.strict)
    const col = await sheets.spreadsheets.values.get({ spreadsheetId, range: `${tab}!A2:A` })
    const ids = (col.data.values || []).map((r) => r[0])
    const idx = ids.indexOf(id)
    // USER_ENTERED bikin Sheets otomatis parse angka/tanggal/formula (perlu utk HYPERLINK() dan
    // kolom tanggal beneran), tapi itu artinya string digit-only (no. HP/NPWP/rekening) bisa
    // "dimakan" jadi angka & kehilangan digit 0 di depan. Apostrof di depan maksa tetap teks;
    // apostrofnya sendiri tidak ikut jadi bagian value pas dibaca balik lewat API.
    const guard = (v: string | number) =>
      valueInputOption === 'USER_ENTERED' && typeof v === 'string' && /^\d{4,}$/.test(v) ? `'${v}` : v
    const values = [[guard(id), ...row.map(guard)]]
    if (idx === -1) {
      await sheets.spreadsheets.values.append({
        spreadsheetId,
        range: `${tab}!A:A`,
        valueInputOption,
        insertDataOption: 'INSERT_ROWS',
        requestBody: { values },
      })
    } else {
      const rowNumber = idx + 2 // +1 header, +1 karena hasil get dimulai dari A2
      await sheets.spreadsheets.values.update({
        spreadsheetId,
        range: `${tab}!A${rowNumber}`,
        valueInputOption,
        requestBody: { values },
      })
    }
  } catch (err) {
    if (opts.strict) throw new Error(pesanGoogle(err))
    console.error(`Sheets sync error [${tab}]:`, (err as Error).message)
  }
}

/** Error Google -> satu kalimat yang menyebut langkah berikutnya, bukan kode HTTP.
 * 403 hampir selalu berarti spreadsheet-nya belum di-share ke service account,
 * itu kegagalan paling sering di jalur ekstensi, jadi emailnya ikut disebut. */
function pesanGoogle(err: unknown): string {
  const e = err as { code?: number | string; message?: string }
  const kode = Number(e?.code)
  const email = creds().email || 'service account AzeraKOL'
  if (kode === 403) {
    return `Spreadsheet itu belum dibagikan ke ${email}. Buka spreadsheet -> Share -> tambahkan email itu sebagai Editor, lalu kirim lagi.`
  }
  if (kode === 404) return 'Spreadsheet tidak ditemukan. Cek linknya, atau filenya sudah dihapus.'
  if (kode === 429) return 'Google sedang membatasi permintaan. Tunggu semenit, lalu kirim lagi.'
  return e?.message || 'Gagal menulis ke spreadsheet.'
}

// Kolom A tab Creators BUKAN 'ID' generik, tapi WhatsApp (key bisnis yang manusia kenali &
// unique per creator, {tenantId,phone} unique index di creator.model.ts), sesuai permintaan
// buang kolom ID mentah dari sheet. CREATOR_HEADERS di bawah TIDAK termasuk WhatsApp karena
// itu sudah jadi kolom A/key, bukan bagian row data.
export const CREATOR_KEY_HEADER = 'WhatsApp'

export const CREATOR_HEADERS = [
  'Nama', 'Email', 'Usia', 'Jenis Kelamin', 'Kota', 'Provinsi',
  'Niche', 'Gaya Konten', 'Aktivitas',
  'Instagram', 'Instagram - Metrik Ekstensi',
  'TikTok', 'TikTok - Metrik Ekstensi',
  'Threads', 'Threads - Metrik Ekstensi',
  'X', 'X - Metrik Ekstensi',
  'Estimasi Rate', 'Rate Bisa Nego',
  'Nama Bank', 'No. Rekening', 'Nama Pemilik Rekening', 'NPWP',
  'Portfolio',
  'Jumlah Cancel', 'Compliance', 'Sumber', 'Status', 'Tanggal Daftar',
]

// Index kolom (0 = kolom A / key WhatsApp) berdasarkan nama header, dipakai skrip setup dropdown
// sekali-jalan supaya index tidak di-hardcode manual dan ikut geser otomatis kalau header berubah.
export function creatorColIndex(header: string): number {
  const idx = CREATOR_HEADERS.indexOf(header)
  if (idx === -1) throw new Error(`Unknown creator header: ${header}`)
  return idx + 1
}

// Application + Submission digabung jadi SATU tab per campaign (bukan 2 tab terpisah seperti
// sebelumnya) di spreadsheet KHUSUS campaign (GOOGLE_SHEETS_CAMPAIGN_SPREADSHEET_ID, file beda
// dari spreadsheet Creators), 1 baris per creator/application, sesuai contoh sheet operasional
// tim ("Pigeon Teens": satu tab berisi data creator + tracking submission-nya sekaligus).
// Kolom dasar yang selalu ada. Sync-caller (sheetSync.service.ts) menambah kolom PIC/Partner +
// kolom per Campaign.customFields di belakangnya secara dinamis (beda-beda per campaign), makanya
// upsertCampaignRow sekarang terima headers sebagai parameter, bukan konstanta tetap.
export const CAMPAIGN_HEADERS_BASE = [
  'Creator', 'WhatsApp', 'Status Aplikasi', 'Hasil Kurasi', 'Status Pembayaran', 'Tanggal Daftar',
  'Draft', 'Status Draft', 'Link Posting', 'Status Posting', 'Insight',
  'Views', 'Likes', 'Comments', 'Shares', 'Tanggal Posting',
]

function campaignSpreadsheetId(): string | undefined {
  return process.env.GOOGLE_SHEETS_CAMPAIGN_SPREADSHEET_ID
    || '1Vv7LHY4WmU510bQdjJfZRx4QwVXFpkOBF0Ucu2CKpKU'
}

// USER_ENTERED (bukan RAW), perlu supaya HYPERLINK() di kolom medsos dievaluasi sebagai formula
// (bukan teks literal "=HYPERLINK(...)") dan Tanggal Daftar (ISO yyyy-mm-dd) dikenali Sheets
// sebagai tipe Date beneran, bukan teks.
export function upsertCreatorRow(phone: string, row: (string | number)[]): Promise<void> {
  const { spreadsheetId } = creds()
  return upsertRow(spreadsheetId, 'Creators', CREATOR_HEADERS, phone, row, { keyHeader: CREATOR_KEY_HEADER, valueInputOption: 'USER_ENTERED' })
}

export function upsertCampaignRow(campaignName: string, id: string, row: (string | number)[], headers: string[]): Promise<void> {
  return upsertRow(campaignSpreadsheetId(), campaignTabPrefix(campaignName), headers, id, row, { valueInputOption: 'USER_ENTERED' })
}

/** Hapus baris campaign (kolom A = id application) kalau ada, mis. creator batal di-approve.
 * Tab belum ada / id tidak ketemu = tidak ada yang dihapus. */
export async function deleteCampaignRow(campaignName: string, id: string): Promise<void> {
  const sheets = getSheetsClient()
  const spreadsheetId = campaignSpreadsheetId()
  if (!sheets || !spreadsheetId) return
  const tab = campaignTabPrefix(campaignName)
  try {
    const meta = await sheets.spreadsheets.get({ spreadsheetId })
    const sheetId = meta.data.sheets?.find((s) => s.properties?.title === tab)?.properties?.sheetId
    if (sheetId === undefined || sheetId === null) return
    const col = await sheets.spreadsheets.values.get({ spreadsheetId, range: `${tab}!A2:A` })
    const idx = (col.data.values || []).map((r) => r[0]).indexOf(id)
    if (idx === -1) return
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: { requests: [{ deleteDimension: { range: { sheetId, dimension: 'ROWS', startIndex: idx + 1, endIndex: idx + 2 } } }] },
    })
  } catch (err) {
    console.error(`Sheets delete error [${tab}]:`, (err as Error).message)
  }
}

/** Link ke tab "Creators" di spreadsheet Creators (buat tombol "Buka Sheet" di admin Creators). */
export function getCreatorsTabUrl(): Promise<string | null> {
  const { spreadsheetId } = creds()
  return getTabUrl(spreadsheetId, 'Creators')
}

/** Link ke tab campaign ini di spreadsheet mastersheet campaign (buat tombol "Buka Master Sheet"
 * di CampaignDetail admin & dashboard PIC). */
export function getCampaignTabUrl(campaignName: string): Promise<string | null> {
  return getTabUrl(campaignSpreadsheetId(), campaignTabPrefix(campaignName))
}

/* ---------- spreadsheet per campaign (1 campaign = 1 file, tab per tabel dashboard) ---------- */

/** Shared Drive tempat spreadsheet per campaign dibuat. Harus Shared Drive: service account tidak
 * punya kuota My Drive, file yang dia buat di My Drive biasa gagal. */
const campaignDriveFolderId = () => process.env.GOOGLE_SHEETS_CAMPAIGN_DRIVE_ID || '0AJT4s-GYnzUVUk9PVA'
/** Root Shared Drive (dipakai spreadsheet non-campaign, mis. Rekap Keuangan) */
export const sharedDriveRootId = campaignDriveFolderId
const quoteTab = (tab: string) => `'${tab.replace(/'/g, "''")}'`

/** Buat folder di root Shared Drive campaign (1 folder per campaign). null kalau Sheets belum dikonfigurasi. */
export async function createCampaignFolder(name: string): Promise<string | null> {
  if (!getSheetsClient() || !auth) return null
  const res = await auth.request<{ id: string }>({
    url: 'https://www.googleapis.com/drive/v3/files',
    method: 'POST',
    params: { supportsAllDrives: true, fields: 'id' },
    data: { name, mimeType: 'application/vnd.google-apps.folder', parents: [campaignDriveFolderId()] },
  })
  return res.data.id
}

/** Ganti nama file/folder Drive (nama campaign diedit) */
export async function renameDriveFile(fileId: string, name: string): Promise<void> {
  if (!getSheetsClient() || !auth) return
  await auth.request({ url: `https://www.googleapis.com/drive/v3/files/${fileId}`, method: 'PATCH', params: { supportsAllDrives: true, fields: 'id' }, data: { name } })
}

/** Buang file/folder Drive ke Sampah (bisa dipulihkan 30 hari), dipakai saat campaign dihapus */
export async function trashDriveFile(fileId: string): Promise<void> {
  if (!getSheetsClient() || !auth) return
  await auth.request({ url: `https://www.googleapis.com/drive/v3/files/${fileId}`, method: 'PATCH', params: { supportsAllDrives: true, fields: 'id' }, data: { trashed: true } })
}

/** Pindahkan file Drive ke folder lain (dipakai: spreadsheet campaign lama yang dibuat di root Shared Drive). */
export async function moveDriveFile(fileId: string, folderId: string): Promise<void> {
  if (!getSheetsClient() || !auth) return
  const file = await auth.request<{ parents?: string[] }>({
    url: `https://www.googleapis.com/drive/v3/files/${fileId}`, params: { supportsAllDrives: true, fields: 'parents' },
  })
  await auth.request({
    url: `https://www.googleapis.com/drive/v3/files/${fileId}`,
    method: 'PATCH',
    params: { supportsAllDrives: true, addParents: folderId, removeParents: (file.data.parents || []).join(','), fields: 'id' },
  })
}

/** Buat spreadsheet baru di folder Drive ini dengan tab-tab ini (urut). null kalau Sheets belum dikonfigurasi. */
export async function createCampaignWorkbook(title: string, tabs: string[], folderId: string): Promise<string | null> {
  const sheets = getSheetsClient()
  if (!sheets || !auth) return null
  const res = await auth.request<{ id: string }>({
    url: 'https://www.googleapis.com/drive/v3/files',
    method: 'POST',
    params: { supportsAllDrives: true, fields: 'id' },
    data: { name: title, mimeType: 'application/vnd.google-apps.spreadsheet', parents: [folderId] },
  })
  const spreadsheetId = res.data.id
  const meta = await sheets.spreadsheets.get({ spreadsheetId, fields: 'sheets.properties.sheetId' })
  const firstId = meta.data.sheets?.[0]?.properties?.sheetId ?? 0
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: {
      requests: [
        { updateSheetProperties: { properties: { sheetId: firstId, title: tabs[0], gridProperties: { frozenRowCount: 1 } }, fields: 'title,gridProperties.frozenRowCount' } },
        ...tabs.slice(1).map((title) => ({ addSheet: { properties: { title, gridProperties: { frozenRowCount: 1 } } } })),
      ],
    },
  })
  return spreadsheetId
}

/** Tulis ulang isi tab-tab spreadsheet campaign (tab yang belum ada dibuat). Ditulis ulang utuh, bukan
 * upsert per baris: isi = tabel dashboard, kolom bisa berubah (form kustom / kolom progress).
 * ponytail: clear lalu tulis bukan atomik; pembuka sheet di detik yang sama bisa lihat tab kosong sesaat. */
// Nama kolom tabel harus unik & tidak kosong (dua pertanyaan form bisa berjudul sama)
function uniqueNames(headers: (string | number)[]): string[] {
  const seen = new Map<string, number>()
  return headers.map((h, i) => {
    const base = String(h).trim() || `Kolom ${i + 1}`
    const n = (seen.get(base) ?? 0) + 1
    seen.set(base, n)
    return n === 1 ? base : `${base} (${n})`
  })
}

/** Satu tab spreadsheet campaign yang ditulis ulang tiap sync. */
export interface WorkbookTab {
  title: string
  values: (string | number)[][]
  /** header + baris data (baris total di luar tabel Google Sheets) */
  tableRows: number
  /** Kolom A = ID application, disembunyikan (dipakai Apps Script mencocokkan baris yang diedit) */
  hideFirstColumn?: boolean
  /** index kolom → pilihan dropdown (kolom tabel tipe DROPDOWN) */
  dropdowns?: Record<number, string[]>
  /** Kalau diisi: seluruh tab dikunci (cuma service account yang bisa edit) KECUALI kolom-kolom ini, baris 2 ke bawah */
  editableColumns?: number[]
  /** Kelompok baris (mis. 1 invoice/job dengan beberapa SOW): sel kolom `cols` digabung (merge) per kelompok
   * & diberi garis batas. Google Sheets tidak bisa merge di dalam Tabel, jadi tab ini pakai format biasa
   * (header berwarna + filter + dropdown) sebagai pengganti Tabel. startRow/endRow = index baris data (0 = baris 2). */
  groups?: { startRow: number; endRow: number }[]
  mergeColumns?: number[]
  /** index kolom → pola angka Sheets, mis. '"Rp"#,##0' (cuma tab ber-`groups`) */
  numberFormats?: Record<number, string>
  /** Nama tampilan filter (Filter view) siap pakai untuk tab ini: tetap bisa dipakai walau range dikunci */
  /** Kunci versi "peringatan saja": orang tetap bisa filter/urutkan (termasuk dari aplikasi Sheets di HP);
   * edit kolom terkunci cuma diberi peringatan, isinya ditimpa ulang sync berikutnya. */
  lockWarningOnly?: boolean
  filterView?: string
}

const LOCK_DESCRIPTION = 'azera-lock'

const rgb = (hex: string) => ({ red: parseInt(hex.slice(1, 3), 16) / 255, green: parseInt(hex.slice(3, 5), 16) / 255, blue: parseInt(hex.slice(5, 7), 16) / 255 })
/** Warna status sama dengan badge di website. Urutan penting: aturan pertama yang cocok yang dipakai
 * ("Belum Lunas" harus merah, bukan hijau karena mengandung "Lunas"). */
const STATUS_COLORS: { words: string[]; bg: string; fg: string }[] = [
  { words: ['Rejected', 'Revisi', 'Belum'], bg: '#ffdad6', fg: '#ba1a1a' },
  { words: ['Approved', 'Lunas', 'Sudah'], bg: '#d1fae5', fg: '#065F46' },
  { words: ['Pending', 'Menunggu'], bg: '#fef3c7', fg: '#92400E' },
]

/** Kolom dropdown & kolom berjudul "Status ..." diwarnai sesuai isinya */
export function statusColorRules(tabs: WorkbookTab[], sheetIdOf: (title: string) => number | null | undefined) {
  return tabs.flatMap((t) => {
    const sheetId = sheetIdOf(t.title)
    const headers = (t.values[0] || []).map(String)
    if (sheetId == null) return []
    const cols = headers.map((h, c) => (t.dropdowns?.[c] || /^status/i.test(h) ? c : -1)).filter((c) => c >= 0)
    if (!cols.length) return []
    const ranges = cols.map((c) => ({ sheetId, startRowIndex: 1, endRowIndex: Math.max(t.tableRows, 2), startColumnIndex: c, endColumnIndex: c + 1 }))
    return STATUS_COLORS.flatMap(({ words, bg, fg }) => words.map((word) => ({ word, bg, fg }))).map(({ word, bg, fg }, index) => ({
      addConditionalFormatRule: {
        rule: { ranges, booleanRule: { condition: { type: 'TEXT_CONTAINS', values: [{ userEnteredValue: word }] }, format: { backgroundColor: rgb(bg), textFormat: { foregroundColor: rgb(fg), bold: true } } } },
        index,
      },
    }))
  })
}

/** 1 → A, 27 → AA (notasi A1). */
export function columnLetter(n: number): string {
  let s = ''
  for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s
  return s
}

/** Font semua tab yang ditulis platform, sama dengan tabel di platform (Lexend 9) */
const SHEET_FONT = { fontFamily: 'Lexend', fontSize: 9 }

export async function writeWorkbookTabs(spreadsheetId: string, tabs: WorkbookTab[]): Promise<void> {
  const sheets = getSheetsClient()
  if (!sheets) return
  const sheetMeta = async () => (await sheets.spreadsheets.get({
    spreadsheetId, fields: 'sheets(properties(title,sheetId,gridProperties(rowCount,columnCount)),tables(tableId),protectedRanges(protectedRangeId,description),conditionalFormats(ranges(sheetId)),filterViews(filterViewId,title))',
  })).data.sheets || []
  let meta = await sheetMeta()
  const missing = tabs.filter((t) => !meta.some((sh) => sh.properties?.title === t.title))
  if (missing.length) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: { requests: missing.map((t) => ({ addSheet: { properties: { title: t.title, gridProperties: { frozenRowCount: 1 } } } })) },
    })
    meta = await sheetMeta()
  }
  const sheetIdOf = (title: string) => meta.find((sh) => sh.properties?.title === title)?.properties?.sheetId
  const ours = meta.filter((sh) => tabs.some((t) => t.title === sh.properties?.title))
  // Kunci kolom ikut ukuran/susunan data, jadi tiap sync dibuang lalu dibuat lagi. Tabel Google Sheets TIDAK
  // dibuang (diubah ukurannya di bawah): hapus-buat ulang tabel ikut membuang filter/sembunyi kolom yang dipasang
  // orang di sheet, jadi tiap ada data baru filternya hilang. Gagal format tidak boleh menggagalkan isi data.
  const tableIdOf = (title: string) => meta.find((sh) => sh.properties?.title === title)?.tables?.[0]?.tableId ?? undefined
  const cleanup = [
    // Tab ber-groups pakai format biasa (bukan tabel, tidak bisa merge di dalam tabel)
    ...tabs.filter((t) => t.groups && tableIdOf(t.title)).map((t) => ({ deleteTable: { tableId: tableIdOf(t.title) } })),
    ...ours.flatMap((sh) => sh.protectedRanges || []).filter((p) => p.description === LOCK_DESCRIPTION)
      .map((p) => ({ deleteProtectedRange: { protectedRangeId: p.protectedRangeId } })),
    // Sel gabungan sync sebelumnya WAJIB dilepas sebelum nilai ditulis: kalau baris bergeser (mis. invoice baru
    // di atas), nilai yang jatuh di sel tertutup gabungan lama dibuang Google Sheets dan job jadi tanpa nama
    ...tabs.filter((t) => t.groups).flatMap((t) => {
      const sheetId = sheetIdOf(t.title)
      return sheetId == null ? [] : [{ unmergeCells: { range: { sheetId } } }]
    }),
  ]
  // Warna status dibuat ulang tiap sync (kolom bisa bergeser). Batch SENDIRI & sebelum hapus tabel: hapus tabel ikut
  // membuang aturan di dalamnya, jadi kalau digabung, "hapus aturan" gagal dan Sheets membatalkan SELURUH batch
  // (tabel & kunci lama tidak terhapus, sync berhenti di addProtectedRange).
  const colorCleanup = ours.flatMap((sh) => (sh.conditionalFormats || []).map(() => ({ deleteConditionalFormatRule: { sheetId: sh.properties?.sheetId, index: 0 } })))
  if (colorCleanup.length) {
    await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests: colorCleanup } })
      .catch((err) => console.error('Sheets status color cleanup error:', (err as Error).message))
  }
  if (cleanup.length) {
    await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests: cleanup } })
      .catch((err) => console.error('Sheets cleanup error:', (err as Error).message))
  }
  // Tulis dulu, baru buang sisa lama di luar data baru. Dulu clear seluruh tab lalu tulis: di antara dua
  // panggilan itu tab kosong, dan orang yang sedang membuka sheet melihat data "hilang lalu muncul lagi".
  // Baris dipadatkan selebar header supaya sel lama di baris yang sekarang lebih pendek ikut tertimpa.
  const widthOf = (t: WorkbookTab) => Math.max(1, ...t.values.map((r) => r.length))
  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId,
    requestBody: {
      valueInputOption: 'RAW',
      data: tabs.map((t) => {
        const w = widthOf(t)
        return { range: `${quoteTab(t.title)}!A1`, values: t.values.map((r) => (r.length < w ? [...r, ...Array(w - r.length).fill('')] : r)) }
      }),
    },
  })
  const leftovers = tabs.flatMap((t) => {
    const grid = meta.find((sh) => sh.properties?.title === t.title)?.properties?.gridProperties
    const rows = grid?.rowCount ?? 0
    const cols = grid?.columnCount ?? 0
    const n = Math.max(t.values.length, 1)
    const w = widthOf(t)
    const q = quoteTab(t.title)
    return [
      ...(rows > n && cols > 0 ? [`${q}!A${n + 1}:${columnLetter(cols)}${rows}`] : []),
      ...(cols > w ? [`${q}!${columnLetter(w + 1)}1:${columnLetter(cols)}${n}`] : []),
    ]
  })
  if (leftovers.length) await sheets.spreadsheets.values.batchClear({ spreadsheetId, requestBody: { ranges: leftovers } })
  const { email: serviceEmail } = creds()
  const tableSpec = (t: WorkbookTab) => {
    const sheetId = sheetIdOf(t.title)
    const headers = t.values[0] || []
    if (sheetId == null || !headers.length || t.groups) return null
    return {
      name: t.title,
      // Tabel minimal header + 1 baris; baris total (Report/Recap) sengaja di luar tabel, tepat di bawahnya
      range: { sheetId, startRowIndex: 0, endRowIndex: Math.max(t.tableRows, 2), startColumnIndex: 0, endColumnIndex: headers.length },
      columnProperties: uniqueNames(headers).map((columnName, columnIndex) => {
        const options = t.dropdowns?.[columnIndex]
        return options
          ? { columnIndex, columnName, columnType: 'DROPDOWN', dataValidationRule: { condition: { type: 'ONE_OF_LIST', values: options.map((userEnteredValue) => ({ userEnteredValue })) } } }
          : { columnIndex, columnName }
      }),
    }
  }
  // Tabel yang sudah ada diubah ukuran/kolomnya (filter orang tetap); gagal (mis. susunan kolom berubah drastis)
  // → baru dibuang & dibuat ulang untuk tab itu saja.
  for (const t of tabs) {
    const spec = tableSpec(t)
    if (!spec) continue
    const tableId = tableIdOf(t.title)
    const add = () => sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests: [{ addTable: { table: spec } }] } })
    try {
      if (!tableId) await add()
      else {
        await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests: [{ updateTable: { table: { tableId, ...spec }, fields: 'range,columnProperties' } }] } })
          .catch(async (err) => {
            console.error('Sheets updateTable error, buat ulang tabel:', (err as Error).message)
            await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests: [{ deleteTable: { tableId } }] } })
            await add()
          })
      }
    } catch (err) {
      console.error('Sheets addTable error:', (err as Error).message)
    }
  }
  // Font Lexend 9 di tab bertabel (tab ber-groups sudah lewat format lengkap di bawah); cuma font, format lain tetap
  const fonts = tabs.flatMap((t) => {
    const sheetId = sheetIdOf(t.title)
    return sheetId == null || t.groups ? [] : [{ repeatCell: {
      range: { sheetId }, cell: { userEnteredFormat: { textFormat: SHEET_FONT } },
      fields: 'userEnteredFormat.textFormat.fontFamily,userEnteredFormat.textFormat.fontSize',
    } }]
  })
  if (fonts.length) {
    await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests: fonts } })
      .catch((err) => console.error('Sheets font error:', (err as Error).message))
  }
  // Tampilan filter siap pakai, dibuat ulang tiap sync supaya ikut ukuran data (filter biasa tidak bisa di range terkunci)
  const views = tabs.flatMap((t) => {
    const sheetId = sheetIdOf(t.title)
    const width = (t.values[0] || []).length
    if (sheetId == null || !t.filterView || !width) return []
    const old = (meta.find((sh) => sh.properties?.sheetId === sheetId)?.filterViews || []).filter((v) => v.title === t.filterView)
    return [
      ...old.map((v) => ({ deleteFilterView: { filterId: v.filterViewId } })),
      { addFilterView: { filter: { title: t.filterView, range: { sheetId, startRowIndex: 0, endRowIndex: Math.max(t.values.length, 2), startColumnIndex: 0, endColumnIndex: width } } } },
    ]
  })
  if (views.length) {
    await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests: views } })
      .catch((err) => console.error('Sheets filter view error:', (err as Error).message))
  }
  const colors = statusColorRules(tabs, sheetIdOf)
  if (colors.length) {
    await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests: colors } })
      .catch((err) => console.error('Sheets status color error:', (err as Error).message))
  }
  const grouped = tabs.flatMap((t) => {
    const sheetId = sheetIdOf(t.title)
    const width = (t.values[0] || []).length
    if (sheetId == null || !t.groups || !width) return []
    const all = { sheetId }
    const rowRange = (a: number, b: number) => ({ sheetId, startRowIndex: a, endRowIndex: b, startColumnIndex: 0, endColumnIndex: width })
    const line = { style: 'SOLID_MEDIUM', color: { red: 0.4, green: 0.4, blue: 0.4 } }
    const col = (c: number) => ({ sheetId, startRowIndex: 1, endRowIndex: t.values.length, startColumnIndex: c, endColumnIndex: c + 1 })
    // Lebar kolom dari isi terpanjang (baris pertama tiap sel), link dipotong rapi (tetap bisa diklik)
    const isLink = (c: number) => t.values.slice(1).some((r) => String(r[c] ?? '').startsWith('http'))
    const widths = (t.values[0] || []).map((_, c) => {
      const len = Math.max(...t.values.map((r) => String(r[c] ?? '').split('\n')[0].length))
      return Math.round(Math.min(isLink(c) ? 180 : 320, Math.max(90, len * 8 + 28)))
    })
    return [
      // Reset sisa sync sebelumnya (border, dropdown di posisi baris lama); merge sudah dilepas sebelum tulis nilai
      { repeatCell: {
        range: all,
        cell: { userEnteredFormat: { verticalAlignment: 'MIDDLE', wrapStrategy: 'WRAP', textFormat: SHEET_FONT, padding: { top: 6, bottom: 6, left: 8, right: 8 } } },
        fields: 'userEnteredFormat',
      } },
      ...widths.map((pixelSize, c) => ({ updateDimensionProperties: {
        range: { sheetId, dimension: 'COLUMNS', startIndex: c, endIndex: c + 1 }, properties: { pixelSize }, fields: 'pixelSize',
      } })),
      ...widths.flatMap((_, c) => (isLink(c) ? [{ repeatCell: { range: col(c), cell: { userEnteredFormat: { wrapStrategy: 'CLIP' } }, fields: 'userEnteredFormat.wrapStrategy' } }] : [])),
      ...Object.entries(t.numberFormats || {}).map(([c, pattern]) => ({ repeatCell: {
        range: col(Number(c)), cell: { userEnteredFormat: { numberFormat: { type: 'NUMBER', pattern } } }, fields: 'userEnteredFormat.numberFormat',
      } })),
      { setDataValidation: { range: all } },
      { repeatCell: {
        range: rowRange(0, 1),
        cell: { userEnteredFormat: { backgroundColor: { red: 0.24, green: 0.45, blue: 0.36 }, textFormat: { ...SHEET_FONT, bold: true, foregroundColor: { red: 1, green: 1, blue: 1 } }, verticalAlignment: 'MIDDLE' } },
        fields: 'userEnteredFormat(backgroundColor,textFormat,verticalAlignment)',
      } },
      { updateSheetProperties: { properties: { sheetId, gridProperties: { frozenRowCount: 1 } }, fields: 'gridProperties.frozenRowCount' } },
      { setBasicFilter: { filter: { range: rowRange(0, t.values.length) } } },
      ...Object.entries(t.dropdowns || {}).filter(([c]) => Number(c) >= 0).map(([c, options]) => ({ setDataValidation: {
        range: { sheetId, startRowIndex: 1, endRowIndex: t.values.length, startColumnIndex: Number(c), endColumnIndex: Number(c) + 1 },
        rule: { condition: { type: 'ONE_OF_LIST', values: options.map((userEnteredValue) => ({ userEnteredValue })) }, showCustomUi: true },
      } })),
      ...t.groups.flatMap((g) => [
        { updateBorders: { range: rowRange(g.startRow + 1, g.endRow + 2), bottom: line } },
        ...(g.endRow > g.startRow ? (t.mergeColumns || []).map((c) => ({ mergeCells: {
          mergeType: 'MERGE_ALL',
          range: { sheetId, startRowIndex: g.startRow + 1, endRowIndex: g.endRow + 2, startColumnIndex: c, endColumnIndex: c + 1 },
        } })) : []),
      ]),
      // Tinggi baris ikut isi (teks dibungkus + padding), header sedikit lebih tinggi
      { autoResizeDimensions: { dimensions: { sheetId, dimension: 'ROWS', startIndex: 1, endIndex: t.values.length } } },
      { updateDimensionProperties: { range: { sheetId, dimension: 'ROWS', startIndex: 0, endIndex: 1 }, properties: { pixelSize: 36 }, fields: 'pixelSize' } },
    ]
  })
  if (grouped.length) {
    await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests: grouped } })
      .catch((err) => console.error('Sheets group format error:', (err as Error).message))
  }
  const links = tabs.flatMap((t) => {
    const sheetId = sheetIdOf(t.title)
    if (sheetId == null || !t.groups) return []
    // URL ditulis RAW = teks biasa, bukan tautan; tiap URL di sel diberi link supaya bisa diklik
    // (sel terkunci tetap bisa dibuka linknya, nilai sel tidak berubah jadi sync dua arah aman)
    return t.values.slice(1).flatMap((row, ri) => row.flatMap((v, c) => {
      const text = String(v ?? '')
      const urls = [...text.matchAll(/https?:\/\/\S+/g)]
      if (!urls.length) return []
      const textFormatRuns = urls.flatMap((m) => [
        { startIndex: m.index, format: { link: { uri: m[0] } } },
        ...(m.index + m[0].length < text.length ? [{ startIndex: m.index + m[0].length, format: {} }] : []),
      ])
      if (textFormatRuns[0].startIndex !== 0) textFormatRuns.unshift({ startIndex: 0, format: {} })
      return [{ updateCells: {
        range: { sheetId, startRowIndex: ri + 1, endRowIndex: ri + 2, startColumnIndex: c, endColumnIndex: c + 1 },
        rows: [{ values: [{ userEnteredValue: { stringValue: text }, textFormatRuns }] }],
        fields: 'userEnteredValue,textFormatRuns',
      } }]
    }))
  })
  if (links.length) {
    await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests: links } })
      .catch((err) => console.error('Sheets link error:', (err as Error).message))
  }
  // Kunci kolom & sembunyikan ID dikirim TERPISAH dari tabel: tabel gagal tidak boleh bikin sheet client
  // terbuka bebas diedit.
  const lock = tabs.flatMap((t) => {
    const sheetId = sheetIdOf(t.title)
    if (sheetId == null) return []
    return [
      ...(t.hideFirstColumn ? [{
        updateDimensionProperties: {
          range: { sheetId, dimension: 'COLUMNS', startIndex: 0, endIndex: 1 }, properties: { hiddenByUser: true }, fields: 'hiddenByUser',
        },
      }] : []),
      ...(t.editableColumns && serviceEmail ? [{
        addProtectedRange: {
          protectedRange: {
            range: { sheetId },
            description: LOCK_DESCRIPTION,
            warningOnly: Boolean(t.lockWarningOnly),
            // Kolom yang dicari lewat judul bisa tidak ada (-1, mis. alias judul lama); Sheets menolak SELURUH request kalau ada index < 0
            unprotectedRanges: t.editableColumns.filter((c) => c >= 0).map((c) => ({ sheetId, startRowIndex: 1, startColumnIndex: c, endColumnIndex: c + 1 })),
            // Versi peringatan tidak punya daftar editor (semua bisa edit setelah konfirmasi)
            ...(t.lockWarningOnly ? {} : { editors: { users: [serviceEmail] } }),
          },
        },
      }] : []),
    ]
  })
  if (lock.length) await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests: lock } })
}

/** Buka file untuk siapa saja yang punya link (bisa edit). Kolom yang dikunci tetap tidak bisa diubah. */
export async function shareAnyoneCanEdit(fileId: string): Promise<void> {
  if (!getSheetsClient() || !auth) return
  await auth.request({
    url: `https://www.googleapis.com/drive/v3/files/${fileId}/permissions`,
    method: 'POST',
    params: { supportsAllDrives: true },
    data: { type: 'anyone', role: 'writer', allowFileDiscovery: false },
  })
}

/** Baca isi tab (nilai tampilan, sama seperti yang dilihat orang di sheet). Dipakai polling cadangan sheet → platform. */
export async function readWorkbookTabs(spreadsheetId: string, tabs: string[]): Promise<Record<string, string[][]>> {
  const sheets = getSheetsClient()
  if (!sheets) return {}
  const res = await sheets.spreadsheets.values.batchGet({ spreadsheetId, ranges: tabs.map(quoteTab), valueRenderOption: 'FORMATTED_VALUE' })
  return Object.fromEntries((res.data.valueRanges || []).map((v, i) => [tabs[i], (v.values || []) as string[][]]))
}

/** Judul semua tab di spreadsheet */
export async function listWorkbookTabs(spreadsheetId: string): Promise<string[]> {
  const sheets = getSheetsClient()
  if (!sheets) return []
  const meta = await sheets.spreadsheets.get({ spreadsheetId, fields: 'sheets.properties(title)' })
  return (meta.data.sheets || []).map((sh) => sh.properties?.title || '').filter(Boolean)
}

/** Hapus tab kalau ada (mis. tab lama yang dipindah ke spreadsheet lain) */
export async function deleteWorkbookTab(spreadsheetId: string, title: string): Promise<void> {
  const sheets = getSheetsClient()
  if (!sheets) return
  const meta = await sheets.spreadsheets.get({ spreadsheetId, fields: 'sheets.properties(title,sheetId)' })
  const id = meta.data.sheets?.find((sh) => sh.properties?.title === title)?.properties?.sheetId
  if (id != null) await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests: [{ deleteSheet: { sheetId: id } }] } })
}

export function getWorkbookTabUrl(spreadsheetId: string, tab: string): Promise<string | null> {
  return getTabUrl(spreadsheetId, tab)
}

/** Link ke tab spesifik di sebuah spreadsheet. Kalau tab belum pernah disync (belum ada baris),
 * balikin link ke spreadsheet tanpa #gid, tab-nya baru dibuat begitu ada data pertama yang
 * di-sync (lihat ensureTab di atas). */
async function getTabUrl(spreadsheetId: string | undefined, tab: string): Promise<string | null> {
  if (!spreadsheetId) return null
  const baseUrl = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`
  const sheets = getSheetsClient()
  if (!sheets) return baseUrl
  try {
    const meta = await sheets.spreadsheets.get({ spreadsheetId })
    const gid = meta.data.sheets?.find((s) => s.properties?.title === tab)?.properties?.sheetId
    return `${baseUrl}${gid != null ? `#gid=${gid}` : ''}`
  } catch (err) {
    console.error(`Sheets getTabUrl error [${tab}]:`, (err as Error).message)
    return baseUrl
  }
}

/* ---------- spreadsheet milik pengguna (jalur ekstensi KOL Lister) ---------- */

/** Terima link lengkap Google Sheets atau ID mentahnya. Selain itu: null. */
export function parseSpreadsheetId(input: string): string | null {
  const s = String(input || '').trim()
  if (!s) return null
  const m = s.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]{20,})/)
  if (m) return m[1]
  return /^[a-zA-Z0-9-_]{20,}$/.test(s) ? s : null
}

/** Spreadsheet operasional AzeraKOL sendiri. Pemegang token ekstensi tidak boleh
 * menyuruh server menulis ke sana lewat field link, itu jalur untuk sheet campaign
 * milik pengguna, bukan pintu belakang ke master sheet. */
export function isMasterSpreadsheet(id: string): boolean {
  return id === creds().spreadsheetId || id === campaignSpreadsheetId()
}

/**
 * Satu baris ke spreadsheet yang linknya ditempel pengguna. Melempar kalau gagal
 * (beda dari sync internal yang sengaja diam), pengirimnya menunggu jawaban.
 * Balikin link langsung ke tab-nya.
 */
export async function upsertExternalSheetRow(
  spreadsheetId: string,
  tab: string,
  keyHeader: string,
  headers: string[],
  key: string,
  row: (string | number)[]
): Promise<string | null> {
  await upsertRow(spreadsheetId, tab, headers, key, row, {
    keyHeader,
    valueInputOption: 'USER_ENTERED',
    strict: true,
  })
  return getTabUrl(spreadsheetId, tab)
}
