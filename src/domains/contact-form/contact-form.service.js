const db = require('../../config/db');
const emailService = require('../email/email.service');
const config = require('../../config');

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

  return emailService.send({
    from: config.resend.from,
    to: supportEmail,
    subject: `[Contacto] ${subject}`,
    replyTo,
    html: renderBase({
      title: 'Nuevo mensaje de contacto — Tu QR te Cuida',
      body: `
        <table style="width: 100%; border-collapse: collapse; margin-bottom: 24px;">
          <tr>
            <td style="padding: 8px 0; color: #94a3b8; font-size: 14px;">Nombre</td>
            <td style="padding: 8px 0; font-weight: 600; color: #ffffff;">${name}</td>
          </tr>
          <tr>
            <td style="padding: 8px 0; color: #94a3b8; font-size: 14px;">Correo</td>
            <td style="padding: 8px 0; font-weight: 600; color: #ffffff;"><a href="mailto:${email}" style="color: #22d3ee; text-decoration: underline;">${email}</a></td>
          </tr>
          <tr>
            <td style="padding: 8px 0; color: #94a3b8; font-size: 14px;">Asunto</td>
            <td style="padding: 8px 0; font-weight: 600; color: #ffffff;">${subject}</td>
          </tr>
        </table>
        <div style="background: #16213e; border-radius: 8px; padding: 16px; border: 1px solid #1e293b;">
          <p style="color: #94a3b8; font-size: 14px; margin-top: 0; margin-bottom: 12px;">Mensaje:</p>
          <p style="color: #e8eef5; font-size: 15px; line-height: 1.6; margin: 0;">${message}</p>
        </div>
        <p style="margin-top: 24px; color: #64748b; font-size: 13px;">
          Este mensaje fue enviado desde el formulario de contacto de Tu QR te Cuida.
        </p>
      `,
    }),
    text: `
Nuevo mensaje de contacto de Tu QR te Cuida

Nombre: ${name}
Correo: ${email}
Asunto: ${subject}

Mensaje:
${message}

---
Este mensaje fue enviado desde el formulario de contacto de Tu QR te Cuida.
    `,
  });
};

module.exports = {
  sendContactEmail,
};
