import mongoose, { Schema, Document, Types } from 'mongoose'
import { withTenant } from '../../db/tenantPlugin'

export type Gender = 'male' | 'female_hijab' | 'female_non_hijab'
export type SocialPlatform = 'instagram' | 'tiktok' | 'threads' | 'x'
export type CreatorActivity = 'kol' | 'koc' | 'ugc' | 'affiliator' | 'live_streamer'
export type ComplianceStatus = 'ok' | 'sp1' | 'sp2_blacklist'

interface ISocialAccount {
  platform: SocialPlatform
  username: string
  /** Opsional sejak form KOL tidak lagi menanyakan link profil (admin bisa nebak dari username) */
  profileUrl?: string
  followers: number
}

interface IPerformanceScore {
  engagement: number
  reach: number
  overall: number
  updatedAt: Date
}

export interface ICreator extends Document {
  tenantId: Types.ObjectId
  name: string
  phone: string
  /** Nomor WA lama: daftar campaign dengan email yang sama tapi nomor beda = profil yang sama, nomor diganti yang baru */
  previousPhones?: string[]
  password?: string
  email?: string
  /** Opsional, creator hasil import historis (AD-28) mungkin belum punya data ini */
  gender?: Gender
  /** Tidak pernah diserialisasi ke JSON (lihat toJSON transform di bawah), dashboard/API/sheet
   * cuma pernah lihat `age` (virtual, dihitung dari ini), bukan tanggal lahir mentahnya. */
  birthDate?: Date
  /** Virtual, dihitung dari birthDate, bukan field tersimpan */
  age?: number
  domicile?: { province?: string; city?: string }
  socials: ISocialAccount[]
  activities: CreatorActivity[]
  niches: string[]
  nicheOther?: string
  contentStyles: string[]
  contentStyleOther?: string
  bankAccount?: { bankName: string; accountNumber: string; accountName: string }
  /** Balasan WA mentah atas permintaan info rekening (Recap Payment), referensi admin isi kolom rekening manual */
  pendingPaymentReply?: { raw: string; receivedAt: Date }
  /** Kapan admin terakhir minta info rekening lewat WA; dipakai cocokkan balasan masuk */
  paymentInfoRequestedAt?: Date
  npwp?: string
  /** AD-49: estimasi rate 1x video posting, sebagai referensi awal, bukan kesepakatan final */
  rateEstimateType?: 'nominal' | 'unknown'
  rateEstimateAmount?: number
  rateNegotiable?: 'yes' | 'no' | 'depends'
  mediaKitUrl?: string
  portfolioLink?: string
  photoUrl?: string
  /** AD-50: dikumpulkan di apply-flow campaign (step profil), dipakai buat kirim produk & data
   * campaign yang butuh alamat fisik/almamater (mis. eligibility seragam sekolah/almet). */
  address?: string
  postalCode?: string
  school?: string
  performanceScore: IPerformanceScore
  complianceStatus: ComplianceStatus
  sp1Until?: Date
  cancelCount: number
  /** form = KOL Register umum, extension = ditambah admin dari KOL Lister,
   * campaign = daftar lewat link apply campaign, import = import sheet campaign historis */
  source: 'form' | 'extension' | 'campaign' | 'import'
  status: 'pending' | 'reviewing' | 'approved' | 'rejected'
  createdAt: Date
  updatedAt: Date
}

const SocialAccountSchema = new Schema<ISocialAccount>(
  {
    platform: { type: String, enum: ['instagram', 'tiktok', 'threads', 'x'], required: true },
    username: { type: String, required: true },
    profileUrl: { type: String },
    followers: { type: Number, required: true, default: 0 },
  },
  { _id: false }
)

const CreatorSchema = new Schema<ICreator>(
  {
    name: { type: String, required: true },
    phone: { type: String, required: true },
    previousPhones: { type: [String], default: undefined },
    password: String,
    email: String,
    gender: { type: String, enum: ['male', 'female_hijab', 'female_non_hijab'] },
    birthDate: Date,
    domicile: {
      province: String,
      city: String,
    },
    socials: [SocialAccountSchema],
    activities: [{ type: String, enum: ['kol', 'koc', 'ugc', 'affiliator', 'live_streamer'] }],
    niches: [String],
    nicheOther: String,
    contentStyles: [String],
    contentStyleOther: String,
    bankAccount: {
      bankName: String,
      accountNumber: String,
      accountName: String,
    },
    pendingPaymentReply: { raw: String, receivedAt: Date },
    paymentInfoRequestedAt: Date,
    npwp: String,
    rateEstimateType: { type: String, enum: ['nominal', 'unknown'] },
    rateEstimateAmount: Number,
    rateNegotiable: { type: String, enum: ['yes', 'no', 'depends'] },
    mediaKitUrl: String,
    portfolioLink: String,
    photoUrl: String,
    address: String,
    postalCode: String,
    school: String,
    performanceScore: {
      engagement: { type: Number, default: 0 },
      reach: { type: Number, default: 0 },
      overall: { type: Number, default: 0 },
      updatedAt: { type: Date, default: Date.now },
    },
    complianceStatus: { type: String, enum: ['ok', 'sp1', 'sp2_blacklist'], default: 'ok' },
    sp1Until: Date,
    cancelCount: { type: Number, default: 0 },
    source: { type: String, enum: ['form', 'extension', 'campaign', 'import'], default: 'form' },
    status: { type: String, enum: ['pending', 'reviewing', 'approved', 'rejected'], default: 'pending' },
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
      // birthDate dipakai buat HITUNG usia saja, jangan pernah keluar ke response API. Berlaku
      // di semua endpoint (dashboard, dan sheet/export kalau ada nanti), bukan cuma di satu route.
      transform: (_doc, ret) => {
        delete ret.birthDate
        return ret
      },
    },
  }
)

// Usia dibulatkan ke bawah (belum ulang tahun tahun ini = belum genap), bukan field tersimpan,
// selalu dihitung ulang dari birthDate saat dokumen diserialisasi.
CreatorSchema.virtual('age').get(function (this: ICreator) {
  if (!this.birthDate) return undefined
  const today = new Date()
  let age = today.getFullYear() - this.birthDate.getFullYear()
  const hadBirthdayThisYear =
    today.getMonth() > this.birthDate.getMonth() ||
    (today.getMonth() === this.birthDate.getMonth() && today.getDate() >= this.birthDate.getDate())
  if (!hadBirthdayThisYear) age -= 1
  return age
})

withTenant(CreatorSchema)
CreatorSchema.index({ tenantId: 1, phone: 1 }, { unique: true })
// Creator hasil import (source 'import') tidak punya email, jangan sampai dianggap "duplikat"
// satu sama lain. Pakai partial, BUKAN sparse: sparse di index compound tetap mengindeks dokumen
// selama salah satu field (tenantId) ada, jadi email kosong kedua kena E11000.
CreatorSchema.index(
  { tenantId: 1, email: 1 },
  { unique: true, partialFilterExpression: { email: { $type: 'string' } }, name: 'tenantId_1_email_1_partial' }
)

/** Variasi penulisan nomor WA yang sama (0812.. / 62812.. / +62812.. / 812..), nomor di DB tersimpan apa adanya
 * dari form, jadi cari creator pakai `phone: { $in: phoneVariants(x) }`, jangan cocok persis. */
export function phoneVariants(raw: string): string[] {
  const d = raw.replace(/\D/g, '')
  const local = d.startsWith('62') ? d.slice(2) : d.startsWith('0') ? d.slice(1) : d
  return [...new Set([raw, d, local, `0${local}`, `62${local}`, `+62${local}`])]
}

export default mongoose.model<ICreator>('Creator', CreatorSchema)
