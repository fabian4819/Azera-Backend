import mongoose, { Schema, Document } from 'mongoose'

/**
 * Nomor platform yang menjalankan command tag (!tagall, !tag, !info) di satu grup WA (menu WhatsApp Tagging Bot).
 * botId 'none' = bot tag dimatikan di grup itu. Grup yang diikuti nomor community otomatis dapat botId 'creator'
 * (tagBot.service doSync). Bukan data per tenant: grup milik nomor bot.
 */
export interface ITagBotAssignment extends Document {
  groupId: string
  botId: string
}

const TagBotAssignmentSchema = new Schema<ITagBotAssignment>(
  { groupId: { type: String, required: true, unique: true }, botId: { type: String, required: true } },
  { timestamps: true }
)

export default mongoose.model<ITagBotAssignment>('TagBotAssignment', TagBotAssignmentSchema)
