const contactService = require('./contact-form.service');

const sendContact = async (req, res) => {
  const { name, email, subject, message } = req.validated.body;

  try {
    const result = await contactService.sendContactEmail({ name, email, subject, message });

    if (!result.sent) {
      return res.status(502).json({
        error: 'No se pudo enviar el mensaje. Intenta de nuevo más tarde.',
        code: 'email_send_failed',
        detail: result.error || result.reason,
      });
    }

    return res.json({
      ok: true,
      message: 'Mensaje enviado correctamente. Te responderemos a la brevedad.',
      provider: result.provider,
      id: result.id,
    });
  } catch (error) {
    return res.status(500).json({
      error: 'Error interno al procesar el mensaje.',
      code: 'internal_error',
    });
  }
};

module.exports = {
  sendContact,
};
