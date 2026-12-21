import crypto from 'crypto'
import bcrypt from 'bcryptjs'
import { Types } from 'mongoose'
import Application, { IApplication } from './application.model'
import Creator from '../creators/creator.model'
import Campaign from '../campaigns/campaign.model'
import { syncApplicationToSheet } from '../../lib/sheetSync.service'
import { ensurePortalToken } from '../campaigns/progress.service'

export type Decision = 'accepted' | 'rejected' | 'pending'

/** Tahap 1 (admin AZERA), dari tab Pendaftar platform ATAU kolom Status sheet internal. Lolos = magic
 * link dibuat + akun Talent Portal disiapkan, tapi notif ke creator baru setelah tahap 2 (client). */
export async function decideApplication(
  tenantId: Types.ObjectId | string, applicationId: string, status: Decision, userId?: string,
): Promise<{ application: IApplication; generatedPassword?: string } | null> {
  const application = await Application.findOneAndUpdate(
    { _id: applicationId, tenantId },
    { status, decidedByUserId: userId, decidedAt: new Date() },
    { new: true },
  ).populate('creatorId').populate('picUserId', 'name email')
  if (!application) return null
  // Skema "All approval by AZERA": keputusan admin sekaligus jadi keputusan client (tahap 2 otomatis)
  const flow = (await Campaign.findById(application.campaignId).select('approvalFlow').lean())?.approvalFlow
  if (flow === 'azera_only') {
    await Application.updateOne({ _id: application._id }, { clientApprovalStatus: status })
    application.clientApprovalStatus = status
  }
  let generatedPassword: string | undefined
  if (status === 'accepted') {
    const creator = await Creator.findOne({ _id: application.creatorId, tenantId })
    if (creator && !creator.password) {
      generatedPassword = crypto.randomBytes(4).toString('hex')
      creator.password = await bcrypt.hash(generatedPassword, 12)
      await creator.save()
    }
    await ensurePortalToken(application)
  }
  syncApplicationToSheet(application).catch((err) => console.error('Sheet sync error (application):', err))
  return { application, generatedPassword }
}

/** Tahap 2 (client), dari tab Listing portal client ATAU sheet external. Hanya untuk yang lolos tahap 1.
 * Creator TIDAK dikabari otomatis: admin yang kirim dari tab Pendaftar (sendAcceptedNotifications). */
export async function clientDecideApplication(
  tenantId: Types.ObjectId | string, campaignId: Types.ObjectId | string, applicationId: string, status: Decision,
): Promise<IApplication | null> {
  // Skema "All approval by AZERA": client tidak memutuskan
  if ((await Campaign.findById(campaignId).select('approvalFlow').lean())?.approvalFlow === 'azera_only') return null
  const application = await Application.findOneAndUpdate(
    { _id: applicationId, tenantId, campaignId, status: 'accepted' },
    { clientApprovalStatus: status },
    { new: true },
  )
  if (!application) return null
  syncApplicationToSheet(application).catch((err) => console.error('Sheet sync error (client approval):', err))
  return application
}

/** Catatan client di baris Listing (cuma yang sudah lolos tahap 1, sama seperti keputusan client). */
export async function setClientNote(
  tenantId: Types.ObjectId | string, campaignId: Types.ObjectId | string, applicationId: string, note: string,
): Promise<IApplication | null> {
  const application = await Application.findOneAndUpdate(
    { _id: applicationId, tenantId, campaignId, status: 'accepted' },
    { clientNote: note.trim().slice(0, 2000) },
    { new: true },
  )
  if (application) syncApplicationToSheet(application).catch((err) => console.error('Sheet sync error (client note):', err))
  return application
}

/** Isi satu kolom bebas client (Campaign.clientColumns). null = baris/kolom tidak ada atau belum lolos tahap 1. */
export async function setClientField(
  tenantId: Types.ObjectId | string, campaignId: Types.ObjectId | string, applicationId: string, columnId: string, value: string,
): Promise<IApplication | null> {
  const campaign = await Campaign.findOne({ _id: campaignId, tenantId }).select('clientColumns')
  if (!campaign?.clientColumns?.some((c) => c.id === columnId)) return null
  const application = await Application.findOneAndUpdate(
    { _id: applicationId, tenantId, campaignId, status: 'accepted' },
    { [`clientFields.${columnId}`]: value.trim().slice(0, 2000) },
    { new: true },
  )
  if (application) syncApplicationToSheet(application).catch((err) => console.error('Sheet sync error (client field):', err))
  return application
}
