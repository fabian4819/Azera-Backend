import { Router, Response } from 'express'
import crypto from 'crypto'
import { connectDB } from '../../db/connect'
import { requireAuth, requireRole, AuthRequest } from '../../middleware/auth'
import { upload } from '../../middleware/upload'
import { uploadToCloudinary } from '../../lib/cloudinary'
import { deleteWorkbookTab } from '../../lib/googleSheets'
import Campaign from './campaign.model'
import CampaignTable, { ICampaignTable, ITableColumn, TABLE_COLUMN_TYPES, tableView } from './campaignTable.model'
import { normalizeCell, CellError } from './progress.service'
import { scheduleWorkbookSync, WORKBOOK_TABS } from './campaignWorkbook.service'
import { assertNotLocked, logCellEdit } from '../sheetConfig/sheetActivity'

/** Tab tabel bebas per campaign: /api/admin/campaigns/:id/tables */
const router = Router({ mergeParams: true })
router.use(requireAuth, requireRole('owner', 'admin', 'ce'))

const RESERVED = new Set([...Object.values(WORKBOOK_TABS), 'Recap per PIC'].map((n) => n.toLowerCase()))
const MAX_ROWS = 1000
const MAX_COLS = 60
const newId = () => crypto.randomBytes(6).toString('hex')
const colName = (i: number): string => (i < 26 ? String.fromCharCode(65 + i) : colName(Math.floor(i / 26) - 1) + colName(i % 26))

function cleanName(v: unknown): string {
  const name = String(v ?? '').trim().replace(/[[\]*?/\\:]/g, '').slice(0, 80) // karakter terlarang nama tab Google Sheets
  if (!name) throw new CellError('Nama tab wajib diisi')
  if (RESERVED.has(name.toLowerCase())) throw new CellError(`"${name}" sudah dipakai tab bawaan, pakai nama lain`)
  return name
}

function cleanColumns(input: unknown): ITableColumn[] {
  if (!Array.isArray(input)) throw new CellError('Kolom tidak valid')
  return input.slice(0, MAX_COLS).map((c: Partial<ITableColumn>, i) => ({
    id: typeof c?.id === 'string' && c.id ? c.id.slice(0, 40) : newId(),
    label: String(c?.label ?? '').trim().slice(0, 100) || `Kolom ${colName(i)}`,
    type: TABLE_COLUMN_TYPES.includes(c?.type as never) ? (c!.type as ITableColumn['type']) : 'text',
  }))
}

async function loadCampaign(req: AuthRequest) {
  await connectDB()
  return Campaign.findOne({ _id: req.params.id, tenantId: req.auth!.tenantId }).select('_id spreadsheetId')
}

/** Bungkus handler tabel: 404 kalau campaign/tabel tidak ada, CellError = pesan jelas ke admin */
const handle = (fn: (req: AuthRequest, res: Response, t: ICampaignTable, spreadsheetId?: string) => Promise<void>) => async (req: AuthRequest, res: Response) => {
  try {
    const campaign = await loadCampaign(req)
    if (!campaign) { res.status(404).json({ message: 'Campaign tidak ditemukan' }); return }
    const t = await CampaignTable.findOne({ _id: req.params.tableId, campaignId: campaign._id, tenantId: req.auth!.tenantId })
    if (!t) { res.status(404).json({ message: 'Tabel tidak ditemukan' }); return }
    await fn(req, res, t, campaign.spreadsheetId)
  } catch (err) {
    if (err instanceof CellError) { res.status(err.status ?? 400).json({ message: err.message }); return }
    console.error('Campaign table error:', err)
    res.status(500).json({ message: 'Gagal menyimpan tabel' })
  }
}
const saveAndSend = async (req: AuthRequest, res: Response, t: ICampaignTable) => {
  t.markModified('rows')
  await t.save()
  scheduleWorkbookSync(req.auth!.tenantId!, req.params.id)
  res.json(tableView(t))
}
const dropSheetTab = (spreadsheetId: string | undefined, title: string) => {
  if (spreadsheetId) deleteWorkbookTab(spreadsheetId, title).catch((err) => console.error('Delete sheet tab error:', err))
}

router.get('/', async (req: AuthRequest, res: Response) => {
  const campaign = await loadCampaign(req)
  if (!campaign) { res.status(404).json({ message: 'Campaign tidak ditemukan' }); return }
  const tables = await CampaignTable.find({ tenantId: req.auth!.tenantId, campaignId: campaign._id }).sort({ order: 1, createdAt: 1 })
  res.json(tables.map(tableView))
})

router.post('/', async (req: AuthRequest, res: Response) => {
  try {
    const campaign = await loadCampaign(req)
    if (!campaign) { res.status(404).json({ message: 'Campaign tidak ditemukan' }); return }
    const name = cleanName(req.body.name)
    if (await CampaignTable.exists({ tenantId: req.auth!.tenantId, campaignId: campaign._id, name })) throw new CellError(`Tab "${name}" sudah ada`)
    const count = await CampaignTable.countDocuments({ tenantId: req.auth!.tenantId, campaignId: campaign._id })
    const t = await CampaignTable.create({
      tenantId: req.auth!.tenantId, campaignId: campaign._id, name, order: count,
      columns: ['A', 'B', 'C', 'D'].map((l) => ({ id: newId(), label: `Kolom ${l}`, type: 'text' })),
      rows: Array.from({ length: 10 }, () => ({ id: newId(), cells: {} })),
    })
    scheduleWorkbookSync(req.auth!.tenantId!, req.params.id)
    res.status(201).json(tableView(t))
  } catch (err) {
    if (err instanceof CellError) { res.status(400).json({ message: err.message }); return }
    console.error('Campaign table create error:', err)
    res.status(500).json({ message: 'Gagal membuat tab' })
  }
})

/** Ganti nama tab dan/atau daftar kolom (tambah, sisip, hapus, ubah judul/tipe, pindah urutan) */
router.patch('/:tableId', handle(async (req, res, t, spreadsheetId) => {
  const oldName = t.name
  if ('name' in req.body) {
    const name = cleanName(req.body.name)
    if (name !== oldName && await CampaignTable.exists({ tenantId: req.auth!.tenantId, campaignId: t.campaignId, name, _id: { $ne: t._id } })) {
      throw new CellError(`Tab "${name}" sudah ada`)
    }
    t.name = name
  }
  if ('columns' in req.body) {
    t.columns = cleanColumns(req.body.columns)
    const ids = new Set(t.columns.map((c) => c.id))
    for (const r of t.rows) for (const k of Object.keys(r.cells || {})) if (!ids.has(k)) delete r.cells[k]
  }
  // Nama berubah: tab lama di Google Sheet dihapus, tab dengan nama baru dibuat saat sinkron
  if (t.name !== oldName) dropSheetTab(spreadsheetId, oldName)
  await saveAndSend(req, res, t)
}))

router.delete('/:tableId', handle(async (_req, res, t, spreadsheetId) => {
  await t.deleteOne()
  dropSheetTab(spreadsheetId, t.name)
  res.json({ ok: true })
}))

/** Tambah baris kosong: `after`/`before` = id baris acuan (sisip), tanpa itu di paling bawah */
router.post('/:tableId/rows', handle(async (req, res, t) => {
  const count = Math.max(1, Math.min(200, Number(req.body.count) || 1))
  if (t.rows.length + count > MAX_ROWS) throw new CellError(`Maksimal ${MAX_ROWS} baris per tab`)
  const fresh = Array.from({ length: count }, () => ({ id: newId(), cells: {} }))
  const ref = t.rows.findIndex((r) => r.id === (req.body.after ?? req.body.before))
  if (ref >= 0) t.rows.splice(req.body.after ? ref + 1 : ref, 0, ...fresh)
  else t.rows.push(...fresh)
  await saveAndSend(req, res, t)
}))

router.delete('/:tableId/rows/:rowId', handle(async (req, res, t) => {
  t.rows = t.rows.filter((r) => r.id !== req.params.rowId)
  await saveAndSend(req, res, t)
}))

/** Isi satu sel. Rumus (=…) disimpan apa adanya; selain itu divalidasi sesuai tipe kolom. */
router.patch('/:tableId/cell', handle(async (req, res, t) => {
  const row = t.rows.find((r) => r.id === req.body.rowId)
  const col = t.columns.find((c) => c.id === req.body.colId)
  if (!row || !col) throw new CellError('Sel tidak ditemukan', 404)
  await assertNotLocked(req, `table:${t._id}`, col.label)
  const text = String(req.body.value ?? '').trim()
  let value: string | number | undefined
  if (text.startsWith('=') && text.length > 1) {
    if (text.length > 1000) throw new CellError('Rumus maksimal 1000 karakter')
    value = text
  } else if (col.type === 'image') {
    // Kolom gambar: dikosongkan, atau tempel link gambar langsung (selain upload)
    if (text && !text.split(/\s+/).every((u) => /^https?:\/\/\S+$/i.test(u))) throw new CellError('Upload gambar lewat tombol Upload, atau tempel link gambar (https://…)')
    value = text || undefined
  } else {
    value = normalizeCell(col.type, text, false)
  }
  row.cells = { ...(row.cells || {}) }
  if (value === undefined) delete row.cells[col.id]
  else row.cells[col.id] = value
  logCellEdit(req, `table:${t._id}`, row.id, col.label, value)
  await saveAndSend(req, res, t)
}))

router.post('/:tableId/cell/upload', upload.array('files', 6), handle(async (req, res, t) => {
  const row = t.rows.find((r) => r.id === req.body.rowId)
  const col = t.columns.find((c) => c.id === req.body.colId)
  if (!row || !col) throw new CellError('Sel tidak ditemukan', 404)
  if (col.type !== 'image') throw new CellError('Kolom ini bukan kolom gambar')
  const files = (req.files as Express.Multer.File[] | undefined) ?? []
  if (!files.length) throw new CellError('Pilih minimal 1 gambar')
  let urls: string[]
  try {
    urls = await Promise.all(files.map((f) => uploadToCloudinary(f.buffer, `tables/${req.params.id}`)))
  } catch (err) {
    console.error('Cloudinary upload error (table):', err)
    throw new CellError('Upload gambar gagal. Coba lagi.', 502)
  }
  row.cells = { ...(row.cells || {}), [col.id]: [String(row.cells?.[col.id] ?? ''), ...urls].join(' ').trim() }
  await saveAndSend(req, res, t)
}))

export default router
