import { Types } from 'mongoose'
import { Router, Response } from 'express'
import { submissionFilterFor, submissionBelongsTo } from './applicationScope'
import { connectDB } from '../../db/connect'
import { requireAuth, requireRole, AuthRequest } from '../../middleware/auth'
import { setCreatorPaymentStatus } from './creatorPayment.service'
import { decideApplication } from './decision.service'
import Application from './application.model'
import Creator from '../creators/creator.model'
import Campaign from '../campaigns/campaign.model'
import PicUser from '../pic/pic.model'
import Submission from '../submissions/submission.model'
import { parseSender } from '../../lib/baileys'
import { emailCreatorAndTeam } from './creatorNotify.service'
import { textEmail } from '../../lib/emailTemplates'
import { getTemplate, renderTemplate } from '../whatsapp/template.service'
import { WaTrigger } from '../whatsapp/waTemplate.model'
import { ensurePortalToken, portalUrl } from '../campaigns/progress.service'

const router = Router()
router.use(requireAuth, requireRole('owner', 'admin', 'ce'))

// Dipakai di tiap endpoint yang me-return satu application buat REPLACE baris di tabel Pendaftar
// (CampaignDetail.tsx), kalau latestSubmission gak ikut, kolom submission di baris itu kosong
// sesaat sampai reload (sama kelasnya dengan bug creatorId/picUserId yang kemarin ketemu pas testing).
// creatorId sering sudah di-populate di endpoint ini, jadi id creator dioper terpisah
const appRef = (a: { _id: unknown; tenantId: Types.ObjectId; campaignId: Types.ObjectId }, creatorId: unknown) =>
  ({ _id: a._id, tenantId: a.tenantId, campaignId: a.campaignId, creatorId })

async function findLatestSubmission(application: Parameters<typeof submissionFilterFor>[0]) {
  return Submission.findOne(submissionFilterFor(application)).sort({ createdAt: -1 })
}

// AD-19/20: daftar pendaftar per campaign, buat keputusan akhir admin
// Mounted di /api/admin/applications -> path lengkap /api/admin/applications/campaign/:campaignId
router.get('/campaign/:campaignId', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const campaign = await Campaign.findOne({ _id: req.params.campaignId, tenantId: req.auth!.tenantId })
    if (!campaign) { res.status(404).json({ message: 'Campaign not found' }); return }
    const applications = await Application.find({ tenantId: req.auth!.tenantId, campaignId: campaign._id })
      .populate('creatorId')
      .populate('picUserId', 'name email')
      .sort({ createdAt: -1 })

    // Submission terbaru per creator, sama seperti logika syncCampaignRow (sheetSync.service.ts),
    // supaya tabel Pendaftar di website nunjukin data yang SAMA PERSIS dengan mastersheet campaign
    // (bukan cuma tombol redirect ke Sheet, website tetap jadi display utama, Sheet cuma penunjang).
    const submissions = await Submission.find({ tenantId: req.auth!.tenantId, campaignId: campaign._id }).sort({ createdAt: -1 })
    const withSubmissions = applications.map((a) => {
      // creatorId sudah di-populate jadi dokumen Creator penuh di atas, _id-nya yang dipakai buat
      // cocokin ke submission map, bukan `a.creatorId` mentah (itu sekarang objek, bukan ObjectId).
      // Optional chaining: creator bisa saja sudah dihapus (referensi yatim), populate() jadi null,
      // bukan objek, dan akses `._id` langsung bikin 500 di seluruh endpoint (bukan cuma baris ini).
      const creatorId = (a.creatorId as unknown as { _id: unknown } | null)?._id
      return { ...a.toJSON(), latestSubmission: submissions.find((s) => submissionBelongsTo(s, appRef(a, creatorId))) || null }
    })

    res.json(withSubmissions)
  } catch {
    res.status(500).json({ message: 'Server error' })
  }
})

/**
 * AD-20: keputusan akhir admin (rekomendasi sistem cuma advisory). Saat status
 * jadi 'accepted', kalau creator belum punya password Talent Portal, generate
 * sekarang, ini momen "creator diterima" yang nanti jadi trigger WA (modul 4)
 * berisi kredensial login. Password plaintext dikembalikan SEKALI di response.
 */
router.patch('/:id', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const { status } = req.body as { status: 'accepted' | 'rejected' }
    if (!['accepted', 'rejected'].includes(status)) {
      res.status(400).json({ message: 'status harus accepted atau rejected' })
      return
    }
    // Skema "langsung ke client": tahap 1 otomatis, keputusan cuma dari client
    const target = await Application.findOne({ _id: req.params.id, tenantId: req.auth!.tenantId }).select('campaignId')
    const flow = target && await Campaign.findOne({ _id: target.campaignId, tenantId: req.auth!.tenantId }).select('approvalFlow')
    if (flow?.approvalFlow === 'client_only') {
      res.status(400).json({ message: 'Campaign ini memakai skema langsung ke client: lolos/tidaknya diputuskan client di Listing.' })
      return
    }
    const result = await decideApplication(req.auth!.tenantId, req.params.id, status, req.auth!.userId)
    if (!result) { res.status(404).json({ message: 'Not found' }); return }
    const { application, generatedPassword } = result
    const creator = application.creatorId as unknown as { _id: string } | null
    const latestSubmission = await findLatestSubmission(appRef(application, creator?._id))
    res.json({ application: { ...application.toJSON(), latestSubmission }, generatedPassword })
  } catch {
    res.status(500).json({ message: 'Server error' })
  }
})

// AD-25: pelacakan pembayaran ke creator, toggle manual, tanpa otomasi
router.patch('/:id/payment', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const { creatorPaymentStatus } = req.body as { creatorPaymentStatus: 'unpaid' | 'paid' }
    if (!['unpaid', 'paid'].includes(creatorPaymentStatus)) {
      res.status(400).json({ message: 'creatorPaymentStatus harus unpaid atau paid' })
      return
    }
    const existing = await Application.findOne({ _id: req.params.id, tenantId: req.auth!.tenantId })
    if (!existing) { res.status(404).json({ message: 'Not found' }); return }
    // AD-30: payment_completed (ke creator) saat ditandai paid + sync sheet, lihat creatorPayment.service.ts
    await setCreatorPaymentStatus(req.auth!.tenantId!, [existing], creatorPaymentStatus, parseSender(req.body.waSender))
    const application = await Application.findById(existing._id).populate('creatorId', 'name phone')
    res.json(application)
  } catch {
    res.status(500).json({ message: 'Server error' })
  }
})

// Assign/lepas PIC yang "pegang" creator ini di campaign, picUserId harus salah satu PIC yang
// sudah di-assign ke campaign (PicUser.campaignIds), supaya tidak bisa nunjuk PIC dari campaign lain.
// Kirim picUserId: null buat lepas assignment.
router.patch('/:id/pic', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const { picUserId } = req.body as { picUserId: string | null }
    const application = await Application.findOne({ _id: req.params.id, tenantId: req.auth!.tenantId })
    if (!application) { res.status(404).json({ message: 'Not found' }); return }

    if (picUserId) {
      const picUser = await PicUser.findOne({ _id: picUserId, tenantId: req.auth!.tenantId, campaignIds: application.campaignId })
      if (!picUser) {
        res.status(400).json({ message: 'PIC ini belum di-assign ke campaign ini' })
        return
      }
    }

    application.picUserId = picUserId ? (picUserId as unknown as typeof application.picUserId) : undefined
    await application.save()
    // Populate creatorId juga (bukan cuma picUserId), respons ini dipakai frontend buat REPLACE
    // baris application di state, kalau creatorId gak ikut di-populate baris itu kehilangan
    // nama/WA/domisili/skor creator-nya (jadi "Creator dihapus" walau creator-nya masih ada).
    await application.populate('creatorId')
    await application.populate('picUserId', 'name email')
    const latestSubmission = await findLatestSubmission(appRef(application, (application.creatorId as unknown as { _id: unknown })?._id ?? application.creatorId))
    res.json({ ...application.toJSON(), latestSubmission })
  } catch {
    res.status(500).json({ message: 'Server error' })
  }
})

const REMINDER_TRIGGERS: WaTrigger[] = ['reminder_draft', 'reminder_upload', 'reminder_revision', 'reminder_insight', 'reminder_payment_creator']

// AD-30: kirim reminder manual ke creator lewat email (+ CC PIC & Handle by), wording dari Template Pesan
router.post('/:id/remind', async (req: AuthRequest, res: Response) => {
  try {
    const { trigger } = req.body as { trigger?: WaTrigger }
    if (!trigger || !REMINDER_TRIGGERS.includes(trigger)) {
      res.status(400).json({ message: `trigger harus salah satu dari: ${REMINDER_TRIGGERS.join(', ')}` })
      return
    }
    await connectDB()
    const application = await Application.findOne({ _id: req.params.id, tenantId: req.auth!.tenantId }).populate('creatorId', 'name email')
    if (!application) { res.status(404).json({ message: 'Not found' }); return }
    const creator = application.creatorId as unknown as { name: string; email?: string } | null
    const campaign = await Campaign.findOne({ _id: application.campaignId, tenantId: req.auth!.tenantId })
    if (!creator || !campaign) { res.status(400).json({ message: 'Creator atau campaign tidak lengkap' }); return }

    const template = await getTemplate(req.auth!.tenantId, trigger)
    const portalLink = application.status === 'accepted' ? portalUrl(await ensurePortalToken(application)) : undefined
    const payload = renderTemplate(template, { nama: creator.name, campaign: campaign.name, portal_link: portalLink })
    // WA ke creator dimatikan (pembatasan WhatsApp): email ke creator, CC PIC & Handle by
    const sent = await emailCreatorAndTeam(creator.email, [application], textEmail(`Reminder campaign ${campaign.name} | AzeraKOL`, payload))
    if (!sent) { res.status(400).json({ message: 'Creator, PIC & Handle by belum punya email' }); return }
    res.status(201).json({ channel: 'email' })
  } catch (err) {
    res.status(500).json({ message: 'Gagal mengirim reminder', error: (err as Error).message })
  }
})

export default router
