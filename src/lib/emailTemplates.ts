function escape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Kerangka email bermerek AzeraKOL, isi `body` sudah HTML aman (escape di pemanggil). */
function layout(body: string): string {
  return `
  <div style="font-family: 'Segoe UI', Arial, sans-serif; background: #f8f9ff; padding: 32px 16px;">
    <div style="max-width: 480px; margin: 0 auto; background: white; border-radius: 20px; overflow: hidden; box-shadow: 0 4px 24px rgba(0,0,0,0.06);">
      <div style="background: linear-gradient(135deg, #6728e4, #814bfe); padding: 28px;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse: collapse;">
          <tr>
            <td style="width: 36px; padding-right: 10px;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="36" height="36" style="background: white; border-radius: 50%; text-align: center;">
                <tr><td align="center" valign="middle">
                  <img src="https://azerakol.id/logo-transparent.png" alt="AzeraKOL" width="22" height="22" style="display: block; margin: 0 auto;" />
                </td></tr>
              </table>
            </td>
            <td style="vertical-align: middle;">
              <span style="font-weight: 900; font-size: 1.3rem; color: white; letter-spacing: -0.02em;">AZERAKOL</span>
            </td>
          </tr>
        </table>
      </div>
      <div style="padding: 32px 28px;">
        ${body}
        <p style="margin: 24px 0 0; font-size: 0.85rem; color: #8a8a99;">
          Email ini dikirim otomatis, tidak perlu dibalas.
        </p>
      </div>
    </div>
  </div>`
}

const P = 'margin: 0 0 16px; font-size: 0.95rem; color: #464652; line-height: 1.7;'

/** Isi template pesan (format WA: *tebal*, baris baru, link) jadi email bermerek. Dipakai notifikasi creator
 * yang dulu lewat WA (reminder, brief, pembayaran), supaya wording tetap bisa diedit di Template Pesan. */
export function textEmail(subject: string, text: string): { subject: string; html: string } {
  const body = escape(text)
    .replace(/\*([^*\n]+)\*/g, '<strong>$1</strong>')
    .replace(/https?:\/\/[^\s<"]+/g, (u) => `<a href="${u}" style="color: #6728e4;">${u}</a>`)
    .replace(/\n/g, '<br>')
  return { subject, html: layout(`<p style="${P}">${body}</p>`) }
}

/** AD-49 follow-up: konfirmasi ke email creator setelah submit form /kol/register. */
export function creatorRegistrationEmail(name: string): { subject: string; html: string } {
  return {
    subject: 'Pendaftaran KOL Kamu Sudah Kami Terima | AzeraKOL',
    html: layout(`
        <h1 style="margin: 0 0 12px; font-size: 1.25rem; color: #191c20;">Halo, ${escape(name)}! 👋</h1>
        <p style="${P}">Terima kasih sudah mendaftar sebagai creator di AzeraKOL Network. Profil kamu sedang kami review.</p>
        <p style="${P}">Tim AzeraKOL akan menghubungi kamu lewat WhatsApp kalau profil kamu cocok dengan campaign yang sedang berjalan.</p>`),
  }
}

/** Creator diterima di campaign, berisi magic link portal (tabel progress campaign). */
export function creatorAcceptedEmail(name: string, campaign: string, portalLink: string, groupLink?: string, accounts: string[] = []): { subject: string; html: string } {
  return {
    subject: `Selamat, kamu diterima di campaign ${campaign} | AzeraKOL`,
    html: layout(`
        <h1 style="margin: 0 0 12px; font-size: 1.25rem; color: #191c20;">Selamat, ${escape(name)}! 🎉</h1>
        <p style="${P}">Kamu diterima untuk campaign <strong>${escape(campaign)}</strong>.</p>
        ${accounts.length ? `<p style="${P}">Akun yang lolos:<br>${accounts.map(escape).join('<br>')}</p>` : ''}
        <p style="${P}">Update progress campaign kamu (link draft, link posting, insight) langsung di tabel lewat tombol di bawah. Simpan link ini ya, jangan dibagikan ke orang lain.</p>
        <p style="margin: 0 0 20px;"><a href="${escape(portalLink)}" style="display: inline-block; background: #6728e4; color: white; text-decoration: none; font-weight: 700; padding: 12px 22px; border-radius: 999px;">Buka Dashboard Campaign</a></p>
        ${groupLink ? `<p style="${P}">Gabung grup WA campaign: <a href="${escape(groupLink)}" style="color: #6728e4;">${escape(groupLink)}</a></p>` : ''}`),
  }
}

/** Link Komunitas WhatsApp AzeraKOL, dikirim ke creator yang profilnya disetujui (menu Creator). */
export const CREATOR_COMMUNITY_LINK = 'https://chat.whatsapp.com/HWX9FvHpIpKF57aFLog1Kx'

/** Menu Creator: profil lolos kurasi + ajakan join komunitas. */
export function creatorProfileApprovedEmail(name: string): { subject: string; html: string } {
  return {
    subject: 'Selamat, kamu lolos kurasi creator AzeraKOL! 🎉',
    html: layout(`
        <h1 style="margin: 0 0 12px; font-size: 1.25rem; color: #191c20;">Halo Kak ${escape(name)}! 🎉</h1>
        <p style="${P}">Selamat, profil Kakak sudah <strong>lolos kurasi</strong> dan resmi bergabung sebagai creator AzeraKOL! 🥳</p>
        <p style="${P}">Yuk join Komunitas WhatsApp AzeraKOL supaya Kakak nggak ketinggalan info campaign terbaru, tips konten, dan kabar dari tim kami.</p>
        <p style="margin: 0 0 20px;"><a href="${CREATOR_COMMUNITY_LINK}" style="display: inline-block; background: #6728e4; color: white; text-decoration: none; font-weight: 700; padding: 12px 22px; border-radius: 999px;">Gabung Komunitas WhatsApp</a></p>
        <p style="${P}">Sampai ketemu di komunitas ya, Kak! 💜</p>`),
  }
}

/** Menu Creator: profil belum cocok, dikabari kalau ada campaign yang pas (tanpa link komunitas). */
export function creatorProfileRejectedEmail(name: string): { subject: string; html: string } {
  return {
    subject: 'Terima kasih sudah mendaftar di AzeraKOL',
    html: layout(`
        <h1 style="margin: 0 0 12px; font-size: 1.25rem; color: #191c20;">Halo Kak ${escape(name)} 😊</h1>
        <p style="${P}">Terima kasih banyak sudah mendaftar sebagai creator di AzeraKOL. Setelah kami review, untuk saat ini profil Kakak belum sesuai dengan kebutuhan campaign yang sedang berjalan.</p>
        <p style="${P}">Tapi jangan khawatir ya, Kak! Data Kakak tetap kami simpan. Kalau nanti ada campaign yang cocok dengan profil Kakak, tim kami akan langsung mengabari. 🙏</p>
        <p style="${P}">Terima kasih dan sukses selalu untuk kontennya! 💜</p>`),
  }
}
