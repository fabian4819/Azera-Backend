import { Router, Response } from 'express'
import { connectDB } from '../../db/connect'
import { requireAuth, requireRole, AuthRequest } from '../../middleware/auth'
import { connectedBots, listGroups, resolveGroupLink, getWaStatus, isAdminBotId, WaBotKey } from '../../lib/baileys'
import Campaign from '../campaigns/campaign.model'
import User from '../users/user.model'

/**
 * Menu WhatsApp Tagging Bot: grup campaign yang diikuti nomor platform, nomor mana saja yang ada di tiap grup,
 * dan nomor mana yang menjalankan command tag (!tagall, !tag). Default tidak ada.
 */
const router = Router()
router.use(requireAuth, requireRole('owner', 'admin'))

const BOT_LABEL: Record<string, string> = { creator: 'WA Creator (bot Azera)', partnership: 'WA Partnership (bot Azera)', developer: 'WA Developer (lokal)' }
// ponytail: link yang gagal di-resolve (dicabut/salah) tidak dicoba lagi sampai server restart, supaya tidak query WA tiap buka menu
const badLinks = new Set<string>()

async function botLabels(ids: WaBotKey[]): Promise<Map<WaBotKey, { label: string; number: string }>> {
  const userIds = ids.filter(isAdminBotId).map((id) => id.split('-')[1])
  const users = new Map((await User.find({ _id: { $in: userIds } }).select('name').lean()).map((u) => [String(u._id), u.name]))
  return new Map(ids.map((id) => {
    const [, userId, slot] = id.split('-')
    const label = isAdminBotId(id) ? `${users.get(userId) ?? 'Admin'} · ${slot === 'primary' ? 'Utama' : 'Backup'}` : BOT_LABEL[id] ?? id
    return [id, { label, number: getWaStatus(id).connectedNumber ?? '' }]
  }))
}

router.get('/', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const tenantId = req.auth!.tenantId
    const campaigns = await Campaign.find({ tenantId, $or: [{ waGroupLink: { $nin: [null, ''] } }, { waGroupJid: { $nin: [null, ''] } }] })
      .select('name status waGroupLink waGroupJid tagBotSender').sort({ createdAt: -1 })
    // JID grup dari link undangan, sekali per campaign lalu disimpan
    for (const c of campaigns) {
      const link = c.waGroupLink?.trim()
      if (c.waGroupJid || !link || badLinks.has(link)) continue
      const jid = await resolveGroupLink(link).catch(() => undefined)
      if (!jid) { badLinks.add(link); continue }
      c.waGroupJid = jid
      await Campaign.updateOne({ _id: c._id, tenantId }, { waGroupJid: jid })
    }

    const bots = connectedBots()
    const groupsByBot = await Promise.all(bots.map(async (id) => ({ id, groups: await listGroups(id).catch(() => []) })))
    const labels = await botLabels(bots)
    const byJid = new Map<string, { jid: string; name: string; campaigns: { _id: string; name: string; status: string }[]; members: { id: string; label: string; number: string }[]; tagBot: string | null }>()
    for (const c of campaigns) {
      if (!c.waGroupJid) continue
      const g = byJid.get(c.waGroupJid) ?? { jid: c.waGroupJid, name: '', campaigns: [], members: [], tagBot: null }
      g.campaigns.push({ _id: String(c._id), name: c.name, status: c.status })
      if (c.tagBotSender) g.tagBot = c.tagBotSender
      byJid.set(c.waGroupJid, g)
    }
    for (const { id, groups } of groupsByBot) {
      for (const wg of groups) {
        const g = byJid.get(wg.jid)
        if (!g) continue
        g.name ||= wg.name
        g.members.push({ id, ...labels.get(id)! })
      }
    }
    // Cuma grup yang ada nomor platform di dalamnya
    res.json([...byJid.values()].filter((g) => g.members.length))
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: (err as Error).message })
  }
})

/** Pilih nomor tag bot untuk satu grup (semua campaign yang memakai grup itu). botId kosong = matikan. */
router.put('/:jid', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const { jid } = req.params
    const botId = (req.body?.botId || '') as WaBotKey | ''
    if (botId) {
      if (!connectedBots().includes(botId)) { res.status(400).json({ message: 'Nomor itu sedang tidak tersambung' }); return }
      if (!(await listGroups(botId)).some((g) => g.jid === jid)) { res.status(400).json({ message: 'Nomor itu tidak ada di grup ini' }); return }
    }
    const r = await Campaign.updateMany({ tenantId: req.auth!.tenantId, waGroupJid: jid }, botId ? { tagBotSender: botId } : { $unset: { tagBotSender: 1 } })
    if (!r.matchedCount) { res.status(404).json({ message: 'Grup campaign tidak ditemukan' }); return }
    res.json({ tagBot: botId || null })
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: (err as Error).message })
  }
})

export default router
