import { Router, Response } from 'express'
import { connectDB } from '../../db/connect'
import { requireAuth, requireRole, AuthRequest } from '../../middleware/auth'
import { connectedBots, listGroups, getWaStatus, isAdminBotId, WaBotKey } from '../../lib/baileys'
import TagBotAssignment from './tagBotAssignment.model'
import User from '../users/user.model'

/**
 * Menu WhatsApp Tagging Bot: semua grup yang diikuti nomor platform yang tersambung, nomor mana saja yang ada
 * di tiap grup, dan nomor mana yang menjalankan command tag (!tagall, !tag). Default nomor community kalau ada di grup.
 */
const router = Router()
router.use(requireAuth, requireRole('owner', 'admin'))

const BOT_LABEL: Record<string, string> = { creator: 'WA Creator (bot Azera)', partnership: 'WA Partnership (bot Azera)', developer: 'WA Developer (lokal)' }

async function botLabels(ids: WaBotKey[]): Promise<Map<WaBotKey, { label: string; number: string }>> {
  const userIds = ids.filter(isAdminBotId).map((id) => id.split('-')[1])
  const users = new Map((await User.find({ _id: { $in: userIds } }).select('name').lean()).map((u) => [String(u._id), u.name]))
  return new Map(ids.map((id) => {
    const [, userId, slot] = id.split('-')
    const label = isAdminBotId(id) ? `${users.get(userId) ?? 'Admin'} · ${slot === 'primary' ? 'Utama' : 'Backup'}` : BOT_LABEL[id] ?? id
    return [id, { label, number: getWaStatus(id).connectedNumber ?? '' }]
  }))
}

router.get('/', async (_req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const bots = connectedBots()
    const [groupsByBot, labels, assigned] = await Promise.all([
      Promise.all(bots.map(async (id) => ({ id, groups: await listGroups(id).catch(() => []) }))),
      botLabels(bots),
      TagBotAssignment.find().lean(),
    ])
    const tagBotOf = new Map(assigned.filter((a) => a.botId !== 'none').map((a) => [a.groupId, a.botId]))
    const byJid = new Map<string, { jid: string; name: string; members: { id: string; label: string; number: string }[]; tagBot: string | null }>()
    for (const { id, groups } of groupsByBot) {
      for (const wg of groups) {
        const g = byJid.get(wg.jid) ?? { jid: wg.jid, name: wg.name, members: [], tagBot: tagBotOf.get(wg.jid) ?? null }
        g.members.push({ id, ...labels.get(id)! })
        byJid.set(wg.jid, g)
      }
    }
    res.json([...byJid.values()].sort((a, b) => a.name.localeCompare(b.name)))
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: (err as Error).message })
  }
})

/** Pilih nomor tag bot untuk satu grup. botId kosong = matikan. */
router.put('/:jid', async (req: AuthRequest, res: Response) => {
  try {
    await connectDB()
    const { jid } = req.params
    const botId = (req.body?.botId || '') as WaBotKey | ''
    if (!botId) {
      // Disimpan sebagai 'none' (bukan dihapus) supaya default nomor community tidak memasang lagi
      await TagBotAssignment.updateOne({ groupId: jid }, { botId: 'none' }, { upsert: true })
      res.json({ tagBot: null }); return
    }
    if (!connectedBots().includes(botId)) { res.status(400).json({ message: 'Nomor itu sedang tidak tersambung' }); return }
    if (!(await listGroups(botId)).some((g) => g.jid === jid)) { res.status(400).json({ message: 'Nomor itu tidak ada di grup ini' }); return }
    await TagBotAssignment.updateOne({ groupId: jid }, { botId }, { upsert: true })
    res.json({ tagBot: botId })
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: (err as Error).message })
  }
})

export default router
