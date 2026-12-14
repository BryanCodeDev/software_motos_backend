const db = require('../../config/db'); // eslint-disable-line no-unused-vars
const emailService = require('../email/email.service');
const config = require('../../config');

const { renderBase, escapeHtml, multiline } = emailService;

/* Quita saltos de línea para que nadie inyecte cabeceras en el asunto. */
const oneLine = (value) => String(value || '').replace(/[\r\n]+/g, ' ').trim();

const sendContactEmail = async ({ name, email, subject, message }) => {
  const supportEmail = config.company.email;
  const replyTo = email;

  if (!supportEmail) {
    return {
      provider: 'resend',
      sent: false,
      error: 'COMPANY_EMAIL no configurado. Define la variable de entorno COMPANY_EMAIL para recibir mensajes de contacto.',
    };
  }

  const cleanSubject = oneLine(subject);

  return emailService.send({
    from: config.resend.from,
    to: supportEmail,
    subject: `[Contacto] ${cleanSubject}`,
    replyTo,
    html: renderBase({
      title: 'Nuevo mensaje de contacto',
      preheader: `${oneLine(name)}: ${cleanSubject}`,
      icon: '✉︎',
      // Todo lo que escribe el visitante se escapa: el formulario es público.
      body: `
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:0 0 20px;background:#FFF1F2;border:1px solid #F3D5DB;border-radius:12px;">
          <tr><td style="padding:18px 20px;">
            <div style="font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#737373;">Nombre</div>
            <div style="margin:3px 0 14px;font-size:16px;font-weight:600;color:#171717;">${escapeHtml(name)}</div>
            <div style="font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#737373;">Correo</div>
            <div style="margin:3px 0 14px;font-size:16px;font-weight:600;"><a href="mailto:${escapeHtml(email)}" style="color:#9F1239;text-decoration:underline;">${escapeHtml(email)}</a></div>
            <div style="font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#737373;">Asunto</div>
            <div style="margin:3px 0 0;font-size:16px;font-weight:600;color:#171717;">${escapeHtml(cleanSubject)}</div>
          </td></tr>
        </table>
        <div style="font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#737373;margin:0 0 8px;">Mensaje</div>
        <div style="margin:0 0 8px;padding:16px 18px;background:#ffffff;border:1px solid #F3D5DB;border-left:4px solid #9F1239;border-radius:8px;font-size:15px;line-height:1.65;color:#171717;">${multiline(message)}</div>
      `,
      buttonUrl: `mailto:${encodeURIComponent(oneLine(email))}?subject=${encodeURIComponent(`Re: ${cleanSubject}`)}`,
      buttonText: 'Responder',
      note: 'Enviado desde el formulario de contacto.',
      replyable: true,
    }),
    text: `
Nuevo mensaje de contacto de Tu QR te Cuida

Nombre: ${oneLine(name)}
Correo: ${oneLine(email)}
Asunto: ${cleanSubject}

Mensaje:
${message}

---
Enviado desde el formulario de contacto de Tu QR te Cuida.
    `,
  });
};

module.exports = {
  sendContactEmail,
};