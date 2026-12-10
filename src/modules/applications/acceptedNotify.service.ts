import Creator from '../creators/creator.model'
import Campaign from '../campaigns/campaign.model'
import Application, { IApplication } from './application.model'
import { enqueueWaMessage, type WaBotKey } from '../../lib/baileys'
import { getTemplate, renderTemplate } from '../whatsapp/template.service'
import { sendEmail } from '../../lib/email'
import { creatorAcceptedEmail } from '../../lib/emailTemplates'
import { ensurePortalToken, portalUrl } from '../campaigns/progress.service'

const PLATFORM_LABEL: Record<string, string> = { instagram: 'Instagram', tiktok: 'TikTok', threads: 'Threads', x: 'X' }
/** Admin kirim kabar "lolos" (WA creator_accepted + email: link portal & link grup WA campaign) ke creator
 * yang lolos DUA tahap (admin + client). Tidak otomatis saat client approve. `applicationIds` = baris
 * tertentu (boleh kirim ulang); kosong = semua yang lolos & belum pernah dikirimi. Akun buzzer milik
 * orang yang sama digabung satu pesan. Hasil = jumlah orang yang dikirimi. */
export async function sendAcceptedNotifications(
  tenantId: string, campaignId: string, applicationIds: string[] | undefined, sender?: WaBotKey,
): Promise<number> {
  const apps = await Application.find({
    tenantId, campaignId, status: 'accepted', clientApprovalStatus: 'accepted',
    ...(applicationIds ? { _id: { $in: applicationIds } } : { acceptedNotifiedAt: { $exists: false } }),
  }).sort({ createdAt: 1 })
  const byCreator = new Map<string, IApplication[]>()
  for (const a of apps) byCreator.set(String(a.creatorId), [...(byCreator.get(String(a.creatorId)) ?? []), a])
  for (const group of byCreator.values()) await sendAccepted(group, sender)
  return byCreator.size
}

async function sendAccepted(apps: IApplication[], sender?: WaBotKey): Promise<void> {
  const first = apps[0]
  const [creator, campaign] = await Promise.all([
    Creator.findOne({ _id: first.creatorId, tenantId: first.tenantId }).select('name phone email'),
    Campaign.findOne({ _id: first.campaignId, tenantId: first.tenantId }),
  ])
  if (!creator || !campaign) return
  await Application.updateMany({ tenantId: first.tenantId, _id: { $in: apps.map((a) => a._id) } }, { acceptedNotifiedAt: new Date() })
  // Portal menampilkan semua baris akun milik creator ini, jadi satu link cukup
  const portalLink = portalUrl(await ensurePortalToken(first))
  const accounts = apps.filter((a) => a.account?.username).map((a) => `- ${PLATFORM_LABEL[a.account!.platform] ?? a.account!.platform} @${a.account!.username}`)
  if (creator.phone) {
    const template = await getTemplate(first.tenantId, 'creator_accepted')
    let payload = renderTemplate(template, { nama: creator.name, campaign: campaign.name, grup_link: campaign.waGroupLink, portal_link: portalLink })
    // Template lama (sudah di-seed/diedit sebelum ada {{portal_link}}) tetap harus bawa link-nya
    if (!template.includes('portal_link')) payload += `\n\nUpdate progress campaign kamu di sini: ${portalLink}`
    if (accounts.length) payload += `\n\nAkun yang lolos:\n${accounts.join('\n')}`
    await enqueueWaMessage({ tenantId: String(first.tenantId), trigger: 'creator_accepted', to: creator.phone, payload, campaignId: String(campaign._id), creatorId: String(creator._id), sender })
  }
  if (creator.email) {
    const mail = creatorAcceptedEmail(creator.name, campaign.name, portalLink, campaign.waGroupLink)
    await sendEmail(creator.email, mail.subject, mail.html)
  }
}
