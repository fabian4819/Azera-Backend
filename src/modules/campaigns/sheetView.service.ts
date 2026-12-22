import { Types } from 'mongoose'
import { submissionBelongsTo, snapshotMatches, creatorViewFor } from '../applications/applicationScope'
import Campaign, { ICampaign, IProgressColumn } from './campaign.model'
import Application, { IApplication } from '../applications/application.model'
import Submission, { ISubmission } from '../submissions/submission.model'
import Creator, { ICreator } from '../creators/creator.model'
import PicUser from '../pic/pic.model'
import SocialSnapshot from '../extension/socialSnapshot.model'
import '../../models/Brand' // daftarkan model untuk populate('brandId')
import { evaluateTable } from '../../lib/formula'
import { campaignSheetColumns, campaignSheetRow, creatorAccess, progressKind, CellKind, SheetColumn, BASE_SUBMISSION_COLUMNS, isFullyApproved, paymentStatusLabel, isEmailColumn } from '../../lib/sheetSync.service'
import { portalUrl } from './progress.service'

/**
 * Tabel ala spreadsheet untuk halaman "Sheet" admin (Master / Report / Recap Payment).
 * Dibangun dari DB, sumber yang sama dengan sync ke Google Sheets, jadi tetap jalan
 * tanpa kredensial Google dan tidak kena kuota API tiap admin buka halaman.
 */
export type SheetKind = 'master' | 'report' | 'recap' | 'applicants'
export const SHEET_KINDS: SheetKind[] = ['master', 'report', 'recap', 'applicants']

type Cell = string | number
export interface SheetTable {
  headers: string[]
  rows: Cell[][]
  /** Baris total (bold, nempel di bawah). Panjang = headers. */
  totals?: Cell[]
  /** Master & Pendaftar: metadata per kolom (sejajar headers) + id application per baris,
   * dipakai frontend untuk edit sel progress / tombol approve-reject. */
  columns?: ColumnMeta[]
  rowIds?: string[]
  rowStatus?: string[]
  /** Kabar lolos ke creator: 'ready' = lolos admin + client & belum dikirim, 'sent' = sudah, '' = belum lolos dua tahap */
  rowSend?: ('' | 'ready' | 'sent')[]
  /** Pendaftar: catatan client per baris (tab Listing) */
  rowClientNotes?: string[]
  /** Pendaftar: isi kolom bebas client per baris (Campaign.clientColumns) */
  rowClientFields?: Record<string, string>[]
  /** Pendaftar: magic link portal per baris (bukan kolom, dipakai tombol salin "Link") */
  rowLinks?: string[]
  /** Master: catatan revisi terakhir draft & posting per baris (ditampilkan di sel Status) */
  rowNotes?: { draft?: string; post?: string }[]
  /** Master: definisi kolom progress mentah, untuk panel Kelola Kolom */
  progressColumns?: IProgressColumn[]
  /** Master: nama kolom yang diganti admin (key → judul) */
  columnLabels?: Record<string, string>
  /** Master: rumus asli per sel "baris:kolom" (sel di `rows` sudah berisi hasilnya), untuk diedit admin */
  formulas?: Record<string, string>
  /** Recap Payment: tabel kedua, agregat per PIC (AD-adjustment-6) */
  byPic?: { headers: string[]; rows: Cell[][]; rowIds?: string[]; totals?: Cell[]; columns?: ColumnMeta[] }
}

export interface ColumnMeta {
  key: string
  /** Ada = sel bisa diedit (kolom progress); id kolom progress-nya */
  progressId?: string
  kind?: CellKind
  /** Aturan akses creator (portal magic link), ditampilkan & diatur di admin */
  access: 'hidden' | 'view' | 'edit'
  /** Disembunyikan dari client (dashboard & sheet client), lihat clientHiddenSet */
  clientHidden?: boolean
  /** Kolom bawaan Draft / Link Posting / status-nya (bukan kolom progress), diisi & di-review admin */
  submission?: { type: 'draft' | 'post'; review?: true }
}

const columnKind = (c: SheetColumn): CellKind | undefined => (c.progress ? progressKind(c.progress) : BASE_SUBMISSION_COLUMNS[c.key]?.kind)

const fmtDate = (d?: Date) => (d ? d.toISOString().slice(0, 10) : '')
const sum = (rows: Cell[][], col: number) => rows.reduce((acc, r) => acc + (typeof r[col] === 'number' ? (r[col] as number) : 0), 0)

async function loadCampaignData(tenantId: Types.ObjectId | string, campaign: ICampaign) {
  const applications = await Application.find({ tenantId, campaignId: campaign._id }).sort({ createdAt: 1 })
  const creatorIds = applications.map((a) => a.creatorId)
  const [creators, submissions, pics, snapshots] = await Promise.all([
    Creator.find({ tenantId, _id: { $in: applications.map((a) => a.creatorId) } }).select('name phone email bankAccount npwp niches domicile socials pendingPaymentReply'),
    Submission.find({ tenantId, campaignId: campaign._id }).sort({ createdAt: -1 }),
    PicUser.find({ tenantId, _id: { $in: applications.map((a) => a.picUserId).filter(Boolean) } })
      .select('name phone paymentInfo pendingPaymentReply paymentInfoRequestedAt paidCampaignIds'),
    // Hasil scan ekstensi KOL Lister (rata-rata 12 post terakhir), terbaru dulu
    SocialSnapshot.find({ tenantId, creatorId: { $in: creatorIds } }).sort({ createdAt: -1 })
      .select('creatorId platform username profileUrl followers avgViews avgLikes avgComments'),
  ])
  const creatorById = new Map(creators.map((c) => [String(c._id), c]))
  const picById = new Map(pics.map((p) => [String(p._id), p.name]))
  const picFullById = new Map(pics.map((p) => [String(p._id), p]))
  // Semua map di bawah per BARIS (Application), bukan per creator: campaign buzzer punya beberapa baris per
  // creator (satu per akun). submissions urut terbaru dulu → entry pertama per baris = terbaru.
  const submissionsByCreator = new Map<string, ISubmission[]>()
  const subsByCreator = new Map<string, ISubmission[]>()
  for (const sub of submissions) subsByCreator.set(String(sub.creatorId), [...(subsByCreator.get(String(sub.creatorId)) || []), sub])
  for (const a of applications) submissionsByCreator.set(String(a._id), (subsByCreator.get(String(a.creatorId)) || []).filter((sub) => submissionBelongsTo(sub, a)))
  // Snapshot terbaru per (baris, platform); baris buzzer cuma pakai snapshot akun miliknya
  const snapsByCreator = new Map<string, (typeof snapshots)[number][]>()
  for (const sn of snapshots) snapsByCreator.set(String(sn.creatorId), [...(snapsByCreator.get(String(sn.creatorId)) || []), sn])
  const snapshotByKey = new Map<string, (typeof snapshots)[number]>()
  for (const a of applications) {
    for (const sn of snapsByCreator.get(String(a.creatorId)) || []) {
      const k = `${a._id}:${sn.platform}`
      if (!snapshotByKey.has(k) && snapshotMatches(sn, a)) snapshotByKey.set(k, sn)
    }
  }
  const creatorByApp = new Map(applications.map((a) => [String(a._id), creatorViewFor(creatorById.get(String(a.creatorId)), a) ?? undefined]))
  return { applications, creatorById, creatorByApp, picById, picFullById, submissions, submissionsByCreator, snapshotByKey }
}

const PROFILE_PREFIX: Record<string, string> = { instagram: 'instagram.com/', tiktok: 'tiktok.com/@', threads: 'threads.com/@', x: 'x.com/' }
const round2 = (n?: number | null) => (n == null ? '' : Math.round(n * 100) / 100)
type CampaignData = Awaited<ReturnType<typeof loadCampaignData>>

function masterRow(campaign: ICampaign, d: CampaignData, a: CampaignData['applications'][number]): Cell[] {
  return campaignSheetRow(
    campaign,
    a,
    d.creatorByApp.get(String(a._id)) ?? null,
    d.submissionsByCreator.get(String(a._id)) ?? [],
    a.picUserId ? d.picById.get(String(a.picUserId)) : undefined
  )
}

/** Master: hanya creator yang sudah di-approve DUA tahap (admin + client), sama dengan yang disync ke Google Sheets. */
/** Baris Master lengkap (urutan kolom & baris sama dengan Master Sheet) dengan sel rumus sudah dihitung.
 * Semua tampilan yang memakai baris Master (Master, dashboard client/PIC/creator, Google Sheet) lewat sini,
 * supaya referensi rumus (B2, C3:C10) selalu menunjuk sel yang sama dengan yang dilihat admin. */
function masterRows(campaign: ICampaign, d: CampaignData) {
  const accepted = d.applications.filter(isFullyApproved)
  const { values, formulas } = evaluateTable(accepted.map((a) => masterRow(campaign, d, a)))
  return { accepted, values, formulas }
}

function masterTable(campaign: ICampaign, d: CampaignData): SheetTable {
  const cols = campaignSheetColumns(campaign)
  const { accepted, values, formulas } = masterRows(campaign, d)
  return {
    headers: cols.map((c) => c.label),
    columns: cols.map((c) => ({
      key: c.key,
      progressId: c.progress?.id,
      kind: columnKind(c),
      access: creatorAccess(campaign, c),
      clientHidden: clientHiddenSet(campaign).has(c.key),
      submission: c.progress ? undefined : BASE_SUBMISSION_COLUMNS[c.key] && { type: BASE_SUBMISSION_COLUMNS[c.key].type, review: BASE_SUBMISSION_COLUMNS[c.key].review },
    })),
    rows: values,
    formulas,
    rowIds: accepted.map((a) => String(a._id)),
    rowNotes: accepted.map((a) => {
      const subs = d.submissionsByCreator.get(String(a._id)) ?? []
      return { draft: subs.find((s) => s.type === 'draft')?.revisionNotes, post: subs.find((s) => s.type === 'post')?.revisionNotes }
    }),
    progressColumns: campaign.progressColumns || [],
    columnLabels: campaign.columnLabels || {},
  }
}

const CURATION_LABELS: Record<string, string> = {
  highly_recommended: 'Highly Recommended', recommended: 'Recommended', need_review: 'Need Review', rejected: 'Rejected',
}

/** Tab Pendaftar: semua yang apply + kolom aksi "Status" di frontend (badge + approve/reject/salin link, dari
 * rowIds/rowStatus/rowLinks), makanya status tidak dijadikan kolom teks lagi.
 * Link portal sengaja bukan kolom, cuma lewat tombol "Link" di baris yang sudah diterima.
 * `opts` dipakai juga oleh dashboard client (AD-adjustment-4, stage 2): kolom identik, tapi
 * cuma baris yang sudah lolos admin (stage 1), dan rowStatus-nya keputusan client sendiri. */
function applicantsTable(campaign: ICampaign, d: CampaignData, opts?: { onlyStage1Accepted?: boolean; statusField?: 'status' | 'clientApprovalStatus' }): SheetTable {
  const applications = opts?.onlyStage1Accepted ? d.applications.filter((a) => a.status === 'accepted') : [...d.applications]
  const custom = campaign.customFields || []
  // Kolom ikut field form apply campaign ini: niche, domisili (kalau ada kriteria provinsi/kota), akun per platform
  const platforms = campaign.criteria?.platforms || []
  const askDomicile = (campaign.criteria?.provinces?.length || 0) + (campaign.criteria?.cities?.length || 0) > 0
  const PLATFORM_LABEL: Record<string, string> = { instagram: 'Instagram', tiktok: 'TikTok', threads: 'Threads', x: 'X' }
  // Admin bisa matikan kolom avg views/likes/comments (+ gabungan) per campaign; urutan tetap pakai avg views
  const avg = campaign.criteria?.avgMetrics !== false
  const recentViews = campaign.criteria?.threadsRecentViews === true
  const askAge = campaign.criteria?.askAge === true || Boolean(campaign.criteria?.ages?.length) || campaign.applyFields?.age === true
  const askGender = Boolean(campaign.criteria?.genders?.length) || campaign.applyFields?.gender === true
  const notes = campaign.applicantColumns || []
  const headers = [
    'Creator', 'WhatsApp', 'Email', 'Niche', ...(askDomicile ? ['Provinsi', 'Kota'] : []),
    ...(askAge ? ['Usia'] : []), ...(askGender ? ['Gender'] : []),
    // Per platform: akun + metrik scan ekstensi KOL Lister (12 post terakhir), lalu gabungan avg views
    ...platforms.flatMap((p) => {
      const l = PLATFORM_LABEL[p] ?? p
      return [`Username ${l}`, `Link Akun ${l}`, `Followers ${l}`, ...(p === 'threads' && recentViews ? ['Recent Views Threads'] : []), ...(avg ? [`Avg Views 12 Post Terakhir ${l}`, `Avg Likes ${l}`, `Avg Comments ${l}`] : [])]
    }),
    ...(avg && platforms.length > 1 ? [`Gabungan Avg Views 12 Post Terakhir ${platforms.map((p) => PLATFORM_LABEL[p] ?? p).join(' + ')}`] : []),
    'PIC/Partner', 'Handle By', ...custom.map((f) => f.label), ...notes.map((n) => n.label), 'Hasil Kurasi', 'Alasan Kurasi', 'Tanggal Daftar',
  ]
  // Kunci kolom (sejajar headers): avg:/note: punya penyimpanan sendiri, sisanya isian manual di cellOverrides
  const keys = [
    'Creator', 'WhatsApp', 'Email', 'Niche', ...(askDomicile ? ['Provinsi', 'Kota'] : []), ...(askAge ? ['Usia'] : []), ...(askGender ? ['Gender'] : []),
    ...platforms.flatMap((p) => [`Username ${p}`, `Link ${p}`, `Followers ${p}`, ...(p === 'threads' && recentViews ? ['Recent Views Threads'] : []), ...(avg ? [`avg:${p}`, `Avg Likes ${p}`, `Avg Comments ${p}`] : [])]),
    ...(avg && platforms.length > 1 ? ['Gabungan'] : []),
    'PIC/Partner', 'Handle By', ...custom.map((f) => f.id), ...notes.map((n) => `note:${n.id}`), 'Hasil Kurasi', 'Alasan Kurasi', 'Tanggal Daftar',
  ]
  // Avg views: isian manual admin menimpa hasil scan ekstensi
  const avgViews = (a: CampaignData['applications'][number], p: string) => a.manualAvgViews?.[p] ?? d.snapshotByKey.get(`${a._id}:${p}`)?.avgViews
  // Gabungan avg views semua platform yang sudah di-scan; kosong kalau belum ada satu pun (bukan #VALUE!)
  const gabungan = (a: CampaignData['applications'][number]): Cell => {
    const vals = platforms.map((p) => avgViews(a, p)).filter((v): v is number => typeof v === 'number')
    return vals.length ? Math.round(vals.reduce((x, y) => x + y, 0)) : ''
  }
  // Urut gabungan avg views terbesar dulu (seperti sheet listing manual); yang belum di-scan di bawah, urut tanggal daftar
  const score = (a: CampaignData['applications'][number]) => {
    const g = gabungan(a)
    return typeof g === 'number' ? g : -1
  }
  applications.sort((x, y) => score(y) - score(x) || +x.createdAt - +y.createdAt)
  const rows: Cell[][] = applications.map((a) => {
    const c = d.creatorByApp.get(String(a._id))
    // age_q / gender_q = pertanyaan Usia/Gender hasil konversi field bawaan: jawaban lama ada di a.age / a.gender
    const ans = (id: string) => {
      const v = a.customAnswers?.[id]
      const old = id === 'age_q' ? a.age : id === 'gender_q' ? (a.gender === 'male' ? 'Male' : a.gender === 'female' ? 'Female' : '') : ''
      return Array.isArray(v) ? v.join(', ') : v || old || ''
    }
    const row: Cell[] = [
      c?.name || '', c?.phone || '', c?.email || '',
      (c?.niches || []).join(', '),
      ...(askDomicile ? [c?.domicile?.province || '', c?.domicile?.city || ''] : []),
      ...(askAge ? [a.age ?? ''] : []), ...(askGender ? [a.gender === 'male' ? 'Male' : a.gender === 'female' ? 'Female' : ''] : []),
      ...platforms.flatMap((p) => {
        const acc = c?.socials?.find((x) => x.platform === p)
        const snap = d.snapshotByKey.get(`${a._id}:${p}`)
        const username = acc?.username || snap?.username || ''
        // Huruf kecil semua: link dengan huruf besar sering gagal dibuka di HP
        const link = (snap?.profileUrl || (username ? `https://${PROFILE_PREFIX[p] ?? ''}${username.replace(/^@+/, '')}` : '')).toLowerCase()
        // Followers: hasil scan ekstensi (lebih akurat) kalau ada, kalau belum isian creator saat daftar
        return [username ? `@${username.replace(/^@+/, '').toLowerCase()}` : '', link, snap?.followers ?? acc?.followers ?? '',
          ...(p === 'threads' && recentViews ? [a.threadsRecentViews ?? ''] : []),
          ...(avg ? [round2(avgViews(a, p)), round2(snap?.avgLikes), round2(snap?.avgComments)] : [])]
      }),
      ...(avg && platforms.length > 1 ? [gabungan(a)] : []),
      a.picUserId ? d.picById.get(String(a.picUserId)) || '' : '',
      a.handleBy || '',
      ...custom.map((f) => ans(f.id)),
      ...notes.map((n) => a.adminFields?.[n.id] || ''),
      CURATION_LABELS[a.curationResult] || a.curationResult,
      a.curationReason || '',
      fmtDate(a.createdAt),
    ]
    return row.map((v, i) => a.cellOverrides?.[keys[i]] ?? v)
  })
  // Skema "langsung ke client": status di tab Pendaftar admin = keputusan client (Pending sampai client memutuskan)
  const statusField = opts?.statusField ?? (campaign.approvalFlow === 'client_only' ? 'clientApprovalStatus' : 'status')
  return {
    headers, rows,
    columns: keys.map((key) => ({ key, access: 'edit' })),
    rowIds: applications.map((a) => String(a._id)),
    rowStatus: applications.map((a) => a[statusField]),
    rowSend: applications.map((a) => (a.status === 'accepted' && a.clientApprovalStatus === 'accepted' ? (a.acceptedNotifiedAt ? 'sent' : 'ready') : '')),
    rowClientNotes: applications.map((a) => a.clientNote || ''),
    rowClientFields: applications.map((a) => a.clientFields || {}),
    rowLinks: applications.map((a) => (a.status === 'accepted' && a.portalToken ? portalUrl(a.portalToken) : '')),
  }
}

/** 1 baris per konten tayang (submission type post). ER = (like+comment+share+save)/views,
 * rumus sama dengan analytics.service.ts. */
function reportTable(d: CampaignData): SheetTable {
  const headers = ['Creator', 'Platform', 'Link Konten', 'Tanggal Tayang', 'Status', 'Views', 'Likes', 'Comments', 'Shares', 'Saves', 'Reach', 'ER (%)']
  const er = (views: number, eng: number) => (views > 0 ? Math.round((eng / views) * 10000) / 100 : '')
  const rows: Cell[][] = d.submissions.filter((s) => s.type === 'post').reverse().map((s) => {
    const i = s.parsedInsight
    return [
      d.creatorById.get(String(s.creatorId))?.name || '',
      s.platform,
      s.link || '',
      fmtDate(s.postedAt || s.createdAt),
      s.status,
      i?.views ?? '', i?.likes ?? '', i?.comments ?? '', i?.shares ?? '', i?.saves ?? '', i?.reach ?? '',
      er(i?.views ?? 0, (i?.likes ?? 0) + (i?.comments ?? 0) + (i?.shares ?? 0) + (i?.saves ?? 0)),
    ]
  })
  const views = sum(rows, 5)
  const eng = sum(rows, 6) + sum(rows, 7) + sum(rows, 8) + sum(rows, 9)
  return {
    headers,
    rows,
    totals: rows.length
      ? [`Total (${rows.length} konten)`, '', '', '', '', views, sum(rows, 6), sum(rows, 7), sum(rows, 8), sum(rows, 9), sum(rows, 10), er(views, eng)]
      : undefined,
  }
}

/** 1 baris per creator yang fully-approved (admin + client, AD-adjustment-4), data transfer fee + status
 * bayar. PIC & Handle By ditambah (AD-adjustment-6); seluruh tab ini admin/owner-editable lewat
 * PATCH /:id/sheet/recap-cell (lihat campaign.routes.ts), rowIds dipakai untuk itu. */
/** Ringkasan baris total kolom Status Pembayaran, sama untuk tab Creator & Rekap per PIC */
const paidSummary = (paid: number, total: number) => `${paid} ${paymentStatusLabel(true)} · ${total - paid} ${paymentStatusLabel(false)}`

function recapTable(campaign: ICampaign, d: CampaignData): SheetTable {
  const headers = ['Creator', 'WhatsApp', 'PIC', 'Handle By', 'Nama Bank', 'No. Rekening', 'Nama Pemilik Rekening', 'NPWP', 'Fee Creator', 'Balasan WA', 'Status Pembayaran']
  const fee = campaign.fee?.creatorFee ?? 0
  const accepted = d.applications.filter(isFullyApproved)
  const rows: Cell[][] = accepted.map((a) => {
    const c = d.creatorByApp.get(String(a._id)) as ICreator | undefined
    return [
      c?.name || '', c?.phone || '',
      a.picUserId ? d.picById.get(String(a.picUserId)) || '' : '',
      a.handleBy || '',
      c?.bankAccount?.bankName || '', c?.bankAccount?.accountNumber || '', c?.bankAccount?.accountName || '',
      c?.npwp || '',
      fee || '',
      c?.pendingPaymentReply?.raw || '',
      paymentStatusLabel(a.creatorPaymentStatus === 'paid'),
    ]
  })
  const paid = accepted.filter((a) => a.creatorPaymentStatus === 'paid').length
  const RECAP_KEYS = ['creator', 'whatsapp', 'pic', 'handleBy', 'bankName', 'accountNumber', 'accountName', 'npwp', 'fee', 'waReply', 'paymentStatus']
  const RECAP_EDITABLE = new Set(['handleBy', 'bankName', 'accountNumber', 'accountName', 'npwp'])
  return {
    headers,
    rows,
    rowIds: accepted.map((a) => String(a._id)),
    columns: RECAP_KEYS.map((key) => ({ key, access: RECAP_EDITABLE.has(key) ? 'edit' : 'view' })),
    totals: rows.length ? [`Total (${rows.length} creator)`, '', '', '', '', '', '', '', fee * rows.length, '', paidSummary(paid, rows.length)] : undefined,
  }
}

/** Tabel kedua Recap Payment (AD-adjustment-6): agregat per PIC, total fee PIC + rekening/e-wallet
 * (kolom edit langsung, generik bank-atau-e-wallet) + status bayar per campaign ini (toggle admin). */
function recapByPicTable(campaign: ICampaign, d: CampaignData): SheetTable {
  const headers = ['PIC', 'WhatsApp', 'Jumlah Creator', 'Total Fee PIC', 'Nama Bank/E-Wallet', 'No. Rekening/E-Wallet', 'Nama Penerima', 'Balasan WA', 'Status Pembayaran']
  const PIC_RECAP_KEYS = ['pic', 'whatsapp', 'count', 'fee', 'methodName', 'accountNumber', 'accountName', 'waReply', 'paymentStatus']
  const PIC_RECAP_EDITABLE = new Set(['methodName', 'accountNumber', 'accountName'])
  const picFee = campaign.fee?.picFee ?? 0
  const accepted = d.applications.filter(isFullyApproved)
  const counts = new Map<string, number>()
  for (const a of accepted) {
    if (!a.picUserId) continue
    const key = String(a.picUserId)
    counts.set(key, (counts.get(key) || 0) + 1)
  }
  const rows: Cell[][] = [...counts.entries()].map(([picId, count]) => {
    const pic = d.picFullById.get(picId)
    const info = pic?.paymentInfo
    const paid = (pic?.paidCampaignIds || []).some((id) => String(id) === String(campaign._id))
    return [
      pic?.name || '', pic?.phone || '', count, picFee * count,
      info?.methodName || '', info?.accountNumber || '', info?.accountName || '',
      pic?.pendingPaymentReply?.raw || '', paymentStatusLabel(paid),
    ]
  })
  const totalCreators = [...counts.values()].reduce((a, b) => a + b, 0)
  const paidPics = rows.filter((r) => r[r.length - 1] === paymentStatusLabel(true)).length
  return {
    headers,
    rows,
    rowIds: [...counts.keys()],
    columns: PIC_RECAP_KEYS.map((key) => ({ key, access: PIC_RECAP_EDITABLE.has(key) ? 'edit' : 'view' })),
    totals: rows.length ? [`Total (${rows.length} PIC)`, '', totalCreators, picFee * totalCreators, '', '', '', '', paidSummary(paidPics, rows.length)] : undefined,
  }
}

export async function buildSheetView(tenantId: Types.ObjectId | string, campaignId: string, kind: SheetKind) {
  const campaign = await Campaign.findOne({ _id: campaignId, tenantId }).populate('brandId', 'namaBrand')
  if (!campaign) return null
  const data = await loadCampaignData(tenantId, campaign)
  const table = kind === 'master' ? masterTable(campaign, data)
    : kind === 'applicants' ? applicantsTable(campaign, data)
    : kind === 'report' ? reportTable(data)
    : { ...recapTable(campaign, data), byPic: recapByPicTable(campaign, data) }
  const brand = campaign.brandId as unknown as { namaBrand?: string } | null
  return { campaign: { _id: campaign._id, name: campaign.name, brandName: brand?.namaBrand ?? null, approvalFlow: campaign.approvalFlow ?? 'two_step', waGroupLink: campaign.waGroupLink || '', clientHiddenColumns: [...clientHiddenSet(campaign)], applicantColumns: campaign.applicantColumns || [] }, ...table }
}

/** Kolom yang disembunyikan dari client (dashboard & sheet client). Diatur admin per kolom di header Master
 * Sheet (Campaign.clientHiddenColumns); default data internal AZERA: kontak creator, PIC, Handle by, hasil kurasi, konfirmasi talent. */
export const DEFAULT_CLIENT_HIDDEN = ['WhatsApp', 'Email', 'PIC/Partner', 'Handle By', 'Hasil Kurasi', 'Alasan Kurasi', 'Konfirmasi talent']
export const clientHiddenSet = (campaign: ICampaign) => new Set([
  ...(campaign.clientHiddenColumns ?? [
    ...DEFAULT_CLIENT_HIDDEN,
    // Pertanyaan "Konfirmasi talent" lama bisa beda huruf besar/kecil, ikut disembunyikan
    ...(campaign.customFields || []).filter((f) => /konfirmasi talent/i.test(f.label || '')).map((f) => f.label),
  ]),
  // Email selalu disembunyikan dari client, tidak bisa dibuka admin (key Master & label tab Pendaftar)
  'Email',
  ...(campaign.customFields || []).filter((f) => isEmailColumn({ key: '', label: f.label })).flatMap((f) => [`custom:${f.id}`, f.label]),
])

/** Tab "Listing" di dashboard client (stage 2): kandidat yang sudah lolos stage 1 (admin), badge &
 * approve-reject = keputusan client. Kolom sama dengan tab Pendaftar admin minus data internal. */
export async function buildClientApplicantsView(tenantId: Types.ObjectId | string, campaign: ICampaign) {
  const data = await loadCampaignData(tenantId, campaign)
  const table = applicantsTable(campaign, data, { onlyStage1Accepted: true, statusField: 'clientApprovalStatus' })
  const hidden = clientHiddenSet(campaign)
  const keep = table.headers.map((h, i) => (hidden.has(h) ? -1 : i)).filter((i) => i >= 0)
  // rowLinks (magic link portal creator) sengaja dibuang: client tidak boleh bisa masuk dashboard creator
  const { rowLinks: _drop, columns: _cols, ...rest } = table
  return {
    ...rest, headers: keep.map((i) => table.headers[i]), rows: table.rows.map((r) => keep.map((i) => r[i])),
    clientColumns: (campaign.clientColumns || []).filter((c) => c.tab === 'listing').map(({ id, label }) => ({ id, label })),
  }
}

/** Kolom tab Pendaftar yang boleh dilihat sesama creator / PIC di dashboard (lihat buildPortalView) */
const PORTAL_APPLICANT_KEY = /^(Niche|Provinsi|Kota|Usia|Gender|Recent Views Threads|Gabungan|avg:|(Username|Link|Followers|Avg Likes|Avg Comments) )/

/** Sel portal: draft creator lain disamarkan (belum tayang). Status review dikirim mentah, frontend
 * yang menampilkan badge + catatan revisi (rows[].notes). */
function portalCell(key: string, v: Cell, isMine: boolean): Cell {
  return key === 'Draft' && v !== '' && !isMine ? 'Terkirim' : v
}

/** Siapa yang membuka dashboard campaign: creator (magic link, isi baris sendiri), PIC (lihat saja),
 * client (lihat + approve/revisi draft & posting). */
export type BoardViewer = { role: 'creator'; mine: IApplication } | { role: 'pic' } | { role: 'client' }

/**
 * Tabel dashboard creator / PIC / client: creator yang diterima saja, kolom yang terlihat = aturan
 * akses creator dari admin, kolom tersembunyi dibuang di server (bukan cuma disembunyikan di UI).
 * Creator: sel 'edit' cuma di baris sendiri, draft & catatan revisi creator lain disamarkan. Status
 * review dikirim mentah + catatan (rows[].notes), tombol approve/revisi cuma di dashboard client.
 */
export async function buildPortalView(tenantId: Types.ObjectId | string, campaign: ICampaign, viewer: BoardViewer) {
  const data = await loadCampaignData(tenantId, campaign)
  const cols = campaignSheetColumns(campaign)
  // Client: semua kolom Master Sheet kecuali yang disembunyikan admin untuk client (terpisah dari akses creator)
  const hidden = clientHiddenSet(campaign)
  const visible = cols.map((c, i) => ({ c, i, access: creatorAccess(campaign, c) }))
    .filter((x) => (viewer.role === 'client' ? !hidden.has(x.c.key) : x.access !== 'hidden'))
  // Semua baris creator yang sama = miliknya (campaign buzzer: satu baris per akun)
  const mineCreator = viewer.role === 'creator' ? String(viewer.mine.creatorId) : null
  const isMineRow = (a: { creatorId: unknown }) => mineCreator !== null && String(a.creatorId) === mineCreator
  // Baris sendiri paling atas supaya creator langsung ketemu
  const master = masterRows(campaign, data)
  const fullById = new Map(master.accepted.map((a, i) => [String(a._id), master.values[i]]))
  const accepted = [...master.accepted].sort((a, b) => Number(isMineRow(b)) - Number(isMineRow(a)))
  // Creator & PIC: info akun dari tab Pendaftar (niche, domisili, usia, gender, akun + followers + avg per platform)
  // disisipkan setelah kolom Creator. Data pribadi/internal (WA, email, jawaban form, catatan admin, kurasi) tidak ikut.
  const extra = viewer.role === 'client' ? null : applicantsTable(campaign, data)
  const extraCols = extra ? extra.columns!.map((c, i) => ({ key: c.key, i, label: extra.headers[i] })).filter((c) => PORTAL_APPLICANT_KEY.test(c.key)) : []
  const extraById = new Map((extra?.rowIds ?? []).map((id, r) => [id, extra!.rows[r]]))
  const at = visible.findIndex((x) => x.c.key === 'Creator') + 1
  const merge = <T,>(base: T[], add: T[]) => [...base.slice(0, at), ...add, ...base.slice(at)]
  return {
    headers: merge(visible.map((x) => x.c.label), extraCols.map((c) => c.label)),
    columns: merge<{ key: string; progressId?: string; kind?: CellKind; editable: boolean; review?: 'draft' | 'post' }>(visible.map((x) => ({
      key: x.c.key,
      progressId: x.c.progress?.id ?? BASE_SUBMISSION_COLUMNS[x.c.key]?.id,
      kind: columnKind(x.c),
      editable: viewer.role === 'creator' && x.access === 'edit',
      // Kolom status review: badge + catatan revisi di semua dashboard, tombol approve/revisi cuma di client
      review: !x.c.progress && BASE_SUBMISSION_COLUMNS[x.c.key]?.review ? BASE_SUBMISSION_COLUMNS[x.c.key].type : undefined,
    })), extraCols.map((c) => ({ key: `applicant:${c.key}`, kind: c.key.startsWith('Link ') ? 'link' as CellKind : undefined, editable: false }))),
    rows: accepted.map((a) => {
      const full = fullById.get(String(a._id)) ?? []
      const isMine = isMineRow(a)
      const subs = data.submissionsByCreator.get(String(a._id)) ?? []
      return {
        id: String(a._id),
        mine: isMine,
        cells: merge(visible.map((x) => portalCell(x.c.key, full[x.i] ?? '', viewer.role !== 'creator' || isMine)),
          extraCols.map((c) => extraById.get(String(a._id))?.[c.i] ?? '')),
        // Catatan revisi creator lain tidak dibagikan ke sesama creator
        notes: viewer.role !== 'creator' || isMine
          ? { draft: subs.find((s) => s.type === 'draft')?.revisionNotes, post: subs.find((s) => s.type === 'post')?.revisionNotes }
          : undefined,
        // Kolom bebas client: cuma dikirim ke client sendiri
        ...(viewer.role === 'client' ? { clientFields: a.clientFields || {} } : {}),
      }
    }),
    ...(viewer.role === 'client'
      ? { clientColumns: (campaign.clientColumns || []).filter((c) => c.tab === 'tracker').map(({ id, label }) => ({ id, label })) }
      : {}),
  }
}
