import { Router, Request, Response } from 'express'
import { connectDB } from '../../db/connect'
import { getDefaultTenant } from '../tenants/defaultTenant'
import Creator, { phoneVariants } from './creator.model'
import { sendEmail } from '../../lib/email'
import { creatorRegistrationEmail } from '../../lib/emailTemplates'
import { syncCreatorToSheet } from '../../lib/sheetSync.service'

const router = Router()

// AD-50: dipakai CampaignApply.tsx step 1 (wizard) buat cek nomor WA sebelum nampilin form profil
// lengkap, kalau sudah ada, skip langsung ke step 2 (pertanyaan campaign).
router.get('/exists', async (req: Request, res: Response) => {
  try {
    await connectDB()
    const tenant = await getDefaultTenant()
    const phone = String(req.query.phone || '').trim()
    if (!phone) { res.status(400).json({ message: 'phone wajib diisi' }); return }
    const creator = await Creator.findOne({ tenantId: tenant._id, phone: { $in: phoneVariants(phone) } })
    res.json({ exists: !!creator })
  } catch {
    res.status(500).json({ message: 'Server error' })
  }
})

// Form apply campaign: kasih tahu creator kalau nomor WA / email-nya sudah pernah terdaftar.
// Nama cuma dikembalikan kalau WA DAN email cocok ke creator yang sama, kalau cukup salah satu,
// siapa pun bisa mengetik nomor orang lain dan tahu namanya.
router.get('/lookup', async (req: Request, res: Response) => {
  try {
    await connectDB()
    const tenant = await getDefaultTenant()
    const phone = String(req.query.phone || '').trim()
    const email = String(req.query.email || '').trim().toLowerCase()
    const [byPhone, byEmail] = await Promise.all([
      phone ? Creator.findOne({ tenantId: tenant._id, phone: { $in: phoneVariants(phone) } }).select('name email') : null,
      email ? Creator.findOne({ tenantId: tenant._id, email }).select('_id') : null,
    ])
    const sameCreator = Boolean(byPhone && byEmail && String(byPhone._id) === String(byEmail._id))
    res.json({ phoneExists: !!byPhone, emailExists: !!byEmail, sameCreator, name: sameCreator ? byPhone!.name : undefined })
  } catch {
    res.status(500).json({ message: 'Server error' })
  }
})

/**
 * AD-12: Form Creator (landing page) → tulis ke Creator (Creator Performance DB),
 * bukan collection KOL lama. Sama seperti publicCampaign.routes.ts `/apply`:
 * duplikat by nomor WA di-link ke profile existing, bukan bikin baru/overwrite.
 */
router.post('/register', async (req: Request, res: Response) => {
  try {
    await connectDB()
    const tenant = await getDefaultTenant()
    const {
      name, phone, email, gender, birthDate, domicile, socials, activities, niches, nicheOther,
      contentStyles, contentStyleOther, bankAccount, npwp,
      rateEstimateType, rateEstimateAmount, rateNegotiable, mediaKitUrl, portfolioLink,
      address, postalCode, school,
    } = req.body

    if (!name || !phone || !email || !gender || !birthDate) {
      res.status(400).json({ message: 'Nama, nomor WA, email, jenis kelamin, dan tanggal lahir wajib diisi' })
      return
    }

    let creator = await Creator.findOne({ tenantId: tenant._id, phone: { $in: phoneVariants(phone) } })
    if (creator) {
      res.status(200).json({ message: 'Kamu sudah pernah mendaftar sebelumnya. Tim kami akan segera menghubungi.', id: creator._id, alreadyExists: true })
      return
    }

    // Nomor WA baru, tapi email-nya sudah dipakai akun lain, jangan sampai satu email nyambung
    // ke lebih dari satu profil creator.
    const emailTaken = await Creator.findOne({ tenantId: tenant._id, email })
    if (emailTaken) {
      res.status(409).json({ message: 'Email ini sudah terdaftar dengan akun lain. Gunakan email lain, atau hubungi tim kami kalau ini email kamu.' })
      return
    }

    creator = await Creator.create({
      tenantId: tenant._id,
      name, phone, email, gender, birthDate: new Date(birthDate), domicile,
      socials: socials || [],
      activities: activities || [],
      niches: niches || [],
      nicheOther,
      contentStyles: contentStyles || [],
      contentStyleOther,
      bankAccount, npwp,
      rateEstimateType, rateEstimateAmount, rateNegotiable, mediaKitUrl, portfolioLink,
      address, postalCode, school,
      source: 'form',
    })

    const { subject, html } = creatorRegistrationEmail(name)
    sendEmail(email, subject, html).catch((err) => console.error('Creator registration email error:', err))
    syncCreatorToSheet(creator).catch((err) => console.error('Sheet sync error (creator):', err))

    res.status(201).json({ message: 'Pendaftaran berhasil! Tim AzeraKOL akan review profil kamu.', id: creator._id })
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: (err as Error).message })
  }
})

export default router
