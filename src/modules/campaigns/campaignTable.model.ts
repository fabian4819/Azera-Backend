import mongoose, { Schema, Document, Types } from 'mongoose'
import { withTenant } from '../../db/tenantPlugin'
import { evaluateTable } from '../../lib/formula'

/** Tab "tabel bebas" per campaign (mis. rundown, budget breakdown, shot list): kolom & baris diisi admin
 * di platform, ikut jadi tab di Google Sheet internal campaign. Sel boleh berisi rumus (=SUM(B2:B5)). */
export const TABLE_COLUMN_TYPES = ['text', 'number', 'date', 'link', 'image'] as const
export type TableColumnType = (typeof TABLE_COLUMN_TYPES)[number]

export interface ITableColumn { id: string; label: string; type: TableColumnType }
export interface ITableRow { id: string; cells: Record<string, string | number> }

export interface ICampaignTable extends Document {
  tenantId: Types.ObjectId
  campaignId: Types.ObjectId
  name: string
  columns: ITableColumn[]
  rows: ITableRow[]
  order: number
}

const CampaignTableSchema = new Schema<ICampaignTable>(
  {
    tenantId: { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
    campaignId: { type: Schema.Types.ObjectId, ref: 'Campaign', required: true },
    name: { type: String, required: true },
    columns: [{ _id: false, id: { type: String, required: true }, label: { type: String, required: true }, type: { type: String, enum: TABLE_COLUMN_TYPES, default: 'text' } }],
    rows: [{ _id: false, id: { type: String, required: true }, cells: { type: Schema.Types.Mixed, default: {} } }],
    order: { type: Number, default: 0 },
  },
  { timestamps: true, minimize: false }
)

/** Tabel untuk frontend: hasil rumus (values) + rumus asli per "baris:kolom" */
export function tableView(t: ICampaignTable) {
  const raw = t.rows.map((r) => t.columns.map((c) => r.cells?.[c.id] ?? ''))
  const { values, formulas } = evaluateTable(raw)
  return { _id: String(t._id), name: t.name, columns: t.columns, rowIds: t.rows.map((r) => r.id), values, formulas }
}

withTenant(CampaignTableSchema)
CampaignTableSchema.index({ tenantId: 1, campaignId: 1, order: 1 })

export default mongoose.model<ICampaignTable>('CampaignTable', CampaignTableSchema)
