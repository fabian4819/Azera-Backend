import { Types } from 'mongoose'
import { Router, Response } from 'express'
import crypto from 'crypto'
import { connectDB } from '../../db/connect'
import { requireAuth, requireRole, AuthRequest } from '../../middleware/auth'
import { env } from '../../config/env'
import { generateText } from '../../lib/ai'
import Campaign, { WORKFLOW_STAGES, WorkflowStage, IProgressColumn, PROGRESS_TYPES, SUBMISSION_FIELDS, shortApplyCode, APPROVAL_FLOWS } from './campaign.model'
import { sanitizeClientColumns } from './clientColumns'
import { decideApplication, clientDecideApplication } from '../applications/decision.service'
import { upload, uploadDraft, uploadAsset } from '../../middleware/upload'
import { writeProgressCell, appendScreenshots, CellError, ensurePortalToken, portalUrl, setPostingLink, uploadDraftFiles, reviewSubmission, appendPostScreenshots } from './progress.service'
import { computeCampaignAnalytics, getCampaignCreatorSummaries } from './analytics.service'
import { generateCampaignInsight } from './insight.service'
import { buildReportHtml } from '../documents/reportTemplate'
import { generateCaseStudy } from '../documents/caseStudy.service'
import { renderHtmlToPdf } from '../../lib/pdf'
import { uploadToCloudinary } from '../../lib/cloudinary'
import Brand from '../../models/Brand'
import { exactName } from '../imports/import.service'
import DocumentModel from '../documents/document.model'
import Application from '../applications/application.model'
import Creator from '../creators/creator.model'
import PicUser from '../pic/pic.model'
import { requestBankInfoFromPics } from '../pic/picPayment.service'
import { requestBankInfoFromCreators } from '../applications/creatorPayment.service'
import { setRecapCreatorCell, setRecapPicCell, setRecapPicPaid } from './recapEdit.service'
import { parseBriefBlocks, setBrief, uploadKind } from './briefBlocks'
import { enqueueWaMessage, visibleBots, listGroups, getWaStatus, WaBotKey, AZERA_SENDER, isAdminBotId, parseSender, defaultSender } from '../../lib/baileys'
import { DEFAULT_TEMPLATES } from '../whatsapp/defaultTemplates'
import type { WaTrigger } from '../whatsapp/waTemplate.model'
import { WA_TRIGGERS } from '../whatsapp/waTemplate.model'
import { getTemplate, renderTemplate } from '../whatsapp/template.service'
import { transitionWorkflow, WorkflowTransitionError } from './workflow.service'
import WorkflowAudit from './workflowAudit.model'
import { buildSheetView, SHEET_KINDS, SheetKind } from './sheetView.service'
import { getCampaignTabUrl, listWorkbookTabs, readWorkbookTabs, renameDriveFile } from '../../lib/googleSheets'
import { scheduleWorkbookSync, workbookTabUrl, releaseSheetHooks, CLIENT_TABS } from './campaignWorkbook.service'
import { matchClientRows } from './clientSheetMatch'
import { deleteCampaigns } from './campaignDelete.service'
import { onCampaignChange, emitCampaignChange } from '../../lib/campaignEvents'
import { sendAcceptedNotifications } from '../applications/acceptedNotify.service'
import { emailCreatorAndTeam } from '../applications/creatorNotify.service'
import { textEmail } from '../../lib/emailTemplates'
import { isCreatorEditableBase, syncApplicationToSheet, campaignSheetColumns, BASE_SUBMISSION_COLUMNS } from '../../lib/sheetSync.service'
import { assertNotLocked, logCellEdit } from '../sheetConfig/sheetActivity'
import { runSmartCuration } from '../applications/curation.service'
import { runShare, ShareRequest, ShareError } from './broadcastShare.service'
import ScheduledShare from './scheduledShare.model'

const router = Router()
router.use(requireAuth, requireRole('owner', 'admin', 'ce'))

// Realtime tab Pendaftar (SSE): kirim "change" tiap ada perubahan pendaftaran campaign ini, frontend
// lalu memuat ulang tabelnya. Client pakai fetch (bukan EventSource) supaya header Authorization terkirim.
router.get('/:id/events', (req: AuthRequest, res: Response) => {
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no', // nginx (client container) jangan menahan stream
  })
  res.flushHeaders()
  res.write('retry: 3000\n\n')
  const off = onCampaignChange(req.params.id, () => res.write('data: change\n\n'))
  // Ping < 60 dtk (proxy_read_timeout nginx) supaya koneksi diam tidak diputus proxy
  const ping = setInterval(() => res.write(': ping\n\n'), 25_000)
  req.on('close', () => { off(); clearInterval(ping) })
})

// Hapus banyak campaign sekaligus (dari daftar campaign), owner saja, wajib ketik "HAPUS" di frontend
router.post('/bulk-delete', requireRole('owner'), async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const { ids, confirm } = req.body as { ids?: unknown; confirm?: unknown }
    if (confirm !== 'HAPUS') { res.status(400).json({ message: 'Konfirmasi hapus tidak valid' }); return }
    if (!Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some((id) => typeof id !== 'string')) {
      res.status(400).json({ message: 'Pilih 1 sampai 100 campaign' }); return
    }
    const deleted = await deleteCampaigns(req.auth!.tenantId, ids as string[])
    console.log(`Campaign dihapus oleh ${req.auth!.userId}: ${deleted.join(', ')}`)
    res.json({ deleted })
  } catch (err) {
    console.error('Bulk delete campaign error:', err)
    res.status(500).json({ message: 'Gagal menghapus campaign' })
  }
})

function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '')
  const suffix = crypto.randomBytes(3).toString('hex')
  return `${base}-${suffix}`
}

function generateAccessCode(): string {
  return crypto.randomBytes(4).toString('hex').toUpperCase()
}

// Role admin (beda dari owner) tidak boleh melihat budget campaign.
function hideBudgetIfAdmin<T extends { budget?: unknown }>(req: AuthRequest, obj: T): T {
  if (req.auth?.role === 'admin') delete obj.budget
  return obj
}

// Pertanyaan terakhir otomatis di form Apply campaign baru; field custom biasa, jadi teksnya bisa diedit/dihapus admin
const TALENT_CONFIRM_FIELD = {
  id: 'talent-confirm', label: 'Konfirmasi talent', type: 'select' as const, required: true, options: ['Bersedia'],
  description: '1. Saya bersedia mengikuti aturan brief dari agency\n2. Jika tiba-tiba cancel saat lolos, saya bersedia membayar denda senilai fee/ mencari pengganti yang di approve oleh brand',
}
const withTalentConfirm = (fields: { id: string; label?: string }[] = []) =>
  fields.some((f) => f.id === TALENT_CONFIRM_FIELD.id || /konfirmasi talent/i.test(f.label || '')) ? fields : [...fields, TALENT_CONFIRM_FIELD]

router.post('/', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const {
      name, objective, deliverables, budget, timeline,
      criteria, type, eventDetails, picUserId, handleByUserId, fee, targetKpi,
      feeNote, feeOptions, benefits, requirements, infoLink, customFields, applyFields, brandName, approvalFlow,
    } = req.body
    let brandId = req.body.brandId
    const typedBrand = typeof brandName === 'string' ? brandName.trim() : ''
    if ((!brandId && !typedBrand) || !name || !objective) {
      res.status(400).json({ message: 'brand, name, objective wajib diisi' })
      return
    }
    // Brand diketik manual (tidak ada di daftar): pakai brand bernama sama kalau ada, kalau belum buat baru
    // dengan data kontak placeholder, sama seperti import spreadsheet. Brand legacy belum multi-tenant.
    if (!brandId) {
      const brand = await Brand.findOne({ namaBrand: exactName(typedBrand) }) ?? await Brand.create({
        namaBrand: typedBrand,
        namaPIC: '-', whatsapp: '-', email: '-', kategori: '-', paket: '-',
        targetAudience: '-', budget: '-', tujuan: [], durasi: '-',
        deskripsi: 'Dibuat manual dari form campaign baru',
      })
      brandId = brand._id
    }
    const campaign = await Campaign.create({
      tenantId: req.auth!.tenantId,
      brandId, name, objective,
      deliverables: deliverables || [],
      budget, timeline: timeline || {},
      criteria: criteria || { niches: [], provinces: [], platforms: [] },
      type: type || 'online',
      eventDetails,
      picUserId: picUserId || req.auth!.userId,
      handleByUserId,
      fee: fee || {},
      targetKpi: targetKpi || {},
      feeNote, feeOptions, benefits: benefits || [], requirements: requirements || [], infoLink,
      customFields: withTalentConfirm(customFields),
      approvalFlow: APPROVAL_FLOWS.includes(approvalFlow) ? approvalFlow : 'two_step',
      ...(applyFields ? { applyFields: sanitizeApplyFields(applyFields) } : {}),
      applySlug: slugify(name),
      accessCode: generateAccessCode(),
    })
    scheduleWorkbookSync(req.auth!.tenantId, campaign._id)
    res.status(201).json(hideBudgetIfAdmin(req, campaign.toJSON()))
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: (err as Error).message })
  }
})

// Duplikat campaign sebagai template job baru: kriteria, form apply, kolom progress, fee & PIC ikut;
// broadcast (link apply lama), link grup, status & data pendaftar tidak ikut.
const SKIP_ON_DUPLICATE = ['name', 'briefContent', 'waGroupLink', 'status', 'applyOpen']
type BulkApplicantRow = { name?: string; phone?: string; email?: string; handleBy?: string; instagram?: string; tiktok?: string; threads?: string; x?: string }
const BULK_PLATFORMS = ['instagram', 'tiktok', 'threads', 'x'] as const
/** "@user", "user", atau link profil/post (instagram.com/user, tiktok.com/@user/video/..) → "user" */
function socialUsername(v: string): string {
  const m = v.match(/^(?:https?:\/\/)?(?:www\.|m\.|vt\.)?[a-z.]+\.(?:com|net)\/@?([^/?#\s]+)/i)
  return (m ? m[1] : v).replace(/^@+/, '').trim().slice(0, 80)
}
/** Variasi penulisan nomor WA yang sama (0812.. / 62812.. / +62812..), nomor di DB tersimpan apa adanya dari form */
function phoneVariants(raw: string): string[] {
  const d = raw.replace(/\D/g, '')
  const local = d.startsWith('62') ? d.slice(2) : d.startsWith('0') ? d.slice(1) : d
  return [...new Set([raw, d, `0${local}`, `62${local}`, `+62${local}`])]
}

/** Admin: tambah banyak pendaftar sekaligus (paste dari spreadsheet). Masuk tab Pendaftar sebagai pending,
 * tetap lewat kurasi seperti pendaftar dari form. Nomor WA yang sudah terdaftar di campaign ini dilewati. */
router.post('/:id/applicants/bulk', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const tenantId = req.auth!.tenantId!
    const campaign = await Campaign.findOne({ _id: req.params.id, tenantId })
    if (!campaign) { res.status(404).json({ message: 'Not found' }); return }
    const rows: BulkApplicantRow[] = Array.isArray(req.body.rows) ? req.body.rows.slice(0, 500) : []
    if (!rows.length) { res.status(400).json({ message: 'Tidak ada baris untuk ditambahkan' }); return }
    const str = (v: unknown, max = 200) => String(v ?? '').trim().slice(0, max)
    let created = 0
    const skipped: { row: number; name: string; reason: string }[] = []
    const seen = new Set<string>()
    for (const [i, r] of rows.entries()) {
      const name = str(r.name, 120)
      const phone = str(r.phone, 30).replace(/[^\d+]/g, '')
      if (!name || phone.replace(/\D/g, '').length < 8) { skipped.push({ row: i + 1, name, reason: 'Nama / nomor WA kosong atau tidak valid' }); continue }
      const variants = phoneVariants(phone)
      const key = variants[variants.length - 1]
      if (seen.has(key)) { skipped.push({ row: i + 1, name, reason: 'Nomor WA dobel di data yang di-paste' }); continue }
      seen.add(key)
      let creator = await Creator.findOne({ tenantId, phone: { $in: variants } })
      if (creator && await Application.exists({ tenantId, campaignId: campaign._id, creatorId: creator._id })) {
        skipped.push({ row: i + 1, name, reason: 'Sudah terdaftar di campaign ini' }); continue
      }
      const email = str(r.email, 120).toLowerCase()
      const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
      const emailOwner = emailOk ? await Creator.findOne({ tenantId, email }).select('_id') : null
      const useEmail = emailOk && (!emailOwner || String(emailOwner._id) === String(creator?._id))
      const socials = BULK_PLATFORMS.map((p) => ({ platform: p, username: socialUsername(str(r[p], 200)), followers: 0 })).filter((x) => x.username)
      if (!creator) {
        creator = await Creator.create({ tenantId, name, phone, ...(useEmail ? { email } : {}), socials, source: 'campaign' })
      } else {
        if (useEmail && !creator.email) creator.email = email
        const given = socials.map((x) => x.platform)
        if (given.length) creator.socials = [...(creator.socials || []).filter((x) => !given.includes(x.platform)), ...socials]
        await creator.save()
      }
      const curation = await runSmartCuration(campaign, creator, tenantId)
      const application = await Application.create({
        tenantId, campaignId: campaign._id, creatorId: creator._id,
        handleBy: str(r.handleBy, 200) || undefined,
        curationResult: curation.result, curationReason: curation.reason,
        status: 'pending', // ditambah admin: tidak ditolak otomatis, kurasi cuma jadi bahan
      })
      created++
      if (campaign.approvalFlow === 'client_only') await decideApplication(tenantId, String(application._id), 'accepted')
      else syncApplicationToSheet(application).catch((err) => console.error('Sheet sync error (bulk applicant):', err))
    }
    res.json({ created, skipped })
  } catch (err) {
    console.error('Bulk applicants error:', err)
    res.status(500).json({ message: 'Gagal menambahkan pendaftar' })
  }
})

/** Ganti link pendaftaran: applySlug baru, link lama (slug & kode pendek) langsung tidak ketemu (404).
 * Link di teks broadcast ikut diganti supaya yang disalin admin berikutnya sudah link baru. */
router.post('/:id/reset-apply-link', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const campaign = await Campaign.findOne({ _id: req.params.id, tenantId: req.auth!.tenantId })
    if (!campaign) { res.status(404).json({ message: 'Not found' }); return }
    const oldSlug = campaign.applySlug
    const oldCode = shortApplyCode(oldSlug)
    let slug = slugify(campaign.name)
    // Kode pendek harus unik antar campaign (dicari lewat akhiran slug)
    while (shortApplyCode(slug) === oldCode || await Campaign.exists({ tenantId: req.auth!.tenantId, applySlug: { $regex: `-${shortApplyCode(slug)}$` } })) slug = slugify(campaign.name)
    campaign.applySlug = slug
    if (campaign.briefContent) {
      const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      campaign.briefContent = campaign.briefContent.replace(new RegExp(`/apply/(${esc(oldSlug)}|${esc(oldCode)})(?![\\w-])`, 'g'), `/apply/${shortApplyCode(slug)}`)
    }
    await campaign.save()
    res.json(hideBudgetIfAdmin(req, campaign.toJSON()))
  } catch (err) {
    console.error('Reset apply link error:', err)
    res.status(500).json({ message: 'Gagal mengganti link pendaftaran' })
  }
})

router.post('/:id/duplicate', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const tenantId = req.auth!.tenantId
    const src = await Campaign.findOne({ _id: req.params.id, tenantId })
    if (!src) { res.status(404).json({ message: 'Not found' }); return }
    const name = `${src.name} (Copy)`.slice(0, 200)
    const copy = src.toObject() as unknown as Record<string, unknown>
    const campaign = await Campaign.create({
      tenantId, brandId: src.brandId, name,
      ...Object.fromEntries(EDITABLE_FIELDS.filter((f) => !SKIP_ON_DUPLICATE.includes(f) && copy[f] !== undefined).map((f) => [f, copy[f]])),
      applySlug: slugify(name),
      accessCode: generateAccessCode(),
    })
    await PicUser.updateMany({ tenantId, campaignIds: src._id }, { $addToSet: { campaignIds: campaign._id } })
    // ?withApplicants=1: pendaftar ikut disalin (jawaban, catatan admin, PIC), keputusan & progress mulai dari nol
    if (req.query.withApplicants === '1') {
      const apps = await Application.find({ tenantId, campaignId: src._id }).lean()
      if (apps.length) {
        await Application.insertMany(apps.map((a) => ({
          tenantId, campaignId: campaign._id, creatorId: a.creatorId, answers: a.answers,
          curationResult: a.curationResult, curationReason: a.curationReason, customAnswers: a.customAnswers,
          picUserId: a.picUserId, handleBy: a.handleBy, account: a.account, accountKey: a.accountKey,
          threadsRecentViews: a.threadsRecentViews, age: a.age, gender: a.gender, adminFields: a.adminFields,
          manualAvgViews: a.manualAvgViews, cellOverrides: a.cellOverrides,
        })))
      }
    }
    scheduleWorkbookSync(tenantId, campaign._id)
    res.status(201).json(hideBudgetIfAdmin(req, campaign.toJSON()))
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: (err as Error).message })
  }
})

router.get('/', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const { status, brandId } = req.query
    const filter: Record<string, unknown> = { tenantId: req.auth!.tenantId }
    if (status) filter.status = status
    if (brandId) filter.brandId = brandId
    const campaigns = await Campaign.find(filter).populate('brandId', 'namaBrand').sort({ createdAt: -1 })
    res.json(campaigns.map((c) => hideBudgetIfAdmin(req, c.toJSON())))
  } catch {
    res.status(500).json({ message: 'Server error' })
  }
})

// Dashboard "Semua Campaign" admin. Sheet-nya dibuka di halaman /campaigns/:id/sheet (link Google
// Sheets ada di sana), jadi di sini tidak perlu panggil API Sheets per load.
// Harus didefinisikan sebelum /:id supaya "dashboard-links" tidak dianggap sebagai Mongo ID.
router.get('/dashboard-links', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const campaigns = await Campaign.find({ tenantId: req.auth!.tenantId })
      .populate('brandId', 'namaBrand')
      .sort({ createdAt: -1 })
    res.json(campaigns.map((c) => hideBudgetIfAdmin(req, c.toJSON())))
  } catch {
    res.status(500).json({ message: 'Server error' })
  }
})

// Pengirim yang bisa dipilih di modal share (+ status koneksi) dan grup yang diikuti tiap nomor.
router.get('/wa-senders', (_req: AuthRequest, res: Response) => {
  res.json(visibleBots().map((id) => ({ id, ...getWaStatus(id) })))
})

// Default pengirim untuk modal konfirmasi WA (pengaturan pengirim campaign, atau bot sesuai audience template)
router.get('/wa-sender-default', async (req: AuthRequest, res: Response) => {
  const trigger = req.query.trigger as WaTrigger
  if (!trigger || !(trigger in DEFAULT_TEMPLATES)) { res.status(400).json({ message: 'trigger tidak dikenal' }); return }
  try {
    await connectDB()
    const campaignId = typeof req.query.campaignId === 'string' && await Campaign.exists({ _id: req.query.campaignId, tenantId: req.auth!.tenantId }) ? req.query.campaignId : undefined
    res.json({ sender: await defaultSender(trigger, campaignId) })
  } catch {
    res.status(500).json({ message: 'Server error' })
  }
})

router.get('/wa-groups', async (req: AuthRequest, res: Response) => {
  const bot = (req.query.bot as WaBotKey) || 'partnership'
  if (!visibleBots().includes(bot)) { res.status(400).json({ message: 'Bot tidak dikenal' }); return }
  try {
    res.json(await listGroups(bot))
  } catch {
    res.status(500).json({ message: 'Gagal mengambil daftar grup' })
  }
})

router.get('/:id', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const campaign = await Campaign.findOne({ _id: req.params.id, tenantId: req.auth!.tenantId })
    if (!campaign) { res.status(404).json({ message: 'Not found' }); return }
    // Campaign lama belum punya kode client; lebih panjang dari accessCode karena link client bisa approve/revisi
    if (!campaign.clientAccessCode) {
      campaign.clientAccessCode = crypto.randomBytes(18).toString('base64url')
      await campaign.save()
    }
    // 3 link sheet, cuma di sini (route admin), BUKAN di dashboard.service.ts, karena itu juga
    // dipakai jalur akses-kode publik (publicCampaign.routes.ts) yang tidak boleh bocorin link
    // ke spreadsheet internal. masterSheetUrl per-campaign (tab-nya beda tiap campaign); report
    // & recap payment statis (1 sheet dipakai bareng semua campaign).
    // Spreadsheet milik campaign (kalau sudah dibuat) menggantikan link sheet global
    const [masterSheetUrl, reportSheetUrl, recapPaymentSheetUrl, brand] = await Promise.all([
      workbookTabUrl(campaign.spreadsheetId, 'master').then((u) => u ?? getCampaignTabUrl(campaign!.name)),
      workbookTabUrl(campaign.spreadsheetId, 'report').then((u) => u ?? (env.googleSheetsReportUrl || null)),
      workbookTabUrl(campaign.spreadsheetId, 'recap').then((u) => u ?? (env.googleSheetsRecapPaymentUrl || null)),
      Brand.findById(campaign.brandId).select('namaBrand'),
    ])
    res.json(hideBudgetIfAdmin(req, {
      ...campaign.toJSON(),
      brandName: brand?.namaBrand ?? null,
      masterSheetUrl,
      reportSheetUrl,
      recapPaymentSheetUrl,
    }))
  } catch {
    res.status(500).json({ message: 'Server error' })
  }
})

// Tabel ala spreadsheet (Master / Report / Recap Payment) untuk halaman Sheet admin,
// data dari DB (sheetView.service.ts), sheetUrl cuma buat tombol "Buka di Google Sheets".
router.get('/:id/sheet/:kind', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const kind = req.params.kind as SheetKind
    if (!SHEET_KINDS.includes(kind)) { res.status(400).json({ message: 'Sheet tidak dikenal' }); return }
    const view = await buildSheetView(req.auth!.tenantId, req.params.id, kind)
    if (!view) { res.status(404).json({ message: 'Not found' }); return }
    // Tiap campaign punya spreadsheet sendiri (tab per tabel). Dibuka admin = sekalian disinkron, jadi
    // campaign lama otomatis dibuatkan spreadsheet-nya. Belum ada (baru dibuat 3 dtk lagi) → link lama.
    // Muat ulang otomatis (polling tab Pendaftar, ?auto=1) tidak memicu sync: kuota Google Sheets.
    // Perubahan data sendiri sudah memicu sync lewat syncCampaignRow.
    if (req.query.auto !== '1') scheduleWorkbookSync(req.auth!.tenantId, req.params.id)
    const own = await Campaign.findById(req.params.id).select('spreadsheetId')
    const sheetUrl = (await workbookTabUrl(own?.spreadsheetId, kind))
      ?? (kind === 'master' ? await getCampaignTabUrl(view.campaign.name)
        : kind === 'report' ? env.googleSheetsReportUrl || null
          : kind === 'recap' ? env.googleSheetsRecapPaymentUrl || null
            : null)
    res.json({ ...view, sheetUrl })
  } catch {
    res.status(500).json({ message: 'Server error' })
  }
})

// Edit sel kolom progress dari Master Sheet admin, logic sama dengan portal creator (progress.service.ts)
async function loadCellTarget(req: AuthRequest) {
  const campaign = await Campaign.findOne({ _id: req.params.id, tenantId: req.auth!.tenantId })
  const application = campaign && await Application.findOne({ _id: req.body.applicationId, campaignId: campaign._id, tenantId: req.auth!.tenantId })
  if (!campaign || !application) throw new CellError('Baris tidak ditemukan', 404)
  return { tenantId: req.auth!.tenantId, campaign, application, columnId: String(req.body.columnId), actor: 'admin' as const, userId: req.auth!.userId }
}

function sendCellError(res: Response, err: unknown) {
  if (err instanceof CellError) res.status(err.status).json({ message: err.message })
  else {
    console.error('Sheet cell error:', err)
    res.status(500).json({ message: 'Server error' })
  }
}

router.patch('/:id/sheet/cell', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const target = await loadCellTarget(req)
    // Judul kolom = identitas sel untuk riwayat/komentar & kunci kolom (sama dengan judul yang tampil)
    const col = campaignSheetColumns(target.campaign).find((c) => c.key === `progress:${target.columnId}` || BASE_SUBMISSION_COLUMNS[c.key]?.id === target.columnId)
    const label = col?.label ?? target.columnId
    const key = `campaign:${target.campaign._id}:master`
    await assertNotLocked(req, key, label)
    if (target.columnId === 'base:post') await setPostingLink(target, req.body.value)
    else await writeProgressCell(target, req.body.value)
    logCellEdit(req, key, String(target.application._id), label, req.body.value)
    res.json({ ok: true })
  } catch (err) {
    sendCellError(res, err)
  }
})

// AD-adjustment-6: seluruh tab Recap Payment editable admin/owner. columnKey eksplisit (bukan progress
// column generik) karena field-nya beda-beda sumber: Creator (bank/NPWP) vs Application (handleBy).
// Logika di recapEdit.service.ts, dipakai juga oleh edit langsung di Google Sheet.
router.patch('/:id/sheet/recap-cell', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const { applicationId, columnKey, value } = req.body as { applicationId: string; columnKey: string; value: string }
    const campaign = await Campaign.findOne({ _id: req.params.id, tenantId: req.auth!.tenantId })
    const application = campaign && await Application.findOne({ _id: applicationId, campaignId: campaign._id, tenantId: req.auth!.tenantId })
    if (!campaign || !application) { res.status(404).json({ message: 'Baris tidak ditemukan' }); return }
    await assertNotLocked(req, `campaign:${campaign._id}:recap`, columnKey)
    await setRecapCreatorCell(req.auth!.tenantId!, campaign, application, columnKey, value)
    logCellEdit(req, `campaign:${campaign._id}:recap`, String(application._id), columnKey, value)
    res.json({ ok: true })
  } catch (err) {
    sendCellError(res, err)
  }
})

// Tab Pendaftar: semua sel bisa diedit admin. Catatan (note:<id>), avg views manual (avg:<platform>), sisanya cellOverrides; kosong = hapus isian
router.patch('/:id/sheet/applicant-cell', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const { applicationId, columnKey, value } = req.body as { applicationId: string; columnKey: string; value: string }
    const campaign = await Campaign.findOne({ _id: req.params.id, tenantId: req.auth!.tenantId }).select('applicantColumns criteria')
    if (!campaign) { res.status(404).json({ message: 'Campaign tidak ditemukan' }); return }
    const text = String(value ?? '').trim()
    const [type, ref] = String(columnKey ?? '').split(':')
    let path: string
    let val: string | number
    if (type === 'note' && campaign.applicantColumns?.some((c) => c.id === ref)) {
      path = `adminFields.${ref}`
      val = text.slice(0, 2000)
    } else if (type === 'avg' && (campaign.criteria?.platforms || []).includes(ref as never)) {
      path = `manualAvgViews.${ref}`
      val = Number(text.replace(/[.,\s]/g, ''))
      if (text && !(Number.isFinite(val) && val >= 0)) { res.status(400).json({ message: 'Avg views harus angka' }); return }
    } else if (/^[\w :+-]{1,80}$/.test(String(columnKey))) {
      // Kolom lain: isian manual admin menimpa data asli di sheet ini saja (profil creator tidak berubah)
      path = `cellOverrides.${columnKey}`
      val = /^\d+$/.test(text) ? Number(text) : text.slice(0, 2000)
    } else {
      res.status(400).json({ message: 'Kolom ini tidak bisa diedit' }); return
    }
    const application = await Application.findOneAndUpdate(
      { _id: applicationId, campaignId: campaign._id, tenantId: req.auth!.tenantId },
      text ? { $set: { [path]: val } } : { $unset: { [path]: 1 } },
      { new: true },
    )
    if (!application) { res.status(404).json({ message: 'Baris tidak ditemukan' }); return }
    scheduleWorkbookSync(req.auth!.tenantId, campaign._id)
    res.json({ ok: true })
  } catch (err) {
    sendCellError(res, err)
  }
})

router.patch('/:id/sheet/recap-pic-cell', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const { picUserId, columnKey, value } = req.body as { picUserId: string; columnKey: string; value: string }
    const campaign = await Campaign.findOne({ _id: req.params.id, tenantId: req.auth!.tenantId })
    if (!campaign) { res.status(404).json({ message: 'Campaign tidak ditemukan' }); return }
    await setRecapPicCell(req.auth!.tenantId!, campaign, picUserId, columnKey, value)
    res.json({ ok: true })
  } catch (err) {
    sendCellError(res, err)
  }
})

// Rekap per PIC: admin tandai fee campaign ini sudah/belum dibayar ke PIC (bukan edit info rekening).
router.patch('/:id/sheet/recap-pic-paid', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const { picUserId, paid } = req.body as { picUserId: string; paid: boolean }
    const campaign = await Campaign.findOne({ _id: req.params.id, tenantId: req.auth!.tenantId })
    if (!campaign) { res.status(404).json({ message: 'Campaign tidak ditemukan' }); return }
    const creatorsMarkedPaid = await setRecapPicPaid(req.auth!.tenantId!, campaign, picUserId, Boolean(paid), parseSender(req.body.waSender))
    res.json({ ok: true, creatorsMarkedPaid })
  } catch (err) {
    sendCellError(res, err)
  }
})

// Admin klik tombol: minta info bank/e-wallet via WA ke tiap PIC di campaign ini (AD-adjustment-6)
// Minta info rekening via WA (bot creator) ke semua creator Recap Payment, atau satu creator (applicationId)
router.post('/:id/recap/request-creator-bank-info', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const applicationId = typeof req.body?.applicationId === 'string' && req.body.applicationId ? req.body.applicationId : undefined
    const count = await requestBankInfoFromCreators(req.auth!.tenantId as string, req.params.id, applicationId, parseSender(req.body.waSender))
    res.json({ ok: true, count })
  } catch (err) {
    res.status(400).json({ message: err instanceof Error ? err.message : 'Server error' })
  }
})

router.post('/:id/recap/request-bank-info', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    // Body { picUserId } = kirim ke satu PIC saja; kosong = semua PIC campaign ini
    const picUserId = typeof req.body?.picUserId === 'string' && req.body.picUserId ? req.body.picUserId : undefined
    const count = await requestBankInfoFromPics(req.auth!.tenantId as string, req.params.id, picUserId, parseSender(req.body.waSender))
    res.json({ ok: true, count })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Server error'
    res.status(400).json({ message })
  }
})

// Gambar contoh di pertanyaan form Apply (builder); tanpa campaign id karena dipakai juga saat campaign baru dibuat
router.post('/form-image', (req: AuthRequest, res: Response, next) => {
  upload.single('file')(req, res, (err: unknown) => {
    if (err) { res.status(400).json({ message: 'File harus gambar, maksimal 5MB' }); return }
    next()
  })
}, async (req: AuthRequest, res: Response) => {
  try {
    const file = (req as AuthRequest & { file?: { buffer: Buffer } }).file
    if (!file) { res.status(400).json({ message: 'File tidak ditemukan' }); return }
    res.json({ url: await uploadToCloudinary(file.buffer, 'apply-form-examples') })
  } catch {
    res.status(500).json({ message: 'Gagal upload' })
  }
})

router.post('/:id/sheet/cell/upload', upload.array('files', 6), async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const target = await loadCellTarget(req)
    const files = (req.files as Express.Multer.File[]) || []
    if (target.columnId === 'base:insight') await appendPostScreenshots(target, files)
    else await appendScreenshots(target, files)
    res.json({ ok: true })
  } catch (err) {
    sendCellError(res, err)
  }
})

// Kolom bawaan Master Sheet: upload draft (foto/video) & approve/revisi draft atau posting
router.post('/:id/sheet/draft/upload', uploadDraft.array('files', 10), async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    await uploadDraftFiles(await loadCellTarget(req), (req.files as Express.Multer.File[]) || [])
    res.json({ ok: true })
  } catch (err) {
    sendCellError(res, err)
  }
})

router.patch('/:id/sheet/review', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    await reviewSubmission(await loadCellTarget(req), req.body.type, req.body.status, req.body.notes)
    res.json({ ok: true })
  } catch (err) {
    sendCellError(res, err)
  }
})

// workflowStage SENGAJA tidak di sini, harus lewat POST /:id/workflow/transition
// (AD-32) supaya tervalidasi & tercatat di WorkflowAudit, bukan di-patch bebas.
const EDITABLE_FIELDS = [
  'name', 'objective', 'deliverables', 'budget', 'timeline', 'criteria',
  'type', 'eventDetails', 'picUserId', 'handleByUserId', 'fee',
  'briefContent', 'waGroupLink', 'targetKpi', 'status', 'applyOpen',
  'customFields', 'applyFields', 'progressColumns', 'columnAccess',
  'feeNote', 'feeOptions', 'benefits', 'requirements', 'infoLink', 'approvalFlow', 'columnLabels', 'columnOrder', 'waSenders',
  'clientHiddenColumns', 'clientColumns', 'applicantColumns',
] as const

function sanitizeApplyFields(a: Record<string, unknown> = {}) {
  const order = Array.isArray(a.order) ? a.order.filter((k): k is string => typeof k === 'string' && k.length <= 64).slice(0, 200) : undefined
  const descriptions = Object.fromEntries(
    Object.entries(a.descriptions && typeof a.descriptions === 'object' ? a.descriptions : {})
      .filter((e): e is [string, string] => e[0].length <= 64 && typeof e[1] === 'string' && e[1].trim() !== '')
      .slice(0, 50)
      .map(([k, v]) => [k, v.trim().slice(0, 1000)]),
  )
  return {
    pic: a.pic !== false, handleBy: a.handleBy !== false, handleByRequired: a.handleByRequired === true,
    niches: a.niches !== false, nichesRequired: a.nichesRequired !== false, threadsRecentViewsRequired: a.threadsRecentViewsRequired !== false,
    age: a.age === true, gender: a.gender === true,
    ...(order?.length ? { order } : {}), ...(Object.keys(descriptions).length ? { descriptions } : {}),
  }
}

const ACCESS = ['hidden', 'view', 'edit'] as const
const PLATFORMS = ['instagram', 'tiktok', 'threads', 'x'] as const
const has = <T extends string>(list: readonly T[], v: unknown): v is T => list.includes(v as T)

/** Kolom progress dari admin dirapikan di sini (bukan cuma andalkan enum schema, yang tidak jalan
 * di findOneAndUpdate), kolom tanpa label dibuang, binding Submission harus lengkap & valid. */
function sanitizeProgressColumns(input: unknown): IProgressColumn[] {
  if (!Array.isArray(input)) return []
  return input.flatMap((c): IProgressColumn[] => {
    const label = String(c?.label ?? '').trim().slice(0, 80)
    if (!label) return []
    const b = c.submission
    const submission = b && b.type && has(['draft', 'post'] as const, b.type) && has(PLATFORMS, b.platform) && has(SUBMISSION_FIELDS, b.field)
      ? { type: b.type, platform: b.platform, field: b.field }
      : undefined
    return [{
      id: String(c.id || crypto.randomUUID()),
      label,
      type: has(PROGRESS_TYPES, c.type) ? c.type : 'text',
      submission,
      creatorAccess: has(ACCESS, c.creatorAccess) ? c.creatorAccess : 'edit',
    }]
  })
}

function sanitizeColumnAccess(input: unknown): Record<string, 'hidden' | 'view' | 'edit'> {
  const out: Record<string, 'hidden' | 'view' | 'edit'> = {}
  if (input && typeof input === 'object') {
    for (const [k, v] of Object.entries(input)) {
      if (v === 'hidden' || v === 'view' || (v === 'edit' && isCreatorEditableBase(k))) out[k] = v
    }
  }
  return out
}

/** Nama kolom Master Sheet: key → judul (trim, maks 80 huruf); judul kosong = kembali ke nama default */
function sanitizeColumnLabels(input: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (input && typeof input === 'object') {
    for (const [k, v] of Object.entries(input)) {
      const label = typeof v === 'string' ? v.trim().slice(0, 80) : ''
      if (k.length <= 64 && label && label !== k) out[k] = label
    }
  }
  return out
}

/** Pengirim per tindakan bot: { [trigger]: { primary, backup? } }, nilai 'azera' atau id WA admin */
function sanitizeWaSenders(input: unknown): Record<string, { primary: string; backup?: string }> {
  const out: Record<string, { primary: string; backup?: string }> = {}
  const ok = (v: unknown): v is string => v === AZERA_SENDER || (typeof v === 'string' && isAdminBotId(v))
  if (input && typeof input === 'object') {
    for (const [trigger, v] of Object.entries(input as Record<string, { primary?: unknown; backup?: unknown }>)) {
      if (!(WA_TRIGGERS as readonly string[]).includes(trigger) || !v || !ok(v.primary)) continue
      out[trigger] = { primary: v.primary, ...(ok(v.backup) && v.backup !== v.primary ? { backup: v.backup } : {}) }
    }
  }
  return out
}

const sanitizeColumnOrder = (input: unknown): string[] =>
  Array.isArray(input) ? [...new Set(input.filter((k): k is string => typeof k === 'string' && k.length <= 64))].slice(0, 300) : []

router.patch('/:id', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const updates: Record<string, unknown> = {}
    for (const field of EDITABLE_FIELDS) {
      if (field in req.body) updates[field] = req.body[field]
    }
    if ('progressColumns' in updates) updates.progressColumns = sanitizeProgressColumns(updates.progressColumns)
    if ('clientColumns' in updates) updates.clientColumns = sanitizeClientColumns(updates.clientColumns)
    if ('applicantColumns' in updates) updates.applicantColumns = sanitizeClientColumns(updates.applicantColumns).map(({ id, label }) => ({ id, label }))
    if ('columnAccess' in updates) updates.columnAccess = sanitizeColumnAccess(updates.columnAccess)
    if ('columnLabels' in updates) updates.columnLabels = sanitizeColumnLabels(updates.columnLabels)
    if ('columnOrder' in updates) updates.columnOrder = sanitizeColumnOrder(updates.columnOrder)
    if ('waSenders' in updates) updates.waSenders = sanitizeWaSenders(updates.waSenders)
    if ('applyFields' in updates) updates.applyFields = sanitizeApplyFields((updates.applyFields || {}) as Record<string, unknown>)
    if ('name' in updates) {
      updates.name = typeof updates.name === 'string' ? updates.name.trim() : ''
      if (!updates.name) { res.status(400).json({ message: 'Nama campaign wajib diisi' }); return }
    }
    if ('approvalFlow' in updates && !APPROVAL_FLOWS.includes(updates.approvalFlow as never)) { res.status(400).json({ message: 'Skema approval tidak dikenal' }); return }
    const before = await Campaign.findOne({ _id: req.params.id, tenantId: req.auth!.tenantId })
    if (!before) { res.status(404).json({ message: 'Not found' }); return }
    const campaign = await Campaign.findOneAndUpdate(
      { _id: req.params.id, tenantId: req.auth!.tenantId },
      updates,
      { new: true }
    )
    if (!campaign) { res.status(404).json({ message: 'Not found' }); return }
    // Ganti ke "langsung ke client": pendaftar yang masih menunggu kurasi admin diteruskan ke Listing client.
    // Balik ke 2 tahap: yang sudah diteruskan tetap di Listing, pendaftar baru menunggu kurasi admin lagi.
    if (campaign.approvalFlow === 'client_only' && before.approvalFlow !== 'client_only') {
      const pending = await Application.find({ tenantId: req.auth!.tenantId, campaignId: campaign._id, status: 'pending' }).select('_id')
      for (const a of pending) await decideApplication(req.auth!.tenantId!, String(a._id), 'accepted')
    }
    // Ganti ke "All approval by AZERA": keputusan client disamakan dengan keputusan admin yang sudah ada
    if (campaign.approvalFlow === 'azera_only' && before.approvalFlow !== 'azera_only') {
      await Application.updateMany({ tenantId: req.auth!.tenantId, campaignId: campaign._id }, [{ $set: { clientApprovalStatus: '$status' } }])
    }
    // Nama diganti: folder & spreadsheet di Drive ikut (judul dipakai saat dibuat, lihat campaignWorkbook.service.ts).
    // Sinkron sheet pakai ID, jadi aman; link apply (applySlug) sengaja tidak berubah supaya link yang sudah disebar tetap jalan.
    if (campaign.name !== before.name) {
      const renames: [string | undefined, string][] = [
        [campaign.driveFolderId, campaign.name], [campaign.spreadsheetId, `${campaign.name} | AZERA`], [campaign.clientSpreadsheetId, `${campaign.name} | Client`],
      ]
      for (const [id, title] of renames) if (id) renameDriveFile(id, title).catch((err) => console.error('Drive rename error:', err))
    }
    scheduleWorkbookSync(req.auth!.tenantId, campaign._id) // form kustom / kolom progress mengubah kolom spreadsheet
    if (['completed', 'cancelled'].includes(String(updates.status))) {
      releaseSheetHooks(campaign).catch((err) => console.error('Sheet hook release error:', err))
    }

    // AD-31: campaign_started / campaign_completed, kirim ke client saat status berubah
    if (updates.status && updates.status !== before.status && ['active', 'completed'].includes(updates.status as string)) {
      const trigger = updates.status === 'active' ? 'campaign_started' : 'campaign_completed'
      const brand = await Brand.findById(campaign.brandId)
      if (brand?.whatsapp) {
        const template = await getTemplate(req.auth!.tenantId, trigger)
        const payload = renderTemplate(template, { bill_to: brand.namaBrand, campaign: campaign.name })
        await enqueueWaMessage({ tenantId: req.auth!.tenantId, trigger, to: brand.whatsapp, payload, campaignId: String(campaign._id) })
      }
    }


    res.json(hideBudgetIfAdmin(req, campaign.toJSON()))
  } catch {
    res.status(500).json({ message: 'Server error' })
  }
})

// AD-adjustment-5: "Brief Campaign" (admin), beda dari briefContent/"Broadcast Campaign" di atas.
// Satu dokumen ala Notion (lihat briefBlocks.ts): editor autosave seluruh isi, upload cuma balikin URL.
router.put('/:id/brief', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const blocks = parseBriefBlocks(req.body?.blocks)
    if (!blocks) { res.status(400).json({ message: 'Isi brief tidak valid' }); return }
    const campaign = await Campaign.findOne({ _id: req.params.id, tenantId: req.auth!.tenantId })
    if (!campaign) { res.status(404).json({ message: 'Not found' }); return }
    setBrief(campaign, blocks, 'admin')
    await campaign.save()
    res.json({ briefCampaign: campaign.briefCampaign })
  } catch {
    res.status(500).json({ message: 'Server error' })
  }
})

router.post('/:id/brief/upload', uploadAsset.single('file'), async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const file = (req as AuthRequest & { file?: { buffer: Buffer; mimetype: string } }).file
    if (!file) { res.status(400).json({ message: 'File tidak ditemukan' }); return }
    if (!(await Campaign.exists({ _id: req.params.id, tenantId: req.auth!.tenantId }))) { res.status(404).json({ message: 'Not found' }); return }
    const url = await uploadToCloudinary(file.buffer, 'brief-campaign')
    res.json({ url, kind: uploadKind(file.mimetype) })
  } catch {
    res.status(500).json({ message: 'Gagal upload' })
  }
})

// AD-30: kirim brief campaign ke semua creator yang sudah diterima lewat email (+ CC PIC & Handle by)
router.post('/:id/send-brief', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const campaign = await Campaign.findOne({ _id: req.params.id, tenantId: req.auth!.tenantId })
    if (!campaign) { res.status(404).json({ message: 'Not found' }); return }
    if (!campaign.briefContent) { res.status(400).json({ message: 'Brief belum dibuat' }); return }

    const applications = await Application.find({ tenantId: req.auth!.tenantId, campaignId: campaign._id, status: 'accepted' }).populate('creatorId')
    const template = await getTemplate(req.auth!.tenantId, 'brief_campaign')
    let sent = 0
    const briefed = new Set<string>() // campaign buzzer: beberapa baris per creator, brief cukup sekali per orang
    for (const app of applications) {
      const creator = app.creatorId as unknown as { _id: unknown; name: string; email?: string } | null
      if (!creator || briefed.has(String(creator._id))) continue
      briefed.add(String(creator._id))
      const payload = renderTemplate(template, {
        nama: creator.name, campaign: campaign.name, brief: campaign.briefContent, portal_link: portalUrl(await ensurePortalToken(app)),
      })
      // WA ke creator dimatikan (pembatasan WhatsApp): email ke creator, CC PIC & Handle by
      if (await emailCreatorAndTeam(creator.email, [app], textEmail(`Brief campaign ${campaign.name} | AzeraKOL`, payload))) sent++
    }

    res.json({ sent })
  } catch (err) {
    res.status(500).json({ message: 'Gagal mengirim brief', error: (err as Error).message })
  }
})

/**
 * AD-18: AI susun Broadcast Campaign (pesan WA format Azera) dari data campaign.
 * Disimpan di briefContent; admin tetap bisa edit lewat PATCH /:id sebelum kirim.
 */
const BROADCAST_EXAMPLE = `*SMARTFREN RUN BANDUNG | AZERA* 🏃🏻‍♂️

*Info event:*
https://www.instagram.com/p/xxxx/

*Fee talent:*
* Option 1 (9 Oktober): Rp140.000
* Option 2 (11 Oktober): Rp100.000 + 🎫 FREE Ticket Smartfren Run senilai Rp150.000
_fee pic 10k, mg 10k_

*Kriteria*
- Usia 18-30 tahun
- All gender
- Tiktok & Instagram minimal followers 100 (wajib akun aktif)

*OPSI Lokasi & Tanggal*
> bisa pilih di form
1️⃣ *Option 1*
📣 9 Oktober 2026: Woro-woro
📍 Braga, Bandung
⏰ Standby pukul 15.00 WIB (stay 2-3 jam)

*SOW:*
- 1x Visit sesuai opsi yang dipilih
- 1x Instagram Reels Mirroring Tiktok Video

*Daftar:*
https://link-daftar

PIC: AZERA
Handle by + WA:`

router.post('/:id/generate-brief', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const campaign = await Campaign.findOne({ _id: req.params.id, tenantId: req.auth!.tenantId })
    if (!campaign) { res.status(404).json({ message: 'Not found' }); return }
    const brandName = (await Brand.findById(campaign.brandId).select('namaBrand'))?.namaBrand ?? '-'
    const applyUrl = typeof req.body?.applyUrl === 'string' ? req.body.applyUrl : '-'

    const prompt = `Buat pesan WhatsApp "Broadcast Campaign" untuk merekrut creator/talent, PERSIS mengikuti gaya & struktur contoh di bawah (format WA: *bold*, _italic_, > quote, emoji secukupnya).

CONTOH FORMAT:
${BROADCAST_EXAMPLE}

DATA CAMPAIGN:
Nama Campaign: ${campaign.name}
Brand: ${brandName}
Tujuan / detail dari admin: ${campaign.objective}
Deliverables/SOW: ${campaign.deliverables.join(', ') || '(belum ditentukan)'}
Kriteria Creator: niche ${campaign.criteria.niches.join('/') || '-'}, min followers ${Object.entries(campaign.criteria.minFollowersByPlatform || {}).filter(([, n]) => n).map(([p, n]) => `${p} ${n}`).join(', ') || campaign.criteria.minFollowers || '-'}, domisili ${campaign.criteria.provinces.join('/') || '-'}, platform ${campaign.criteria.platforms.join('/') || '-'}
Timeline: ${campaign.timeline.startDate ?? '-'} s/d ${campaign.timeline.endDate ?? '-'}
Link daftar: ${applyUrl}

Aturan:
- Judul: *NAMA CAMPAIGN | AZERA* + emoji yang relevan.
- Bagian yang datanya tidak ada (mis. fee, lokasi, info event) tetap tulis judulnya dengan isian "..." supaya admin lengkapi, JANGAN mengarang angka fee/tanggal/lokasi.
- Akhiri dengan "PIC:" dan "Handle by + WA:" dibiarkan kosong.
- Kembalikan HANYA teks pesannya, tanpa code block atau penjelasan.`

    const raw = await generateText(prompt, 'Kamu adalah admin agency KOL Indonesia (Azera) yang menulis broadcast lowongan campaign untuk grup WhatsApp talent.')
    campaign.briefContent = raw.replace(/^```\w*\s*/, '').replace(/```\s*$/, '').trim()
    await campaign.save()

    res.json(campaign)
  } catch (err) {
    res.status(500).json({ message: 'Gagal generate broadcast', error: (err as Error).message })
  }
})

// AD-23: agregasi insight per campaign (views/reach/ER/CPM, pencapaian target KPI)
router.get('/:id/analytics', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const campaign = await Campaign.findOne({ _id: req.params.id, tenantId: req.auth!.tenantId })
    if (!campaign) { res.status(404).json({ message: 'Not found' }); return }
    const analytics = await computeCampaignAnalytics(campaign._id, req.auth!.tenantId)
    res.json(analytics)
  } catch {
    res.status(500).json({ message: 'Server error' })
  }
})

// AD-24: AI Campaign Insight, analisis pencapaian target, platform terbaik, creator paling efisien
router.post('/:id/generate-insight', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const insight = await generateCampaignInsight(req.params.id, req.auth!.tenantId)
    res.json({ aiInsight: insight })
  } catch (err) {
    res.status(500).json({ message: 'Gagal generate insight', error: (err as Error).message })
  }
})

// AD-26: Auto Report Generator, HTML->PDF via Puppeteer, ganti trigger WA "Final Report Ready" yang di-drop
router.post('/:id/generate-report', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const campaign = await Campaign.findOne({ _id: req.params.id, tenantId: req.auth!.tenantId })
    if (!campaign) { res.status(404).json({ message: 'Not found' }); return }
    const brand = await Brand.findById(campaign.brandId)
    const analytics = await computeCampaignAnalytics(campaign._id, req.auth!.tenantId)
    const creators = await getCampaignCreatorSummaries(campaign._id, req.auth!.tenantId)

    const html = buildReportHtml({ campaign, brandName: brand?.namaBrand || 'Brand', analytics, creators })
    const pdfBuffer = await renderHtmlToPdf(html)
    const pdfUrl = await uploadToCloudinary(pdfBuffer, `reports/${campaign._id}`)

    const document = await DocumentModel.create({
      tenantId: req.auth!.tenantId,
      type: 'report',
      campaignId: campaign._id,
      brandId: campaign.brandId,
      data: { analytics, creators, aiInsight: campaign.aiInsight },
      pdfUrl,
    })

    res.status(201).json(document)
  } catch (err) {
    res.status(500).json({ message: 'Gagal generate report', error: (err as Error).message })
  }
})

// AD-27: Auto Case Study Generator (model content website, model IG di-drop)
router.post('/:id/generate-case-study', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const document = await generateCaseStudy(req.params.id, req.auth!.tenantId)
    res.status(201).json(document)
  } catch (err) {
    res.status(500).json({ message: 'Gagal generate case study', error: (err as Error).message })
  }
})

interface BroadcastBody {
  title: string
  urgent?: boolean
  location?: string
  schedule?: string
  fee: string
  topPayment: string
  syarat: string
  sow: string
  note?: string
  pic: string
  recipients: string[] | 'all_creators'
}

// AD-31: Broadcast Campaign, kirim ke daftar nomor manual atau semua creator approved
router.post('/:id/broadcast', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const campaign = await Campaign.findOne({ _id: req.params.id, tenantId: req.auth!.tenantId })
    if (!campaign) { res.status(404).json({ message: 'Not found' }); return }

    const body = req.body as BroadcastBody
    if (!body.title || !body.fee || !body.syarat) {
      res.status(400).json({ message: 'title, fee, dan syarat wajib diisi' })
      return
    }

    let numbers: string[]
    if (body.recipients === 'all_creators') {
      const creators = await Creator.find({ tenantId: req.auth!.tenantId, status: 'approved' }, 'phone')
      numbers = creators.map((c) => c.phone).filter(Boolean)
    } else {
      numbers = (body.recipients || []).filter(Boolean)
    }
    if (!numbers.length) { res.status(400).json({ message: 'Tidak ada penerima' }); return }

    const template = await getTemplate(req.auth!.tenantId, 'broadcast_campaign')
    const payload = renderTemplate(template, {
      urgent_label: body.urgent ? '🚨 URGENT: ' : '',
      title: body.title,
      location_schedule: body.location || body.schedule ? `📍 ${body.location || '-'}\n🗓️ ${body.schedule || '-'}\n\n` : '',
      fee: body.fee,
      top_payment: body.topPayment,
      syarat: body.syarat,
      sow: body.sow,
      note: body.note ? `📝 Catatan: ${body.note}\n` : '',
      apply_link: `${env.clientOrigin}/apply/${shortApplyCode(campaign.applySlug)}`,
      pic: body.pic,
    })

    let sent = 0
    for (const to of numbers) {
      await enqueueWaMessage({ tenantId: req.auth!.tenantId, trigger: 'broadcast_campaign', to, payload, campaignId: String(campaign._id) })
      sent++
    }
    res.status(201).json({ sent })
  } catch (err) {
    res.status(500).json({ message: 'Gagal mengirim broadcast', error: (err as Error).message })
  }
})

// Share teks broadcast apa adanya (sudah diedit admin) ke grup WA & creator terpilih.
// Lewat WA yang dipilih admin (default partnership); `bot` eksplisit = kiriman manual, tidak ikut toggle
// automation broadcast_campaign. Di backend lokal enqueueWaMessage tetap mengalihkan ke bot developer.
// `scheduleAt` (ISO) = dijadwalkan, dikirim otomatis saat waktunya (broadcastShare.service).
router.post('/:id/share', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const tenantId = req.auth!.tenantId
    const b = req.body as Partial<ShareRequest> & { scheduleAt?: string }
    const request: ShareRequest = {
      message: b.message || '', groupJids: b.groupJids ?? [], creatorIds: b.creatorIds ?? [], picIds: b.picIds ?? [],
      bot: b.bot ?? 'partnership', tagAllJids: b.tagAllJids ?? [],
    }
    if (!b.scheduleAt) { res.status(201).json(await runShare(tenantId, req.params.id, request)); return }

    const sendAt = new Date(b.scheduleAt)
    if (Number.isNaN(sendAt.getTime()) || sendAt.getTime() < Date.now() + 60_000) { res.status(400).json({ message: 'Waktu jadwal harus minimal 1 menit dari sekarang' }); return }
    if (sendAt.getTime() > Date.now() + 30 * 86_400_000) { res.status(400).json({ message: 'Jadwal maksimal 30 hari ke depan' }); return }
    if (!visibleBots().includes(request.bot)) { res.status(400).json({ message: 'Bot tidak dikenal' }); return }
    if (!request.message.trim()) { res.status(400).json({ message: 'Teks broadcast kosong' }); return }
    if (!(await Campaign.exists({ _id: req.params.id, tenantId }))) { res.status(404).json({ message: 'Not found' }); return }
    const kind = request.groupJids.length ? 'group' : request.creatorIds.length ? 'creator' : 'pic'
    const doc = await ScheduledShare.create({ tenantId, campaignId: req.params.id, sendAt, request, kind, createdBy: req.auth!.userId })
    res.status(201).json({ scheduled: doc })
  } catch (err) {
    if (err instanceof ShareError) { res.status(err.status).json({ message: err.message }); return }
    res.status(500).json({ message: 'Gagal share broadcast', error: (err as Error).message })
  }
})

/** Jadwal share campaign ini: yang belum terkirim + riwayat 7 hari terakhir */
router.get('/:id/share/scheduled', async (req: AuthRequest, res: Response) => {
  await connectDB()
  const list = await ScheduledShare.find({
    tenantId: req.auth!.tenantId, campaignId: req.params.id,
    $or: [{ status: { $in: ['pending', 'sending'] } }, { sendAt: { $gte: new Date(Date.now() - 7 * 86_400_000) } }],
  }).select('sendAt status kind sent error request.bot request.groupJids request.creatorIds request.picIds').sort({ sendAt: 1 }).lean()
  res.json(list)
})

router.delete('/:id/share/scheduled/:sid', async (req: AuthRequest, res: Response) => {
  await connectDB()
  const r = await ScheduledShare.updateOne({ _id: req.params.sid, tenantId: req.auth!.tenantId, campaignId: req.params.id, status: 'pending' }, { status: 'cancelled' })
  if (!r.modifiedCount) { res.status(400).json({ message: 'Jadwal sudah terkirim atau tidak ditemukan' }); return }
  res.json({ ok: true })
})

// Approve client dari tab manual di spreadsheet Listing (client bikin tab sendiri, mis. "List ok"):
// tab bawaan platform tidak ditawarkan supaya tidak salah pilih.
router.get('/:id/client-sheet/tabs', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const campaign = await Campaign.findOne({ _id: req.params.id, tenantId: req.auth!.tenantId }).select('clientSpreadsheetId')
    if (!campaign) { res.status(404).json({ message: 'Not found' }); return }
    if (!campaign.clientSpreadsheetId) { res.json({ tabs: [] }); return }
    const builtIn: string[] = Object.values(CLIENT_TABS)
    res.json({ tabs: (await listWorkbookTabs(campaign.clientSpreadsheetId)).filter((t) => !builtIn.includes(t)) })
  } catch (err) {
    res.status(500).json({ message: 'Gagal membaca spreadsheet client', error: (err as Error).message })
  }
})

// Kirim kabar lolos (WA + email) ke creator yang sudah di-approve client. `applicationIds` kosong = semua yang
// belum dikirimi. Wajib ada link grup WA campaign (isi pesan), kalau belum ada ditolak.
router.post('/:id/applications/send-accepted', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const campaign = await Campaign.findOne({ _id: req.params.id, tenantId: req.auth!.tenantId }).select('waGroupLink')
    if (!campaign) { res.status(404).json({ message: 'Not found' }); return }
    if (!campaign.waGroupLink?.trim()) { res.status(400).json({ message: 'Isi link grup WA campaign dulu sebelum mengirim' }); return }
    const ids = Array.isArray(req.body.applicationIds) ? (req.body.applicationIds as unknown[]).map(String).filter((x) => Types.ObjectId.isValid(x)) : undefined
    const sent = await sendAcceptedNotifications(String(req.auth!.tenantId), String(campaign._id), ids, parseSender(req.body.waSender))
    emitCampaignChange(campaign._id)
    res.json({ sent })
  } catch (err) {
    res.status(500).json({ message: 'Gagal mengirim', error: (err as Error).message })
  }
})

// `apply: false` = preview hasil cocok; `apply: true` = approve (tahap client) semua yang cocok & lolos tahap 1
router.post('/:id/client-sheet/approve', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const tenantId = req.auth!.tenantId
    const { tab, apply = false } = req.body as { tab?: string; apply?: boolean }
    const campaign = await Campaign.findOne({ _id: req.params.id, tenantId }).select('clientSpreadsheetId')
    if (!campaign) { res.status(404).json({ message: 'Not found' }); return }
    if (!campaign.clientSpreadsheetId || !tab) { res.status(400).json({ message: 'Pilih tab spreadsheet client dulu' }); return }
    const rows = (await readWorkbookTabs(campaign.clientSpreadsheetId, [tab]))[tab] || []
    const apps = await Application.find({ tenantId, campaignId: campaign._id }).populate('creatorId', 'name phone socials')
    const byId = new Map(apps.map((a) => [String(a._id), a]))
    const candidates = apps.flatMap((a) => {
      const c = a.creatorId as unknown as { name?: string; phone?: string; socials?: { username?: string }[] } | null
      // Baris buzzer = satu akun: dicocokkan lewat username akun itu saja (nama/WA sama untuk semua akunnya → ambigu, tidak ditebak)
      const usernames = a.account?.username ? [a.account.username] : (c?.socials || []).map((s) => s.username || '').filter(Boolean)
      return c ? [{ id: String(a._id), name: c.name || '', phone: c.phone || '', usernames }] : []
    })
    const results = matchClientRows(rows, candidates)
    const seen = new Set<string>()
    const out = results.map((r) => {
      const a = r.id ? byId.get(r.id) : undefined
      if (!a) return { row: r.row, label: r.label, status: r.ambiguous ? 'ambiguous' : 'unmatched' }
      const creator = a.creatorId as unknown as { name?: string } | null
      const status = seen.has(r.id!) ? 'duplicate' : a.status !== 'accepted' ? 'not_stage1' : a.clientApprovalStatus === 'accepted' ? 'already' : 'match'
      seen.add(r.id!)
      return { row: r.row, label: r.label, status, by: r.by, applicationId: r.id, creatorName: creator?.name || '' }
    })
    let approved = 0
    if (apply) {
      // ponytail: tiap approve memicu sync baris master sheet sendiri (fire-and-forget); ribuan sekaligus bisa kena
      // rate limit Google Sheets (baris master yang gagal tercatat di log). Batch upsert kalau itu mulai terjadi.
      for (const r of out) {
        if (r.status !== 'match') continue
        if (await clientDecideApplication(tenantId, campaign._id, r.applicationId!, 'accepted')) approved++
      }
    }
    res.json({ rows: out, approved })
  } catch (err) {
    res.status(500).json({ message: 'Gagal mencocokkan tab client', error: (err as Error).message })
  }
})

const PAYMENT_DUE_DAYS = 14
const fmtTanggal = (d: Date) => d.toLocaleDateString('id-ID', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Jakarta' })

// Done insight: tandai (sekali, set batas payment H+14 hari kalender) lalu kirim info ke grup WA campaign.
// `resend: true` = tombol "Kirim Info Payment" (tanggal tidak berubah). groupJid kosong = cuma ditandai.
router.post('/:id/done-insight', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const tenantId = req.auth!.tenantId
    const { groupJid = '', resend = false } = req.body as { groupJid?: string; resend?: boolean }
    const sender = parseSender(req.body.waSender)
    const campaign = await Campaign.findOne({ _id: req.params.id, tenantId })
    if (!campaign) { res.status(404).json({ message: 'Not found' }); return }
    if (resend && !campaign.doneInsightAt) { res.status(400).json({ message: 'Campaign belum ditandai done insight' }); return }
    if (groupJid) {
      if (!sender) { res.status(400).json({ message: 'Pilih WA pengirim' }); return }
      if (!(await listGroups(sender)).some((g) => g.jid === groupJid)) { res.status(400).json({ message: 'WA pengirim tidak ada di grup itu' }); return }
    }
    if (!resend) {
      campaign.doneInsightAt = new Date()
      campaign.paymentDueAt = new Date(campaign.doneInsightAt.getTime() + PAYMENT_DUE_DAYS * 86_400_000)
    }
    if (groupJid) campaign.waGroupJid = groupJid
    await campaign.save()
    if (groupJid) {
      const payload = renderTemplate(await getTemplate(tenantId, 'payment_due_info'), {
        campaign: campaign.name, tanggal_insight: fmtTanggal(campaign.doneInsightAt!), batas_payment: fmtTanggal(campaign.paymentDueAt!),
      })
      await enqueueWaMessage({ tenantId, trigger: 'payment_due_info', to: groupJid, payload, campaignId: String(campaign._id), sender })
    }
    res.json({ doneInsightAt: campaign.doneInsightAt, paymentDueAt: campaign.paymentDueAt, waGroupJid: campaign.waGroupJid, sent: Boolean(groupJid) })
  } catch (err) {
    res.status(500).json({ message: 'Gagal memproses done insight', error: (err as Error).message })
  }
})

// Dokumen (report/case study/invoice) yang sudah dibuat untuk campaign ini
router.get('/:id/documents', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const documents = await DocumentModel.find({ tenantId: req.auth!.tenantId, campaignId: req.params.id }).sort({ createdAt: -1 })
    res.json(documents)
  } catch {
    res.status(500).json({ message: 'Server error' })
  }
})

// Tahap campaign saat ini + histori perpindahan
router.get('/:id/workflow', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const campaign = await Campaign.findOne({ _id: req.params.id, tenantId: req.auth!.tenantId })
    if (!campaign) { res.status(404).json({ message: 'Not found' }); return }
    const history = await WorkflowAudit.find({ tenantId: req.auth!.tenantId, campaignId: req.params.id }).sort({ createdAt: -1 }).populate('byUserId', 'name')
    res.json({
      workflowStage: campaign.workflowStage,
      history,
    })
  } catch {
    res.status(500).json({ message: 'Server error' })
  }
})

// Pindah tahap campaign (owner/admin), tahap mana pun
router.post('/:id/workflow/transition', async (req: AuthRequest, res: Response) => {
  try {
    const { toStage, reason } = req.body as { toStage?: WorkflowStage; reason?: string }
    if (!toStage || !WORKFLOW_STAGES.includes(toStage)) {
      res.status(400).json({ message: 'toStage wajib diisi dan valid' })
      return
    }
    await connectDB()
    const campaign = await transitionWorkflow({
      campaignId: req.params.id,
      tenantId: req.auth!.tenantId,
      toStage,
      userId: req.auth!.userId,
      role: req.auth!.role as 'owner' | 'admin' | 'ce' | 'finance',
      reason,
    })
    res.json(campaign)
  } catch (err) {
    if (err instanceof WorkflowTransitionError) {
      res.status(400).json({ message: err.message })
      return
    }
    res.status(500).json({ message: 'Server error' })
  }
})

// PIC/Handle-by akun (PicUser) yang di-assign admin ke campaign ini, muncul di
// dashboard PIC begitu ditambahkan. Akun PIC sign up sendiri tanpa accessCode,
// jadi satu-satunya cara campaign muncul di dashboard mereka adalah lewat sini.
router.get('/:id/pic', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const picUsers = await PicUser.find({ tenantId: req.auth!.tenantId, campaignIds: req.params.id })
      .select('name email phone')
    res.json(picUsers)
  } catch {
    res.status(500).json({ message: 'Server error' })
  }
})

router.post('/:id/pic', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const { email } = req.body
    if (!email) {
      res.status(400).json({ message: 'Email wajib diisi' })
      return
    }
    const campaign = await Campaign.findOne({ tenantId: req.auth!.tenantId, _id: req.params.id })
    if (!campaign) {
      res.status(404).json({ message: 'Campaign tidak ditemukan' })
      return
    }
    const picUser = await PicUser.findOne({ tenantId: req.auth!.tenantId, email })
    if (!picUser) {
      res.status(404).json({ message: 'PIC dengan email ini belum sign up di /login' })
      return
    }
    const alreadyLinked = picUser.campaignIds.some((cid) => String(cid) === String(campaign._id))
    if (!alreadyLinked) {
      picUser.campaignIds.push(campaign._id)
      await picUser.save()
    }
    res.status(201).json({ _id: picUser._id, name: picUser.name, email: picUser.email, phone: picUser.phone })
  } catch {
    res.status(500).json({ message: 'Server error' })
  }
})

router.delete('/:id/pic/:picUserId', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const picUser = await PicUser.findOne({ tenantId: req.auth!.tenantId, _id: req.params.picUserId })
    if (!picUser) {
      res.status(404).json({ message: 'PIC tidak ditemukan' })
      return
    }
    picUser.campaignIds = picUser.campaignIds.filter((cid) => String(cid) !== req.params.id)
    await picUser.save()
    res.json({ message: 'PIC dilepas dari campaign ini' })
  } catch {
    res.status(500).json({ message: 'Server error' })
  }
})

export default router
