import { Types } from 'mongoose'
import Campaign from './campaign.model'
import { releaseSheetHooks } from './campaignWorkbook.service'
import { trashDriveFile } from '../../lib/googleSheets'
import Creator from '../creators/creator.model'
import WorkflowAudit from './workflowAudit.model'
import Application from '../applications/application.model'
import Submission from '../submissions/submission.model'
import PicUser from '../pic/pic.model'
import CreatorHistory from '../creators/creatorHistory.model'
import WorkflowStageLog from '../workflow/workflowStage.model'
import FinanceRecord from '../finance/financeRecord.model'
import Invoice from '../finance/invoice.model'
import Document from '../documents/document.model'
import Asset from '../assets/asset.model'
import WaMessageLog from '../whatsapp/waMessageLog.model'
import ExtensionCaptureIntent from '../extension/captureIntent.model'

/** Hapus campaign beserta semua data yang menempel (termasuk invoice & keuangan, keputusan owner).
 * Creator yang tidak ikut campaign lain ikut dihapus; brand & akun PIC tetap, PIC cuma dilepas dari
 * campaign ini. Folder & spreadsheet Google Drive campaign dibuang ke Sampah (bisa dipulihkan 30 hari).
 * ponytail: tanpa transaksi Mongo; gagal di tengah = sebagian data terhapus, ulangi hapus untuk menuntaskan. */
export async function deleteCampaigns(tenantId: Types.ObjectId | string, ids: string[]): Promise<string[]> {
  const valid = ids.filter((id) => Types.ObjectId.isValid(id))
  const campaigns = await Campaign.find({ tenantId, _id: { $in: valid } }).select('_id name sheetHooks spreadsheetId clientSpreadsheetId driveFolderId')
  const campaignIds = campaigns.map((c) => c._id)
  if (!campaignIds.length) return []
  const byCampaign = { campaignId: { $in: campaignIds } }
  const creatorIds = await Application.distinct('creatorId', { tenantId, ...byCampaign })
  await Promise.all([
    Application.deleteMany(byCampaign),
    Submission.deleteMany(byCampaign),
    WorkflowAudit.deleteMany(byCampaign),
    WorkflowStageLog.deleteMany(byCampaign),
    CreatorHistory.deleteMany(byCampaign),
    FinanceRecord.deleteMany(byCampaign),
    Invoice.deleteMany(byCampaign),
    Document.deleteMany(byCampaign),
    Asset.deleteMany(byCampaign),
    WaMessageLog.deleteMany(byCampaign),
    ExtensionCaptureIntent.deleteMany(byCampaign),
    PicUser.updateMany({ tenantId }, { $pull: { campaignIds: { $in: campaignIds }, paidCampaignIds: { $in: campaignIds } } }),
  ])
  // Creator yang cuma ikut campaign yang dihapus ini ikut dihapus; yang masih punya campaign lain tetap
  const stillUsed = new Set((await Application.distinct('creatorId', { tenantId, creatorId: { $in: creatorIds } })).map(String))
  const orphanCreators = creatorIds.filter((id) => !stillUsed.has(String(id)))
  if (orphanCreators.length) {
    await Promise.all([
      Creator.deleteMany({ tenantId, _id: { $in: orphanCreators } }),
      CreatorHistory.deleteMany({ tenantId, creatorId: { $in: orphanCreators } }),
    ])
  }
  for (const c of campaigns) {
    await releaseSheetHooks(c).catch((err) => console.error('Sheet hook release error:', err))
    // Folder campaign + spreadsheet-nya ke Sampah Drive (spreadsheet lama bisa di luar folder, jadi dibuang juga)
    for (const fileId of [c.spreadsheetId, c.clientSpreadsheetId, c.driveFolderId]) {
      if (fileId) await trashDriveFile(fileId).catch((err) => console.error(`Drive trash error (${fileId}):`, (err as Error).message))
    }
  }
  await Campaign.deleteMany({ tenantId, _id: { $in: campaignIds } })
  return campaigns.map((c) => c.name)
}
