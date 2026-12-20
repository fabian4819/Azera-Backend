import PicUser from '../pic/pic.model'
import { sendEmail } from '../../lib/email'
import { normalizePhone } from '../imports/import.service'

type AppRef = { tenantId: unknown; picUserId?: unknown; handleBy?: string }

/** Email PIC (picUserId) + Handle by creator ini. Handle by isian bebas "NAMA - 08xx", dicocokkan ke akun PIC lewat nomor WA. */
export async function teamEmailsFor(apps: AppRef[]): Promise<string[]> {
  const picIds = new Set(apps.map((a) => String(a.picUserId ?? '')).filter(Boolean))
  const phones = new Set(apps.map((a) => normalizePhone(a.handleBy?.match(/\+?\d[\d\s-]{8,}/)?.[0] ?? '')).filter(Boolean))
  if (!picIds.size && !phones.size) return []
  // ponytail: semua PIC tenant dibaca lalu disaring (nomor tersimpan beragam format), cukup untuk puluhan PIC
  const pics = await PicUser.find({ tenantId: apps[0].tenantId }).select('email phone').lean()
  return [...new Set(pics
    .filter((p) => picIds.has(String(p._id)) || (p.phone && phones.has(normalizePhone(p.phone))))
    .map((p) => p.email?.toLowerCase())
    .filter((e): e is string => Boolean(e)))]
}

/**
 * Notifikasi ke creator lewat email saja (WA ke creator dimatikan karena pembatasan WhatsApp), CC ke PIC & Handle by.
 * Creator tanpa email: tetap dikirim ke PIC/Handle by supaya bisa diteruskan manual. Best-effort, error cuma dicatat.
 * Hasil: true kalau ada email yang terkirim.
 */
export async function emailCreatorAndTeam(creatorEmail: string | undefined, apps: AppRef[], mail: { subject: string; html: string }): Promise<boolean> {
  const own = creatorEmail?.trim().toLowerCase()
  const team = (await teamEmailsFor(apps)).filter((e) => e !== own)
  const to = own || team[0]
  if (!to) return false
  try {
    await sendEmail(to, mail.subject, mail.html, own ? team : team.slice(1))
    return true
  } catch (err) {
    console.error('Creator notify email error:', (err as Error).message)
    return false
  }
}
