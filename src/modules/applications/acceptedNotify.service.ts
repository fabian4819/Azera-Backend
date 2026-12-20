import Creator from '../creators/creator.model'
import Campaign from '../campaigns/campaign.model'
import Application, { IApplication } from './application.model'
import { type WaBotKey } from '../../lib/baileys'
import { emailCreatorAndTeam } from './creatorNotify.service'
import { creatorAcceptedEmail } from '../../lib/emailTemplates'
import { ensurePortalToken, portalUrl } from '../campaigns/progress.service'

const PLATFORM_LABEL: Record<string, string> = { instagram: 'Instagram', tiktok: 'TikTok', threads: 'Threads', x: 'X' }
/** Admin kirim kabar "lolos" (email ke creator + CC PIC & Handle by: link portal & link grup WA campaign) ke creator
 * yang lolos DUA tahap (admin + client). Tidak otomatis saat client approve. `applicationIds` = baris
 * tertentu (boleh kirim ulang); kosong = semua yang lolos & belum pernah dikirimi. Akun buzzer milik
 * orang yang sama digabung satu pesan. Hasil = jumlah orang yang dikirimi. */
export async function sendAcceptedNotifications(
  tenantId: string, campaignId: string, applicationIds: string[] | undefined, _sender?: WaBotKey,
): Promise<number> {
  const apps = await Application.find({
    tenantId, campaignId, status: 'accepted', clientApprovalStatus: 'accepted',
    ...(applicationIds ? { _id: { $in: applicationIds } } : { acceptedNotifiedAt: { $exists: false } }),
  }).sort({ createdAt: 1 })
  const byCreator = new Map<string, IApplication[]>()
  for (const a of apps) byCreator.set(String(a.creatorId), [...(byCreator.get(String(a.creatorId)) ?? []), a])
  for (const group of byCreator.values()) await sendAccepted(group)
  return byCreator.size
}

async function sendAccepted(apps: IApplication[]): Promise<void> {
  const first = apps[0]
  const [creator, campaign] = await Promise.all([
    Creator.findOne({ _id: first.creatorId, tenantId: first.tenantId }).select('name phone email'),
    Campaign.findOne({ _id: first.campaignId, tenantId: first.tenantId }),
  ])
  if (!creator || !campaign) return
  await Application.updateMany({ tenantId: first.tenantId, _id: { $in: apps.map((a) => a._id) } }, { acceptedNotifiedAt: new Date() })
  // Portal menampilkan semua baris akun milik creator ini, jadi satu link cukup
  const portalLink = portalUrl(await ensurePortalToken(first))
  const accounts = apps.filter((a) => a.account?.username).map((a) => `${PLATFORM_LABEL[a.account!.platform] ?? a.account!.platform} @${a.account!.username}`)
  // WA ke creator dimatikan (pembatasan WhatsApp): email ke creator, CC PIC & Handle by
  const mail = creatorAcceptedEmail(creator.name, campaign.name, portalLink, campaign.waGroupLink, accounts)
  await emailCreatorAndTeam(creator.email, apps, mail)
}
