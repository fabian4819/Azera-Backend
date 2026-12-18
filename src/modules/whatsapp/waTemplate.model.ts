import mongoose, { Schema, Document, Types } from 'mongoose'
import { withTenant } from '../../db/tenantPlugin'

/**
 * Trigger untuk creator dan client, docs/plan/modul-4-automation-workflow.md
 */
export const WA_TRIGGERS = [
  // creator
  'creator_accepted',
  'creator_rejected',
  // Menu Creator: profil creator disetujui / ditolak (bukan pendaftaran campaign)
  'creator_profile_approved',
  'creator_profile_rejected',
  'brief_campaign',
  'reminder_draft',
  'reminder_upload',
  'reminder_revision',
  'reminder_insight',
  'reminder_payment_creator',
  'payment_completed',
  // Grup WA campaign: info batas pembayaran H+14 setelah admin menandai done insight
  'payment_due_info',
  // client
  'invoice_new',
  'invoice_paid',
  'reminder_payment_client',
  'campaign_started',
  'campaign_completed',
  'daily_progress_report',
  'broadcast_campaign',
  // PIC (AD-adjustment-6): reuse audience 'client' -> bot 'partnership', PIC = mitra eksternal juga.
  'pic_bank_info_request',
  // PIC lupa password: link reset dari halaman login PIC
  'pic_password_reset',
  // Recap Payment tab Creator: minta info rekening ke creator (bot creator)
  'creator_bank_info_request',
] as const

export type WaTrigger = (typeof WA_TRIGGERS)[number]
export type WaAudience = 'creator' | 'client'

/** Dua bot WhatsApp terpisah, nomor & pairing sendiri-sendiri (docs/superpowers/specs/2026-09-10-whatsapp-dual-bot-design.md) */
export const BOT_IDS = ['partnership', 'creator'] as const
export type BotId = (typeof BOT_IDS)[number]

/** Trigger outbound diarahkan ke bot sesuai audience template-nya */
export const audienceToBot: Record<WaAudience, BotId> = { client: 'partnership', creator: 'creator' }

export interface IWaTemplate extends Document {
  tenantId: Types.ObjectId
  trigger: WaTrigger
  audience: WaAudience
  /** Body dengan placeholder {{nama}}, {{campaign}}, {{deadline}}, dst */
  body: string
  editable: boolean
  /** Toggle admin, false = trigger ini tidak dikirim (log tetap dicatat sebagai 'skipped') */
  enabled: boolean
  createdAt: Date
  updatedAt: Date
}

const WaTemplateSchema = new Schema<IWaTemplate>(
  {
    trigger: { type: String, enum: WA_TRIGGERS, required: true },
    audience: { type: String, enum: ['creator', 'client'], required: true },
    body: { type: String, required: true },
    editable: { type: Boolean, default: true },
    enabled: { type: Boolean, default: true },
  },
  { timestamps: true }
)

withTenant(WaTemplateSchema)
WaTemplateSchema.index({ tenantId: 1, trigger: 1 }, { unique: true })

export default mongoose.model<IWaTemplate>('WaTemplate', WaTemplateSchema)
