import mongoose, { Schema, Document, Types } from 'mongoose'
import { withTenant } from '../../db/tenantPlugin'

/**
 * Progress campaign (Okt 2026, menggantikan 17 tahap): listing (campaign dibuat, form disebar ke creator & grup)
 * → running (form ditutup, admin pilih Running) → insight → report → completed. `rejected` = ditolak setelah listing.
 * Semua dipindahkan manual oleh admin (workflow.service.ts).
 */
export const WORKFLOW_STAGES = ['listing', 'running', 'insight', 'report', 'completed', 'rejected'] as const

/** Tahap lama (17 tahap) → tahap baru, dipakai migrasi sekali jalan saat server production start (index.ts). */
export const LEGACY_STAGE_MAP: Record<string, WorkflowStage> = {
  draft: 'listing', open_registration: 'listing',
  internal_review: 'running', smart_recommendation: 'running', creator_approved: 'running', client_approval: 'running',
  brief_sent: 'running', waiting_draft: 'running', content_review: 'running', revision: 'running', waiting_post: 'running', posted: 'running',
  waiting_insight: 'insight', insight_collected: 'insight',
  report_generated: 'report',
}

export type WorkflowStage = (typeof WORKFLOW_STAGES)[number]

/**
 * AD-47: pertanyaan tambahan custom per campaign di form Apply, ala Google Forms.
 * Field inti (nama/WA/gender/domisili/sosmed/dst) tetap tersimpan di Creator,
 * ini murni pertanyaan EKSTRA yang ditambahkan admin, jawabannya masuk ke
 * Application.customAnswers (lihat application.model.ts), tidak menggantikan
 * field inti supaya Smart Curation (yang baca dari Creator, bukan dari sini)
 * tidak perlu berubah.
 */
export const APPROVAL_FLOWS = ['two_step', 'client_only', 'azera_only'] as const
export type ApprovalFlow = (typeof APPROVAL_FLOWS)[number]

export type CustomFieldType = 'text' | 'textarea' | 'number' | 'select' | 'checkbox' | 'file'

export interface ICustomField {
  id: string
  label: string
  /** Keterangan opsional dari admin, tampil di bawah judul pertanyaan di form apply */
  description?: string
  type: CustomFieldType
  required: boolean
  /** Dipakai untuk type 'select' (pilih satu) & 'checkbox' (bisa lebih dari satu) */
  options?: string[]
  /** Gambar contoh dari admin (mis. contoh screenshot yang benar), tampil di bawah keterangan */
  imageUrl?: string
}

/**
 * Field default form Apply. Nama/WA/Email selalu ada & wajib (tidak bisa dihapus admin).
 * PIC & Handle by default aktif, admin boleh mematikan per campaign.
 */
export interface IApplyFields {
  pic: boolean
  handleBy: boolean
  handleByRequired: boolean
  /** Field Niche: default ada & wajib, admin bisa hapus dari form atau jadikan opsional */
  niches?: boolean
  nichesRequired?: boolean
  /** Field Recent Views Threads (kalau criteria.threadsRecentViews aktif): undefined = wajib */
  threadsRecentViewsRequired?: boolean
  /** Lama: Usia (angka) & Gender di form apply. Campaign baru pakai criteria.askAge / criteria.genders */
  age?: boolean
  gender?: boolean
  /** Urutan field form apply hasil drag admin: key default (name, phone, email, niches, domicile,
   * social:<platform>, pic, handleBy) + id custom field. Kosong = urutan default. */
  order?: string[]
  /** Keterangan opsional admin untuk field default, key sama dengan order (name, niches, social:tiktok, ...) */
  descriptions?: Record<string, string>
}

/** Akses creator ke satu kolom di tabel portal (magic link). 'edit' cuma berlaku untuk kolom progress. */
export type CreatorAccess = 'hidden' | 'view' | 'edit'

/** Field Submission yang bisa diikat ke kolom progress, isinya ditulis ke Submission (bukan
 * disimpan terpisah) supaya Report, analytics, workflow & ekstensi tetap baca dari sumber yang sama. */
export const SUBMISSION_FIELDS = ['link', 'postedAt', 'views', 'likes', 'comments', 'shares', 'saves', 'reach', 'screenshots'] as const
export type SubmissionField = (typeof SUBMISSION_FIELDS)[number]
export const PROGRESS_TYPES = ['text', 'number', 'date', 'link', 'image'] as const
export type ProgressType = (typeof PROGRESS_TYPES)[number]

/**
 * Kolom tambahan di Master Sheet yang dibuat admin. Tanpa `submission` = kolom bebas (nilai di
 * Application.progress). Dengan `submission` = nilai dibaca/ditulis ke Submission creator itu
 * untuk tipe+platform tsb (1 baris per creator, makanya beda platform = beda kolom).
 */
/** Kolom bebas buatan admin yang DIISI CLIENT (teks), per creator, di tab Listing atau Campaign Tracker
 * sheet client + dashboard client. Nilainya di Application.clientFields[id]. */
export interface IClientColumn {
  id: string
  label: string
  tab: 'listing' | 'tracker'
}

export interface IProgressColumn {
  id: string
  label: string
  type: ProgressType
  submission?: { type: 'draft' | 'post'; platform: 'instagram' | 'tiktok' | 'threads' | 'x'; field: SubmissionField }
  creatorAccess: CreatorAccess
}

export interface ICampaign extends Document {
  tenantId: Types.ObjectId
  brandId: Types.ObjectId
  name: string
  objective: string
  deliverables: string[]
  budget: number
  timeline: { startDate?: Date; endDate?: Date }
  criteria: {
    niches: string[]
    /** Lama (satu angka untuk semua platform), masih dibaca untuk campaign lama */
    minFollowers?: number
    /** Min. followers per platform yang dicentang */
    minFollowersByPlatform?: Partial<Record<'instagram' | 'tiktok' | 'threads' | 'x', number>>
    provinces: string[]
    /** Opsional, kota/kabupaten target (dicocokkan tanpa awalan Kota/Kabupaten) */
    cities?: string[]
    platforms: string[]
    /** Kolom Avg Views/Likes/Comments (scan ekstensi) di sheet Pendaftar & Listing client; undefined = tampil */
    avgMetrics?: boolean
    /** Form Apply: field "Recent Views" di samping followers Threads (wajib kalau aktif); undefined = tidak ditanya */
    threadsRecentViews?: boolean
    /** Campaign buzzer: maks akun per platform yang boleh didaftarkan satu creator (ada nilai > 0 = buzzer).
     * Tiap akun jadi satu Application (baris sendiri di semua sheet), lihat Application.account. */
    buzzerMax?: Partial<Record<'instagram' | 'tiktok' | 'threads' | 'x', number>>
    /** Form Apply tanya usia (isian angka, wajib) */
    askAge?: boolean
    /** Lama: pilihan rentang usia; sekarang cuma tanda usia ditanya (isian angka) */
    ages?: string[]
    /** Pilihan gender di form Apply ('male' | 'female'); kosong = tidak ditanya (kecuali applyFields.gender lama) */
    genders?: string[]
  }
  type: 'online' | 'offline'
  /** date: teks bebas ("12-26 Desember 2026", "14 & 17 Desember 2026"); campaign lama masih Date */
  eventDetails?: { location: string; date: Date | string; timeWindow: string }
  picUserId?: Types.ObjectId
  handleByUserId?: Types.ObjectId
  accessCode: string
  /** Kode link dashboard client (bisa approve/revisi), dibuat saat admin pertama buka campaign */
  clientAccessCode?: string
  fee: {
    creatorFee?: number
    picFee?: number
    mgFee?: number
    reimburse?: number
    ads?: number
    opex?: number
    discount?: number
  }
  /** Info listing untuk Broadcast Campaign (lihat client/src/lib/broadcast.ts) */
  feeNote?: string
  /** Opsi fee tambahan di broadcast (fee teks bebas, fee PIC/MG per opsi) */
  feeOptions?: { label?: string; fee?: string; picFee?: number; mgFee?: number }[]
  benefits: string[]
  requirements: string[]
  infoLink?: string
  briefContent?: string
  /** AD-adjustment-5: "Brief Campaign" baru, beda dari briefContent (dipakai "Broadcast Campaign",
   * dikirim WA ke creator). Diisi client sendiri atau admin lewat tab Brief, campur bebas
   * (beberapa blok teks/link/file/gambar/video sekaligus, bukan exclusive satu kind). */
  briefCampaign?: {
    blocks: { kind: 'text' | 'file' | 'image' | 'video' | 'link'; content: string }[]
    filledBy: 'admin' | 'client'
    updatedAt: Date
  }
  /** Link grup WA campaign, dikirim ke creator saat diterima (AD-30, trigger creator_accepted) */
  waGroupLink?: string
  /** Grup WA campaign (JID) yang dipilih admin saat kirim info payment */
  waGroupJid?: string
  /** Admin menandai insight selesai; batas pembayaran fee = H+14 hari kalender (paymentDueAt) */
  doneInsightAt?: Date
  paymentDueAt?: Date
  /** Target KPI campaign (AD-23/24), opsional, dipakai buat hitung % pencapaian di analytics/insight */
  targetKpi?: { views?: number; engagementRate?: number }
  /** AD-24: analisis AI setelah campaign selesai, jadi input untuk Auto Report (AD-26) */
  aiInsight?: string
  workflowStage: WorkflowStage
  status: 'draft' | 'active' | 'completed' | 'cancelled'
  applyOpen: boolean
  applySlug: string
  /** AD-47: pertanyaan tambahan custom di form Apply, diisi admin lewat CampaignDetail */
  customFields: ICustomField[]
  applyFields: IApplyFields
  /** Skema lolos creator: 'two_step' = kurasi admin lalu client (default); 'client_only' = pendaftar langsung
   * masuk Listing client (tahap 1 otomatis), admin tidak memutuskan, tab Pendaftar ikut keputusan client;
   * 'azera_only' = admin yang memutuskan semuanya, keputusan admin otomatis jadi keputusan client (tahap 2). */
  approvalFlow: ApprovalFlow
  /** Spreadsheet Google milik campaign ini (tab Master/Pendaftar/Report/Recap), lihat campaignWorkbook.service.ts */
  spreadsheetId?: string
  /** Spreadsheet EXTERNAL untuk client (tab Listing & Campaign Tracker, tanpa data internal), di folder campaign */
  clientSpreadsheetId?: string
  /** Spreadsheet (internal/external) yang sudah dipasangi pemicu Apps Script onEdit (sinkron realtime sheet → platform) */
  sheetHooks?: string[]
  /** Folder campaign di Shared Drive, tempat spreadsheet (dan file campaign lain) disimpan */
  driveFolderId?: string
  progressColumns: IProgressColumn[]
  /** Akses creator ke kolom non-progress di tabel portal (key = columnKey di sheetSync.service.ts).
   * Tidak ada entry = pakai default (lihat DEFAULT_VIEW_COLUMNS). Nilai 'edit' diperlakukan 'view'. */
  columnAccess: Map<string, CreatorAccess>
  /** Kolom Master Sheet yang disembunyikan dari client; undefined = default (lihat DEFAULT_CLIENT_HIDDEN di sheetView.service.ts) */
  clientHiddenColumns?: string[]
  clientColumns: IClientColumn[]
  /** Kolom bebas admin di tab Pendaftar (catatan dsb), nilainya di Application.adminFields[id] */
  applicantColumns?: { id: string; label: string }[]
  /** Nama kolom Master Sheet yang diganti admin (key kolom → judul), kolom progress pakai label-nya sendiri */
  columnLabels?: Record<string, string>
  /** Urutan kolom Master Sheet (daftar key) hasil drag & drop admin; kosong = urutan default */
  columnOrder?: string[]
  /** Pengirim pesan bot per trigger: 'azera' (bot bawaan) atau 'admin-<userId>-primary|backup' (WA admin), + backup */
  waSenders?: Record<string, { primary: string; backup?: string }>
  createdAt: Date
  updatedAt: Date
}

const CustomFieldSchema = new Schema<ICustomField>(
  {
    id: { type: String, required: true },
    label: { type: String, required: true },
    description: String,
    type: { type: String, enum: ['text', 'textarea', 'number', 'select', 'checkbox', 'file'], required: true },
    required: { type: Boolean, default: false },
    options: [String],
    imageUrl: String,
  },
  { _id: false }
)

const SubmissionBindSchema = new Schema(
  {
    type: { type: String, enum: ['draft', 'post'], required: true },
    platform: { type: String, enum: ['instagram', 'tiktok', 'threads', 'x'], required: true },
    field: { type: String, enum: SUBMISSION_FIELDS, required: true },
  },
  { _id: false }
)

const ProgressColumnSchema = new Schema<IProgressColumn>(
  {
    id: { type: String, required: true },
    label: { type: String, required: true },
    type: { type: String, enum: PROGRESS_TYPES, default: 'text' },
    submission: { type: SubmissionBindSchema, default: undefined },
    creatorAccess: { type: String, enum: ['hidden', 'view', 'edit'], default: 'edit' },
  },
  { _id: false }
)

const CampaignSchema = new Schema<ICampaign>(
  {
    brandId: { type: Schema.Types.ObjectId, ref: 'Brand', required: true },
    name: { type: String, required: true },
    objective: { type: String, required: true },
    deliverables: [String],
    budget: { type: Number, default: 0 },
    timeline: {
      startDate: Date,
      endDate: Date,
    },
    criteria: {
      niches: [String],
      minFollowers: Number,
      minFollowersByPlatform: { instagram: Number, tiktok: Number, threads: Number, x: Number },
      provinces: [String],
      cities: [String],
      platforms: [String],
      avgMetrics: Boolean,
      threadsRecentViews: Boolean,
      buzzerMax: { instagram: Number, tiktok: Number, threads: Number, x: Number },
      askAge: Boolean,
      ages: { type: [String], default: undefined },
      genders: { type: [String], default: undefined },
    },
    type: { type: String, enum: ['online', 'offline'], default: 'online' },
    eventDetails: {
      location: String,
      date: Schema.Types.Mixed,
      timeWindow: String,
    },
    picUserId: { type: Schema.Types.ObjectId, ref: 'User' },
    handleByUserId: { type: Schema.Types.ObjectId, ref: 'User' },
    accessCode: { type: String, required: true },
    clientAccessCode: String,
    fee: {
      creatorFee: Number,
      picFee: Number,
      mgFee: Number,
      reimburse: Number,
      ads: Number,
      opex: Number,
      discount: Number,
    },
    feeNote: String,
    feeOptions: { type: [{ _id: false, label: String, fee: String, picFee: Number, mgFee: Number }], default: undefined },
    benefits: [String],
    requirements: [String],
    infoLink: String,
    briefContent: String,
    briefCampaign: {
      blocks: [{
        kind: { type: String, enum: ['text', 'file', 'image', 'video', 'link'] },
        content: String,
        _id: false,
      }],
      filledBy: { type: String, enum: ['admin', 'client'] },
      updatedAt: Date,
    },
    waGroupLink: String,
    waGroupJid: String,
    doneInsightAt: Date,
    paymentDueAt: Date,
    targetKpi: {
      views: Number,
      engagementRate: Number,
    },
    aiInsight: String,
    workflowStage: { type: String, enum: WORKFLOW_STAGES, default: 'listing' },
    status: { type: String, enum: ['draft', 'active', 'completed', 'cancelled'], default: 'draft' },
    applyOpen: { type: Boolean, default: false },
    applySlug: { type: String, required: true },
    customFields: { type: [CustomFieldSchema], default: [] },
    approvalFlow: { type: String, enum: APPROVAL_FLOWS, default: 'two_step' },
    spreadsheetId: String,
    clientSpreadsheetId: String,
    sheetHooks: { type: [String], default: undefined },
    driveFolderId: String,
    applyFields: {
      pic: { type: Boolean, default: true },
      handleBy: { type: Boolean, default: true },
      handleByRequired: { type: Boolean, default: false },
      niches: { type: Boolean, default: true },
      nichesRequired: { type: Boolean, default: true },
      threadsRecentViewsRequired: Boolean,
      age: Boolean,
      gender: Boolean,
      order: { type: [String], default: undefined },
      descriptions: { type: Schema.Types.Mixed, default: undefined },
    },
    progressColumns: { type: [ProgressColumnSchema], default: [] },
    columnAccess: { type: Map, of: { type: String, enum: ['hidden', 'view', 'edit'] }, default: {} },
    clientHiddenColumns: { type: [String], default: undefined },
    clientColumns: { type: [{ _id: false, id: String, label: String, tab: { type: String, enum: ['listing', 'tracker'] } }], default: [] },
    applicantColumns: { type: [{ _id: false, id: String, label: String }], default: undefined },
    columnLabels: { type: Schema.Types.Mixed, default: undefined },
    columnOrder: { type: [String], default: undefined },
    waSenders: { type: Schema.Types.Mixed, default: undefined },
  },
  { timestamps: true }
)

withTenant(CampaignSchema)
CampaignSchema.index({ tenantId: 1, applySlug: 1 }, { unique: true })

const Campaign = mongoose.model<ICampaign>('Campaign', CampaignSchema)
export default Campaign

/** Link apply pendek: /apply/<kode> pakai 6 hex terakhir applySlug ("pigeon-maret-4e3742" → "4e3742"). */
/** Maks akun per platform kalau campaign buzzer (cuma platform yang dicentang di kriteria), selain itu null */
export function buzzerLimits(campaign: Pick<ICampaign, 'criteria'>): Record<string, number> | null {
  const max = campaign.criteria?.buzzerMax as Record<string, number | undefined> | undefined
  const limits = Object.fromEntries((campaign.criteria?.platforms || [])
    .map((p) => [p, Math.min(20, Math.floor(Number(max?.[p]) || 0))] as const).filter(([, n]) => n > 0))
  return Object.keys(limits).length ? limits : null
}

export const shortApplyCode = (applySlug: string) => applySlug.split('-').pop() || applySlug

/** Cari campaign dari link apply: slug lengkap (link lama) atau kode pendek di ujung slug. */
export function findCampaignBySlug(tenantId: Types.ObjectId, slug: string) {
  const bySuffix = /^[a-z0-9]{4,12}$/.test(slug) ? [{ applySlug: { $regex: `-${slug}$` } }] : []
  return Campaign.findOne({ tenantId, $or: [{ applySlug: slug }, ...bySuffix] })
}
