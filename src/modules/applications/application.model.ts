import mongoose, { Schema, Document, Types } from 'mongoose'
import { withTenant } from '../../db/tenantPlugin'

export type CurationResult = 'highly_recommended' | 'recommended' | 'need_review' | 'rejected'
export type ApplicationStatus = 'pending' | 'accepted' | 'rejected'

export interface IApplication extends Document {
  tenantId: Types.ObjectId
  campaignId: Types.ObjectId
  creatorId: Types.ObjectId
  answers: {
    followers?: number
    engagement?: number
    niches?: string[]
    notes?: string
  }
  curationResult: CurationResult
  curationReason?: string
  /** AD-47: jawaban untuk Campaign.customFields, keyed by ICustomField.id */
  customAnswers: Record<string, string | string[]>
  status: ApplicationStatus
  decidedByUserId?: Types.ObjectId
  decidedAt?: Date
  /** AD-adjustment-4: stage 2 (client), terpisah dari `status` (stage 1, admin). Baru masuk
   * Campaign Tracker + master sheet kalau status DAN clientApprovalStatus sama-sama 'accepted'. */
  clientApprovalStatus: ApplicationStatus
  /** Catatan bebas client per creator (kolom "Catatan Client" di tab Listing sheet & dashboard client) */
  clientNote?: string
  /** Isi kolom bebas client (Campaign.clientColumns), key = id kolom */
  clientFields?: Record<string, string>
  /** PIC/Handle-by yang "pegang" creator ini di campaign, harus salah satu PIC yang sudah
   * di-assign ke campaign (lihat POST /:id/pic di campaign.routes.ts), divalidasi di
   * application.routes.ts. Dipakai buat filter dashboard PIC portal per-creator, bukan cuma per-campaign. */
  picUserId?: Types.ObjectId
  /** Isian bebas "Handle by" dari form Apply (bukan akun, beda dengan PIC) */
  handleBy?: string
  /** Nilai kolom progress bebas (Campaign.progressColumns tanpa `submission`), keyed by column id */
  progress: Record<string, string | number>
  /** Magic link portal creator untuk campaign ini (/portal/:token), dibuat saat accepted */
  portalToken?: string
  /** Campaign buzzer: akun yang diwakili baris ini (satu creator bisa punya beberapa Application per campaign) */
  account?: { platform: string; username: string; followers?: number }
  /** '' untuk campaign biasa, `platform:username` untuk buzzer, bagian dari unique index */
  accountKey: string
  /** Isian creator di form Apply kalau Campaign.criteria.threadsRecentViews aktif */
  threadsRecentViews?: number
  /** Isian form Apply kalau Campaign.applyFields.age / gender aktif */
  /** Rentang usia pilihan (criteria.ages), atau angka di campaign lama */
  age?: number | string
  gender?: 'male' | 'female'
  /** Isi kolom bebas admin tab Pendaftar (Campaign.applicantColumns), key = id kolom */
  adminFields?: Record<string, string>
  /** Avg views isian manual admin per platform, menimpa hasil scan ekstensi (mis. belum pernah post video) */
  manualAvgViews?: Record<string, number>
  /** Isian manual admin di tab Pendaftar per kunci kolom, menimpa nilai asli (cuma di sheet campaign ini) */
  cellOverrides?: Record<string, string | number>
  /** Kapan creator dikabari lolos (WA/email), supaya akun-akun buzzer dikabari sekali dalam satu pesan */
  acceptedNotifiedAt?: Date
  /** AD-25: pelacakan pembayaran ke creator, follow-up manual via admin, tanpa otomasi */
  creatorPaymentStatus: 'unpaid' | 'paid'
  createdAt: Date
  updatedAt: Date
}

const ApplicationSchema = new Schema<IApplication>(
  {
    campaignId: { type: Schema.Types.ObjectId, ref: 'Campaign', required: true },
    creatorId: { type: Schema.Types.ObjectId, ref: 'Creator', required: true },
    answers: {
      followers: Number,
      engagement: Number,
      niches: [String],
      notes: String,
    },
    curationResult: {
      type: String,
      enum: ['highly_recommended', 'recommended', 'need_review', 'rejected'],
      default: 'need_review',
    },
    curationReason: String,
    customAnswers: { type: Schema.Types.Mixed, default: {} },
    status: { type: String, enum: ['pending', 'accepted', 'rejected'], default: 'pending' },
    decidedByUserId: { type: Schema.Types.ObjectId, ref: 'User' },
    decidedAt: Date,
    clientApprovalStatus: { type: String, enum: ['pending', 'accepted', 'rejected'], default: 'pending' },
    clientNote: { type: String, maxlength: 2000 },
    clientFields: { type: Schema.Types.Mixed, default: {} },
    picUserId: { type: Schema.Types.ObjectId, ref: 'PicUser' },
    handleBy: String,
    progress: { type: Schema.Types.Mixed, default: {} },
    portalToken: String,
    account: { platform: String, username: String, followers: Number },
    accountKey: { type: String, default: '' },
    threadsRecentViews: Number,
    age: Schema.Types.Mixed,
    gender: { type: String, enum: ['male', 'female'] },
    adminFields: { type: Schema.Types.Mixed, default: undefined },
    manualAvgViews: { type: Schema.Types.Mixed, default: undefined },
    cellOverrides: { type: Schema.Types.Mixed, default: undefined },
    acceptedNotifiedAt: Date,
    creatorPaymentStatus: { type: String, enum: ['unpaid', 'paid'], default: 'unpaid' },
  },
  { timestamps: true }
)

withTenant(ApplicationSchema)
// accountKey: campaign buzzer boleh beberapa Application per creator (satu per akun). Index lama
// tenantId_1_campaignId_1_creatorId_1 di-drop manual di DB saat deploy fitur buzzer.
ApplicationSchema.index({ tenantId: 1, campaignId: 1, creatorId: 1, accountKey: 1 }, { unique: true })
ApplicationSchema.index({ portalToken: 1 }, { unique: true, partialFilterExpression: { portalToken: { $type: 'string' } } })

export default mongoose.model<IApplication>('Application', ApplicationSchema)
