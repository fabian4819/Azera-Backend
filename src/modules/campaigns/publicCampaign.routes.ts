import { Router, Request, Response } from 'express'
import { connectDB } from '../../db/connect'
import { getDefaultTenant } from '../tenants/defaultTenant'
import crypto from 'crypto'
import { Types } from 'mongoose'
import Campaign, { ICampaign, findCampaignBySlug, buzzerLimits } from './campaign.model'
import { creatorViewFor } from '../applications/applicationScope'
import Creator, { phoneVariants, type SocialPlatform } from '../creators/creator.model'
import Application from '../applications/application.model'
import PicUser from '../pic/pic.model'
import { runSmartCuration } from '../applications/curation.service'
import { buildPortalView, buildClientApplicantsView } from './sheetView.service'
import { reviewSubmission, CellError } from './progress.service'
import { syncApplicationToSheet, creatorAccess } from '../../lib/sheetSync.service'
import { clientDecideApplication, decideApplication, setClientNote, setClientField } from '../applications/decision.service'
import { uploadAsset } from '../../middleware/upload'
import { uploadToCloudinary } from '../../lib/cloudinary'
import { parseBriefBlocks, setBrief, uploadKind, publicBriefText } from './briefBlocks'

const router = Router()

/** Kode akses dibanding constant-time; kode kosong/tidak ada = selalu ditolak. */
function codeMatches(expected: string | undefined, given: unknown): boolean {
  if (!expected || typeof given !== 'string') return false
  const a = Buffer.from(expected)
  const b = Buffer.from(given)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

/** Campaign untuk dashboard PIC (accessCode) / client (clientAccessCode), 404 kalau kode salah. */
async function loadBoardCampaign(id: string, code: unknown, role: 'pic' | 'client') {
  const tenant = await getDefaultTenant()
  if (!Types.ObjectId.isValid(id)) return null
  const campaign = await Campaign.findOne({ tenantId: tenant._id, _id: id }).populate('brandId', 'namaBrand')
  if (!campaign || !codeMatches(role === 'pic' ? campaign.accessCode : campaign.clientAccessCode, code)) return null
  return { tenant, campaign }
}

/** Sheet EXTERNAL campaign (tanpa data internal) untuk tombol "Buka Google Sheet" di dashboard client saja */
const clientSheetUrl = (campaign: ICampaign) =>
  campaign.clientSpreadsheetId ? `https://docs.google.com/spreadsheets/d/${campaign.clientSpreadsheetId}/edit` : ''

function boardCampaignInfo(campaign: ICampaign, withGroup: boolean) {
  const brand = campaign.brandId as unknown as { namaBrand?: string } | null
  return {
    name: campaign.name,
    brandName: brand?.namaBrand ?? null,
    briefContent: campaign.briefContent || '',
    briefCampaign: campaign.briefCampaign || null,
    deliverables: campaign.deliverables,
    timeline: campaign.timeline,
    waGroupLink: withGroup ? campaign.waGroupLink || '' : '',
  }
}

/**
 * AD-48: dashboard PIC/Handle-by via accessCode (tanpa login). Isinya tabel yang sama dengan
 * dashboard creator (kolom sesuai aturan akses admin), read-only.
 */
router.get('/:id/dashboard', async (req: Request, res: Response) => {
  try {
    await connectDB()
    const found = await loadBoardCampaign(req.params.id, req.query.code, 'pic')
    if (!found) { res.status(404).json({ message: 'Campaign tidak ditemukan' }); return }
    res.json({ campaign: boardCampaignInfo(found.campaign, true), ...(await buildPortalView(found.tenant._id, found.campaign, { role: 'pic' })) })
  } catch {
    res.status(500).json({ message: 'Server error' })
  }
})

/** Dashboard client: kolom sama dengan dashboard creator, yang bisa diubah cuma status draft & posting (+ catatan revisi). */
/** Preview link WA/Telegram dsb: nginx mengarahkan bot (bukan browser) dari /client-dashboard/:id &
 * /campaign-dashboard/:id ke sini, supaya judul preview = nama campaign (seperti "Nama | Client" di Google Sheets). */
router.get('/:id/og', async (req: Request, res: Response) => {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!))
  const role = req.query.role === 'campaign' ? 'pic' : 'client'
  let title = 'AzeraKOL | Jasa KOL Management & Influencer Marketing Indonesia'
  try {
    await connectDB()
    const found = await loadBoardCampaign(req.params.id, req.query.code, role)
    if (found) title = `${found.campaign.name} | ${role === 'pic' ? 'PIC' : 'Client'}`
  } catch { /* judul default */ }
  const t = esc(title)
  res.type('html').send(`<!doctype html><html lang="id"><head><meta charset="utf-8"><title>${t}</title>
<meta property="og:title" content="${t}"><meta property="og:site_name" content="AzeraKOL">
<meta property="og:description" content="Dashboard campaign AzeraKOL"><meta property="og:image" content="https://azerakol.id/logo.png">
<meta name="robots" content="noindex"></head><body></body></html>`)
})

router.get('/:id/client', async (req: Request, res: Response) => {
  try {
    await connectDB()
    const found = await loadBoardCampaign(req.params.id, req.query.code, 'client')
    if (!found) { res.status(404).json({ message: 'Campaign tidak ditemukan' }); return }
    res.json({ campaign: { ...boardCampaignInfo(found.campaign, false), clientSheetUrl: clientSheetUrl(found.campaign) }, ...(await buildPortalView(found.tenant._id, found.campaign, { role: 'client' })) })
  } catch {
    res.status(500).json({ message: 'Server error' })
  }
})

router.patch('/:id/client/review', async (req: Request, res: Response) => {
  try {
    await connectDB()
    const found = await loadBoardCampaign(req.params.id, req.body.code, 'client')
    if (!found) { res.status(404).json({ message: 'Campaign tidak ditemukan' }); return }
    const { tenant, campaign } = found
    const application = Types.ObjectId.isValid(String(req.body.applicationId))
      ? await Application.findOne({ tenantId: tenant._id, campaignId: campaign._id, _id: req.body.applicationId, status: 'accepted' })
      : null
    if (!application) { res.status(404).json({ message: 'Baris tidak ditemukan' }); return }
    // Kolom status disembunyikan admin dari dashboard = client juga tidak boleh mengubahnya
    const key = req.body.type === 'draft' ? 'Status Draft' : 'Status Posting'
    if (creatorAccess(campaign, { key, label: key }) === 'hidden') { res.status(403).json({ message: 'Kolom ini tidak bisa diubah' }); return }
    await reviewSubmission({ tenantId: tenant._id, campaign, application, actor: 'admin', userId: application.creatorId }, req.body.type, req.body.status, req.body.notes)
    res.json({ ok: true })
  } catch (err) {
    if (err instanceof CellError) { res.status(err.status).json({ message: err.message }); return }
    console.error('Client review error:', err)
    res.status(500).json({ message: 'Server error' })
  }
})

// AD-adjustment-4: tab "Pendaftar" di dashboard client, stage 2 — kolom sama dengan tab
// Pendaftar admin, tapi cuma baris yang sudah lolos stage 1 (admin).
router.get('/:id/client/applicants', async (req: Request, res: Response) => {
  try {
    await connectDB()
    const found = await loadBoardCampaign(req.params.id, req.query.code, 'client')
    if (!found) { res.status(404).json({ message: 'Campaign tidak ditemukan' }); return }
    res.json({ campaign: { ...boardCampaignInfo(found.campaign, false), clientSheetUrl: clientSheetUrl(found.campaign) }, ...(await buildClientApplicantsView(found.tenant._id, found.campaign)) })
  } catch {
    res.status(500).json({ message: 'Server error' })
  }
})

router.patch('/:id/client/applicants/:appId', async (req: Request, res: Response) => {
  try {
    await connectDB()
    const found = await loadBoardCampaign(req.params.id, req.body.code, 'client')
    if (!found) { res.status(404).json({ message: 'Campaign tidak ditemukan' }); return }
    const { status } = req.body as { status: 'accepted' | 'rejected' }
    if (!['accepted', 'rejected'].includes(status)) { res.status(400).json({ message: 'status harus accepted atau rejected' }); return }
    const { tenant, campaign } = found
    if (campaign.approvalFlow === 'azera_only') { res.status(403).json({ message: 'Approval campaign ini dipegang AZERA' }); return }
    // Cuma yang sudah lolos stage 1 (admin) yang boleh diputuskan client; kabar lolos dikirim admin manual
    const application = await clientDecideApplication(tenant._id, campaign._id, req.params.appId, status)
    if (!application) { res.status(404).json({ message: 'Baris tidak ditemukan' }); return }
    res.json({ ok: true })
  } catch {
    res.status(500).json({ message: 'Server error' })
  }
})

// Catatan bebas client per creator di tab Listing (dashboard & sheet sama-sama menulis ke sini)
router.patch('/:id/client/applicants/:appId/note', async (req: Request, res: Response) => {
  try {
    await connectDB()
    const found = await loadBoardCampaign(req.params.id, req.body.code, 'client')
    if (!found) { res.status(404).json({ message: 'Campaign tidak ditemukan' }); return }
    const note = typeof req.body.note === 'string' ? req.body.note : ''
    const application = await setClientNote(found.tenant._id, found.campaign._id, req.params.appId, note)
    if (!application) { res.status(404).json({ message: 'Baris tidak ditemukan' }); return }
    res.json({ ok: true })
  } catch {
    res.status(500).json({ message: 'Server error' })
  }
})

// Kolom bebas client buatan admin (Campaign.clientColumns), Listing maupun Campaign Tracker
router.patch('/:id/client/applicants/:appId/field', async (req: Request, res: Response) => {
  try {
    await connectDB()
    const found = await loadBoardCampaign(req.params.id, req.body.code, 'client')
    if (!found) { res.status(404).json({ message: 'Campaign tidak ditemukan' }); return }
    const value = typeof req.body.value === 'string' ? req.body.value : ''
    const application = await setClientField(found.tenant._id, found.campaign._id, req.params.appId, String(req.body.columnId ?? ''), value)
    if (!application) { res.status(404).json({ message: 'Baris atau kolom tidak ditemukan' }); return }
    res.json({ ok: true })
  } catch {
    res.status(500).json({ message: 'Server error' })
  }
})

// AD-adjustment-5: "Brief Campaign" diisi/diedit client sendiri lewat dashboard client.
// Satu dokumen ala Notion (lihat briefBlocks.ts): editor autosave seluruh isi, upload cuma balikin URL.
// ponytail: last-write-wins kalau admin & client edit bersamaan; tambah versi/lock kalau itu sering terjadi.
router.put('/:id/client/brief', async (req: Request, res: Response) => {
  try {
    await connectDB()
    const found = await loadBoardCampaign(req.params.id, req.body.code, 'client')
    if (!found) { res.status(404).json({ message: 'Campaign tidak ditemukan' }); return }
    const blocks = parseBriefBlocks(req.body.blocks)
    if (!blocks) { res.status(400).json({ message: 'Isi brief tidak valid' }); return }
    setBrief(found.campaign, blocks, 'client')
    await found.campaign.save()
    res.json({ ok: true, briefCampaign: found.campaign.briefCampaign })
  } catch {
    res.status(500).json({ message: 'Server error' })
  }
})

router.post('/:id/client/brief/upload', uploadAsset.single('file'), async (req: Request, res: Response) => {
  try {
    await connectDB()
    const found = await loadBoardCampaign(req.params.id, req.body.code, 'client')
    if (!found) { res.status(404).json({ message: 'Campaign tidak ditemukan' }); return }
    const file = (req as Request & { file?: { buffer: Buffer; mimetype: string } }).file
    if (!file) { res.status(400).json({ message: 'File tidak ditemukan' }); return }
    const url = await uploadToCloudinary(file.buffer, 'brief-campaign')
    res.json({ url, kind: uploadKind(file.mimetype) })
  } catch {
    res.status(500).json({ message: 'Gagal upload' })
  }
})

// AD-19: halaman publik /apply/:slug, info campaign untuk ditampilkan di landing page
router.get('/:slug', async (req: Request, res: Response) => {
  res.set('Cache-Control', 'no-store') // link bisa di-reset/ditutup kapan saja, jangan dipakai dari cache browser
  try {
    await connectDB()
    const tenant = await getDefaultTenant()
    const campaign = await findCampaignBySlug(tenant._id, req.params.slug)
      .populate('brandId', 'namaBrand')
    if (!campaign) {
      res.status(404).json({ message: 'Campaign tidak ditemukan' })
      return
    }
    // Ditutup admin (kebutuhan creator terpenuhi) → 410 + nama campaign, frontend tampilkan halaman "sudah ditutup"
    if (!campaign.applyOpen) {
      res.status(410).json({ closed: true, name: campaign.name, brand: campaign.brandId })
      return
    }
    // AD-50: PIC/partner dipilih CREATOR sendiri di apply form (bukan admin pasca-review),
    // pilihannya dibatasi ke PIC yang sudah di-assign admin ke campaign ini (PicUser.campaignIds).
    const applyFields = campaign.applyFields ?? { pic: true, handleBy: true, handleByRequired: false }
    const picUsers = applyFields.pic ? await PicUser.find({ tenantId: tenant._id, campaignIds: campaign._id, kind: { $ne: 'management' } }).select('name') : []
    res.json({
      name: campaign.name,
      brand: campaign.brandId,
      briefContent: publicBriefText(campaign.briefContent), // tanpa bagian fee
      deliverables: campaign.deliverables,
      criteria: campaign.criteria,
      type: campaign.type,
      eventDetails: campaign.eventDetails,
      timeline: campaign.timeline,
      customFields: campaign.customFields,
      applyFields,
      picOptions: picUsers.map((p) => ({ _id: p._id, name: p.name })),
    })
  } catch {
    res.status(500).json({ message: 'Server error' })
  }
})

// AD-19: submit pendaftaran creator ke campaign, buat/link Creator by nomor WA
// Jawaban pertanyaan tipe 'file' di form apply: file di-upload dulu ke sini, URL-nya dikirim sebagai jawaban.
// Publik, jadi cuma boleh untuk campaign yang pendaftarannya buka & memang punya pertanyaan upload.
router.post('/:slug/upload', (req: Request, res: Response, next) => {
  uploadAsset.single('file')(req, res, (err: unknown) => {
    if (err) { res.status(400).json({ message: 'File harus gambar, video, PDF, atau dokumen, maksimal 25MB' }); return }
    next()
  })
}, async (req: Request, res: Response) => {
  try {
    await connectDB()
    const tenant = await getDefaultTenant()
    const campaign = await findCampaignBySlug(tenant._id, req.params.slug)
    if (!campaign || !campaign.applyOpen || !(campaign.customFields || []).some((f) => f.type === 'file')) {
      res.status(404).json({ message: 'Campaign tidak ditemukan' })
      return
    }
    const file = (req as Request & { file?: { buffer: Buffer } }).file
    if (!file) { res.status(400).json({ message: 'File tidak ditemukan' }); return }
    res.json({ url: await uploadToCloudinary(file.buffer, 'apply-uploads') })
  } catch {
    res.status(500).json({ message: 'Gagal upload' })
  }
})

router.post('/:slug/apply', async (req: Request, res: Response) => {
  try {
    await connectDB()
    const tenant = await getDefaultTenant()
    const campaign = await findCampaignBySlug(tenant._id, req.params.slug)
    if (!campaign) {
      res.status(404).json({ message: 'Campaign tidak ditemukan' })
      return
    }
    if (!campaign.applyOpen) {
      res.status(410).json({ closed: true, message: 'Pendaftaran campaign ini sudah ditutup' })
      return
    }

    // Form Apply cukup field default (nama/WA/email + PIC/Handle by) + pertanyaan custom,
    // creator tidak wajib isi Form Creator (/kol/register) dulu.
    const { customAnswers, picUserId } = req.body
    const name = String(req.body.name ?? '').trim()
    const phone = String(req.body.phone ?? '').trim()
    const email = String(req.body.email ?? '').trim().toLowerCase()
    const handleBy = String(req.body.handleBy ?? '').trim().slice(0, 120)
    const applyFields = campaign.applyFields ?? { pic: true, handleBy: true, handleByRequired: false }

    if (!name || !phone || !email) {
      res.status(400).json({ message: 'Nama, nomor WA, dan email wajib diisi' })
      return
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ message: 'Format email tidak valid' })
      return
    }
    if (applyFields.handleBy && applyFields.handleByRequired && !handleBy) {
      res.status(400).json({ message: 'Handle by wajib diisi' })
      return
    }

    // Field default wajib untuk Smart Curation: niche, provinsi, dan akun (username + followers) untuk
    // TIAP platform yang dicentang admin di kriteria campaign. Disimpan ke profil Creator di bawah.
    const niches = Array.isArray(req.body.niches) ? req.body.niches.map((n: unknown) => String(n).trim().slice(0, 60)).filter(Boolean).slice(0, 20) : []
    const province = String(req.body.province ?? '').trim().slice(0, 80)
    const city = String(req.body.city ?? '').trim().slice(0, 80)
    const socialsIn: { platform?: string; username?: string; followers?: unknown; recentViews?: unknown }[] = Array.isArray(req.body.socials) ? req.body.socials : []
    const campaignPlatforms = (campaign.criteria?.platforms || []) as SocialPlatform[]
    const cleanSocial = (platform: SocialPlatform, s?: { username?: string; followers?: unknown }) => {
      const followers = Number(s?.followers)
      return { platform, username: String(s?.username ?? '').trim().replace(/^@+/, '').slice(0, 100), followers: Number.isFinite(followers) && followers >= 0 ? Math.floor(followers) : NaN }
    }
    // Campaign buzzer: tiap platform boleh 1..maks akun (diatur admin), tiap akun jadi satu baris pendaftaran
    const limits = buzzerLimits(campaign)
    const buzzerAccounts = limits
      ? campaignPlatforms.filter((p) => limits[p]).flatMap((p) => socialsIn.filter((x) => x.platform === p).map((x) => cleanSocial(p, x)))
      : []
    const socials = limits
      ? campaignPlatforms.filter((p) => limits[p]).map((p) => buzzerAccounts.find((a) => a.platform === p) ?? cleanSocial(p))
      : campaignPlatforms.map((platform) => cleanSocial(platform, socialsIn.find((x) => x.platform === platform)))
    // "Lainnya" wajib diganti teks isian creator (kecuali admin memang memasang "Lainnya" sebagai opsi niche campaign)
    if (niches.includes('Lainnya') && !(campaign.criteria?.niches || []).includes('Lainnya')) {
      res.status(400).json({ message: 'Tulis niche kamu di kolom Lainnya' })
      return
    }
    // Niche: default wajib; admin bisa menghapus field-nya dari form atau menjadikannya opsional
    if (applyFields.niches !== false && applyFields.nichesRequired !== false && !niches.length) {
      res.status(400).json({ message: 'Niche wajib diisi' })
      return
    }
    // Provinsi & kota cuma ditanya (dan wajib) kalau campaign punya kriteria provinsi/kota
    const askDomicile = (campaign.criteria?.provinces?.length || 0) + (campaign.criteria?.cities?.length || 0) > 0
    if (askDomicile && (!province || !city)) {
      res.status(400).json({ message: 'Provinsi dan kota wajib diisi' })
      return
    }
    // Usia (isian angka) & gender (pilihan) cuma ditanya (dan wajib) kalau diatur di kriteria campaign, atau toggle lama
    const genderOptions = campaign.criteria?.genders?.length ? campaign.criteria.genders : applyFields.gender ? ['male', 'female'] : []
    const askAge = campaign.criteria?.askAge === true || Boolean(campaign.criteria?.ages?.length) || applyFields.age === true
    const age = Number.isInteger(Number(req.body.age)) && Number(req.body.age) >= 10 && Number(req.body.age) <= 100 ? Number(req.body.age) : undefined
    const gender = genderOptions.includes(req.body.gender) ? req.body.gender as 'male' | 'female' : undefined
    if (askAge && age === undefined) {
      res.status(400).json({ message: 'Usia wajib diisi (angka 10-100)' })
      return
    }
    if (genderOptions.length && !gender) {
      res.status(400).json({ message: 'Gender wajib dipilih' })
      return
    }
    const badSocial = [...socials, ...buzzerAccounts].find((s) => !s.username || Number.isNaN(s.followers))
    if (badSocial) {
      res.status(400).json({ message: `Username & jumlah followers ${badSocial.platform} wajib diisi` })
      return
    }
    // Recent views Threads: cuma ditanya kalau admin mengaktifkannya; wajib/opsional diatur di builder form.
    // Buzzer: per akun Threads (socials[].recentViews), biasa: req.body.threadsRecentViews.
    const askRecentViews = campaign.criteria?.threadsRecentViews === true && campaignPlatforms.includes('threads')
    const parseRv = (v: unknown) => (v === '' || v == null ? undefined : Number(v))
    const rvByAccount = new Map(socialsIn.filter((x) => x.platform === 'threads').map((x) => [accountKeyOf(cleanSocial('threads', x)), parseRv(x.recentViews)]))
    const mainRv = parseRv(req.body.threadsRecentViews)
    const rvValues = !askRecentViews ? [] : limits
      ? buzzerAccounts.filter((a) => a.platform === 'threads').map((a) => rvByAccount.get(accountKeyOf(a)))
      : [mainRv]
    if (rvValues.some((v) => v !== undefined && !(Number.isFinite(v) && v >= 0))) {
      res.status(400).json({ message: 'Recent views Threads harus angka' })
      return
    }
    if (applyFields.threadsRecentViewsRequired !== false && rvValues.some((v) => v === undefined)) {
      res.status(400).json({ message: 'Recent views Threads wajib diisi' })
      return
    }
    if (limits) {
      const over = Object.entries(limits).find(([p, max]) => buzzerAccounts.filter((a) => a.platform === p).length > max)
      if (over) {
        res.status(400).json({ message: `Maksimal ${over[1]} akun ${over[0]}` })
        return
      }
      const keys = buzzerAccounts.map((a) => accountKeyOf(a))
      if (new Set(keys).size !== keys.length) {
        res.status(400).json({ message: 'Ada akun yang diisi lebih dari sekali' })
        return
      }
    }

    // AD-47: validasi pertanyaan custom yang wajib diisi
    const missingRequired = (campaign.customFields || []).filter((f) => {
      if (!f.required) return false
      const v = customAnswers?.[f.id]
      return v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0)
    })
    if (missingRequired.length > 0) {
      res.status(400).json({ message: `Wajib diisi: ${missingRequired.map((f) => f.label).join(', ')}` })
      return
    }
    // Jawaban upload harus URL hasil /:slug/upload (Cloudinary), bukan link sembarang
    const badFile = (campaign.customFields || []).find((f) => {
      const v = customAnswers?.[f.id]
      return f.type === 'file' && v !== undefined && v !== '' && !(typeof v === 'string' && v.startsWith('https://res.cloudinary.com/'))
    })
    if (badFile) {
      res.status(400).json({ message: `File untuk "${badFile.label}" tidak valid, upload ulang ya` })
      return
    }

    // AD-50: PIC wajib diisi HANYA kalau field PIC aktif & campaign ini punya PIC yang di-assign admin.
    let validatedPicUserId: string | undefined
    if (applyFields.pic) {
      const assignedPics = await PicUser.find({ tenantId: tenant._id, campaignIds: campaign._id, kind: { $ne: 'management' } }).select('_id')
      if (assignedPics.length > 0) {
        const match = assignedPics.find((p) => String(p._id) === String(picUserId))
        if (!match) {
          res.status(400).json({ message: 'PIC/Partner wajib dipilih' })
          return
        }
        validatedPicUserId = String(match._id)
      }
    }

    // Duplikat (nomor WA sama) → link ke Creator profile eksisting, bukan bikin baru
    // Nomor tersimpan beragam format (08…, +62…, 62…, 8…): cocokkan semua bentuk, kalau tidak creator lama
    // yang dulu daftar pakai +62 dianggap orang baru lalu ditolak "email sudah terdaftar"
    let creator = await Creator.findOne({ tenantId: tenant._id, phone: { $in: phoneVariants(phone) } })
    // Email sama tapi nomor beda (salah ketik dulu / ganti nomor) = orang yang sama: pakai profil pemilik email,
    // nomor diganti yang baru, nomor lama disimpan di previousPhones. Kalau nomornya cocok profil lain, profil
    // nomor itu yang dipakai (emailnya tidak diubah, email unik per profil).
    let matchedByEmailOnly = false
    if (!creator) {
      const emailOwner = await Creator.findOne({ tenantId: tenant._id, email })
      if (emailOwner) {
        console.log(`Apply: email cocok creator ${emailOwner._id}, nomor WA diganti (lama berakhiran ${emailOwner.phone.slice(-3)})`)
        emailOwner.previousPhones = [...new Set([...(emailOwner.previousPhones || []), emailOwner.phone])]
        emailOwner.phone = phone
        creator = emailOwner
        matchedByEmailOnly = true
      }
    }
    // Satu akun sosmed cuma boleh daftar sekali per campaign, walau pakai nomor WA/email lain
    const dupe = await findDuplicateSocial(tenant._id, campaign._id, limits ? buzzerAccounts : socials, creator?._id)
    if (dupe) {
      res.status(409).json({ message: `Akun ${dupe.platform} @${dupe.username} sudah terdaftar di campaign ini.` })
      return
    }
    // Cek sebelum profil diubah: pendaftaran ulang yang ditolak tidak boleh menimpa data akun creator
    if (creator && await Application.exists({ tenantId: tenant._id, campaignId: campaign._id, creatorId: creator._id })) {
      res.status(409).json({ message: 'Kamu sudah terdaftar di campaign ini' })
      return
    }
    if (!creator) {
      creator = await Creator.create({ tenantId: tenant._id, name, phone, email, source: 'campaign' })
    } else if (!creator.email) {
      // Email unik per profil: kalau sudah milik profil lain, profil nomor ini dibiarkan tanpa email
      if (!(await Creator.exists({ tenantId: tenant._id, email }))) creator.email = email
    } else if (req.body.updateName === true && creator.email === email && name !== creator.name) {
      // Creator memilih "pakai nama yang barusan diketik" di form, hanya kalau WA & email sama-sama cocok
      creator.name = name.slice(0, 120)
    }
    // Data terbaru dari form menimpa profil: niche & domisili, akun per platform diganti (platform lain dibiarkan)
    if (niches.length) creator.niches = niches
    if (askDomicile) creator.domicile = { ...(creator.domicile || {}), province, city }
    // Cocok lewat email saja: akun sosmed yang sudah ada tidak ditimpa (cegah orang lain mengetik email creator), cuma platform yang belum ada ditambah
    creator.socials = matchedByEmailOnly
      ? [...(creator.socials || []), ...socials.filter((s) => !(creator!.socials || []).some((o) => o.platform === s.platform))]
      : [...(creator.socials || []).filter((s) => !campaignPlatforms.includes(s.platform)), ...socials]
    await creator.save()

    // Biasa: satu pendaftaran. Buzzer: satu pendaftaran per akun, kurasi per akun (min. followers dicek per akun).
    const accounts = limits ? buzzerAccounts : [undefined]
    const created = []
    for (const account of accounts) {
      const view = account ? creatorViewFor(creator, { _id: null, tenantId: tenant._id, campaignId: campaign._id, creatorId: creator._id, account }) : creator
      const curation = await runSmartCuration(campaign, view as typeof creator, tenant._id)
      const application = await Application.create({
        tenantId: tenant._id,
        campaignId: campaign._id,
        creatorId: creator._id,
        ...(account ? { account, accountKey: accountKeyOf(account) } : {}),
        customAnswers: customAnswers || {},
        picUserId: validatedPicUserId,
        handleBy: applyFields.handleBy ? handleBy || undefined : undefined,
        ...(askAge ? { age } : {}),
        ...(gender ? { gender } : {}),
        ...(() => {
          const rv = !askRecentViews ? undefined : account ? (account.platform === 'threads' ? rvByAccount.get(accountKeyOf(account)) : undefined) : mainRv
          return rv === undefined ? {} : { threadsRecentViews: Math.floor(rv) }
        })(),
        curationResult: curation.result,
        curationReason: curation.reason,
        // Skema client_only: kurasi tidak menolak otomatis, client yang memutuskan
        status: curation.autoRejected && campaign.approvalFlow !== 'client_only' ? 'rejected' : 'pending',
        decidedAt: curation.autoRejected && campaign.approvalFlow !== 'client_only' ? new Date() : undefined,
      })
      created.push({ application, curation })
      // Skema "langsung ke client": tahap 1 otomatis lolos (lewat jalur yang sama dgn approve admin: magic link,
      // akun portal, sync sheet), jadi pendaftar langsung muncul di Listing client. Kurasi tetap sebagai bahan.
      if (campaign.approvalFlow === 'client_only') await decideApplication(tenant._id, String(application._id), 'accepted')
      else syncApplicationToSheet(application).catch((err) => console.error('Sheet sync error (application):', err))
    }
    const { application, curation } = created[0]

    res.status(201).json({
      message: curation.autoRejected && campaign.approvalFlow !== 'client_only'
        ? 'Pendaftaran diterima sistem, tapi belum memenuhi syarat saat ini.'
        : 'Pendaftaran berhasil, menunggu review dari tim.',
      applicationId: application._id,
      status: application.status,
    })
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: (err as Error).message })
  }
})

const accountKeyOf = (a: { platform: string; username: string }) => `${a.platform}:${a.username.replace(/^@+/, '').toLowerCase()}`

const escapeRegex = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Akun (platform + username, tanpa beda besar-kecil huruf) yang sudah dipakai creator LAIN untuk daftar di campaign ini. */
async function findDuplicateSocial(tenantId: Types.ObjectId, campaignId: Types.ObjectId, socials: { platform: string; username: string }[], selfId?: Types.ObjectId) {
  for (const s of socials) {
    // Akun buzzer (baris per akun) tersimpan di Application.account, tidak selalu ada di profil creator
    if (await Application.exists({ tenantId, campaignId, accountKey: accountKeyOf(s) })) return s
    const owners = await Creator.find({
      tenantId,
      ...(selfId ? { _id: { $ne: selfId } } : {}),
      socials: { $elemMatch: { platform: s.platform, username: new RegExp(`^@?${escapeRegex(s.username)}$`, 'i') } },
    }).select('_id')
    if (owners.length && await Application.exists({ tenantId, campaignId, creatorId: { $in: owners.map((o) => o._id) } })) return s
  }
  return null
}

export default router
