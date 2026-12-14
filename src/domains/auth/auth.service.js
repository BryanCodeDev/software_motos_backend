const db = require('../../config/db');
const { hashPassword, comparePassword } = require('../../utils/crypto');
const {
  createAccessToken,
  createRefreshToken,
  verifyRefreshToken,
} = require('../../utils/jwt');
const { createRecoveryToken } = require('../../utils/recovery-tokens');
const config = require('../../config');
const nodeCrypto = require('crypto');
const { OAuth2Client } = require('google-auth-library');
const emailService = require('../email');

const googleClient = new OAuth2Client(config.google.clientId);

const clearAuthTokens = () => {
  // No-op en backend: el frontend limpia localStorage en logout
};

const ensureGoogleAuthColumns = async () => {
  const cols = await db.query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME IN ('google_id','auth_provider')`
  );
  const existing = cols.map((c) => c.COLUMN_NAME);
  if (!existing.includes('google_id')) {
    await db.query("ALTER TABLE users ADD COLUMN google_id VARCHAR(255) NULL AFTER password_hash");
  }
  if (!existing.includes('auth_provider')) {
    await db.query("ALTER TABLE users ADD COLUMN auth_provider VARCHAR(50) NOT NULL DEFAULT 'local' AFTER google_id");
  }
  if (!existing.includes('google_id')) {
    await db.query("CREATE INDEX idx_users_google_id ON users (google_id)");
  }
};

const register = async (req, res) => {
  const { name, email, password, profile_type = 'person', display_name = '', relationship = null, consent_accepted = false } = req.validated.body;

  const role = 'user';

  const existing = await db.query('SELECT id FROM users WHERE email = ?', [email]);
  if (existing.length > 0) {
    return res.status(409).json({ error: 'El correo ya está registrado' });
  }

  const passwordHash = hashPassword(password);
  const result = await db.query(
    'INSERT INTO users (email, password_hash, role) VALUES (?, ?, ?)',
    [email, passwordHash, role]
  );
  const userId = result.insertId;

  await db.query(
    'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address) VALUES (?, ?, ?, ?, ?, ?)',
    [userId, 'user.register', 'users', String(userId), JSON.stringify({ email, role }), req.ip]
  );

  // El registro de una cuenta genera el perfil de emergencia inicial con el tipo y nombre
  // que el usuario eligió. El QR definitivo se asigna o genera cuando el usuario realiza una
  // compra de stickers (pago requerido para perfiles adicionales o activación del QR).
  try {
    if (profile_type === 'managed_person' && !consent_accepted) {
      throw Object.assign(new Error('consent_required'), { code: 'consent_required', status: 400 });
    }
    await db.query(
      'INSERT INTO emergency_profiles (user_id, profile_type, relationship, display_name, is_active) VALUES (?, ?, ?, ?, 1)',
      [userId, profile_type, relationship, display_name || name]
    );

    /* Crear el QR de emergencia al registrar la cuenta. Queda pendiente de activación hasta que el usuario compre sus stickers. */
    try {
      const identifierValue = `emg_${nodeCrypto.randomBytes(12).toString('hex')}`;
      const frontendBase = (config.frontendUrl || config.appUrl || 'http://localhost:5173').replace(/\/+$/, '');
      await db.query(
        'INSERT INTO identifiers (user_id, profile_id, value, status, activation_at) SELECT ?, id, ?, ?, NULL FROM emergency_profiles WHERE user_id = ? AND is_active = 1 LIMIT 1',
        [userId, identifierValue, 'pending_activation', userId]
      );
      await db.query(
        'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address) VALUES (?, ?, ?, ?, ?, ?)',
        [userId, 'identifier.create.auto_active', 'identifiers', String(userId), JSON.stringify({ value: identifierValue, qr_url: `${frontendBase}/e/${identifierValue}` }), req.ip]
      );
    } catch {
      // No bloquear el registro si la creación del QR falla.
    }
  } catch (err) {
    throw err;
  }

  const ip = req.ip;
  const ua = req.get('User-Agent') || null;

  try {
    const { privacyService } = require('../privacy');
    await privacyService.recordConsent(userId, {
      documentType: 'terms',
      documentVersion: config.documents.termsVersion,
      accepted: true,
      purpose: 'Aceptación de Términos y Condiciones de Uso al registrarse',
      method: 'register',
      ipAddress: ip,
      userAgent: ua,
    });
    await privacyService.recordConsent(userId, {
      documentType: 'privacy',
      documentVersion: config.documents.privacyVersion,
      accepted: true,
      purpose: 'Conocimiento de la Política de Privacidad y Tratamiento de Datos Personales al registrarse',
      method: 'register',
      ipAddress: ip,
      userAgent: ua,
    });
    await privacyService.recordConsent(userId, {
      documentType: 'data_processing',
      documentVersion: config.documents.privacyVersion,
      accepted: true,
      purpose: 'Autorización para el tratamiento de datos personales necesarios para operar el servicio',
      method: 'register',
      ipAddress: ip,
      userAgent: ua,
    });
  } catch (err) {
    // No bloquear el registro si falla el registro de consentimiento; se audita por separado.
    await db.query(
      'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address) VALUES (?, ?, ?, ?, ?, ?)',
      [userId, 'consent.record_failed', 'users', String(userId), JSON.stringify({ error: String(err.message) }), ip]
    );
  }

  const accessToken = createAccessToken({ sub: userId, email, role });
  const refreshToken = createRefreshToken({ sub: userId, email, role });

  await db.query(
    'INSERT INTO user_sessions (user_id, refresh_token_hash, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 7 DAY))',
    [userId, require('crypto').createHash('sha256').update(refreshToken).digest('hex')]
  );

  const userPayload = { id: userId, email, name, role: role || 'user' };

  return res.status(201).json({
    user: userPayload,
    accessToken,
    refreshToken,
  });
};

const login = async (req, res) => {
  const { email, password } = req.validated.body;

  const users = await db.query('SELECT * FROM users WHERE email = ?', [email]);
  const user = users[0];
  if (!user) {
    return res.status(401).json({ error: 'Credenciales inválidas' });
  }

  const valid = await comparePassword(password, user.password_hash);
  if (!valid) {
    return res.status(401).json({ error: 'Credenciales inválidas' });
  }

  // Una cuenta suspendida no debe poder autenticarse.
  if (user.suspended_at) {
    return res.status(403).json({
      error: 'Cuenta suspendida',
      code: 'account_suspended',
      reason: user.suspended_reason || null,
    });
  }

  const accessToken = createAccessToken({
    sub: user.id,
    email: user.email,
    role: user.role,
  });
  const refreshToken = createRefreshToken({
    sub: user.id,
    email: user.email,
    role: user.role,
  });

  await db.query(
    'INSERT INTO user_sessions (user_id, refresh_token_hash, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 7 DAY))',
    [user.id, require('crypto').createHash('sha256').update(refreshToken).digest('hex')]
  );

  return res.json({
    user: {
      id: user.id,
      email: user.email,
      name: user.name || '',
      role: user.role,
    },
    accessToken,
    refreshToken,
  });
};

const refresh = async (req, res) => {
  const token = req.body && req.body.refresh_token;
  if (!token) {
    return res.status(401).json({ error: 'Sesión expirada' });
  }

  try {
    const payload = verifyRefreshToken(token);
    const sessions = await db.query(
      'SELECT id FROM user_sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > NOW() LIMIT 1',
      [payload.sub]
    );
    if (sessions.length === 0) {
      return res.status(401).json({ error: 'Sesión inválida' });
    }

    const accessToken = createAccessToken({
      sub: payload.sub,
      email: payload.email,
      role: payload.role,
    });
    return res.json({ ok: true, accessToken });
  } catch {
    return res.status(401).json({ error: 'Sesión inválida o expirada' });
  }
};

const logout = async (req, res) => {
  const token = req.body && req.body.refresh_token;
  if (token) {
    try {
      const payload = verifyRefreshToken(token);
      await db.query(
        'UPDATE user_sessions SET revoked_at = NOW() WHERE user_id = ? AND refresh_token_hash = ?',
        [payload.sub, require('crypto').createHash('sha256').update(token).digest('hex')]
      );
    } catch {
      // ignore invalid token on logout
    }
  }
  clearAuthTokens(res);
  return res.json({ ok: true });
};

const forgotPassword = async (req, res) => {
  const { email } = req.validated.body;
  const correlationId = nodeCrypto.randomBytes(8).toString('hex');

  // eslint-disable-next-line no-console
  console.log(`[AUTH][${correlationId}] Solicitud de recuperación de contraseña recibida`);

  // No revelar si el correo existe o no (protección contra enumeración)
  const users = await db.query('SELECT id FROM users WHERE email = ?', [email]);

  // eslint-disable-next-line no-console
  console.log(`[AUTH][${correlationId}] Búsqueda de usuario completada: ${users.length > 0 ? 'encontrado' : 'no encontrado (flujo de seguridad)'}`);

  if (users.length > 0) {
    const token = createRecoveryToken(users[0].id);

    // eslint-disable-next-line no-console
    console.log(`[AUTH][${correlationId}] Token de recuperación generado correctamente`);

    await db.query(
      'INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 1 HOUR))',
      [users[0].id, require('crypto').createHash('sha256').update(token).digest('hex')]
    );

    const frontendBase = config.frontendUrl.replace(/\/+$/, '');
    const resetUrl = `${frontendBase}/auth/restablecer-contrasena?token=${token}`;
    try {
      // eslint-disable-next-line no-console
      console.log(`[EMAIL][${correlationId}] Inicio del envío de correo de recuperación`);
      // eslint-disable-next-line no-console
      console.log(`[EMAIL][${correlationId}] Configuración del remitente validada: ${config.resend.from}`);
      const result = await emailService.sendPasswordReset(email, resetUrl);
      if (result.sent) {
        // eslint-disable-next-line no-console
        console.log(`[EMAIL][${correlationId}] Resend aceptó el envío: id=${result.id}`);
      } else {
        // eslint-disable-next-line no-console
        console.log(`[EMAIL][${correlationId}] Error durante el envío: ${result.error || result.reason}`);
      }
    } catch (error) {
      // eslint-disable-next-line no-console
      console.log(`[EMAIL][${correlationId}] Error durante el envío: fallo inesperado al invocar el servicio de correo`);
    }
  }

  return res.json({
    message: 'Si el correo está registrado, recibirá un enlace de restablecimiento.',
  });
};

const resetPassword = async (req, res) => {
  const { token, password } = req.validated.body;

  const tokenHash = require('crypto').createHash('sha256').update(token).digest('hex');
  const tokens = await db.query(
    'SELECT * FROM password_reset_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > NOW()',
    [tokenHash]
  );
  if (tokens.length === 0) {
    return res.status(400).json({ error: 'Token inválido o expirado' });
  }

  const passwordHash = hashPassword(password);
  await db.query('UPDATE users SET password_hash = ? WHERE id = ?', [
    passwordHash,
    tokens[0].user_id,
  ]);
  await db.query(
    'UPDATE password_reset_tokens SET used_at = NOW() WHERE id = ?',
    [tokens[0].id]
  );
  await db.query('UPDATE user_sessions SET revoked_at = NOW() WHERE user_id = ?', [
    tokens[0].user_id,
  ]);

  await db.query(
    'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address) VALUES (?, ?, ?, ?, ?, ?)',
    [tokens[0].user_id, 'user.password_reset', 'users', String(tokens[0].user_id), JSON.stringify({}), req.ip]
  );

  return res.json({ message: 'Contraseña restablecida correctamente' });
};

const googleLogin = async (req, res) => {
  const { credential } = req.body || {};
  if (!credential) {
    return res.status(400).json({ error: 'Falta el token de Google', code: 'missing_credential' });
  }
  if (!config.google.clientId) {
    return res.status(500).json({ error: 'Google OAuth no está configurado', code: 'google_not_configured' });
  }

  await ensureGoogleAuthColumns();

  let ticket;
  try {
    ticket = await googleClient.verifyIdToken({
      idToken: credential,
      audience: config.google.clientId,
    });
  } catch {
    return res.status(401).json({ error: 'Token de Google inválido', code: 'invalid_google_token' });
  }

  const payload = ticket.getPayload();
  const googleId = payload.sub;
  const email = payload.email;
  const name = payload.name || '';
  const picture = payload.picture || null;
  const emailVerified = payload.email_verified === true;

  if (!emailVerified) {
    return res.status(401).json({ error: 'El correo de Google no está verificado', code: 'email_not_verified' });
  }

  let user = null;
  const byGoogle = await db.query('SELECT * FROM users WHERE google_id = ? LIMIT 1', [googleId]);
  if (byGoogle.length > 0) {
    user = byGoogle[0];
  } else {
    const byEmail = await db.query('SELECT * FROM users WHERE email = ? LIMIT 1', [email]);
    if (byEmail.length > 0) {
      user = byEmail[0];
      await db.query(
        'UPDATE users SET google_id = ?, auth_provider = ?, updated_at = NOW() WHERE id = ?',
        [googleId, 'google', user.id]
      );
    }
  }

  const isNew = !user;
  if (isNew) {
    const passwordPlaceholder = hashPassword(nodeCrypto.randomBytes(32).toString('hex'));
    const result = await db.query(
      'INSERT INTO users (email, password_hash, role, google_id, auth_provider) VALUES (?, ?, ?, ?, ?)',
      [email, passwordPlaceholder, 'user', googleId, 'google']
    );
    user = { id: result.insertId, email, name, role: 'user', google_id: googleId, auth_provider: 'google' };

    await db.query(
      'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address) VALUES (?, ?, ?, ?, ?, ?)',
      [user.id, 'user.register.google', 'users', String(user.id), JSON.stringify({ email, google_id: googleId }), req.ip]
    );

    try {
      await db.query(
        'INSERT INTO emergency_profiles (user_id, profile_type, relationship, display_name, is_active) VALUES (?, ?, ?, ?, 1)',
        [user.id, 'person', null, name || email]
      );
      const identifierValue = `emg_${nodeCrypto.randomBytes(12).toString('hex')}`;
      const frontendBase = (config.frontendUrl || config.appUrl || 'http://localhost:5173').replace(/\/+$/, '');
      await db.query(
        'INSERT INTO identifiers (user_id, profile_id, value, status, activation_at) SELECT ?, id, ?, ?, NULL FROM emergency_profiles WHERE user_id = ? AND is_active = 1 LIMIT 1',
        [user.id, identifierValue, 'pending_activation', user.id]
      );
      await db.query(
        'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address) VALUES (?, ?, ?, ?, ?, ?)',
        [user.id, 'identifier.create.auto_google', 'identifiers', String(user.id), JSON.stringify({ value: identifierValue, qr_url: `${frontendBase}/e/${identifierValue}` }), req.ip]
      );
    } catch {}
  } else {
    if (user.auth_provider !== 'google') {
      await db.query(
        'UPDATE users SET google_id = ?, auth_provider = ?, updated_at = NOW() WHERE id = ?',
        [googleId, 'google', user.id]
      );
    }
  }

  const ip = req.ip;
  const ua = req.get('User-Agent') || null;

  const accessToken = createAccessToken({ sub: user.id, email, role: user.role });
  const refreshToken = createRefreshToken({ sub: user.id, email, role: user.role });

  await db.query(
    'INSERT INTO user_sessions (user_id, refresh_token_hash, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 7 DAY))',
    [user.id, require('crypto').createHash('sha256').update(refreshToken).digest('hex')]
  );

  const userPayload = { id: user.id, email, name: user.name || name, role: user.role };

  return res.json({
    user: userPayload,
    accessToken,
    refreshToken,
    isNew,
  });
};

const me = async (req, res) => {
  return res.json({ user: req.user });
};

module.exports = {
  register,
  login,
  googleLogin,
  me,
  refresh,
  logout,
  forgotPassword,
  resetPassword,
};

