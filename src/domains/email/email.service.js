const { Resend } = require('resend');
const config = require('../../config');
const db = require('../../config/db');

let resend = null;
if (config.resend.apiKey) {
  resend = new Resend(config.resend.apiKey);
}

const send = async ({ to, subject, html, text, from, replyTo }) => {
  if (!resend) {
    // eslint-disable-next-line no-console
    console.warn(
      '[EMAIL] Resend no configurado. Correo no enviado:',
      subject,
      'para',
      to
    );
    return { provider: 'resend', sent: false, reason: 'not_configured' };
  }

  try {
    const response = await resend.emails.send({
      from: from || config.resend.from,
      to,
      subject,
      html,
      text,
      ...(replyTo ? { replyTo } : {}),
    });
    return { provider: 'resend', sent: true, id: response.data && response.data.id };
  } catch (error) {
    return { provider: 'resend', sent: false, error: error.message };
  }
};

/*
 * Envío idempotente de correo de pedido. Evita duplicados consultando email_log:
 * si ya existe un registro 'sent' para la misma orden y tipo, se omite el envío.
 * Nunca bloquea al llamante: devuelve el resultado aunque Resend falle.
 */
const sendOrderEmail = async ({
  orderId,
  userId,
  type,
  to,
  subject,
  html,
  text,
}) => {
  try {
    const existing = await db.query(
      `SELECT id FROM email_log
       WHERE order_id = ? AND type = ? AND status = 'sent'
       ORDER BY created_at DESC LIMIT 1`,
      [orderId, type]
    );
    if (existing.length > 0) {
      return { provider: 'resend', sent: true, skipped: true, reason: 'duplicate' };
    }
  } catch {
    // Si la tabla aún no existe, continuar con el envío normal.
  }

  const result = await send({ to, subject, html, text });
  const status = result.sent ? 'sent' : 'failed';
  try {
    await db.query(
      `INSERT INTO email_log
        (order_id, user_id, type, to_email, subject, provider, provider_id, status, error, sent_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        orderId || null,
        userId || null,
        type,
        to,
        subject,
        result.provider || 'resend',
        result.id || null,
        status,
        result.error || null,
        result.sent ? new Date().toISOString().slice(0, 19).replace('T', ' ') : null,
      ]
    );
  } catch {
    // No bloquear el resultado del envío si falla el registro de log.
  }
  return result;
};

/* ------------------------------------------------------------------ */
/* Plantilla visual                                                    */
/* Misma identidad que el sitio: borgoña, rosa suave, grafito y blanco. */
/* Solo tablas y estilos en línea: es lo que soportan Gmail y Outlook.  */
/* ------------------------------------------------------------------ */

// Ajusta estos tonos a los de tu tailwind.config (brand-900 / 800 / 500 / 50).
const C = {
  dark: '#4C0519', // brand-900
  mid: '#881337', // brand-800
  main: '#9F1239', // brand-500 (borgoña)
  soft: '#FFF1F2', // brand-50 (rosa suave)
  line: '#F3D5DB', // bordes
  page: '#F7ECEE', // fondo de la página
  text: '#171717', // grafito
  muted: '#525252',
  faint: '#737373',
  white: '#FFFFFF',
};
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

/* Todo dato que viene de un usuario o de un pedido se escapa antes de ir al HTML. */
const escapeHtml = (value) =>
  String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/* Texto con saltos de línea → HTML seguro. */
const multiline = (value) => escapeHtml(value).replace(/\r?\n/g, '<br>');

/* Solo enlaces http(s) y mailto; evita esquemas como javascript:. */
const safeUrl = (url) => {
  const value = String(url || '').trim();
  return /^(https?:\/\/|mailto:)/i.test(value) ? value : null;
};

const money = (amount, currency) => {
  const code = currency || 'COP';
  const n = Number(amount);
  if (!Number.isFinite(n)) { return `${amount} ${code}`; }
  try {
    return new Intl.NumberFormat('es-CO', { style: 'currency', currency: code, maximumFractionDigits: 0 }).format(n);
  } catch {
    return `${n} ${code}`;
  }
};

const STATUS_LABELS = {
  pending_confirmation: 'Por confirmar',
  pending_payment: 'Pago pendiente',
  paid: 'Pagado',
  preparing: 'En preparación',
  shipped: 'Enviado',
  delivered: 'Entregado',
  cancelled: 'Cancelado',
  refund_requested: 'Reembolso solicitado',
  refunded: 'Reembolsado',
};
const statusLabel = (s) => STATUS_LABELS[s] || s || '—';

const appName = () => config.appName || 'Tu QR te Cuida';

/* Tarjeta de datos clave: [[etiqueta, valor], ...]. Los valores se escapan aquí. */
const detailsTable = (rows) => {
  const list = (rows || []).filter(([, v]) => v !== undefined && v !== null && v !== '');
  if (!list.length) { return ''; }
  const cells = list
    .map(
      ([label, value], i) => `
        <tr>
          <td style="padding:${i === 0 ? '0' : '12px'} 0 ${i === list.length - 1 ? '0' : '12px'};${i > 0 ? `border-top:1px solid ${C.line};` : ''}">
            <div style="font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:${C.faint};">${escapeHtml(label)}</div>
            <div style="margin-top:3px;font-size:16px;font-weight:600;color:${C.text};word-break:break-word;">${escapeHtml(value)}</div>
          </td>
        </tr>`
    )
    .join('');
  return `
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:0 0 24px;background:${C.soft};border:1px solid ${C.line};border-radius:12px;">
      <tr><td style="padding:18px 20px;">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">${cells}</table>
      </td></tr>
    </table>`;
};

/* Bloque destacado para códigos de verificación. */
const codeBox = (code) => `
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:0 0 24px;">
    <tr><td align="center" style="padding:20px;background:${C.soft};border:2px dashed ${C.main};border-radius:12px;">
      <div style="font-size:12px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:${C.faint};margin-bottom:8px;">Tu código</div>
      <div style="font-family:'SFMono-Regular',Menlo,Consolas,monospace;font-size:34px;font-weight:800;letter-spacing:10px;color:${C.main};">${escapeHtml(code)}</div>
    </td></tr>
  </table>`;

const paragraph = (html) =>
  `<p style="margin:0 0 16px;font-size:16px;line-height:1.65;color:${C.muted};">${html}</p>`;

/*
 * title      Encabezado del correo (texto plano).
 * preheader  Frase que se ve en la bandeja antes de abrir el correo.
 * icon       Símbolo corto dentro del círculo (✓, 📦, 🚚…).
 * body       HTML de confianza: quien llama debe escapar los datos con escapeHtml.
 * details    [[etiqueta, valor], ...] para la tarjeta de datos.
 * buttonUrl / buttonText  Botón principal (solo se muestra si la URL es segura).
 * note       Texto pequeño bajo el botón (HTML de confianza).
 * replyable  true si el correo lleva replyTo (cambia la frase del pie).
 */
const renderBase = ({ title, preheader = '', icon = '', body = '', details = [], buttonUrl, buttonText, note = '', replyable = false }) => {
  const url = safeUrl(buttonUrl);
  const buttonHtml =
    url && buttonText
      ? `
        <table role="presentation" cellspacing="0" cellpadding="0" border="0" align="center" style="margin:8px auto 8px;">
          <tr><td align="center" bgcolor="${C.main}" style="border-radius:10px;background:${C.main};">
            <a href="${escapeHtml(url)}" target="_blank" style="display:inline-block;padding:15px 32px;font-family:${FONT};font-size:16px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:10px;">${escapeHtml(buttonText)}</a>
          </td></tr>
        </table>
        ${/^https?:\/\//i.test(url) ? `<p style="margin:12px 0 0;text-align:center;font-size:12px;line-height:1.5;color:${C.faint};">
          Si el botón no funciona, copia y pega este enlace en tu navegador:<br>
          <a href="${escapeHtml(url)}" style="color:${C.main};word-break:break-all;">${escapeHtml(url)}</a>
        </p>` : ''}`
      : '';

  const iconHtml = icon
    ? `<table role="presentation" cellspacing="0" cellpadding="0" border="0" align="center" style="margin:0 auto 18px;">
         <tr><td align="center" width="64" height="64" style="width:64px;height:64px;border-radius:32px;background:${C.soft};border:1px solid ${C.line};font-size:28px;line-height:64px;color:${C.main};font-weight:700;">${icon}</td></tr>
       </table>`
    : '';

  const noteHtml = note
    ? `<p style="margin:20px 0 0;font-size:13px;line-height:1.6;color:${C.faint};text-align:center;">${note}</p>`
    : '';

  return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="color-scheme" content="light only">
<meta name="supported-color-schemes" content="light only">
<title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;padding:0;background:${C.page};font-family:${FONT};color:${C.text};-webkit-text-size-adjust:100%;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${escapeHtml(preheader)}&#8199;&#847;&#8199;&#847;&#8199;&#847;&#8199;&#847;&#8199;&#847;</div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="${C.page}" style="background:${C.page};">
  <tr>
    <td align="center" style="padding:28px 12px;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:600px;background:${C.white};border:1px solid ${C.line};border-radius:16px;overflow:hidden;">

        <!-- Cabecera de marca -->
        <tr>
          <td align="center" bgcolor="${C.mid}" style="background:${C.mid};background-image:linear-gradient(135deg,${C.dark} 0%,${C.mid} 55%,${C.main} 100%);padding:28px 24px;">
            <table role="presentation" cellspacing="0" cellpadding="0" border="0" align="center">
              <tr>
                <td align="center" width="42" height="42" style="width:42px;height:42px;background:${C.white};border-radius:11px;font-family:${FONT};font-size:15px;font-weight:800;color:${C.main};">QR</td>
                <td style="padding-left:12px;font-family:${FONT};font-size:17px;font-weight:800;letter-spacing:0.08em;text-transform:uppercase;color:${C.white};">${escapeHtml(appName())}</td>
              </tr>
            </table>
          </td>
        </tr>
        <tr><td height="4" bgcolor="${C.main}" style="height:4px;line-height:4px;font-size:0;background:${C.main};">&nbsp;</td></tr>

        <!-- Contenido -->
        <tr>
          <td style="padding:36px 28px 32px;">
            ${iconHtml}
            <h1 style="margin:0 0 20px;font-size:26px;line-height:1.25;font-weight:800;letter-spacing:-0.01em;color:${C.text};text-align:center;">${escapeHtml(title)}</h1>
            ${body}
            ${detailsTable(details)}
            ${buttonHtml}
            ${noteHtml}
          </td>
        </tr>

        <!-- Pie -->
        <tr>
          <td align="center" bgcolor="${C.soft}" style="padding:22px 24px;background:${C.soft};border-top:1px solid ${C.line};">
            <p style="margin:0 0 6px;font-size:13px;font-weight:700;color:${C.main};">${escapeHtml(appName())}</p>
            <p style="margin:0 0 8px;font-size:12px;line-height:1.6;color:${C.faint};">
              ${replyable ? 'Puedes responder directamente a este correo.' : 'Este es un correo automático, por favor no respondas a este mensaje.'}<br>
              Herramienta de apoyo: no reemplaza a los servicios oficiales de emergencia.
            </p>
            <p style="margin:0;font-size:11px;color:${C.faint};">
              Desarrollado por <a href="https://mastercodecompany.com/" style="color:${C.faint};text-decoration:underline;">MasterCode Company</a>
            </p>
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>
</body>
</html>`;
};

/* ------------------------------------------------------------------ */
/* Correos                                                             */
/* ------------------------------------------------------------------ */

const orderDetails = (order, extra = []) => [
  ['Pedido', order.orderNumber],
  ['Producto', order.productName],
  ['Total', money(order.totalAmount, order.currency)],
  ...extra,
];

const sendPasswordReset = async (to, resetUrl) => {
  return send({
    to,
    subject: 'Restablece tu contraseña — Tu QR te Cuida',
    text: `Restablece tu contraseña entrando a este enlace: ${resetUrl}\n\nEl enlace expira en 1 hora. Si no lo solicitaste, ignora este mensaje.`,
    html: renderBase({
      title: 'Crea una contraseña nueva',
      preheader: 'Usa este enlace para restablecer tu contraseña. Expira en 1 hora.',
      icon: '↻',
      body: paragraph('Recibimos una solicitud para restablecer la contraseña de tu cuenta. Toca el botón para crear una nueva.'),
      buttonUrl: resetUrl,
      buttonText: 'Restablecer contraseña',
      note: 'El enlace expira en 1 hora. Si no lo solicitaste, ignora este mensaje: tu cuenta sigue segura.',
    }),
  });
};

const sendOrderConfirmation = async (to, order) => {
  return send({
    to,
    subject: `Confirmación de pedido ${order.orderNumber}`,
    text: `Hemos recibido tu pedido ${order.orderNumber}.\nTotal: ${money(order.totalAmount, order.currency)}\nEstado: ${statusLabel(order.status)}\n\nTe avisaremos cuando el pago se confirme y el pedido avance.`,
    html: renderBase({
      title: '¡Recibimos tu pedido!',
      preheader: `Pedido ${order.orderNumber} recibido. Te avisaremos cuando avance.`,
      icon: '✓',
      body: paragraph('Gracias por tu compra. Estos son los datos de tu pedido. Te avisaremos cuando el pago se confirme y el pedido avance.'),
      details: orderDetails(order, [['Estado', statusLabel(order.status)]]),
    }),
  });
};

const sendEmailVerification = async (to, code) => {
  return send({
    to,
    subject: 'Código de verificación — Tu QR te Cuida',
    text: `Tu código de verificación es: ${code}\n\nExpira en 15 minutos. Ingrésalo en la app para activar tu cuenta. Si no lo solicitaste, ignora este mensaje.`,
    html: renderBase({
      title: 'Verifica tu correo',
      preheader: `Tu código es ${code}. Expira en 15 minutos.`,
      icon: '@',
      body: paragraph('Ingresa este código en la app para activar tu cuenta.') + codeBox(code),
      note: 'El código expira en 15 minutos. Si no lo solicitaste, ignora este mensaje.',
    }),
  });
};

const sendPaymentConfirmed = async (to, order) => {
  return send({
    to,
    subject: `Pago confirmado — pedido ${order.orderNumber}`,
    text: `El pago de tu pedido ${order.orderNumber} por ${money(order.totalAmount, order.currency)} fue confirmado.`,
    html: renderBase({
      title: 'Pago confirmado',
      preheader: `Confirmamos el pago de tu pedido ${order.orderNumber}.`,
      icon: '✓',
      body: paragraph('Recibimos tu pago correctamente. Ya estamos trabajando en tu pedido.'),
      details: orderDetails(order),
    }),
  });
};

const sendOrderStatusChanged = async (to, order) => {
  return send({
    to,
    subject: `Actualización de tu pedido ${order.orderNumber}`,
    text: `Tu pedido ${order.orderNumber} pasó a estado: ${statusLabel(order.status)}.`,
    html: renderBase({
      title: 'Tu pedido avanzó',
      preheader: `Pedido ${order.orderNumber}: ${statusLabel(order.status)}.`,
      icon: '↗',
      body: paragraph('Hay novedades sobre tu pedido.'),
      details: [['Pedido', order.orderNumber], ['Nuevo estado', statusLabel(order.status)]],
    }),
  });
};

const sendAdminNewOrder = async (to, order) => {
  return send({
    to,
    subject: `Nuevo pedido ${order.orderNumber}`,
    text: `Nuevo pedido ${order.orderNumber}\nCliente: ${order.customerEmail}\nProducto: ${order.productName}\nTotal: ${money(order.totalAmount, order.currency)}\nEstado: ${statusLabel(order.status)}`,
    html: renderBase({
      title: 'Nuevo pedido',
      preheader: `${order.orderNumber} · ${money(order.totalAmount, order.currency)}`,
      icon: '+',
      body: paragraph('Se registró un nuevo pedido en la tienda.'),
      details: [
        ['Pedido', order.orderNumber],
        ['Cliente', order.customerEmail],
        ['Producto', order.productName],
        ['Total', money(order.totalAmount, order.currency)],
        ['Estado', statusLabel(order.status)],
      ],
    }),
  });
};

const sendOrderPrepared = async (to, order) => {
  return sendOrderEmail({
    to,
    userId: order.userId || null,
    orderId: order.orderId || null,
    type: 'preparing',
    subject: `Tu pedido ${order.orderNumber} está en preparación`,
    text: `Tu pedido ${order.orderNumber} está en preparación: lo estamos alistando para impresión y despacho.`,
    html: renderBase({
      title: 'Estamos preparando tu pedido',
      preheader: `Tu pedido ${order.orderNumber} ya está en preparación.`,
      icon: '⚙',
      body: paragraph('Tu pedido está siendo preparado para impresión y despacho. Te avisaremos cuando salga.'),
      details: orderDetails(order),
    }),
  });
};

const sendOrderShipped = async (to, order) => {
  const trackingUrl = safeUrl(order.trackingUrl);
  const textLines = [
    `Tu pedido ${order.orderNumber} fue despachado.`,
    order.carrier ? `Transportadora: ${order.carrier}` : '',
    order.trackingNumber ? `Número de guía: ${order.trackingNumber}` : '',
    trackingUrl ? `Seguimiento: ${trackingUrl}` : '',
  ].filter(Boolean);
  return sendOrderEmail({
    to,
    userId: order.userId || null,
    orderId: order.orderId || null,
    type: 'shipped',
    subject: `Tu pedido ${order.orderNumber} fue despachado`,
    text: textLines.join('\n'),
    html: renderBase({
      title: '¡Tu pedido va en camino!',
      preheader: `Pedido ${order.orderNumber} despachado${order.carrier ? ` con ${order.carrier}` : ''}.`,
      icon: '➜',
      body: paragraph('Despachamos tu pedido. Con estos datos puedes seguirlo hasta tu puerta.'),
      details: orderDetails(order, [
        ['Transportadora', order.carrier],
        ['Número de guía', order.trackingNumber],
      ]),
      buttonUrl: trackingUrl,
      buttonText: 'Ver seguimiento',
    }),
  });
};

const sendOrderDelivered = async (to, order) => {
  return sendOrderEmail({
    to,
    userId: order.userId || null,
    orderId: order.orderId || null,
    type: 'delivered',
    subject: `Tu pedido ${order.orderNumber} fue entregado`,
    text: `Tu pedido ${order.orderNumber} fue entregado. Gracias por confiar en Tu QR te Cuida.`,
    html: renderBase({
      title: '¡Pedido entregado!',
      preheader: `Tu pedido ${order.orderNumber} llegó. Gracias por confiar en nosotros.`,
      icon: '★',
      body: paragraph('Tu pedido fue entregado correctamente. Gracias por confiar en Tu QR te Cuida.'),
      details: [['Pedido', order.orderNumber]],
    }),
  });
};

const sendOrderCancelled = async (to, order) => {
  return sendOrderEmail({
    to,
    userId: order.userId || null,
    orderId: order.orderId || null,
    type: 'cancelled',
    subject: `Tu pedido ${order.orderNumber} fue cancelado`,
    text: `Tu pedido ${order.orderNumber} fue cancelado. Si crees que es un error, escríbenos a soporte.`,
    html: renderBase({
      title: 'Pedido cancelado',
      preheader: `Tu pedido ${order.orderNumber} fue cancelado.`,
      icon: '✕',
      body: paragraph('Tu pedido fue cancelado. Si crees que es un error, escríbenos a soporte y lo revisamos.'),
      details: [['Pedido', order.orderNumber]],
    }),
  });
};

module.exports = {
  send,
  sendOrderEmail,
  renderBase,
  escapeHtml,
  multiline,
  sendPasswordReset,
  sendEmailVerification,
  sendOrderConfirmation,
  sendPaymentConfirmed,
  sendOrderStatusChanged,
  sendOrderPrepared,
  sendOrderShipped,
  sendOrderDelivered,
  sendOrderCancelled,
  sendAdminNewOrder,
};