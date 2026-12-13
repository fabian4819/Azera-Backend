import Campaign from './campaign.model'
import Creator from '../creators/creator.model'
import PicUser from '../pic/pic.model'
import ScheduledShare, { IScheduledShare } from './scheduledShare.model'
import { stripPicMgFee } from './briefBlocks'
import { enqueueWaMessage, visibleBots, listGroups, getWaStatus, WaBotKey, devBotEnabled } from '../../lib/baileys'

/** Grup creator (bukan grup PIC/partner): baris fee PIC/MG (Handle by) dibuang saat share. JID tetap walau grup di-rename. */
const NO_PIC_FEE_GROUPS = new Set([
  '120363411750284295@g.us', // AZERAKOL.ID | Creator Community
  '120363169756707683@g.us', // Azera Management | Info Job Freelancer
])

export interface ShareRequest { message: string; groupJids: string[]; creatorIds: string[]; picIds: string[]; bot: WaBotKey; tagAllJids: string[] }
export class ShareError extends Error { constructor(public status: number, message: string) { super(message) } }

/** Kirim teks broadcast ke grup / creator / PIC terpilih lewat WA pengirim (masuk antrean kirim) */
export async function runShare(tenantId: string, campaignId: string, req: ShareRequest): Promise<{ sent: number; failed: string[] }> {
  const { message, groupJids, creatorIds, picIds, bot, tagAllJids } = req
  if (!visibleBots().includes(bot)) throw new ShareError(400, 'Bot tidak dikenal')
  if (getWaStatus(bot).status !== 'connected') throw new ShareError(400, 'WhatsApp pengirim belum terhubung')
  if (!message?.trim()) throw new ShareError(400, 'Teks broadcast kosong')
  const campaign = await Campaign.findOne({ _id: campaignId, tenantId })
  if (!campaign) throw new ShareError(404, 'Not found')

  // Cuma grup yang memang diikuti nomor pengirim
  const memberOf = groupJids.length ? new Set((await listGroups(bot)).map((g) => g.jid)) : new Set<string>()
  const groups = groupJids.filter((jid) => memberOf.has(jid))
  const creators = creatorIds.length ? await Creator.find({ tenantId, _id: { $in: creatorIds } }, 'phone') : []
  // DM ke akun PIC (nomor WhatsApp saat sign up PIC)
  const pics = picIds.length ? await PicUser.find({ tenantId, _id: { $in: picIds } }, 'phone') : []
  const base = { tenantId, trigger: 'broadcast_campaign' as const, payload: message, campaignId: String(campaign._id), bot }
  let sent = 0
  const failed: string[] = []
  for (const jid of groups) {
    // Grup creator: baris fee PIC/MG dibuang (cuma untuk grup PIC/partner)
    const payload = NO_PIC_FEE_GROUPS.has(jid) ? stripPicMgFee(message) : message
    await enqueueWaMessage({ ...base, payload, to: jid, mentionAll: tagAllJids.includes(jid) })
    sent++
  }
  for (const c of creators) {
    try {
      await enqueueWaMessage({ ...base, to: c.phone, creatorId: String(c._id) })
      sent++
    } catch {
      failed.push(String(c._id))
    }
  }
  for (const p of pics) {
    if (!p.phone) { failed.push(String(p._id)); continue }
    try {
      await enqueueWaMessage({ ...base, to: p.phone })
      sent++
    } catch {
      failed.push(String(p._id))
    }
  }
  return { sent, failed }
}

// WA pengirim terputus saat jadwal tiba: dicoba tiap menit, lewat batas ini dianggap gagal (supaya tidak terkirim telat berjam-jam)
const LATE_LIMIT_MS = 2 * 3600_000
const TICK_MS = 60_000

async function runDue() {
  const now = Date.now()
  const due = await ScheduledShare.find({ tenantId: { $exists: true }, status: 'pending', sendAt: { $lte: new Date(now) } })
  for (const s of due) {
    if (getWaStatus(s.request.bot as WaBotKey).status !== 'connected') {
      if (now - s.sendAt.getTime() > LATE_LIMIT_MS) await ScheduledShare.updateOne({ _id: s._id }, { status: 'failed', error: 'WA pengirim tidak terhubung saat jadwal kirim' })
      continue
    }
    // Klaim dulu supaya satu jadwal tidak terkirim dua kali
    const claimed: IScheduledShare | null = await ScheduledShare.findOneAndUpdate({ _id: s._id, status: 'pending' }, { status: 'sending' }, { new: true })
    if (!claimed) continue
    try {
      const r = await runShare(String(s.tenantId), String(s.campaignId), { ...s.request, bot: s.request.bot as WaBotKey })
      await ScheduledShare.updateOne({ _id: s._id }, { status: 'sent', sent: r.sent, ...(r.failed.length ? { error: `${r.failed.length} nomor tidak valid` } : {}) })
    } catch (err) {
      await ScheduledShare.updateOne({ _id: s._id }, { status: 'failed', error: (err as Error).message })
    }
  }
}

let started = false
/** Cek jadwal share tiap menit (dipanggil sekali saat server start) */
export function startScheduledShares() {
  // Backend lokal memakai DB production: jangan ikut memproses (atau menggagalkan) jadwal production
  if (started || devBotEnabled) return
  started = true
  setInterval(() => { runDue().catch((err) => console.error('scheduled share error:', err)) }, TICK_MS)
}
