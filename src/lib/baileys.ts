import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  WASocket,
  ConnectionState,
  proto,
  CacheStore,
  jidNormalizedUser,
  fetchLatestWaWebVersion,
} from '@whiskeysockets/baileys'
import pino from 'pino'
import path from 'path'
import fs from 'fs/promises'
import { randomUUID } from 'crypto'
import WaMessageLog from '../modules/whatsapp/waMessageLog.model'
import { isTriggerEnabled } from '../modules/whatsapp/template.service'
import { WaTrigger, BotId, BOT_IDS, audienceToBot } from '../modules/whatsapp/waTemplate.model'
import { DEFAULT_TEMPLATES } from '../modules/whatsapp/defaultTemplates'
import { handleIncomingMessage } from '../modules/whatsapp/leadBot.service'
import { handleInvoiceCommand } from '../modules/documents/invoiceBot.service'
import { recordIncomingMessage, recordOutgoingMessage, backfillHistory, pauseBotForContact, findOutgoingText } from '../modules/whatsapp/waChat.service'
import { captureIncomingPicReply } from '../modules/pic/picPayment.service'
import { handleTagCommand, learnParticipant, syncTagGroups, TagBotIO, isTagBotFor } from '../modules/whatsapp/tagBot.service'

const AUTH_ROOT = path.join(process.cwd(), 'auth_info_baileys')
const SENT_CACHE_MAX = 2000
// Retry receipt dari HP penerima cuma dilayani selama jendela ini. Lewat dari itu WhatsApp/HP penerima
// bisa menampilkan kiriman ulang sebagai pesan baru (broadcast grup dobel 19.54, 19.59, 01.12 untuk 1 kiriman).
const RETRY_WINDOW_MS = 5 * 60_000
// Pengiriman bertahap semua pesan otomatis (mitigasi pembatasan/banned WhatsApp, AD-29): jeda acak antar
// pesan supaya tidak berpola mesin, plus istirahat panjang tiap beberapa pesan. Balasan interaktif
// (sendDirect/sendManual) tidak lewat sini.
const PACE = {
  minGapMs: 6_000, maxGapMs: 15_000, // jeda acak antar pesan
  burst: 15, restMinMs: 120_000, restMaxMs: 240_000, // istirahat 2-4 menit tiap 15 pesan
  staleMs: 24 * 3600_000, // pesan antre > 24 jam tidak dikirim (kabar basi)
}
const randBetween = (a: number, b: number) => a + Math.floor(Math.random() * (b - a))
const RECONNECT_DELAY_MS = 3000
// Bot invoice (port bot-cashflow) hanya di bot partnership, hanya di grup ini. Nama grup bisa ditiru
// siapa pun yang memasukkan nomor bot ke grup baru, isi WA_INVOICE_GROUP_JID untuk mengunci ke 1 JID.
const INVOICE_GROUP_NAME = 'invoice maker'
// Bot developer (backend lokal) juga boleh di grup "Testing" untuk uji /invoice tanpa ganggu grup asli
const DEV_INVOICE_GROUP_NAMES = [INVOICE_GROUP_NAME, 'testing']
const INVOICE_GROUP_JID = process.env.WA_INVOICE_GROUP_JID || ''
// Auto-leave 30 hari tetap di bot community. Command tag (!tagall, !tag) jalan di nomor yang dipilih per grup
// (menu WhatsApp Tagging Bot), default tidak ada nomor yang menjalankan.
const TAG_BOT: WaBotKey = 'creator'
const TAG_SYNC_INTERVAL_MS = 3600_000

const logger = pino({ level: 'silent' })

export type WaStatus = 'disconnected' | 'connecting' | 'qr' | 'connected'

/**
 * Bot `developer`: cuma aktif di luar production (backend lokal yang tetap pakai DB production).
 * Nomor WA dummy developer, murni koneksi, tidak menyimpan apa pun ke DB (inbox, history, log),
 * tidak menjalankan bot balasan. Di lokal SEMUA kiriman keluar dialihkan ke bot ini, supaya backend
 * lokal tidak pernah mengirim lewat nomor production atau menulis log ke DB production.
 */
export const DEV_BOT = 'developer' as const
/**
 * Sesi WA admin (menu WhatsApp Admin): nomor pribadi admin, 2 slot per admin (utama & backup), id
 * `admin-<userId>-primary|backup`. KIRIM SAJA: chat masuk ke nomor pribadi admin tidak dibaca, tidak masuk
 * inbox, tidak dibalas bot, riwayat chat tidak disinkron. Dipakai sebagai pengirim pesan bot per campaign.
 */
export type AdminSlot = 'primary' | 'backup'
export type AdminBotId = `admin-${string}-${AdminSlot}`
export const adminBotId = (userId: string, slot: AdminSlot): AdminBotId => `admin-${userId}-${slot}`
export const isAdminBotId = (id: string): id is AdminBotId => /^admin-[a-f\d]{24}-(primary|backup)$/.test(id)
export type WaBotKey = BotId | typeof DEV_BOT | AdminBotId
export const devBotEnabled = process.env.NODE_ENV !== 'production'

/** Log in-memory bot developer (bentuknya sama dengan WaMessageLog supaya UI bisa pakai tabel yang sama) */
interface MemLog { _id: string; bot: WaBotKey; trigger: WaTrigger; to: string; payload: string; status: 'queued' | 'sent' | 'failed'; error?: string; createdAt: Date; sentAt?: Date }

interface QueueItem {
  logId: string
  to: string
  payload: string
  queuedAt: number
  /** Pengirim cadangan (pengaturan per campaign): dipakai sekali kalau kirim lewat bot ini gagal */
  fallback?: WaBotKey
  /** Grup: mention semua anggota tanpa daftar nomor di teks (gaya @all), cuma kalau bot admin grup */
  mentionAll?: boolean
}

/**
 * Satu koneksi Baileys independen. Sebelumnya semua state ini global di level modul
 * (satu bot). Sekarang dua instance: `partnership` (brand/klien) dan `creator` (KOL),
 * masing-masing nomor, pairing, auth dir, dan antrian kirim sendiri.
 * docs/superpowers/specs/2026-09-10-whatsapp-dual-bot-design.md
 */
class WaBot {
  readonly id: WaBotKey
  /** Bot developer, tanpa tulis DB sama sekali (lihat DEV_BOT) */
  readonly ephemeral: boolean
  /** Sesi WA admin: kirim saja (lihat AdminBotId) */
  readonly sendOnly: boolean
  readonly memLogs: MemLog[] = []
  private readonly authDir: string

  private sock: WASocket | null = null
  private currentQr: string | null = null
  private status: WaStatus = 'disconnected'
  private connectedNumber: string | null = null
  private connecting = false

  // Baileys kadang mengirim event 'close' dari socket LAMA setelah socket BARU sudah dibuat
  // (mis. sock.logout() memicu close yang baru benar-benar sampai beberapa saat kemudian,
  // setelah user keburu klik Connect lagi). Tanpa penanda generasi ini, handler socket lama
  // bisa menimpa status/currentQr milik socket baru dan QR jadi tidak pernah muncul.
  private generation = 0

  private readonly queue: QueueItem[] = []
  private readonly queuedIds = new Set<string>()
  private processing = false
  private sentInBurst = 0
  private tagSyncTimer: NodeJS.Timeout | null = null

  // Nama grup (subject) tidak ikut di setiap event pesan grup, cuma bisa didapat lewat
  // sock.groupMetadata() (panggilan API terpisah), di-cache di memori supaya tidak nge-hit
  // API itu berulang-ulang untuk grup yang sama tiap pesan masuk.
  private readonly groupNames = new Map<string, string>()

  // Message id dari tiap pesan yang KITA kirim (dashboard/bot), dicek di listener messages.upsert
  // supaya echo pengiriman sendiri tidak dicatat dobel sebagai "pesan dari HP fisik". Diisi SYNCHRONOUS
  // begitu sock.sendMessage() selesai (sebelum recordOutgoingMessage yang async), jadi tidak ada celah
  // race seperti kalau pakai cek ke database. Entry dibuang begitu echo-nya terpakai (lihat delete() di listener).
  private readonly sentMessageIds = new Set<string>()

  // Isi pesan yang kita kirim, untuk dijawab lewat getMessage saat HP penerima gagal dekripsi dan minta
  // dikirim ulang (retry receipt). Tanpa ini pesan macet di "Waiting for this message" selamanya.
  // ponytail: Map in-memory dibatasi SENT_CACHE_MAX, setelah restart fallback ke teks di WaChatMessage (tetap dalam RETRY_WINDOW_MS).
  private readonly sentContent = new Map<string, { message: proto.IMessage; at: number }>()
  // Penghitung retry per pesan, dipakai Baileys supaya tidak kirim ulang tanpa batas. Hidup lintas reconnect.
  private readonly retryCounter = new Map<string, unknown>()
  private readonly retryCache: CacheStore = {
    get: <T>(key: string) => this.retryCounter.get(key) as T | undefined,
    set: <T>(key: string, value: T) => { this.retryCounter.set(key, value) },
    del: (key: string) => { this.retryCounter.delete(key) },
    flushAll: () => this.retryCounter.clear(),
  }

  private trackSent(sent: proto.IWebMessageInfo | undefined) {
    const id = sent?.key?.id
    if (!id) return
    this.sentMessageIds.add(id)
    if (sent.message) {
      this.sentContent.set(id, { message: sent.message, at: Date.now() })
      if (this.sentContent.size > SENT_CACHE_MAX) this.sentContent.delete(this.sentContent.keys().next().value!)
    }
  }

  private async getMessage(key: proto.IMessageKey): Promise<proto.IMessage | undefined> {
    if (!key.id) return undefined
    const cached = this.sentContent.get(key.id)
    if (cached) return Date.now() - cached.at < RETRY_WINDOW_MS ? cached.message : undefined
    if (this.ephemeral || this.sendOnly) return undefined
    const text = await findOutgoingText(this.id as BotId, key.id, new Date(Date.now() - RETRY_WINDOW_MS)).catch(() => undefined)
    return text ? { conversation: text } : undefined
  }

  constructor(id: WaBotKey) {
    this.id = id
    this.ephemeral = id === DEV_BOT
    this.sendOnly = isAdminBotId(id)
    this.authDir = path.join(AUTH_ROOT, id)
  }

  private async resolveGroupName(jid: string): Promise<string | undefined> {
    const cached = this.groupNames.get(jid)
    if (cached) return cached
    if (!this.sock) return undefined
    try {
      const meta = await this.sock.groupMetadata(jid)
      if (meta.subject) this.groupNames.set(jid, meta.subject)
      return meta.subject
    } catch (err) {
      console.error(`WA[${this.id}] groupMetadata error:`, err)
      return undefined
    }
  }

  getStatus() {
    return { status: this.status, connectedNumber: this.connectedNumber }
  }

  getQr() {
    return this.currentQr
  }

  async connect(): Promise<void> {
    // Guard lama cuma cek `connecting` (yang balik false lagi begitu socket selesai DIBUAT, jauh
    // sebelum benar-benar 'open'/'close') dan `status==='connected'`, ada celah: selama status masih
    // 'connecting'/'qr' (socket sudah hidup, belum sempat 'connected'), panggilan connect() lain (mis.
    // reconnect timer nyusul admin klik "Hubungkan", atau race serupa) bisa lolos dan bikin socket KEDUA
    // yang pakai auth session SAMA secara bersamaan, dua socket rebutan ratchet Signal yang sama itu
    // yang bikin sesi korup ("Bad MAC" / "Key used already or never filled" di log, pesan jadi dobel
    // karena WhatsApp resend pesan yang gagal di-ack bersih). Fix: block juga kalau `this.sock` masih ada,
    // apa pun status koneksinya, cuma boleh socket baru kalau yang lama sudah benar2 ditutup (sock=null).
    if (this.connecting || this.sock) return
    this.connecting = true
    this.status = 'connecting'
    const myGeneration = ++this.generation

    try {
      const { state, saveCreds } = await useMultiFileAuthState(this.authDir)
      // Versi WA Web bawaan Baileys basi → WA menolak koneksi (405, semua bot putus 30 Nov 2026).
      // Ambil versi terbaru dari web.whatsapp.com; gagal fetch → pakai bawaan Baileys.
      const { version } = await fetchLatestWaWebVersion({})

      // syncFullHistory: minta riwayat chat lengkap dari WhatsApp saat pairing (default Baileys cuma
      // kirim window singkat), supaya inbox dashboard bisa terisi histori lama, bukan cuma pesan baru.
      const sock = makeWASocket({
        auth: state, version, logger, syncFullHistory: !this.ephemeral && !this.sendOnly,
        getMessage: (key) => this.getMessage(key),
        msgRetryCounterCache: this.retryCache,
        maxMsgRetryCount: 2,
      })
      this.sock = sock

      // Tanpa guard generasi di sini, socket LAMA yang masih menutup diri (mis. abis logout()) bisa
      // menulis ulang file auth setelah fs.rm() di logout() jalan, bikin folder auth kotor lagi walau
      // baru saja dibersihkan, dan koneksi berikutnya nyoba resume sesi basi (QR gak muncul).
      sock.ev.on('creds.update', () => {
        if (myGeneration !== this.generation) return
        saveCreds().catch((err) => console.error(`WA[${this.id}] saveCreds error:`, err))
      })

      sock.ev.on('connection.update', (update: Partial<ConnectionState>) => {
        if (myGeneration !== this.generation) return // socket ini sudah digantikan (logout/connect ulang), abaikan event basi
        const { connection, lastDisconnect, qr } = update

        if (qr) {
          this.currentQr = qr
          this.status = 'qr'
        }

        if (connection === 'open') {
          this.status = 'connected'
          this.currentQr = null
          this.connectedNumber = sock.user?.id?.split(':')[0] ?? null
          console.log(`WA[${this.id}] connected as ${this.connectedNumber}`)
          // Lanjutkan antrean: yang tertahan selama terputus + yang tersimpan di DB (mis. setelah restart server)
          this.recoverQueue().catch((err) => console.error(`WA[${this.id}] recover queue error:`, err)).finally(() => { void this.processQueue() })
          if (this.id === TAG_BOT) this.startTagSync()
        }

        if (connection === 'close') {
          const statusCode = (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output
            ?.statusCode
          const loggedOut = statusCode === DisconnectReason.loggedOut
          console.log(`WA[${this.id}] connection closed (statusCode=${statusCode}, loggedOut=${loggedOut})`)
          this.status = 'disconnected'
          this.currentQr = null
          this.sock = null
          this.stopTagSync()
          if (loggedOut) {
            this.connectedNumber = null
            // WA sendiri yang sudah invalidate sesi ini (mis. device di-unlink dari HP), kalau file
            // auth dibiarkan, setiap percobaan connect berikutnya cuma nyoba resume sesi mati ini lagi
            // dan diam-diam gagal tanpa pernah munculin QR baru. Hapus supaya connect berikutnya mulai
            // fresh dan benar-benar generate QR baru.
            fs.rm(this.authDir, { recursive: true, force: true }).catch((err) => console.error(`WA[${this.id}] rm auth dir error:`, err))
          } else {
            setTimeout(() => {
              console.log(`WA[${this.id}] reconnecting...`)
              this.connect().catch((err) => console.error(`WA[${this.id}] reconnect error:`, err))
            }, RECONNECT_DELAY_MS)
          }
        }
      })

      // Lead bot: pesan masuk dari lawan bicara → jalur bot ini (brand template / redirect KOL / support).
      // Grup direkam untuk visibilitas Inbox admin saja (TIDAK masuk alur lead bot, brand/KOL adalah
      // percakapan 1:1). Pesan dari nomor bot sendiri (fromMe) direkam kalau BELUM pernah tercatat,
      // itu tandanya dikirim langsung dari HP fisik, bukan echo dari kiriman dashboard/bot kita sendiri.
      sock.ev.on('messages.upsert', ({ messages, type }) => {
        if (myGeneration !== this.generation) return
        // Bot developer: pesan masuk tidak dicatat & tidak dibalas bot, KECUALI /invoice di grup invoice
        // (Testing / invoice maker) untuk uji bot invoice dari lokal. type 'append' ikut diterima karena
        // pesan yang diketik dari HP nomor ini sendiri bisa datang sebagai append di perangkat tertaut.
        if (this.ephemeral) { this.handleDevInvoiceMessages(messages); return }
        if (type !== 'notify') return
        // Nomor pribadi admin: chat masuk tidak disentuh, kecuali command tag di grup yang tag bot-nya nomor ini
        if (this.sendOnly) { this.handleTagMessages(messages); return }
        for (const msg of messages) {
          const jid = msg.key.remoteJid
          if (!jid || jid === 'status@broadcast') continue
          const text = extractMessageText(msg)
          if (!text) continue
          const isGroup = jid.endsWith('@g.us')

          if (msg.key.fromMe) {
            const messageId = msg.key.id
            if (messageId && this.sentMessageIds.delete(messageId)) continue // echo dari kiriman kita sendiri (dashboard/bot), sudah dicatat saat dikirim
            if (!this.ephemeral) recordOutgoingMessage(this.id as BotId, jid, text, { messageId: messageId || undefined }).catch((err) => console.error(`WA[${this.id}] save phone-outgoing error:`, err))
            // /invoice diketik dari HP nomor bot itu sendiri (mis. tes lokal: nomor developer = HP admin) tetap diproses
            if (isGroup && text.startsWith('!')) this.maybeTag(msg, text)
            if (isGroup) {
              this.resolveGroupName(jid)
                .then((name) => (this.isInvoiceGroup(jid, name) ? this.replyInvoice(jid, text, msg) : undefined))
                .catch((err) => console.error(`WA[${this.id}] group own-message error:`, err))
            }
            // Admin balas manual dari HP = ambil alih chat, bot berhenti untuk kontak ini (tidak berlaku utk grup, tidak ada alur bot di grup)
            if (!isGroup) pauseBotForContact(this.id as BotId, jid).catch((err) => console.error(`WA[${this.id}] auto-pause error:`, err))
            continue
          }

          if (isGroup) {
            learnParticipant(msg.key)
            if (text.startsWith('!')) this.maybeTag(msg, text)
          }
          if (isGroup) {
            this.resolveGroupName(jid)
              .then(async (name) => {
                // Bot developer tidak menulis ke DB; gagal simpan pesan tidak boleh membatalkan bot invoice
                if (!this.ephemeral) {
                  await recordIncomingMessage(this.id as BotId, jid, text, { messageId: msg.key.id || undefined, name, senderName: msg.pushName || undefined, senderPhone: participantPhoneFromKey(msg.key) })
                    .catch((err) => console.error(`WA[${this.id}] save group incoming error:`, err))
                }
                if (this.isInvoiceGroup(jid, name)) await this.replyInvoice(jid, text, msg)
              })
              .catch((err) => console.error(`WA[${this.id}] group incoming error:`, err))
            continue // pesan grup tidak dilempar ke leadBot.service, brand/KOL adalah alur 1:1
          }

          recordIncomingMessage(this.id as BotId, jid, text, { messageId: msg.key.id || undefined, name: msg.pushName || undefined, phone: phoneFromKey(jid, msg.key) }).catch((err) => console.error(`WA[${this.id}] save incoming error:`, err))
          // AD-adjustment-6: balasan PIC yang sedang ditunggu (info bank/e-wallet) diserap di sini,
          // supaya tidak nyasar ke lead bot. Kalau tidak diserap, lanjut ke pipeline lead bot seperti biasa.
          captureIncomingPicReply(phoneFromKey(jid, msg.key) || '', text)
            .then((captured) => {
              if (captured) return
              // Pengecekan bot-paused sekarang di dalam handleIncomingMessage (leadBot.service.ts),
              // supaya pesan berformat template Brand tetap diproses meski nomor ini di-pause admin.
              handleIncomingMessage(this.id as BotId, jid, text).catch((err) => console.error(`WA[${this.id}] bot error:`, err))
            })
            .catch((err) => console.error(`WA[${this.id}] pic-reply capture error:`, err))
        }
      })

      // Nomor bot dimasukkan ke grup baru: langsung dicatat untuk auto-leave, tidak menunggu sinkron tiap jam
      sock.ev.on('groups.upsert', () => {
        if (myGeneration === this.generation && this.id === TAG_BOT) this.syncTags()
      })

      // Sinkron riwayat chat lama yang sudah ada di WhatsApp SEBELUM device ini ditautkan,
      // Baileys mengirim ini sekali (kadang dalam beberapa batch) setelah pairing sukses. Termasuk
      // grup sekarang, nama grup (subject) datang dari `chats`, BUKAN dari `contacts` (yang isinya
      // orang, bukan grup).
      sock.ev.on('messaging-history.set', ({ messages, contacts, chats }) => {
        if (myGeneration !== this.generation) return
        if (this.ephemeral || this.sendOnly) return
        const contactNames: Record<string, string> = {}
        const contactPhones: Record<string, string> = {}
        for (const c of contacts) {
          const name = c.name || c.notify
          if (c.id && name) contactNames[c.id] = name
          // c.id sering @lid, nomor asli ada di c.jid. Petakan dua-duanya supaya cocok dgn remoteJid pesan.
          const pn = digitsOf(c.jid?.split('@')[0])
          if (pn) {
            if (c.id) contactPhones[c.id] = pn
            if (c.lid) contactPhones[c.lid] = pn
          }
        }
        for (const c of chats) {
          if (c.id && c.name) {
            contactNames[c.id] = c.name
            if (c.id.endsWith('@g.us')) this.groupNames.set(c.id, c.name) // isi cache grup sekalian
          }
        }

        const entries = []
        for (const msg of messages) {
          const jid = msg.key.remoteJid
          if (!jid || jid === 'status@broadcast') continue
          const text = extractMessageText(msg)
          if (!text || !msg.key.id) continue
          const isGroup = jid.endsWith('@g.us')
          const seconds = typeof msg.messageTimestamp === 'number' ? msg.messageTimestamp : Number(msg.messageTimestamp) || 0
          if (!isGroup) {
            const pn = phoneFromKey(jid, msg.key)
            if (pn && !contactPhones[jid]) contactPhones[jid] = pn
          }
          entries.push({
            jid,
            direction: (msg.key.fromMe ? 'out' : 'in') as 'in' | 'out',
            text,
            messageId: msg.key.id,
            timestamp: seconds ? new Date(seconds * 1000) : new Date(),
            senderName: isGroup ? msg.pushName || undefined : undefined,
            senderPhone: isGroup ? participantPhoneFromKey(msg.key) : undefined,
          })
        }

        if (entries.length) {
          backfillHistory(this.id as BotId, entries, contactNames, contactPhones).catch((err) => console.error(`WA[${this.id}] history sync error:`, err))
        }
      })
    } finally {
      this.connecting = false
    }
  }

  async logout(): Promise<void> {
    this.stopTagSync()
    this.generation++ // socket lama (kalau masih ada event close/creds.update yang nyusul) langsung dianggap basi
    if (this.sock) {
      await this.sock.logout().catch((err) => console.error(`WA[${this.id}] logout() error:`, err))
    }
    this.sock = null
    // Hapus folder auth SEBELUM status jadi 'disconnected', supaya tidak ada window sempit di mana
    // klik Connect keburu jalan dan baca folder auth yang masih dalam proses dihapus.
    await fs.rm(this.authDir, { recursive: true, force: true }).catch((err) => console.error(`WA[${this.id}] rm auth dir error:`, err))
    this.status = 'disconnected'
    this.currentQr = null
    this.connectedNumber = null
  }

  private handleDevInvoiceMessages(messages: proto.IWebMessageInfo[]) {
    for (const msg of messages) {
      const jid = msg.key.remoteJid
      if (!jid?.endsWith('@g.us') || (msg.key.id && this.sentMessageIds.delete(msg.key.id))) continue
      const text = extractMessageText(msg)
      if (!text || !/^\/inv(oice)?\b/i.test(text.trim())) continue
      // Pesan lama yang dikirim ulang saat reconnect (append) jangan sampai bikin invoice dobel
      if (Date.now() / 1000 - Number(msg.messageTimestamp || 0) > 120) continue
      this.resolveGroupName(jid)
        .then(async (name) => {
          const ok = this.isInvoiceGroup(jid, name)
          console.log(`WA[${this.id}] /invoice di grup "${name ?? jid}" → ${ok ? 'diproses' : 'diabaikan (bukan grup invoice)'}`)
          if (ok) await this.replyInvoice(jid, text, msg)
        })
        .catch((err) => console.error(`WA[${this.id}] dev invoice error:`, err))
    }
  }

  private isInvoiceGroup(jid: string, name?: string): boolean {
    if (this.id === DEV_BOT) return DEV_INVOICE_GROUP_NAMES.includes(name?.trim().toLowerCase() ?? '')
    if (this.id !== 'partnership') return false
    if (INVOICE_GROUP_JID) return jid === INVOICE_GROUP_JID
    return name?.trim().toLowerCase() === INVOICE_GROUP_NAME
  }

  private tagIO(): TagBotIO {
    return {
      sock: this.sock!,
      send: async (jid, text, mentions) => {
        if (!this.sock || this.status !== 'connected') return
        const sent = await this.sock.sendMessage(jid, { text, mentions })
        this.trackSent(sent)
        this.recordOut(jid, text, sent?.key.id)
      },
    }
  }

  /** Command tag cuma dijalankan nomor yang dipilih untuk grup itu; `!autoleave` tetap milik bot community (auto-leave) */
  private maybeTag(msg: proto.IWebMessageInfo, text: string) {
    const jid = msg.key.remoteJid!
    isTagBotFor(jid, this.id)
      .then((mine) => { if (mine || (this.id === TAG_BOT && /^!autoleave\b/.test(text.trim()))) return handleTagCommand(this.tagIO(), msg, text) })
      .catch((err) => console.error(`WA[${this.id}] tag check error:`, err))
  }

  private handleTagMessages(messages: proto.IWebMessageInfo[]) {
    for (const msg of messages) {
      const jid = msg.key.remoteJid
      if (!jid?.endsWith('@g.us')) continue
      const text = extractMessageText(msg)
      if (!text) continue
      if (msg.key.fromMe && msg.key.id && this.sentMessageIds.delete(msg.key.id)) continue
      learnParticipant(msg.key)
      if (text.startsWith('!')) this.maybeTag(msg, text)
    }
  }

  private startTagSync() {
    this.stopTagSync()
    this.syncTags()
    this.tagSyncTimer = setInterval(() => this.syncTags(), TAG_SYNC_INTERVAL_MS)
  }

  private syncTags() {
    if (!this.sock || this.status !== 'connected') return
    syncTagGroups(this.tagIO()).catch((err) => console.error(`WA[${this.id}] tag group sync error:`, err))
  }

  private stopTagSync() {
    if (this.tagSyncTimer) clearInterval(this.tagSyncTimer)
    this.tagSyncTimer = null
  }

  /** `/invoice` di grup Invoice Maker → simpan Document invoice di web, balas PDF + link preview (quote pesan asal, seperti bot-cashflow) */
  private async replyInvoice(jid: string, text: string, quoted: proto.IWebMessageInfo): Promise<void> {
    let reply: Awaited<ReturnType<typeof handleInvoiceCommand>>
    try {
      reply = await handleInvoiceCommand(text, participantPhoneFromKey(quoted.key) || jid)
    } catch (err) {
      console.error(`WA[${this.id}] invoice bot error:`, err)
      reply = { text: '❌ Error saat memproses invoice. Coba lagi.' }
    }
    if (!reply || !this.sock || this.status !== 'connected') return
    const sent = reply.pdf
      ? await this.sock.sendMessage(jid, { document: reply.pdf, mimetype: 'application/pdf', fileName: reply.fileName, caption: reply.text }, { quoted })
      : await this.sock.sendMessage(jid, { text: reply.text }, { quoted })
    this.trackSent(sent)
    this.recordOut(jid, reply.text, sent?.key.id)
  }

  /** Balasan langsung bot percakapan (leadBot.service), bypass queue karena ini interaktif, bukan notifikasi batch */
  async sendDirect(to: string, text: string): Promise<void> {
    if (!this.sock || this.status !== 'connected') return
    try {
      const sent = await this.sock.sendMessage(toJid(to), { text })
      this.trackSent(sent)
      this.recordOut(to, text, sent?.key.id)
    } catch (err) {
      console.error(`WA[${this.id}] sendDirect error:`, err)
    }
  }

  /** Balasan manual admin dari inbox dashboard, error dilempar balik ke route (biar admin tahu kalau gagal). */
  async sendManual(jid: string, text: string): Promise<void> {
    if (!this.sock || this.status !== 'connected') throw new Error('WhatsApp belum terhubung')
    const sent = await this.sock.sendMessage(toJid(jid), { text })
    this.trackSent(sent)
    if (!this.ephemeral) await recordOutgoingMessage(this.id as BotId, jid, text, { messageId: sent?.key.id || undefined })
  }

  private recordOut(to: string, text: string, messageId?: string | null) {
    if (this.ephemeral || this.sendOnly) return
    recordOutgoingMessage(this.id as BotId, to, text, { messageId: messageId || undefined }).catch((err) => console.error(`WA[${this.id}] save outgoing error:`, err))
  }

  private async updateLog(logId: string, patch: Partial<MemLog>) {
    if (!this.ephemeral) { await WaMessageLog.findByIdAndUpdate(logId, patch); return }
    const log = this.memLogs.find((l) => l._id === logId)
    if (log) Object.assign(log, patch)
  }

  /** Grup yang diikuti nomor ini, langsung dari WhatsApp (termasuk grup yang belum pernah ada pesan masuk) */
  async listGroups(): Promise<{ jid: string; name: string }[]> {
    if (!this.sock || this.status !== 'connected') return []
    const groups = await this.sock.groupFetchAllParticipating()
    // Induk Community (isCommunity) namanya sama dengan grup pengumumannya tapi pesan ke situ tidak muncul di mana pun
    return Object.values(groups).filter((g) => !g.isCommunity).map((g) => ({ jid: g.id, name: g.subject })).sort((a, b) => a.name.localeCompare(b.name))
  }

  enqueue(logId: string, to: string, payload: string, queuedAt = Date.now(), fallback?: WaBotKey, mentionAll?: boolean) {
    if (this.queuedIds.has(logId)) return
    this.queuedIds.add(logId)
    this.queue.push({ logId, to, payload, queuedAt, fallback: fallback !== this.id ? fallback : undefined, mentionAll })
    this.processQueue().catch(() => {})
  }

  /** Semua anggota grup, atau undefined kalau bot ini bukan admin grup itu (tag @all cuma dipakai di grup yang Azera admin) */
  private async adminGroupMembers(jid: string): Promise<string[] | undefined> {
    if (!jid.endsWith('@g.us') || !this.sock?.user) return undefined
    const { participants } = await this.sock.groupMetadata(jid)
    const me = [this.sock.user.id, this.sock.user.lid].filter(Boolean).map((j) => jidNormalizedUser(j!))
    const isAdmin = participants.some((p) => p.admin && [p.id, p.jid, p.lid].some((j) => j && me.includes(jidNormalizedUser(j))))
    return isAdmin ? participants.map((p) => p.id) : undefined
  }

  /** Log berstatus 'queued' milik bot ini di DB (antrean yang hilang saat restart) masuk lagi ke antrean memori. */
  private async recoverQueue() {
    if (this.ephemeral) return
    const since = new Date(Date.now() - PACE.staleMs)
    const pending = await WaMessageLog.find({ bot: this.id, status: 'queued', $or: [{ queuedAt: { $gte: since } }, { queuedAt: { $exists: false }, createdAt: { $gte: since } }] })
      .sort({ createdAt: 1 }).select('to payload queuedAt createdAt fallbackBot mentionAll')
    for (const l of pending) this.enqueue(l._id.toString(), l.to, l.payload, (l.queuedAt ?? l.createdAt).getTime(), (l.fallbackBot as WaBotKey | undefined) || undefined, l.mentionAll)
    if (pending.length) console.log(`WA[${this.id}] lanjutkan ${pending.length} pesan antre`)
  }

  private async handOffToFallback() {
    const moving = this.queue.filter((q) => q.fallback && isBotConnected(q.fallback))
    for (const item of moving) {
      this.queue.splice(this.queue.indexOf(item), 1)
      this.queuedIds.delete(item.logId)
      await this.updateLog(item.logId, { bot: item.fallback, error: `${this.id} tidak tersambung, dialihkan ke ${item.fallback}` } as Partial<MemLog>)
      getBot(item.fallback!).enqueue(item.logId, item.to, item.payload, item.queuedAt, undefined, item.mentionAll)
    }
  }

  private async processQueue() {
    if (this.processing) return
    this.processing = true
    try {
      while (this.queue.length) {
        // Terputus: berhenti (pesan TETAP di antrean), dilanjut otomatis saat connection 'open'. Pesan yang
        // punya pengirim backup yang sedang tersambung dipindah ke sana supaya tidak menunggu.
        if (!this.sock || this.status !== 'connected') { await this.handOffToFallback(); return }
        const item = this.queue[0]
        if (Date.now() - item.queuedAt > PACE.staleMs) {
          await this.updateLog(item.logId, { status: 'failed', error: 'Kedaluwarsa: antre lebih dari 24 jam' })
        } else {
          try {
            const mentions = item.mentionAll ? await this.adminGroupMembers(item.to) : undefined
            const sent = await this.sock.sendMessage(toJid(item.to), mentions ? { text: `${item.payload}\n\n@all`, mentions } : { text: item.payload })
            this.trackSent(sent)
            await this.updateLog(item.logId, { status: 'sent', sentAt: new Date() })
            this.recordOut(item.to, item.payload, sent?.key.id)
          } catch (err) {
            // Detail error kirim (stack = query WA mana yang ditolak, data = kode error WA) supaya bisa dilacak dari docker logs
            console.error(`WA[${this.id}] send failed to ${item.to}:`, (err as Error)?.stack, JSON.stringify((err as { data?: unknown; output?: unknown })?.data ?? (err as { output?: unknown })?.output ?? null))
            // ponytail: diagnosa sementara bad-request 1:1 (perangkat mana yang kuncinya ditolak), hapus setelah ketemu
            try {
              const sock = this.sock as unknown as { getUSyncDevices?: (j: string[], c: boolean, i: boolean) => Promise<unknown>; user?: { id: string } }
              const s2 = sock as typeof sock & { assertSessions?: (j: string[], force: boolean) => Promise<boolean> }
              if (sock?.getUSyncDevices && sock.user) {
                const devs = await sock.getUSyncDevices([sock.user.id, toJid(item.to)], false, true) as { user: string; device?: number }[]
                const me = sock.user.id.split(':')[0]
                const jids = [`${toJid(item.to).split('@')[0]}@s.whatsapp.net`, `${me}@s.whatsapp.net`, ...devs.map((d) => `${d.user}:${d.device}@s.whatsapp.net`)]
                for (const j of jids) {
                  try { await s2.assertSessions?.([j], true); console.error(`WA[${this.id}] key ok ${j}`) } catch (e) { console.error(`WA[${this.id}] key FAIL ${j} ${(e as Error).message}`) }
                }
              }
            } catch (e) { console.error(`WA[${this.id}] devices lookup failed`, (e as Error).message) }
            // Putus di tengah kirim: biarkan di antrean, coba lagi saat tersambung (atau langsung ke backup)
            if (this.status !== 'connected' && !item.fallback) return
            if (item.fallback) {
              // Gagal lewat pengirim utama: pindah SEKALI ke pengirim backup (pengaturan per campaign)
              const note = `Gagal via ${this.id}: ${(err as Error).message}. Dialihkan ke ${item.fallback}`
              await this.updateLog(item.logId, { bot: item.fallback, error: note } as Partial<MemLog>)
              getBot(item.fallback).enqueue(item.logId, item.to, item.payload, item.queuedAt, undefined, item.mentionAll)
            } else {
              await this.updateLog(item.logId, { status: 'failed', error: (err as Error).message })
            }
          }
          this.sentInBurst++
        }
        this.queue.shift()
        this.queuedIds.delete(item.logId)
        if (!this.queue.length) break
        const rest = this.sentInBurst >= PACE.burst
        if (rest) this.sentInBurst = 0
        await new Promise((r) => setTimeout(r, rest ? randBetween(PACE.restMinMs, PACE.restMaxMs) : randBetween(PACE.minGapMs, PACE.maxGapMs)))
      }
    } finally {
      this.processing = false
    }
  }
}

const bots = new Map<WaBotKey, WaBot>([...BOT_IDS, DEV_BOT].map((id) => [id, new WaBot(id)]))
/** Bot tetap (partnership/creator/developer) atau sesi WA admin (dibuat saat pertama dipakai) */
function getBot(id: WaBotKey): WaBot {
  let bot = bots.get(id)
  if (!bot) { bot = new WaBot(id); bots.set(id, bot) }
  return bot
}
export const isBotConnected = (id: WaBotKey) => getBot(id).getStatus().status === 'connected'

/** Bot yang boleh dipakai/tampil di proses ini, bot developer cuma ada di backend lokal */
export function visibleBots(): WaBotKey[] {
  return [...BOT_IDS, ...(devBotEnabled ? [DEV_BOT] : [])]
}

/** Nomor platform yang sedang tersambung (bot tetap + sesi WA admin), kandidat tag bot */
export function connectedBots(): WaBotKey[] {
  return [...bots.keys()].filter((id) => (id !== DEV_BOT || devBotEnabled) && isBotConnected(id))
}

export function listGroups(botId: WaBotKey) {
  return getBot(botId).listGroups()
}

export function getDevLogs(): MemLog[] {
  return getBot(DEV_BOT).memLogs
}

export function getWaStatus(botId: WaBotKey) {
  return getBot(botId).getStatus()
}

export function getWaQr(botId: WaBotKey) {
  return getBot(botId).getQr()
}

export function connectWhatsApp(botId: WaBotKey): Promise<void> {
  return getBot(botId).connect()
}

export function connectAllBots(): void {
  // Lokal: cuma bot developer, bot production tidak pernah disambung dari backend lokal
  for (const id of devBotEnabled ? [DEV_BOT] : BOT_IDS) {
    getBot(id).connect().catch((err) => console.error(`WA[${id}] connect error:`, err))
  }
  // Sesi WA admin yang pernah di-pairing (folder auth ada) ikut tersambung lagi setelah restart
  if (devBotEnabled) return
  fs.readdir(AUTH_ROOT).then((dirs) => {
    for (const id of dirs.filter(isAdminBotId)) getBot(id).connect().catch((err) => console.error(`WA[${id}] connect error:`, err))
  }).catch(() => undefined)
}

export function logoutWhatsApp(botId: WaBotKey): Promise<void> {
  return getBot(botId).logout()
}

export function sendDirectMessage(botId: BotId, to: string, text: string): Promise<void> {
  return getBot(botId).sendDirect(to, text)
}

export function sendManualReply(botId: BotId, jid: string, text: string): Promise<void> {
  return getBot(botId).sendManual(jid, text)
}

function extractMessageText(msg: proto.IWebMessageInfo): string | null {
  const m = msg.message
  if (!m) return null
  return m.conversation || m.extendedTextMessage?.text || m.buttonsResponseMessage?.selectedDisplayText || null
}

function digitsOf(s?: string | null): string | undefined {
  const d = (s || '').replace(/\D/g, '')
  return d.length >= 8 ? d : undefined
}

// WhatsApp generasi baru pakai remoteJid @lid (ID anonim, bukan nomor). Nomor asli lawan bicara
// ada di key.senderPn. Kalau remoteJid sendiri sudah @s.whatsapp.net, itu langsung nomornya.
function phoneFromKey(remoteJid: string, key: proto.IMessageKey & { senderPn?: string | null }): string | undefined {
  if (remoteJid.endsWith('@s.whatsapp.net')) return digitsOf(remoteJid.split('@')[0])
  return digitsOf(key.senderPn?.split('@')[0])
}

// Sama seperti phoneFromKey, tapi untuk PENGIRIM DI DALAM GRUP, remoteJid pesan grup adalah jid
// grupnya sendiri, bukan pengirim, jadi identitas pengirim harus dari key.participant (bisa juga @lid)
// + key.participantPn sebagai nomor aslinya.
function participantPhoneFromKey(key: proto.IMessageKey & { participantPn?: string | null }): string | undefined {
  const participant = key.participant
  if (!participant) return undefined
  if (participant.endsWith('@s.whatsapp.net')) return digitsOf(participant.split('@')[0])
  return digitsOf(key.participantPn?.split('@')[0])
}

// `to` bisa berupa nomor HP biasa (dikirim 1:1) ATAU JID grup WhatsApp (mis. "12036301234567890@g.us")
// yang sudah disimpan apa adanya di field tujuan (misal Brand.whatsapp), kalau sudah mengandung "@"
// dianggap JID lengkap dan dipakai langsung, supaya broadcast/report bisa diarahkan ke grup.
// Nomor lokal "08xx" → "628xx": JID WhatsApp wajib kode negara, kalau tidak sendMessage cuma "Timed Out".
// Placeholder import ("import-fdf6…") / "-" ditolak, kalau cuma diambil digitnya, bisa nyasar ke nomor acak.
function toJid(to: string): string {
  if (to.includes('@')) return to
  const digits = to.replace(/\D/g, '').replace(/^0/, '62')
  if (/[a-z]/i.test(to) || digits.length < 10) throw new Error(`Nomor WA tidak valid: ${to}`)
  return `${digits}@s.whatsapp.net`
}

export async function enqueueWaMessage(opts: {
  tenantId: string
  trigger: WaTrigger
  to: string
  payload: string
  campaignId?: string
  creatorId?: string
  /** Override tujuan bot, hanya dipakai test-send; trigger lain diarahkan otomatis lewat audience template. */
  bot?: WaBotKey
  /** Tujuan grup: mention semua anggota (lihat QueueItem.mentionAll) */
  mentionAll?: boolean
  /** Pengirim dipilih admin di modal konfirmasi (menggantikan pengaturan pengirim campaign); toggle automation tetap berlaku */
  sender?: WaBotKey
}) {
  if (devBotEnabled) {
    // Lokal: tanpa WaMessageLog di DB production, apa pun trigger/bot-nya keluar lewat nomor developer
    const dev = getBot(DEV_BOT)
    const log: MemLog = { _id: randomUUID(), bot: DEV_BOT, trigger: opts.trigger, to: opts.to, payload: opts.payload, status: 'queued', createdAt: new Date() }
    dev.memLogs.unshift(log)
    dev.memLogs.splice(100)
    dev.enqueue(log._id, opts.to, opts.payload, Date.now(), undefined, opts.mentionAll)
    return log
  }
  const audienceBot = audienceToBot[DEFAULT_TEMPLATES[opts.trigger].audience]
  let botId: WaBotKey = opts.bot ?? opts.sender ?? audienceBot
  let fallback: WaBotKey | undefined
  // Pengirim per tindakan bot diatur di campaign (WA Azera atau WA admin, utama + backup)
  if (!opts.bot && !opts.sender && opts.campaignId) {
    const route = await campaignSender(opts.campaignId, opts.trigger, audienceBot)
    if (route) {
      // Utama sedang tidak tersambung tapi backup tersambung: langsung lewat backup, tidak menunggu
      if (route.backup && !isBotConnected(route.primary) && isBotConnected(route.backup)) botId = route.backup
      else { botId = route.primary; fallback = route.backup }
    }
  }
  // Test-send (opts.bot) tidak ikut toggle, dipakai cek pairing walau semua automation dimatikan.
  const skipped = !opts.bot && !(await isTriggerEnabled(opts.tenantId, opts.trigger))
  const log = await WaMessageLog.create({
    tenantId: opts.tenantId,
    bot: botId,
    trigger: opts.trigger,
    to: opts.to,
    payload: opts.payload,
    campaignId: opts.campaignId,
    creatorId: opts.creatorId,
    fallbackBot: fallback,
    mentionAll: opts.mentionAll || undefined,
    status: skipped ? 'skipped' : 'queued',
    ...(skipped ? { error: 'Automation dimatikan di Template Pesan' } : { queuedAt: new Date() }),
  })
  if (!skipped) getBot(botId).enqueue(log._id.toString(), opts.to, opts.payload, Date.now(), fallback, opts.mentionAll)
  return log
}

/** Pengirim yang dipakai untuk trigger ini kalau admin tidak memilih lain (default modal konfirmasi) */
export async function defaultSender(trigger: WaTrigger, campaignId?: string): Promise<WaBotKey> {
  const audienceBot = audienceToBot[DEFAULT_TEMPLATES[trigger].audience]
  const route = campaignId ? await campaignSender(campaignId, trigger, audienceBot) : null
  return route?.primary ?? audienceBot
}

/** Pengirim dari body request (modal konfirmasi): cuma bot yang memang tampil di daftar pengirim */
export const parseSender = (v: unknown): WaBotKey | undefined =>
  typeof v === 'string' && (visibleBots() as string[]).includes(v) ? (v as WaBotKey) : undefined

/** 'azera' = bot bawaan sesuai audience (creator → WA community/creator, client → partnership) */
export const AZERA_SENDER = 'azera'
const senderToBot = (v: unknown, audienceBot: BotId): WaBotKey | undefined =>
  v === AZERA_SENDER ? audienceBot : typeof v === 'string' && isAdminBotId(v) ? v : undefined

async function campaignSender(campaignId: string, trigger: WaTrigger, audienceBot: BotId): Promise<{ primary: WaBotKey; backup?: WaBotKey } | null> {
  // Import dinamis: model campaign → ... → baileys (hindari import melingkar saat load)
  const { default: Campaign } = await import('../modules/campaigns/campaign.model')
  const c = await Campaign.findById(campaignId).select('waSenders').lean().catch(() => null)
  const set = (c?.waSenders as Record<string, { primary?: string; backup?: string }> | undefined)?.[trigger]
  const primary = senderToBot(set?.primary, audienceBot)
  if (!primary) return null
  const backup = senderToBot(set?.backup, audienceBot)
  return { primary, backup: backup && backup !== primary ? backup : undefined }
}
