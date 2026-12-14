require('dotenv').config();

const schema = require('./env.schema');

const missing = schema.required.filter((key) => !process.env[key]);
if (missing.length > 0) {
  // eslint-disable-next-line no-console
  console.warn(
    `[ADVERTENCIA] Faltan variables de entorno requeridas: ${missing.join(
      ', '
    )}. El sistema funcionará en modo de configuración pendiente para las integraciones afectadas.`
  );
}

const get = (key, def) => {
  const value = process.env[key];
  return value === undefined ? def : value;
};

const isProduction = get('NODE_ENV', 'development') === 'production';

// En producción, los secretos por defecto permitirían firmar tokens válidos: no se arranca sin ellos.
if (isProduction) {
  const weak = ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET', 'SESSION_SECRET'].filter((k) => !process.env[k]);
  if (weak.length > 0) {
    throw new Error(`Faltan secretos obligatorios en producción: ${weak.join(', ')}`);
  }
}

// Debug log for Railway/MySQL vars
const dbHost = get('DB_HOST', get('MYSQLHOST', get('MYSQL_HOST', get('RAILWAY_PRIVATE_DOMAIN', 'localhost'))));
const dbPort = parseInt(get('DB_PORT', get('MYSQLPORT', get('MYSQL_PORT', '3306'))), 10);
const dbUser = get('DB_USER', get('MYSQLUSER', get('MYSQL_USER', 'root')));
const dbPass = get('DB_PASSWORD', get('MYSQLPASSWORD', get('MYSQL_PASSWORD', get('MYSQL_ROOT_PASSWORD', ''))));
const dbName = get('DB_NAME', get('MYSQL_DATABASE', get('MYSQLDATABASE', get('MYSQL_DB', 'railway'))));
const dbUrl = get('DATABASE_URL', '') || get('MYSQL_URL', '') || '';

// Orígenes del frontend (lista para CORS). Se limpian espacios y barras finales.
// El primero es el que se usa para armar enlaces en correos (frontendUrl): ponlo de primero.
const frontendUrls = (get('FRONTEND_URLS') || get('FRONTEND_URL', 'https://tuqrtecuida.com'))
  .split(',')
  .map((u) => u.trim().replace(/\/+$/, ''))
  .filter(Boolean);

module.exports = {
  env: get('NODE_ENV', 'development'),
  port: parseInt(get('PORT', '4000'), 10),
  appUrl: get('APP_URL', 'http://localhost:4000'),
  // Un solo origen, nunca una lista: evita enlaces como "https://a.com,https://b.com/auth/...".
  frontendUrl: frontendUrls[0] || 'http://localhost:5173',
  frontendUrls,
  databaseUrl: dbUrl || `mysql://${dbUser}:${encodeURIComponent(dbPass)}@${dbHost}:${dbPort}/${dbName}`,
  db: {
    host: dbHost,
    port: dbPort,
    user: dbUser,
    password: dbPass,
    database: dbName,
  },
  sessionSecret: get('SESSION_SECRET', 'cambiar_este_secreto_en_produccion'),
  jwt: {
    accessSecret: get('JWT_ACCESS_SECRET', 'cambiar_acceso'),
    refreshSecret: get('JWT_REFRESH_SECRET', 'cambiar_refresh'),
    accessExpiresIn: get('JWT_ACCESS_EXPIRES_IN', '15m'),
    refreshExpiresIn: get('JWT_REFRESH_EXPIRES_IN', '7d'),
  },
  google: {
    clientId: get('GOOGLE_CLIENT_ID', ''),
  },
  mercadopago: {
    accessToken: get('MERCADOPAGO_ACCESS_TOKEN', ''),
    publicKey: get('MERCADOPAGO_PUBLIC_KEY', ''),
    webhookSecret: get('MERCADOPAGO_WEBHOOK_SECRET', ''),
  },
  resend: {
    apiKey: get('RESEND_API_KEY', ''),
    from: get('EMAIL_FROM', 'no-reply@ejemplo.com'),
  },
  appName: get('APP_NAME', 'Identificación de Emergencia'),
  company: {
    name: get('COMPANY_NAME', 'PENDIENTE DE CONFIGURAR'),
    nit: get('COMPANY_NIT', 'PENDIENTE DE CONFIGURAR'),
    address: get('COMPANY_ADDRESS', 'PENDIENTE DE CONFIGURAR'),
    email: get('COMPANY_EMAIL', 'PENDIENTE DE CONFIGURAR'),
    phone: get('COMPANY_PHONE', 'PENDIENTE DE CONFIGURAR'),
    privacyEmail: get('PRIVACY_EMAIL', 'PENDIENTE DE CONFIGURAR'),
  },
  documents: {
    termsVersion: get('TERMS_VERSION', '1.0'),
    privacyVersion: get('PRIVACY_VERSION', '1.0'),
    termsEffectiveDate: get('TERMS_EFFECTIVE_DATE', ''),
    privacyEffectiveDate: get('PRIVACY_EFFECTIVE_DATE', ''),
  },
  cookie: {
    secure: isProduction,
    sameSite: isProduction ? 'none' : 'lax',
    domain: get('COOKIE_DOMAIN', ''),
  },
};