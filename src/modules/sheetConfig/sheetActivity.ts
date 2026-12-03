import { Router, Response } from 'express'
import mongoose, { Schema, Document, Types } from 'mongoose'
import { withTenant } from '../../db/tenantPlugin'
import { connectDB } from '../../db/connect'
import { requireAuth, requireRole, AuthRequest, effectiveRole } from '../../middleware/auth'
import User from '../users/user.model'
import { SheetConfig } from './sheetConfig.routes'
import { CellError } from '../campaigns/progress.service'

/**
 * Riwayat perubahan & komentar per sel tabel platform. Sel = (key tabel, id baris, judul kolom), key sama dengan
 * SheetConfig ("campaign:<id>:master", "campaign:<id>:recap", "table:<id>").
 */
export interface ISheetActivity extends Document {
  tenantId: Types.ObjectId
  key: string
  rowId: string
  column: string
  kind: 'edit' | 'comment'
  text: string
  userId?: string
  userName: string
  resolved?: boolean
  createdAt: Date
}

const SheetActivitySchema = new Schema<ISheetActivity>(
  {
    tenantId: { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
    key: { type: String, required: true },
    rowId: { type: String, required: true },
    column: { type: String, required: true },
    kind: { type: String, enum: ['edit', 'comment'], required: true },
    text: { type: String, default: '' },
    userId: String,
    userName: { type: String, default: '' },
    resolved: Boolean,
  },
  { timestamps: { createdAt: true, updatedAt: false } }
)
withTenant(SheetActivitySchema)
SheetActivitySchema.index({ tenantId: 1, key: 1, rowId: 1, column: 1, createdAt: -1 })
const SheetActivity = mongoose.model<ISheetActivity>('SheetActivity', SheetActivitySchema)

// ponytail: cache nama user di memori proses (nama jarang berubah), hilang saat restart
const names = new Map<string, string>()
async function userName(userId?: string): Promise<string> {
  if (!userId) return 'Sistem'
  if (!names.has(userId)) names.set(userId, (await User.findById(userId).select('name').lean())?.name || 'Admin')
  return names.get(userId)!
}

/** Catat perubahan sel (best-effort: gagal mencatat tidak membatalkan simpan) */
export function logCellEdit(req: AuthRequest, key: string, rowId: string, column: string, value: unknown) {
  void (async () => {
    await SheetActivity.create({
      tenantId: req.auth!.tenantId, key, rowId, column, kind: 'edit',
      text: String(value ?? '').slice(0, 1000), userId: req.auth!.userId, userName: await userName(req.auth!.userId),
    })
  })().catch((err) => console.error('Sheet activity log error:', err))
}

/** Kolom yang dikunci owner (SheetConfig.locks) cuma boleh diedit owner/developer */
export async function assertNotLocked(req: AuthRequest, key: string, column: string) {
  if (effectiveRole(String(req.auth!.role)) === 'owner') return
  const c = await SheetConfig.findOne({ tenantId: req.auth!.tenantId, key }).select('locks').lean()
  if (c?.locks?.includes(column)) throw new CellError(`Kolom "${column}" dikunci, hanya owner yang bisa mengubah`, 403)
}

const router = Router()
router.use(requireAuth, requireRole('owner', 'admin', 'ce'))
const str = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max)

/** Riwayat + komentar satu sel, terbaru dulu */
router.get('/:key/cell', async (req: AuthRequest, res: Response) => {
  await connectDB()
  const items = await SheetActivity.find({ tenantId: req.auth!.tenantId, key: str(req.params.key, 120), rowId: str(req.query.rowId, 80), column: str(req.query.column, 120) })
    .sort({ createdAt: -1 }).limit(60).lean()
  res.json(items.map((x) => ({ _id: String(x._id), kind: x.kind, text: x.text, userName: x.userName, resolved: Boolean(x.resolved), createdAt: x.createdAt })))
})

/** Sel yang punya komentar belum selesai (untuk penanda di pojok sel) */
router.get('/:key/commented', async (req: AuthRequest, res: Response) => {
  await connectDB()
  const rows = await SheetActivity.aggregate([
    { $match: { tenantId: new Types.ObjectId(String(req.auth!.tenantId)), key: str(req.params.key, 120), kind: 'comment', resolved: { $ne: true } } },
    { $group: { _id: { rowId: '$rowId', column: '$column' }, count: { $sum: 1 } } },
  ])
  res.json(rows.map((r) => ({ rowId: r._id.rowId, column: r._id.column, count: r.count })))
})

router.post('/:key/comments', async (req: AuthRequest, res: Response) => {
  await connectDB()
  const text = str(req.body.text, 1000)
  const rowId = str(req.body.rowId, 80), column = str(req.body.column, 120)
  if (!text || !rowId || !column) { res.status(400).json({ message: 'Komentar kosong' }); return }
  const c = await SheetActivity.create({
    tenantId: req.auth!.tenantId, key: str(req.params.key, 120), rowId, column, kind: 'comment', text,
    userId: req.auth!.userId, userName: await userName(req.auth!.userId),
  })
  res.status(201).json({ _id: String(c._id) })
})

router.patch('/:key/comments/:commentId', async (req: AuthRequest, res: Response) => {
  await connectDB()
  await SheetActivity.updateOne({ _id: req.params.commentId, tenantId: req.auth!.tenantId, key: str(req.params.key, 120), kind: 'comment' }, { resolved: Boolean(req.body.resolved) })
  res.json({ ok: true })
})

export default router
