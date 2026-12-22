import { Types } from 'mongoose'
import { submissionFilterFor, creatorViewFor } from '../modules/applications/applicationScope'
import { ICreator, SocialPlatform } from '../modules/creators/creator.model'
import { IApplication } from '../modules/applications/application.model'
import Application from '../modules/applications/application.model'
import { ISubmission } from '../modules/submissions/submission.model'
import Submission from '../modules/submissions/submission.model'
import Campaign, { ICampaign, IProgressColumn, CreatorAccess, SubmissionField } from '../modules/campaigns/campaign.model'
import Creator from '../modules/creators/creator.model'
import PicUser from '../modules/pic/pic.model'
import SocialSnapshot, { ISocialSnapshot } from '../modules/extension/socialSnapshot.model'
import { upsertCreatorRow, upsertCampaignRow, deleteCampaignRow, CAMPAIGN_HEADERS_BASE } from './googleSheets'
import { env } from '../config/env'
import { emitCampaignChange } from './campaignEvents'

/** AD-adjustment-4: baru lolos ke Campaign Tracker + master sheet kalau admin (status) DAN
 * client (clientApprovalStatus) sama-sama 'accepted'. */
/** Label status bayar yang sama di Recap Payment (tab Creator & Rekap per PIC) dan Google Sheets */
export const paymentStatusLabel = (paid: boolean) => (paid ? 'Lunas' : 'Belum Lunas')

export function isFullyApproved(a: Pick<IApplication, 'status' | 'clientApprovalStatus'>): boolean {
  return a.status === 'accepted' && a.clientApprovalStatus === 'accepted'
}

const GENDER_LABELS: Record<string, string> = {
  male: 'Laki-laki',
  female_hijab: 'Perempuan (Hijab)',
  female_non_hijab: 'Perempuan (Non-Hijab)',
}

const RATE_NEGO_LABELS: Record<string, string> = { yes: 'Bisa', no: 'Tidak', depends: 'Tergantung campaign' }

// Sama seperti complianceLabels di client/src/pages/admin/Creators.tsx, dipakai juga sebagai opsi
// dropdown Compliance di sheet, jadi labelnya harus sama persis dengan yang admin lihat di dashboard.
const COMPLIANCE_LABELS: Record<string, string> = { ok: 'OK', sp1: 'SP1', sp2_blacklist: 'Blacklist' }
const SOURCE_LABELS: Record<string, string> = { form: 'Form', extension: 'Ekstensi', campaign: 'Link Campaign', import: 'Import Sheet' }
const STATUS_LABELS: Record<string, string> = { pending: 'Pending', reviewing: 'Reviewing', approved: 'Approved', rejected: 'Rejected' }

// Label persis sama dengan array `activities` di client/src/pages/KOLRegister.tsx, supaya opsi
// dropdown chip yang di-setup manual di Sheets match dengan value yang ditulis ke sel.
const ACTIVITY_LABELS: Record<string, string> = {
  kol: 'KOL (Key Opinion Leader)',
  koc: 'KOC (Key Opinion Consumer)',
  ugc: 'UGC Creator',
  affiliator: 'Affiliator',
  live_streamer: 'Live Streamer',
}

// Sama dengan prefix di client/src/pages/KOLRegister.tsx buildProfileUrl(), dipakai kalau
// creator.socials[].profileUrl kosong (form KOL tidak lagi wajib isi link, cuma username).
const PLATFORM_URL_PREFIX: Record<SocialPlatform, string> = {
  instagram: 'https://instagram.com/',
  tiktok: 'https://tiktok.com/@',
  threads: 'https://threads.com/@',
  x: 'https://x.com/',
}

// ISO (yyyy-mm-dd), semua tab sekarang USER_ENTERED, jadi Sheets parse ini sebagai tipe
// Date beneran, bukan teks.
const fmtDateISO = (d?: Date) => (d ? d.toISOString().slice(0, 10) : '')

const CREATOR_PLATFORMS: SocialPlatform[] = ['instagram', 'tiktok', 'threads', 'x']

function rateSummary(c: Pick<ICreator, 'rateEstimateType' | 'rateEstimateAmount'>): string {
  if (c.rateEstimateType === 'nominal' && c.rateEstimateAmount) return `Rp ${c.rateEstimateAmount.toLocaleString('id-ID')}`
  if (c.rateEstimateType === 'unknown') return 'Belum ada patokan'
  return ''
}

// Formula HYPERLINK, bukan URL polos, supaya sel muncul sebagai "@username" yang bisa diklik
// langsung ke profilnya (permintaan: "kyk link embed gitu"). Butuh valueInputOption USER_ENTERED
// di upsertCreatorRow supaya string ini dievaluasi sebagai formula, bukan teks literal.
function socialLinkFormula(social: { platform: SocialPlatform; username: string; profileUrl?: string } | undefined): string {
  if (!social || !social.username) return ''
  const handle = social.username.replace(/^@+/, '').trim()
  if (!handle) return ''
  // Huruf kecil semua: link dengan huruf besar sering gagal dibuka di HP
  const url = (social.profileUrl || `${PLATFORM_URL_PREFIX[social.platform]}${handle}`).toLowerCase()
  const escape = (s: string) => s.replace(/"/g, "'")
  // Locale spreadsheet ini in_ID (Asia/Jakarta), Sheets parse formula pakai pemisah argumen
  // ";" di locale Indonesia, BUKAN "," seperti locale US (kalau pakai koma: #ERROR! "Error
  // mengurai formula", ketauan pas ngecek langsung di sheet-nya).
  return `=HYPERLINK("${escape(url)}";"@${escape(handle)}")`
}

/** Link ke halaman CreatorDetail admin, dengan ?expand=<platform> supaya section "Metrik dari
 * Ekstensi" akun itu langsung kebuka begitu diklik dari Sheet, staf tidak perlu klik chevron
 * manual lagi. Kosong kalau belum pernah ditarik ekstensinya (tidak ada yang bisa dilihat). */
function extensionMetricsLink(creatorId: string, platform: SocialPlatform, snap: ISocialSnapshot | undefined): string {
  if (!snap) return ''
  const url = `${env.clientOrigin}/admin/creators/${creatorId}?expand=${platform}`
  const escape = (s: string) => s.replace(/"/g, "'")
  // Sama alasan pemisah ";" seperti socialLinkFormula() di atas, locale spreadsheet in_ID.
  return `=HYPERLINK("${escape(url)}";"Lihat Metrik")`
}

export async function syncCreatorToSheet(creator: ICreator): Promise<void> {
  // Snapshot ekstensi terbaru per platform (kalau pernah ditarik), 1 query, dikelompokkan di memori
  // karena cuma 4 platform per creator, bukan pantas untuk 4 query terpisah.
  const snapshots = await SocialSnapshot.find({ tenantId: creator.tenantId, creatorId: creator._id }).sort({ createdAt: -1 })
  const latestByPlatform = new Map<SocialPlatform, ISocialSnapshot>()
  for (const snap of snapshots) {
    const p = snap.platform as SocialPlatform
    if (!latestByPlatform.has(p)) latestByPlatform.set(p, snap) // sudah sort createdAt desc → yang pertama = terbaru
  }

  const platformCells = CREATOR_PLATFORMS.flatMap((p) => [
    socialLinkFormula(creator.socials?.find((s) => s.platform === p)),
    extensionMetricsLink(String(creator._id), p, latestByPlatform.get(p)),
  ])

  const niche = [...(creator.niches || []), ...(creator.nicheOther ? [creator.nicheOther] : [])].join(', ')
  const gayaKonten = [...(creator.contentStyles || []), ...(creator.contentStyleOther ? [creator.contentStyleOther] : [])].join(', ')
  const aktivitas = (creator.activities || []).map((a) => ACTIVITY_LABELS[a] || a).join(', ')

  await upsertCreatorRow(creator.phone, [
    creator.name,
    creator.email || '',
    creator.age ?? '',
    creator.gender ? GENDER_LABELS[creator.gender] : '',
    creator.domicile?.city || '',
    creator.domicile?.province || '',
    niche,
    gayaKonten,
    aktivitas,
    ...platformCells,
    rateSummary(creator),
    creator.rateNegotiable ? RATE_NEGO_LABELS[creator.rateNegotiable] : '',
    creator.bankAccount?.bankName || '',
    creator.bankAccount?.accountNumber || '',
    creator.bankAccount?.accountName || '',
    creator.npwp || '',
    creator.portfolioLink || '',
    creator.cancelCount ?? 0,
    COMPLIANCE_LABELS[creator.complianceStatus] || creator.complianceStatus,
    SOURCE_LABELS[creator.source] || creator.source,
    STATUS_LABELS[creator.status] || creator.status,
    fmtDateISO(creator.createdAt),
  ])
}

/** Application + Submission sekarang gabung jadi 1 baris per creator di 1 tab per campaign
 * (bukan 2 tab terpisah), jadi baik sync dari sisi Application maupun Submission harus
 * nulis ulang baris LENGKAP (Application selalu ada duluan karena Submission cuma bisa
 * dibuat creator yang sudah accepted; submission terbaru dipakai kalau lebih dari satu). */
function formatCustomAnswer(v: string | string[] | undefined): string {
  if (Array.isArray(v)) return v.join(', ')
  return v || ''
}

/** 'media' = upload foto/video (kolom Draft), 'file' = upload gambar (screenshot insight) */
export type CellKind = 'text' | 'number' | 'date' | 'link' | 'file' | 'media'

/** Satu kolom tab campaign. `key` stabil (dipakai untuk aturan akses creator), `label` = header. */
export interface SheetColumn {
  key: string
  label: string
  /** Ada = kolom progress buatan admin (bisa diedit); kosong = kolom sistem/jawaban form (read-only). */
  progress?: IProgressColumn
}

/** Kolom tab campaign: dasar + PIC/Partner + jawaban custom (AD-50) + Handle By/Email + kolom
 * progress. Kolom baru sengaja ditaruh di belakang supaya kolom lama di Google Sheet tidak bergeser.
 * Dipakai bareng sync ke Sheet, tabel Master admin, dan portal creator, isinya identik. */
function naturalColumns(campaign: ICampaign): SheetColumn[] {
  return [
    ...CAMPAIGN_HEADERS_BASE.map((h) => ({ key: h, label: h })),
    { key: 'PIC/Partner', label: 'PIC/Partner' },
    ...(campaign.customFields || []).map((f) => ({ key: `custom:${f.id}`, label: f.label })),
    { key: 'Handle By', label: 'Handle By' },
    { key: 'Email', label: 'Email' },
    ...(campaign.progressColumns || []).map((c) => ({ key: `progress:${c.id}`, label: c.label, progress: c })),
  ]
}

/** Urutan tersimpan diterapkan ke key yang ada sekarang; key baru (belum ada di urutan) disisipkan
 * setelah tetangganya di urutan default, key yang sudah tidak ada dibuang (sama dengan applyOrder di client). */
export function applyOrder(order: string[] | undefined, keys: string[]): string[] {
  if (!order?.length) return keys
  const out = order.filter((k, i) => keys.includes(k) && order.indexOf(k) === i)
  keys.forEach((k, i) => {
    if (out.includes(k)) return
    const prev = keys.slice(0, i).reverse().find((p) => out.includes(p))
    out.splice(prev ? out.indexOf(prev) + 1 : 0, 0, k)
  })
  return out
}

/** Index kolom default per posisi tampil, mengikuti urutan yang diatur admin (campaign.columnOrder). */
function columnPermutation(campaign: ICampaign, natural: SheetColumn[]): number[] {
  const keys = natural.map((c) => c.key)
  return applyOrder(campaign.columnOrder, keys).map((k) => keys.indexOf(k))
}

/** Kolom Master Sheet sesuai urutan & nama yang diatur admin; dipakai Master Sheet, dashboard
 * client/PIC/creator, dan Google Sheet campaign. Nama dobel diberi akhiran (2), (3) supaya sync
 * sheet (baris dipetakan per judul kolom) tidak tertukar. */
export function campaignSheetColumns(campaign: ICampaign): SheetColumn[] {
  const natural = naturalColumns(campaign)
  const labels = campaign.columnLabels || {}
  const seen = new Map<string, number>()
  return columnPermutation(campaign, natural).map((i) => {
    const c = natural[i]
    const base = (!c.progress && labels[c.key]) || c.label
    const n = (seen.get(base) || 0) + 1
    seen.set(base, n)
    return { ...c, label: n > 1 ? `${base} (${n})` : base }
  })
}

/** Judul kolom (setelah diganti nama admin) untuk key kolom bawaan, mis. 'Status Draft'. */
export function campaignColumnLabel(campaign: ICampaign, key: string): string {
  return campaignSheetColumns(campaign).find((c) => c.key === key)?.label ?? key
}

export function campaignSheetHeaders(campaign: ICampaign): string[] {
  return campaignSheetColumns(campaign).map((c) => c.label)
}

const NUMBER_FIELDS = new Set<SubmissionField>(['views', 'likes', 'comments', 'shares', 'saves', 'reach'])

/** Tipe input sel, kolom yang diikat ke Submission tipenya mengikuti field-nya, bukan pilihan admin. */
export function progressKind(col: IProgressColumn): CellKind {
  const field = col.submission?.field
  if (!field) return col.type === 'image' ? 'file' : col.type
  if (field === 'link') return 'link'
  if (field === 'postedAt') return 'date'
  if (field === 'screenshots') return 'file'
  return 'number'
}

/** Submission yang "dimiliki" kolom progress ini: terbaru untuk tipe+platform tsb. `submissions` harus urut terbaru dulu. */
export function boundSubmission(col: IProgressColumn, submissions: ISubmission[]): ISubmission | undefined {
  const b = col.submission
  return b ? submissions.find((s) => s.type === b.type && s.platform === b.platform) : undefined
}

export function progressCell(col: IProgressColumn, application: IApplication, submissions: ISubmission[]): string | number {
  const field = col.submission?.field
  if (!field) return application.progress?.[col.id] ?? ''
  const sub = boundSubmission(col, submissions)
  if (!sub) return ''
  if (field === 'link') return sub.link || ''
  if (field === 'postedAt') return fmtDateISO(sub.postedAt)
  if (field === 'screenshots') return (sub.insightScreenshotUrls || []).join(' ')
  return NUMBER_FIELDS.has(field) ? sub.parsedInsight?.[field as 'views'] ?? '' : ''
}

// Kolom yang boleh dilihat creator lain secara default, sisanya (WA, email, kurasi, jawaban
// form, dll) tersembunyi sampai admin membukanya, supaya data pribadi tidak bocor antar creator.
const DEFAULT_VIEW_COLUMNS = new Set(['Creator', 'Status Aplikasi', 'PIC/Partner', 'Handle By', 'Views', 'Likes', 'Comments', 'Shares', 'Tanggal Posting'])

/** Kolom sistem yang boleh diberi akses 'edit' (creator isi sendiri di barisnya): Draft, Link Posting, Insight. */
export const isCreatorEditableBase = (key: string) => Boolean(BASE_SUBMISSION_COLUMNS[key]?.id)

/** Kolom email (bawaan atau pertanyaan custom berlabel email): data pribadi, TIDAK PERNAH tampil di portal
 * creator, dashboard PIC/Handle by, maupun dashboard & sheet client, walau admin membuka aksesnya. */
export const isEmailColumn = (col: { key: string; label?: string }) => col.key === 'Email' || /\be-?mail\b/i.test(col.label || '')

export function creatorAccess(campaign: ICampaign, col: SheetColumn): CreatorAccess {
  if (isEmailColumn(col)) return 'hidden'
  if (col.progress) return col.progress.creatorAccess
  const set = campaign.columnAccess?.get?.(col.key)
  if (set) return set === 'edit' && !isCreatorEditableBase(col.key) ? 'view' : set
  if (isCreatorEditableBase(col.key)) return 'edit'
  return DEFAULT_VIEW_COLUMNS.has(col.key) || BASE_SUBMISSION_COLUMNS[col.key] ? 'view' : 'hidden'
}

/** Draft lama (sebelum upload file) cuma punya link, tetap ditampilkan di kolom Draft. */
function draftFiles(draft?: ISubmission): string[] {
  if (!draft) return []
  return draft.mediaUrls?.length ? draft.mediaUrls : draft.link ? [draft.link] : []
}

/** Kolom bawaan yang bisa diisi & di-review admin dari Master Sheet (progress.service.ts). */
/** `id` = columnId untuk edit/upload sel (admin & portal); kolom ber-id default bisa diedit creator di barisnya sendiri. */
export const BASE_SUBMISSION_COLUMNS: Record<string, { type: 'draft' | 'post'; id?: string; kind?: CellKind; review?: true }> = {
  'Draft': { type: 'draft', id: 'base:draft', kind: 'media' },
  'Status Draft': { type: 'draft', review: true },
  'Link Posting': { type: 'post', id: 'base:post', kind: 'link' },
  'Status Posting': { type: 'post', review: true },
  'Insight': { type: 'post', id: 'base:insight', kind: 'file' },
}

export function campaignSheetRow(
  campaign: ICampaign,
  application: IApplication,
  creator: Pick<ICreator, 'name' | 'phone' | 'email'> | null,
  /** Semua submission creator ini di campaign ini, urut terbaru dulu */
  submissions: ISubmission[],
  picName: string | undefined
): (string | number)[] {
  const draft = submissions.find((s) => s.type === 'draft')
  const post = submissions.find((s) => s.type === 'post')
  const values = [
    creator?.name || '',
    creator?.phone || '',
    application.status,
    application.curationResult,
    paymentStatusLabel(application.creatorPaymentStatus === 'paid'),
    fmtDateISO(application.createdAt),
    draftFiles(draft).join(' '),
    draft?.status || '',
    post?.link || '',
    post?.status || '',
    (post?.insightScreenshotUrls || []).join(' '),
    post?.parsedInsight?.views ?? '',
    post?.parsedInsight?.likes ?? '',
    post?.parsedInsight?.comments ?? '',
    post?.parsedInsight?.shares ?? '',
    post ? fmtDateISO(post.postedAt || post.createdAt) : '',
    picName || '',
    ...(campaign.customFields || []).map((f) => formatCustomAnswer(application.customAnswers?.[f.id] ?? (f.id === 'age_q' ? application.age : f.id === 'gender_q' && application.gender ? (application.gender === 'male' ? 'Male' : 'Female') : undefined))),
    application.handleBy || '',
    creator?.email || '',
    ...(campaign.progressColumns || []).map((c) => progressCell(c, application, submissions)),
  ]
  return columnPermutation(campaign, naturalColumns(campaign)).map((i) => values[i])
}

async function syncCampaignRow(tenantId: Types.ObjectId, campaignId: Types.ObjectId, find: { applicationId?: unknown; creatorId: Types.ObjectId }): Promise<void> {
  // Semua perubahan pendaftaran lewat sini: kabari halaman admin yang sedang membuka campaign ini (realtime)
  emitCampaignChange(campaignId)
  // Spreadsheet campaign (semua tab) ikut di-update tiap perubahan pendaftaran. Import dinamis:
  // campaignWorkbook → sheetView → modul ini (hindari import melingkar saat load).
  import('../modules/campaigns/campaignWorkbook.service')
    .then((m) => m.scheduleWorkbookSync(tenantId, campaignId))
    .catch((err) => console.error('Sheet sync error (workbook campaign):', (err as Error).message))
  const application = await Application.findOne(find.applicationId ? { _id: find.applicationId, tenantId } : { tenantId, campaignId, creatorId: find.creatorId })
  if (!application) return
  const [campaign, creator, submissions, picUser] = await Promise.all([
    Campaign.findById(campaignId),
    Creator.findById(application.creatorId).then((c) => creatorViewFor(c, application)),
    Submission.find(submissionFilterFor(application)).sort({ createdAt: -1 }),
    application.picUserId ? PicUser.findById(application.picUserId).select('name') : null,
  ])
  if (!campaign) return
  // Master sheet cuma berisi creator yang sudah di-approve DUA tahap (admin + client); batal salah satu = baris dibuang
  if (!isFullyApproved(application)) {
    await deleteCampaignRow(campaign.name, String(application._id))
    return
  }

  await upsertCampaignRow(
    campaign.name,
    String(application._id),
    // Sheet global lama ditulis USER_ENTERED & tanpa konteks tabel: rumus platform ditulis sebagai teks biasa
    campaignSheetRow(campaign, application, creator, submissions, picUser?.name).map((v) => (typeof v === 'string' && v.startsWith('=') ? `'${v}` : v)),
    campaignSheetHeaders(campaign)
  )
}

export function syncApplicationToSheet(application: IApplication): Promise<void> {
  return syncCampaignRow(application.tenantId, application.campaignId, { applicationId: application._id, creatorId: application.creatorId })
}

export function syncSubmissionToSheet(submission: ISubmission): Promise<void> {
  return syncCampaignRow(submission.tenantId, submission.campaignId, { applicationId: submission.applicationId, creatorId: submission.creatorId })
}
