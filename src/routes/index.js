const express = require('express');

const apiRouter = express.Router();

apiRouter.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'emergency-id-api' });
});

apiRouter.get('/integrations/status', (_req, res) => {
  const config = require('../config');
  res.json({
    mercadopago: Boolean(config.mercadopago.accessToken),
    resend: Boolean(config.resend.apiKey),
    database: Boolean(config.databaseUrl),
  });
});

apiRouter.use('/auth', require('../domains/auth/auth.routes'));
apiRouter.use('/profiles', require('../domains/emergency-profiles/profile.routes'));
apiRouter.use('/contacts', require('../domains/contacts/contact.routes'));
apiRouter.use('/identifiers', require('../domains/identifiers/identifier.routes'));
apiRouter.use('/orders', require('../domains/orders/order.routes'));
apiRouter.use('/', require('../domains/emergency-profiles/profile.routes')); // privacy/me + public
apiRouter.use('/products', require('../domains/products/product.routes'));
apiRouter.use('/designs', require('../domains/designs/design.routes'));
apiRouter.use('/packages', require('../domains/product-packages/package.routes'));
apiRouter.use('/payments', require('../domains/payments/payment.routes'));
apiRouter.use('/admin', require('../domains/admin/admin.routes'));
apiRouter.use('/admin/qrs', require('../domains/admin/qrs.routes'));
apiRouter.use('/privacy', require('../domains/privacy/privacy.routes'));
apiRouter.use('/contact-form', require('../domains/contact-form/contact-form.routes'));

// Ruta pública del QR: GET /api/e/:identifier (alias de /api/profiles/public/:identifier).
// Conserva la URL permanente /e/:identifier que imprime cada sticker y QR.
apiRouter.get('/e/:identifier', require('../domains/emergency-profiles/profile.controller').getPublicProfile);

module.exports = apiRouter;

