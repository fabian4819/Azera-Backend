import mongoose, { Schema, Document } from 'mongoose'

export interface ITenant extends Document {
  name: string
  slug: string
  settings: {
    waNumber?: string
    /** Link undangan grup WA PIC (grup minta izin bergabung, admin approve di WA), tampil di portal PIC */
    picGroupLink?: string
    /** Grup WA management partner under Azera (akun kind 'management') */
    managementGroupLink?: string
    contactEmail?: string
    /** Toggle bot balasan otomatis (leadBot) per bot, undefined dianggap aktif */
    autoReply?: { partnership?: boolean; creator?: boolean }
    /** Kolom tambahan Rekap Keuangan yang dibuat owner. income/expense ikut dihitung ke uang masuk/keluar. */
    financeRecapColumns?: { key: string; label: string; type: 'text' | 'income' | 'expense' }[]
    /** Spreadsheet Rekap Keuangan di Shared Drive (financeSheet.service.ts) */
    financeRecapSpreadsheetId?: string
    /** Pemicu Apps Script (edit sheet → platform) sudah terpasang untuk spreadsheet itu */
    financeRecapHooked?: boolean
    /** Spreadsheet terpisah khusus klien Pintarnya + status pemicunya */
    financeRecapPintarnyaSpreadsheetId?: string
    financeRecapPintarnyaHooked?: boolean
    /** Spreadsheet Rekap Keuangan ringkas (semua klien, kolom s.d. Total Payment, read-only) */
    financeRecapPaymentSpreadsheetId?: string
    financeRecapPaymentHooked?: boolean
  }
  createdAt: Date
  updatedAt: Date
}

const TenantSchema = new Schema<ITenant>(
  {
    name: { type: String, required: true },
    slug: { type: String, required: true, unique: true },
    settings: {
      waNumber: String,
      picGroupLink: String,
      managementGroupLink: String,
      contactEmail: String,
      autoReply: { partnership: Boolean, creator: Boolean },
      financeRecapColumns: [{ _id: false, key: String, label: String, type: { type: String, enum: ['text', 'income', 'expense'] } }],
      financeRecapSpreadsheetId: String,
      financeRecapHooked: Boolean,
      financeRecapPintarnyaSpreadsheetId: String,
      financeRecapPintarnyaHooked: Boolean,
      financeRecapPaymentSpreadsheetId: String,
      financeRecapPaymentHooked: Boolean,
    },
  },
  { timestamps: true }
)

export default mongoose.model<ITenant>('Tenant', TenantSchema)
