import { Router, Response } from 'express'
import mongoose, { Schema, Document, Types } from 'mongoose'
import { withTenant } from '../../db/tenantPlugin'
import { connectDB } from '../../db/connect'
import { requireAuth, requireRole, AuthRequest, effectiveRole } from '../../middleware/auth'

/**
 * Pengaturan tabel yang dipakai bersama tim (bukan per browser): pilihan dropdown per kolom (data validation),
 * aturan warna otomatis (conditional formatting) dan tampilan tersimpan (filter view). Kunci = tabel, mis.
 * "campaign:<id>:master" atau "table:<id>"; kolom dirujuk lewat judulnya supaya tetap benar walau dipindah.
 */
export interface ISheetConfig extends Document {
  tenantId: Types.ObjectId
  key: string
  validations: Record<string, string[]>
  rules: { header: string; op: string; a: string; b?: string; color: string; row: boolean }[]
  views: { name: string; state: unknown }[]
  /** Judul kolom yang hanya boleh diedit owner */
  locks: string[]
}

const SheetConfigSchema = new Schema<ISheetConfig>(
  {
    tenantId: { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
    key: { type: String, required: true },
    validations: { type: Schema.Types.Mixed, default: {} },
    rules: { type: Schema.Types.Mixed, default: [] },
    views: { type: Schema.Types.Mixed, default: [] },
    locks: { type: [String], default: [] },
  },
  { timestamps: true, minimize: false }
)
withTenant(SheetConfigSchema)
SheetConfigSchema.index({ tenantId: 1, key: 1 }, { unique: true })
export const SheetConfig = mongoose.model<ISheetConfig>('SheetConfig', SheetConfigSchema)

const OPS = new Set(['empty', 'notEmpty', 'contains', 'notContains', 'startsWith', 'endsWith', 'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'between', 'notBetween'])
const str = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max)

function clean(body: Record<string, unknown>) {
  const out: Partial<Pick<ISheetConfig, 'validations' | 'rules' | 'views' | 'locks'>> = {}
  if (Array.isArray(body.locks)) out.locks = body.locks.map((h) => str(h, 120)).filter(Boolean).slice(0, 100)
  if (body.validations && typeof body.validations === 'object') {
    out.validations = Object.fromEntries(Object.entries(body.validations as Record<string, unknown>).slice(0, 100)
      .map(([h, opts]) => [str(h, 120), (Array.isArray(opts) ? opts : []).map((o) => str(o, 100)).filter(Boolean).slice(0, 50)] as const)
      .filter(([h, opts]) => h && opts.length))
  }
  if (Array.isArray(body.rules)) {
    out.rules = body.rules.slice(0, 50).map((r: Record<string, unknown>) => ({
      header: str(r?.header, 120), op: OPS.has(String(r?.op)) ? String(r.op) : 'eq', a: str(r?.a, 200), b: str(r?.b, 200) || undefined,
      color: /^#[0-9a-f]{6}$/i.test(String(r?.color)) ? String(r.color) : '#fde7c9', row: Boolean(r?.row),
    })).filter((r) => r.header)
  }
  if (Array.isArray(body.views)) {
    // ponytail: isi state tampilan tidak divalidasi detail (cuma dipakai ulang oleh frontend), dibatasi ukurannya
    out.views = body.views.slice(0, 30).map((v: Record<string, unknown>) => ({ name: str(v?.name, 60), state: v?.state ?? {} }))
      .filter((v) => v.name && JSON.stringify(v.state).length < 20_000)
  }
  return out
}

const router = Router()
router.use(requireAuth, requireRole('owner', 'admin', 'ce'))

router.get('/:key', async (req: AuthRequest, res: Response) => {
  await connectDB()
  const c = await SheetConfig.findOne({ tenantId: req.auth!.tenantId, key: str(req.params.key, 120) }).lean()
  res.json({ validations: c?.validations ?? {}, rules: c?.rules ?? [], views: c?.views ?? [], locks: c?.locks ?? [] })
})

router.put('/:key', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    // Kunci kolom cuma boleh diatur owner
    if ('locks' in (req.body || {}) && effectiveRole(String(req.auth!.role)) !== 'owner') { res.status(403).json({ message: 'Hanya owner yang bisa mengunci kolom' }); return }
    const c = await SheetConfig.findOneAndUpdate(
      { tenantId: req.auth!.tenantId, key: str(req.params.key, 120) },
      { $set: clean(req.body || {}) },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean()
    res.json({ validations: c?.validations ?? {}, rules: c?.rules ?? [], views: c?.views ?? [], locks: c?.locks ?? [] })
  } catch (err) {
    console.error('Sheet config error:', err)
    res.status(500).json({ message: 'Gagal menyimpan pengaturan tabel' })
  }
})

export default router
