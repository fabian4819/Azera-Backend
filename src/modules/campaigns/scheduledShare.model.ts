import mongoose, { Schema, Document, Types } from 'mongoose'
import { withTenant } from '../../db/tenantPlugin'

/** Share Broadcast Campaign yang dijadwalkan (mis. dibuat malam, dikirim besok jam 7 pagi) */
export interface IScheduledShare extends Document {
  tenantId: Types.ObjectId
  campaignId: Types.ObjectId
  sendAt: Date
  status: 'pending' | 'sending' | 'sent' | 'failed' | 'cancelled'
  /** Isi request share saat dijadwalkan (teks + penerima + WA pengirim) */
  request: { message: string; groupJids: string[]; creatorIds: string[]; picIds: string[]; bot: string; tagAllJids: string[] }
  kind: 'group' | 'creator' | 'pic'
  sent?: number
  error?: string
  createdBy?: Types.ObjectId
}

const ScheduledShareSchema = new Schema<IScheduledShare>(
  {
    campaignId: { type: Schema.Types.ObjectId, ref: 'Campaign', required: true },
    sendAt: { type: Date, required: true },
    status: { type: String, enum: ['pending', 'sending', 'sent', 'failed', 'cancelled'], default: 'pending' },
    request: {
      message: { type: String, required: true },
      groupJids: [String], creatorIds: [String], picIds: [String], tagAllJids: [String],
      bot: { type: String, required: true },
    },
    kind: { type: String, enum: ['group', 'creator', 'pic'], required: true },
    sent: Number,
    error: String,
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
)

withTenant(ScheduledShareSchema)
ScheduledShareSchema.index({ status: 1, sendAt: 1 })

export default mongoose.model<IScheduledShare>('ScheduledShare', ScheduledShareSchema)
