const QRCode = require('qrcode');
const crypto = require('crypto');
const db = require('../../config/db');
const config = require('../../config');
const archiver = require('archiver');
const PDFDocument = require('pdfkit');

const generateIdentifierValue = () =>
  `emg_${crypto.randomBytes(12).toString('hex')}`;

const buildPublicUrl = (value) => {
  const base = (config.frontendUrl || config.appUrl).replace(/\/+$/, '');
  return `${base}/e/${value}`;
};

const MAX_IDENTIFIER_TRIES = 10;

// Imagen QR: fondo blanco, alto contraste, margen de seguridad (quiet zone).
const QR_IMAGE_OPTIONS = {
  type: 'buffer',
  width: 1200,
  margin: 4,
  color: { dark: '#0b1016', light: '#ffffff' },
};

const generateQrBuffer = async (value) => {
  const qrUrl = buildPublicUrl(value);
  return QRCode.toBuffer(qrUrl, QR_IMAGE_OPTIONS);
};

const ensureProfile = async (userId) => {
  let rows = await db.query('SELECT id FROM emergency_profiles WHERE user_id = ?', [
    userId,
  ]);
  if (rows.length === 0) {
    try {
      const result = await db.query(
        'INSERT INTO emergency_profiles (user_id, display_name, is_active) VALUES (?, ?, 1)',
        [userId, '']
      );
      return { id: result.insertId };
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') {
        rows = await db.query('SELECT id FROM emergency_profiles WHERE user_id = ?', [
          userId,
        ]);
        return rows[0];
      }
      throw err;
    }
  }
  return rows[0];
};

const ensureProfileTx = async (conn, userId) => {
  let [rows] = await conn.query(
    'SELECT id FROM emergency_profiles WHERE user_id = ?',
    [userId]
  );
  if (rows.length === 0) {
    const [result] = await conn.query(
      'INSERT INTO emergency_profiles (user_id, display_name, is_active) VALUES (?, ?, 1)',
      [userId, '']
    );
    return { id: result.insertId };
  }
  return rows[0];
};

// ---------------------------------------------------------------------------
// Registro automático: crea (o reutiliza) un QR pendiente de activación.
// ---------------------------------------------------------------------------
const ensureOrCreatePendingQr = async (userId, ipAddress = null) => {
  const conn = await db.getConnection();
  try {
    await conn.query('START TRANSACTION');
    // Bloquea los identificadores existentes del usuario para evitar duplicados por reintento.
    const [rows] = await conn.query(
      'SELECT id, value, status, print_status, activation_at FROM identifiers WHERE user_id = ? FOR UPDATE',
      [userId]
    );

    let identifier;
    let created = false;

    if (rows.length > 0) {
      // Conservar el QR existente (el más reciente), nunca crear uno nuevo.
      identifier = rows[0];
    } else {
      let value;
      let tries = 0;
      do {
        value = generateIdentifierValue();
        tries += 1;
        const [exists] = await conn.query(
          'SELECT id FROM identifiers WHERE value = ? FOR UPDATE',
          [value]
        );
        if (exists.length === 0) { break; }
      } while (tries < MAX_IDENTIFIER_TRIES);

      if (tries >= MAX_IDENTIFIER_TRIES) {
        await conn.query('ROLLBACK');
        return { error: 'identifier_generation_failed', status: 500 };
      }

      const qrUrl = buildPublicUrl(value);
      const profile = await ensureProfileTx(conn, userId);
      const [result] = await conn.query(
        'INSERT INTO identifiers (user_id, profile_id, value, status) VALUES (?, ?, ?, ?)',
        [userId, profile.id, value, 'pending_activation']
      );

      await conn.query(
        'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address) VALUES (?, ?, ?, ?, ?, ?)',
        [
          userId,
          'identifier.create.auto',
          'identifiers',
          String(result.insertId),
          JSON.stringify({ value, qr_url: qrUrl }),
          ipAddress,
        ]
      );

      identifier = {
        id: result.insertId,
        user_id: userId,
        value,
        status: 'pending_activation',
        print_status: 'pending_print',
        activation_at: null,
      };
      created = true;
    }

    await conn.query('COMMIT');
    return { identifier, created, qr_url: buildPublicUrl(identifier.value) };
  } catch (error) {
    await conn.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
};

// ---------------------------------------------------------------------------
// Activación del QR tras pago (idempotente: reutiliza el existente).
// ---------------------------------------------------------------------------
const activateQr = async (userId, orderId, ipAddress = null) => {
  const conn = await db.getConnection();
  try {
    await conn.query('START TRANSACTION');

    // 1. Bloquea TODOS los identificadores del usuario para evitar doble creación
    //    por webhooks o solicitudes simultáneas.
    const [userRows] = await conn.query(
      'SELECT id, value, status, activation_at, order_id FROM identifiers WHERE user_id = ? FOR UPDATE',
      [userId]
    );

    // Reutiliza el vigente del usuario (active o pending_activation).
    const existing = userRows.find((r) => r.status === 'active' || r.status === 'pending_activation');

    let identifier;
    if (existing) {
      await conn.query(
        'UPDATE identifiers SET status = ?, activation_at = COALESCE(activation_at, NOW()), order_id = COALESCE(order_id, ?) WHERE id = ?',
        ['active', orderId, existing.id]
      );
      await conn.query(
        'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address) VALUES (?, ?, ?, ?, ?, ?)',
        [
          userId,
          'identifier.activate',
          'identifiers',
          String(existing.id),
          JSON.stringify({ value: existing.value, order_id: orderId, previous_status: existing.status }),
          ipAddress,
        ]
      );
      identifier = {
        id: existing.id,
        value: existing.value,
        status: 'active',
        activation_at: existing.activation_at || new Date(),
      };
    } else {
      // 2. Buscar un QR disponible sin asignar (user_id NULL) que no esté impreso/entregado/reemplazado.
      const [availableRows] = await conn.query(
        `SELECT id, value, status, print_status FROM identifiers
         WHERE user_id IS NULL
           AND status = 'pending_activation'
           AND print_status NOT IN ('printed', 'delivered')
           AND status NOT IN ('replaced')
         ORDER BY created_at ASC
         LIMIT 1
         FOR UPDATE`,
      );

      if (availableRows.length > 0) {
        const availableQr = availableRows[0];
        // Asignar el QR disponible al usuario.
        await conn.query(
          'UPDATE identifiers SET user_id = ?, status = ?, activation_at = COALESCE(activation_at, NOW()), order_id = COALESCE(order_id, ?) WHERE id = ?',
          [userId, 'active', orderId, availableQr.id]
        );
        await conn.query(
          'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address) VALUES (?, ?, ?, ?, ?, ?)',
          [
            userId,
            'identifier.activate.available',
            'identifiers',
            String(availableQr.id),
            JSON.stringify({ value: availableQr.value, order_id: orderId, previous_status: availableQr.status, previously_unlinked: true }),
            ipAddress,
          ]
        );
        identifier = {
          id: availableQr.id,
          value: availableQr.value,
          status: 'active',
          activation_at: new Date(),
        };
      } else {
        // 3. No hay QR disponible: crear uno nuevo activo vinculado al pedido.
        const profile = await ensureProfileTx(conn, userId);
        let value;
        let tries = 0;
        do {
          value = generateIdentifierValue();
          tries += 1;
          const [exists] = await conn.query(
            'SELECT id FROM identifiers WHERE value = ? FOR UPDATE',
            [value]
          );
          if (exists.length === 0) { break; }
        } while (tries < MAX_IDENTIFIER_TRIES);

        if (tries >= MAX_IDENTIFIER_TRIES) {
          await conn.query('ROLLBACK');
          return { error: 'identifier_generation_failed', status: 500 };
        }

        const [result] = await conn.query(
          'INSERT INTO identifiers (user_id, profile_id, order_id, value, status, activation_at) VALUES (?, ?, ?, ?, ?, NOW())',
          [userId, profile.id, orderId, value, 'active']
        );
        identifier = {
          id: result.insertId,
          value,
          status: 'active',
          activation_at: new Date(),
        };
        await conn.query(
          'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address) VALUES (?, ?, ?, ?, ?, ?)',
          [
            userId,
            'identifier.create.active',
            'identifiers',
            String(result.insertId),
            JSON.stringify({ value, order_id: orderId }),
            ipAddress,
          ]
        );
      }
    }

    // Activar solo el perfil de emergencia principal del usuario (uno a la vez).
    const [mainProfileRows] = await conn.query(
      'SELECT id FROM emergency_profiles WHERE user_id = ? AND is_main = 1 LIMIT 1',
      [userId]
    );
    if (mainProfileRows.length > 0) {
      await conn.query('UPDATE emergency_profiles SET is_active = 1 WHERE id = ?', [mainProfileRows[0].id]);
    }

    await conn.query('COMMIT');
    return { identifier, qr_url: buildPublicUrl(identifier.value) };
  } catch (error) {
    await conn.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
};

// ---------------------------------------------------------------------------
// Activación del QR por perfil (idempotente: reutiliza el existente).
// Cada perfil tiene su propio QR permanente; nunca se crea uno nuevo si ya
// existe uno vinculado al perfil. Bloquea por profile_id para evitar carreras
// entre webhooks y solicitudes simultáneas.
// ---------------------------------------------------------------------------
const activateQrForProfile = async (profileId, orderId, ipAddress = null) => {
  const conn = await db.getConnection();
  try {
    await conn.query('START TRANSACTION');

    // Bloquea los identificadores vinculados a este perfil.
    const [profileRows] = await conn.query(
      'SELECT id, value, status, activation_at, order_id, user_id FROM identifiers WHERE profile_id = ? FOR UPDATE',
      [profileId]
    );

    // Reutiliza el vigente del perfil (active o pending_activation).
    const existing = profileRows.find((r) => r.status === 'active' || r.status === 'pending_activation');

    let identifier;
    if (existing) {
      await conn.query(
        'UPDATE identifiers SET status = ?, activation_at = COALESCE(activation_at, NOW()), order_id = COALESCE(order_id, ?) WHERE id = ?',
        ['active', orderId, existing.id]
      );
      await conn.query(
        'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address) VALUES (?, ?, ?, ?, ?, ?)',
        [
          existing.user_id,
          'identifier.activate.profile',
          'identifiers',
          String(existing.id),
          JSON.stringify({ profile_id: profileId, value: existing.value, order_id: orderId, previous_status: existing.status }),
          ipAddress,
        ]
      );
      identifier = {
        id: existing.id,
        value: existing.value,
        status: 'active',
        activation_at: existing.activation_at || new Date(),
      };
    } else {
      // Crear un nuevo identificador vinculado a este perfil.
      const [profile] = await conn.query(
        'SELECT id, user_id FROM emergency_profiles WHERE id = ?',
        [profileId]
      );
      if (!profile.length) {
        await conn.query('ROLLBACK');
        return { error: 'profile_not_found', status: 404 };
      }
      const ownerUserId = profile[0].user_id;

      let value;
      let tries = 0;
      do {
        value = generateIdentifierValue();
        tries += 1;
        const [exists] = await conn.query(
          'SELECT id FROM identifiers WHERE value = ? FOR UPDATE',
          [value]
        );
        if (exists.length === 0) { break; }
      } while (tries < MAX_IDENTIFIER_TRIES);

      if (tries >= MAX_IDENTIFIER_TRIES) {
        await conn.query('ROLLBACK');
        return { error: 'identifier_generation_failed', status: 500 };
      }

      const [result] = await conn.query(
        'INSERT INTO identifiers (user_id, profile_id, order_id, value, status, activation_at) VALUES (?, ?, ?, ?, ?, NOW())',
        [ownerUserId, profileId, orderId, value, 'active']
      );

      await conn.query(
        'UPDATE emergency_profiles SET is_active = 1 WHERE id = ?',
        [profileId]
      );

      await conn.query(
        'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address) VALUES (?, ?, ?, ?, ?, ?)',
        [
          ownerUserId,
          'identifier.create.profile',
          'identifiers',
          String(result.insertId),
          JSON.stringify({ profile_id: profileId, value, order_id: orderId }),
          ipAddress,
        ]
      );

      identifier = {
        id: result.insertId,
        value,
        status: 'active',
        activation_at: new Date(),
      };
    }

    await conn.query('COMMIT');
    return { identifier, qr_url: buildPublicUrl(identifier.value) };
  } catch (error) {
    await conn.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
};

const getMyIdentifier = async (req, res) => {
  const userId = req.user.id;
  const rows = await db.query(
    'SELECT id, value, status, activation_at, created_at, updated_at, print_status FROM identifiers WHERE user_id = ? ORDER BY created_at DESC LIMIT 1',
    [userId]
  );
  if (rows.length === 0) {
    return res.json({ identifier: null });
  }
  const row = rows[0];
  const qrUrl = buildPublicUrl(row.value);
  return res.json({
    identifier: { ...row, qr_url: qrUrl },
  });
};

const deactivateIdentifier = async (req, res) => {
  const userId = req.user.id;
  const rows = await db.query(
    'SELECT id, status FROM identifiers WHERE user_id = ? AND status IN (?, ?) ORDER BY created_at DESC LIMIT 1',
    [userId, 'active', 'pending_activation']
  );
  if (rows.length === 0) {
    return res.status(404).json({ error: 'No hay identificador activo o pendiente para desactivar' });
  }

  const conn = await db.getConnection();
  try {
    await conn.query('START TRANSACTION');
    await conn.query(
      'UPDATE identifiers SET status = ?, deactivated_at = NOW() WHERE id = ?',
      ['disabled', rows[0].id]
    );
    await conn.query(
      'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address) VALUES (?, ?, ?, ?, ?, ?)',
      [userId, 'identifier.deactivate', 'identifiers', String(rows[0].id), JSON.stringify({}), req.ip]
    );
    await conn.query('COMMIT');
  } catch (error) {
    await conn.query('ROLLBACK');
    throw error;
  } finally {
    conn.release();
  }

  return res.json({ message: 'Identificador desactivado' });
};

const replaceIdentifier = async (req, res) => {
  const userId = req.user.id;

  const active = await db.query(
    'SELECT id, value FROM identifiers WHERE user_id = ? AND status = ? ORDER BY created_at DESC LIMIT 1',
    [userId, 'active']
  );
  if (active.length === 0) {
    return res.status(404).json({ error: 'No hay identificador activo para reemplazar' });
  }

  const profile = await ensureProfile(userId);

  let value;
  let tries = 0;
  do {
    value = generateIdentifierValue();
    tries += 1;
    const exists = await db.query('SELECT id FROM identifiers WHERE value = ?', [value]);
    if (exists.length === 0) { break; }
  } while (tries < 10);

  const qrUrl = buildPublicUrl(value);
  const oldId = active[0].id;

  const conn = await db.getConnection();
  let newId;
  try {
    await conn.query('START TRANSACTION');
    await conn.query(
      'UPDATE identifiers SET status = ?, replaced_by_id = NULL WHERE id = ? AND user_id = ?',
      ['replaced', oldId, userId]
    );
    const [insertResult] = await conn.query(
      'INSERT INTO identifiers (user_id, profile_id, value, status, replaced_by_id) VALUES (?, ?, ?, ?, ?)',
      [userId, profile.id, value, 'active', oldId]
    );
    newId = insertResult.insertId;
    await conn.query(
      'UPDATE identifiers SET replaced_by_id = ? WHERE id = ?',
      [newId, oldId]
    );
    await conn.query('UPDATE emergency_profiles SET is_active = 1 WHERE id = ?', [profile.id]);
    await conn.query(
      'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address) VALUES (?, ?, ?, ?, ?, ?)',
      [userId, 'identifier.replace', 'identifiers', String(newId), JSON.stringify({ previous: oldId, value }), req.ip]
    );
    await conn.query('COMMIT');
  } catch (error) {
    await conn.query('ROLLBACK');
    throw error;
  } finally {
    conn.release();
  }

  return res.json({
    identifier: {
      id: newId,
      value,
      status: 'active',
      qr_url: qrUrl,
    },
  });
};

// ---------------------------------------------------------------------------
// Descarga / regeneración de imagen QR (fondo blanco, alto contraste).
// ---------------------------------------------------------------------------
const downloadQr = async (req, res) => {
  const userId = req.user.id;
  const rows = await db.query(
    'SELECT value, status FROM identifiers WHERE user_id = ? ORDER BY created_at DESC LIMIT 1',
    [userId]
  );
  if (rows.length === 0) {
    return res.status(404).json({ error: 'No hay identificador asociado' });
  }

  return sendQrImage(res, rows[0].value, `qr-emergencia-${rows[0].value}.png`);
};

// Descarga/regenera la imagen de un identificador concreto (admin).
const getQrImage = async (req, res) => {
  const { id } = req.params;
  const rows = await db.query(
    'SELECT value, status FROM identifiers WHERE id = ? LIMIT 1',
    [id]
  );
  if (rows.length === 0) {
    return res.status(404).json({ error: 'Identificador no encontrado' });
  }
  return sendQrImage(res, rows[0].value, `QR_${rows[0].value}.png`);
};

const sendQrImage = async (res, value, fileName) => {
  let png;
  try {
    png = await generateQrBuffer(value);
  } catch {
    return res.status(500).json({ error: 'No se pudo generar el código QR' });
  }

  res.set('Content-Type', 'image/png');
  res.set('Content-Disposition', `attachment; filename="${fileName}"`);
  res.set('Cache-Control', 'private, no-store');
  return res.send(png);
};

// ---------------------------------------------------------------------------
// Detalle administrativo de un QR + historial de auditoría.
// ---------------------------------------------------------------------------
const getIdentifierDetail = async (req, res) => {
  const { id } = req.params;
  const rows = await db.query(
    `SELECT i.id, i.user_id, i.value, i.status, i.activation_at, i.print_status,
            i.created_at, i.updated_at, i.deactivated_at, i.order_id,
            u.email, u.role, u.created_at AS user_created_at,
            o.order_number, o.design_id, o.design_name, o.design_image_url, o.sticker_quantity
     FROM identifiers i
     LEFT JOIN users u ON u.id = i.user_id
     LEFT JOIN orders o ON o.id = i.order_id
     WHERE i.id = ?`,
    [id]
  );
  if (rows.length === 0) {
    return res.status(404).json({ error: 'Identificador no encontrado' });
  }
  const row = rows[0];
  const qrUrl = buildPublicUrl(row.value);

  const logs = await db.query(
    `SELECT id, action, entity_id, metadata, ip_address, created_at
     FROM audit_logs
     WHERE entity_type = 'identifiers' AND entity_id = ?
     ORDER BY created_at DESC LIMIT 50`,
    [id]
  );

  return res.json({
    identifier: {
      ...row,
      qr_url: qrUrl,
      user: row.user_id ? { id: row.user_id, email: row.email, role: row.role, created_at: row.user_created_at } : null,
      order: row.order_id ? {
        order_number: row.order_number,
        design_id: row.design_id,
        design_name: row.design_name,
        design_image_url: row.design_image_url,
        sticker_quantity: row.sticker_quantity,
      } : null,
    },
    history: logs,
  });
};

// ---------------------------------------------------------------------------
// Exportación: CSV
// ---------------------------------------------------------------------------
// Protección contra CSV Injection: valores que comienzan con =, +, -, @
// se anteponen con una comilla simple para evitar que Excel/LibreOffice
// los interpreten como fórmulas. El valor original en BD no se altera.
const sanitizeCsvValue = (v) => {
  const s = String(v === null || v === undefined ? '' : v);
  if (/^[=+\-@]/.test(s)) {
    return `'${s}`;
  }
  return s;
};

const escCsv = (v) => {
  const s = sanitizeCsvValue(v);
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
};

const formatDateCsv = (d) => {
  if (!d) { return ''; }
  try {
    return new Date(d).toISOString().slice(0, 19).replace('T', ' ');
  } catch {
    return String(d);
  }
};

const buildQrCsv = (records) => {
  const header = [
    'id_registro',
    'identificador_qr',
    'url_publica',
    'estado_qr',
    'usuario_id',
    'correo_usuario',
    'pedido_referencia',
    'diseno_id',
    'diseno_nombre',
    'fecha_creacion',
    'fecha_actualizacion',
    'estado_impresion',
    'cantidad_stickers',
  ];
  const lines = [header.map(escCsv).join(',')];
  records.forEach((r) => {
    lines.push([
      escCsv(r.id),
      escCsv(r.value),
      escCsv(buildPublicUrl(r.value)),
      escCsv(r.status),
      escCsv(r.user_id),
      escCsv(r.email),
      escCsv(r.order_number),
      escCsv(r.identifier_design_id || r.design_id),
      escCsv(r.design_name),
      formatDateCsv(r.created_at),
      formatDateCsv(r.updated_at),
      escCsv(r.print_status),
      escCsv(r.sticker_quantity),
    ].join(','));
  });
  const body = lines.join('\n') + '\n';
  // UTF-8 BOM para compatibilidad con Excel.
  return '\uFEFF' + body;
};

const exportQrsCsv = async (req, res) => {
  const { ids } = req.query;
  if (!ids) {
    return res.status(400).json({ error: 'Faltan identificadores de usuario', code: 'missing_ids' });
  }
  const idList = ids.split(',').map((x) => parseInt(x, 10)).filter((x) => !Number.isNaN(x));
  if (idList.length === 0) {
    return res.status(400).json({ error: 'Identificadores inválidos', code: 'invalid_ids' });
  }

  const placeholders = idList.map(() => '?').join(',');
  const rows = await db.query(
    `SELECT i.id, i.user_id, i.value, i.status, i.created_at, i.print_status, i.order_id,
            o.order_number, o.design_id, o.design_name, o.sticker_quantity,
            u.email
     FROM identifiers i
     JOIN users u ON u.id = i.user_id
     LEFT JOIN orders o ON o.id = i.order_id
     WHERE i.user_id IN (${placeholders})
     ORDER BY i.created_at DESC`,
    idList
  );

  const csv = buildQrCsv(rows);
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="qr-export.csv"');
  res.set('Cache-Control', 'private, no-store');
  return res.send(csv);
};

// ---------------------------------------------------------------------------
// Exportación: ZIP de imágenes QR
// ---------------------------------------------------------------------------
const exportQrsZip = async (req, res) => {
  const { ids } = req.query;
  if (!ids) {
    return res.status(400).json({ error: 'Faltan identificadores de usuario', code: 'missing_ids' });
  }
  const idList = ids.split(',').map((x) => parseInt(x, 10)).filter((x) => !Number.isNaN(x));
  if (idList.length === 0) {
    return res.status(400).json({ error: 'Identificadores inválidos', code: 'invalid_ids' });
  }

  const placeholders = idList.map(() => '?').join(',');
  const rows = await db.query(
    `SELECT i.id, i.user_id, i.value, i.status, i.print_status, i.order_id,
            o.order_number, o.design_id, o.design_name, o.sticker_quantity,
            u.email
     FROM identifiers i
     JOIN users u ON u.id = i.user_id
     LEFT JOIN orders o ON o.id = i.order_id
     WHERE i.user_id IN (${placeholders})`,
    idList
  );

  if (rows.length === 0) {
    return res.status(404).json({ error: 'No se encontraron QR para exportar', code: 'not_found' });
  }

  const archive = archiver('zip', { zlib: { level: 6 } });

  res.set('Content-Type', 'application/zip');
  res.set('Content-Disposition', 'attachment; filename="qrs-export.zip"');
  res.set('Cache-Control', 'private, no-store');

  archive.pipe(res);

  archive.on('error', () => {
    if (!res.headersSent) {
      return res.status(500).json({ error: 'Error generando el ZIP', code: 'zip_error' });
    }
    res.end();
  });

  for (const row of rows) {
    try {
      const png = await generateQrBuffer(row.value);
      archive.append(png, { name: `QR_${row.value}.png` });
    } catch {
      // Si falla una imagen, se omite del ZIP pero continúa el resto.
    }
  }

  // Añadir archivo de identificación (CSV embebido) dentro del ZIP.
  const csv = buildQrCsv(rows);
  archive.append(csv, { name: 'identificacion_qrs.csv' });

  await archive.finalize();
};

// ---------------------------------------------------------------------------
// Exportación: PDF para impresión (cuadrícula configurable).
// ---------------------------------------------------------------------------
const exportQrsPdf = async (req, res) => {
  const { ids, columns = '3', rowsPerPage = '5', size_mm = '25', gap_mm = '8', margin_mm = '12' } = req.query;
  if (!ids) {
    return res.status(400).json({ error: 'Faltan identificadores de usuario', code: 'missing_ids' });
  }
  const idList = ids.split(',').map((x) => parseInt(x, 10)).filter((x) => !Number.isNaN(x));
  if (idList.length === 0) {
    return res.status(400).json({ error: 'Identificadores inválidos', code: 'invalid_ids' });
  }

  const columnsNum = Math.max(1, Math.min(10, parseInt(columns, 10) || 3));
  const rowsNum = Math.max(1, Math.min(20, parseInt(rowsPerPage, 10) || 5));
  const size = Math.max(15, Math.min(100, parseFloat(size_mm) || 25)); // mm
  const gap = Math.max(0, Math.min(30, parseFloat(gap_mm) || 8)); // mm
  const margin = Math.max(0, Math.min(40, parseFloat(margin_mm) || 12)); // mm

  const placeholders = idList.map(() => '?').join(',');
  const qrRows = await db.query(
    `SELECT i.value, i.status, i.print_status, u.email
     FROM identifiers i
     JOIN users u ON u.id = i.user_id
     WHERE i.user_id IN (${placeholders})
     ORDER BY i.created_at DESC`,
    idList
  );

  if (qrRows.length === 0) {
    return res.status(404).json({ error: 'No se encontraron QR para imprimir', code: 'not_found' });
  }

  // A4 en puntos (1 mm = 2.83465 pt)
  const MM_TO_PT = 2.834645669;
  const pageW = 210 * MM_TO_PT;
  const pageH = 297 * MM_TO_PT;
  const gapPt = gap * MM_TO_PT;
  const marginPt = margin * MM_TO_PT;
  const usableW = pageW - 2 * marginPt;
  const usableH = pageH - 2 * marginPt;

  // Respeta columnas/filas solicitadas y ajusta el tamaño de celda para que quepa en la página sin recortes.
  const cellW = size * MM_TO_PT;
  const cellH = size * MM_TO_PT;
  const maxCellW = (usableW - (columnsNum - 1) * gapPt) / columnsNum;
  const maxCellH = (usableH - (rowsNum - 1) * gapPt) / rowsNum;
  const cellPt = Math.min(cellW, cellH, maxCellW, maxCellH);


  const doc = new PDFDocument({ size: 'A4', layout: 'portrait', margin: 0 });
  const buffers = [];
  doc.on('data', (b) => buffers.push(b));
  const end = new Promise((resolve) => doc.on('end', resolve));

  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', 'attachment; filename="qrs-impresion.pdf"');
  res.set('Cache-Control', 'private, no-store');

  doc.pipe(res);

  let index = 0;
  const total = qrRows.length;
  while (index < total) {
    if (index > 0) {
      doc.addPage();
    }
    for (let r = 0; r < rowsNum && index < total; r++) {
      for (let c = 0; c < columnsNum && index < total; c++) {
        const row = qrRows[index];
        const x = marginPt + c * (cellPt + gapPt);
        const y = marginPt + r * (cellPt + gapPt);
        const qrUrl = buildPublicUrl(row.value);
        const png = await QRCode.toBuffer(qrUrl, {
          type: 'buffer', width: 900, margin: 3,
          color: { dark: '#0b1016', light: '#ffffff' },
        });
        const img = doc.openImage(png);
        const imgW = cellPt * 0.82;
        const imgH = cellPt * 0.82;
        doc.image(img, x + (cellPt - imgW) / 2, y + (cellPt - imgH) / 2 - cellPt * 0.06, {
          width: imgW,
          height: imgH,
        });
        doc.fontSize(7).fillColor('#111').text(`QR_${row.value}`, x, y + cellH - 9, {
          width: cellW,
          align: 'center',
        });
        index += 1;
      }
    }
  }

  doc.end();
  await end;
};

// ---------------------------------------------------------------------------
// Archivado lógico de un QR (no DELETE físico).
// ---------------------------------------------------------------------------
const archiveQr = async ({ qrId, actorId, reason = null, ipAddress = null, force = false }) => {
  const conn = await db.getConnection();
  try {
    await conn.query('START TRANSACTION');

    const [qrRows] = await conn.query(
      'SELECT id, value, user_id, status, print_status, archived_at, order_id FROM identifiers WHERE id = ? FOR UPDATE',
      [qrId]
    );
    if (qrRows.length === 0) {
      await conn.query('ROLLBACK');
      return { error: 'qr_not_found', status: 404 };
    }
    const qr = qrRows[0];
    if (qr.archived_at) {
      await conn.query('ROLLBACK');
      return { error: 'qr_already_archived', status: 409 };
    }

    // No archivar un QR vinculado a un pedido en producción o envío, salvo
    // operación administrativa explícita y auditada (force).
    if (!force && qr.order_id) {
      const [orders] = await conn.query(
        'SELECT id, order_number, commercial_status, payment_status FROM orders WHERE id = ?',
        [qr.order_id]
      );
      if (orders.length) {
        const order = orders[0];
        if (['preparing', 'shipped', 'delivered'].includes(order.commercial_status)) {
          await conn.query('ROLLBACK');
          return {
            error: 'qr_in_production_or_shipping',
            status: 409,
            detail: `El QR está vinculado al pedido ${order.order_number} en estado ${order.commercial_status}.`,
          };
        }
      }
    }

    // No archivar un QR vinculado a un usuario, salvo operación administrativa
    // explícita y auditada (force).
    if (!force && qr.user_id) {
      await conn.query('ROLLBACK');
      return {
        error: 'qr_linked_to_user',
        status: 409,
        detail: `El QR está vinculado al usuario ${qr.user_id}. No se puede archivar un QR asignado.`,
      };
    }

    await conn.query(
      'UPDATE identifiers SET archived_at = NOW(), archived_by = ? WHERE id = ?',
      [actorId, qrId]
    );
    await conn.query(
      'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address) VALUES (?, ?, ?, ?, ?, ?)',
      [
        actorId,
        'qr.archive',
        'identifiers',
        String(qrId),
        JSON.stringify({ value: qr.value, reason, previous_user_id: qr.user_id, order_id: qr.order_id }),
        ipAddress,
      ]
    );

    await conn.query('COMMIT');
    return { qr_id: qrId, value: qr.value, archived: true };
  } catch (error) {
    await conn.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
};

// ---------------------------------------------------------------------------
// Activar / desactivar un QR (cambia el estado comercial entre active y disabled).
// Un QR desactivado no escanea ni devuelve información de emergencia.
// ---------------------------------------------------------------------------
const setQrStatus = async ({ qrId, status, actorId, ipAddress = null }) => {
  const allowed = ['active', 'disabled'];
  if (!allowed.includes(status)) {
    return { error: 'invalid_status', status: 400 };
  }
  const conn = await db.getConnection();
  try {
    await conn.query('START TRANSACTION');

    const [qrRows] = await conn.query(
      'SELECT id, value, user_id, status, archived_at FROM identifiers WHERE id = ? FOR UPDATE',
      [qrId]
    );
    if (qrRows.length === 0) {
      await conn.query('ROLLBACK');
      return { error: 'qr_not_found', status: 404 };
    }
    const qr = qrRows[0];

    if (qr.archived_at) {
      await conn.query('ROLLBACK');
      return { error: 'qr_archived', status: 409, detail: 'No se puede activar/desactivar un QR archivado.' };
    }

    const previous = qr.status;
    if (previous === status) {
      await conn.query('ROLLBACK');
      return { error: 'qr_already_status', status: 409, detail: `El QR ya está ${status}.` };
    }

    await conn.query(
      'UPDATE identifiers SET status = ? WHERE id = ?',
      [status, qrId]
    );
    await conn.query(
      'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address) VALUES (?, ?, ?, ?, ?, ?)',
      [
        actorId,
        `qr.status_${status}`,
        'identifiers',
        String(qrId),
        JSON.stringify({ value: qr.value, previous_status: previous, new_status: status, user_id: qr.user_id }),
        ipAddress,
      ]
    );

    await conn.query('COMMIT');
    return { qr_id: qrId, value: qr.value, previous_status: previous, status };
  } catch (error) {
    await conn.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
};

// ---------------------------------------------------------------------------
// Eliminar un QR (borrado físico). Solo se permite si no está vinculado a un
// pedido en producción o a un usuario activo, salvo operación forzada.
// ---------------------------------------------------------------------------
const deleteQr = async ({ qrId, actorId, ipAddress = null, force = false }) => {
  const conn = await db.getConnection();
  try {
    await conn.query('START TRANSACTION');

    const [qrRows] = await conn.query(
      'SELECT id, value, user_id, status, archived_at, order_id FROM identifiers WHERE id = ? FOR UPDATE',
      [qrId]
    );
    if (qrRows.length === 0) {
      await conn.query('ROLLBACK');
      return { error: 'qr_not_found', status: 404 };
    }
    const qr = qrRows[0];

    if (qr.archived_at) {
      await conn.query('ROLLBACK');
      return { error: 'qr_archived', status: 409, detail: 'El QR ya está archivado.' };
    }

    // No eliminar un QR vinculado a un usuario salvo operación forzada.
    if (!force && qr.user_id) {
      await conn.query('ROLLBACK');
      return {
        error: 'qr_linked_to_user',
        status: 409,
        detail: `El QR está vinculado al usuario ${qr.user_id}. No se puede eliminar un QR asignado.`,
      };
    }

    // No eliminar un QR vinculado a un pedido en producción salvo operación forzada.
    if (!force && qr.order_id) {
      const [orders] = await conn.query(
        'SELECT id, order_number, commercial_status FROM orders WHERE id = ?',
        [qr.order_id]
      );
      if (orders.length) {
        const order = orders[0];
        if (['preparing', 'shipped', 'delivered', 'paid'].includes(order.commercial_status)) {
          await conn.query('ROLLBACK');
          return {
            error: 'qr_in_production_or_shipping',
            status: 409,
            detail: `El QR está vinculado al pedido ${order.order_number} en estado ${order.commercial_status}.`,
          };
        }
      }
    }

    const value = qr.value;
    await conn.query('DELETE FROM identifiers WHERE id = ?', [qrId]);
    await conn.query(
      'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address) VALUES (?, ?, ?, ?, ?, ?)',
      [
        actorId,
        'qr.delete',
        'identifiers',
        String(qrId),
        JSON.stringify({ value, previous_user_id: qr.user_id, order_id: qr.order_id, previous_status: qr.status }),
        ipAddress,
      ]
    );

    await conn.query('COMMIT');
    return { qr_id: qrId, value, deleted: true };
  } catch (error) {
    await conn.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
};
const bulkUpdatePrintStatus = async ({ qr_ids, print_status, actorId, ipAddress = null }) => {
  if (!Array.isArray(qr_ids) || qr_ids.length === 0) {
    return { error: 'missing_qr_ids', status: 400 };
  }
  const allowed = ['pending_print', 'sent_to_print', 'printed', 'delivered', 'cancelled'];
  if (!allowed.includes(print_status)) {
    return { error: 'invalid_print_status', status: 400 };
  }

  // Ordenar para adquirir bloqueos en orden determinista y evitar interbloqueos.
  const idList = qr_ids
    .map((x) => parseInt(x, 10))
    .filter((x) => Number.isFinite(x))
    .sort((a, b) => a - b);
  if (idList.length === 0) {
    return { error: 'invalid_qr_ids', status: 400 };
  }

  const conn = await db.getConnection();
  try {
    await conn.query('START TRANSACTION');

    const [qrRows] = await conn.query(
      `SELECT id, value, user_id, print_status, archived_at, order_id
       FROM identifiers WHERE id IN (${idList.map(() => '?').join(',')}) FOR UPDATE`,
      idList
    );
    const qrById = {};
    for (const qr of qrRows) { qrById[qr.id] = qr; }

    const orderIds = [...new Set(qrRows.map((q) => q.order_id).filter(Boolean))];
    const ordersById = {};
    if (orderIds.length) {
      const [orders] = await conn.query(
        `SELECT id, order_number, payment_status, commercial_status FROM orders WHERE id IN (${orderIds.map(() => '?').join(',')})`,
        orderIds
      );
      for (const o of orders) { ordersById[o.id] = o; }
    }

    const accepted = [];
    const rejected = [];

    for (const qrId of idList) {
      const qr = qrById[qrId];
      if (!qr) {
        rejected.push({ qr_id: qrId, reason: 'qr_not_found' });
        continue;
      }
      if (qr.archived_at) {
        rejected.push({ qr_id: qrId, reason: 'qr_archived' });
        continue;
      }
      // Los estados de producción requieren un pedido con pago aprobado.
      if (['sent_to_print', 'printed', 'delivered'].includes(print_status)) {
        const order = qr.order_id ? ordersById[qr.order_id] : null;
        if (!order || order.payment_status !== 'approved') {
          rejected.push({
            qr_id: qrId,
            reason: 'no_paid_order',
            detail: 'El QR no tiene un pedido asociado con pago aprobado.',
          });
          continue;
        }
      }

      const previous = qr.print_status;
      await conn.query('UPDATE identifiers SET print_status = ? WHERE id = ?', [print_status, qrId]);
      await conn.query(
        'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address) VALUES (?, ?, ?, ?, ?, ?)',
        [
          actorId,
          'qr.print_status_change',
          'identifiers',
          String(qrId),
          JSON.stringify({ value: qr.value, previous_print_status: previous, new_print_status: print_status }),
          ipAddress,
        ]
      );
      accepted.push({ qr_id: qrId, value: qr.value, previous_print_status: previous, print_status });
    }

    await conn.query(
      'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address) VALUES (?, ?, ?, ?, ?, ?)',
      [
        actorId,
        'admin.qr.bulk_print_status',
        'identifiers',
        String(idList.length),
        JSON.stringify({ print_status, accepted_count: accepted.length, rejected_count: rejected.length, accepted, rejected }),
        ipAddress,
      ]
    );

    await conn.query('COMMIT');
    return {
      accepted,
      rejected,
      accepted_count: accepted.length,
      rejected_count: rejected.length,
      print_status,
    };
  } catch (error) {
    await conn.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
};

// ---------------------------------------------------------------------------
// Administración centralizada de QR (módulo /admin/qrs)
// ---------------------------------------------------------------------------

const listQrsAdmin = async (filters = {}) => {
  const {
    q, user_id, status, print_status, design_id, from, to,
    linked, archived, page = 1, limit = 25,
  } = filters;

  const where = [];
  const params = [];
  if (q) { where.push('(i.value LIKE ? OR u.email LIKE ?)'); params.push(`%${q}%`, `%${q}%`); }
  if (user_id) { where.push('i.user_id = ?'); params.push(user_id); }
  if (status) { where.push('i.status = ?'); params.push(status); }
  if (print_status) { where.push('i.print_status = ?'); params.push(print_status); }
  if (linked === 'true') { where.push('i.user_id IS NOT NULL'); }
  else if (linked === 'false') { where.push('i.user_id IS NULL'); }
  // Archivado lógico: por defecto se excluyen los QR archivados de las listas operativas.
  if (archived === 'true') { where.push('i.archived_at IS NOT NULL'); }
  else if (archived === 'all') { /* se incluyen ambos */ }
  else { where.push('i.archived_at IS NULL'); }
  if (from) { where.push('i.created_at >= ?'); params.push(from); }
  if (to) { where.push('i.created_at <= ?'); params.push(to); }
  const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const p = Math.max(1, parseInt(page, 10) || 1);
  const l = Math.min(100, Math.max(1, parseInt(limit, 10) || 25));
  const offset = (p - 1) * l;

  // design filter requiere join con orders (el diseño se guarda en la orden).
  const designJoin = design_id ? 'LEFT JOIN orders o ON o.id = i.order_id' : 'LEFT JOIN orders o ON o.id = i.order_id';
  const whereDesign = design_id ? (where.length ? 'AND ' : 'WHERE ') + 'o.design_id = ?' : '';
  const allParams = design_id ? params.concat([design_id]) : params;

  const rows = await db.query(
    `SELECT i.id, i.user_id, i.value, i.status, i.activation_at, i.print_status,
            i.created_at, i.updated_at, i.deactivated_at, i.archived_at, i.archived_by,
            i.order_id, i.replaced_by_id,
            u.email, u.role, u.created_at AS user_created_at,
            o.order_number, o.design_id, o.design_name, o.sticker_quantity
     FROM identifiers i
     LEFT JOIN users u ON u.id = i.user_id
     ${designJoin}
     ${whereSql} ${whereDesign}
     ORDER BY i.created_at DESC, i.id DESC
     LIMIT ? OFFSET ?`,
    allParams.concat([l, offset])
  );

  const [countRow] = await db.query(
    `SELECT COUNT(*) AS total FROM identifiers i
     LEFT JOIN users u ON u.id = i.user_id
     ${designJoin}
     ${whereSql} ${whereDesign}`,
    allParams
  );

  return {
    qrs: rows.map((r) => ({
      id: r.id,
      user_id: r.user_id,
      value: r.value,
      status: r.status,
      activation_at: r.activation_at,
      print_status: r.print_status,
      created_at: r.created_at,
      updated_at: r.updated_at,
      deactivated_at: r.deactivated_at,
      archived_at: r.archived_at,
      archived_by: r.archived_by,
      order_id: r.order_id,
      replaced_by_id: r.replaced_by_id,
      user: { id: r.user_id, email: r.email, role: r.role, created_at: r.user_created_at },
      order: r.order_id ? { id: r.order_id, order_number: r.order_number, design_id: r.design_id, design_name: r.design_name, sticker_quantity: r.sticker_quantity } : null,
    })),
    pagination: { page: p, limit: l, total: countRow.total, pages: Math.ceil(countRow.total / l) },
  };
};

const qrStats = async () => {
  const byStatus = await db.query(
    `SELECT status, COUNT(*) AS total FROM identifiers GROUP BY status`
  );
  const byPrint = await db.query(
    `SELECT print_status, COUNT(*) AS total FROM identifiers GROUP BY print_status`
  );
  const linked = await db.query(
    `SELECT COUNT(*) AS total FROM identifiers WHERE user_id IS NOT NULL`
  );
  const unlinked = await db.query(
    `SELECT COUNT(*) AS total FROM identifiers WHERE user_id IS NULL`
  );
  const totalRow = await db.query('SELECT COUNT(*) AS total FROM identifiers');
  return {
    total: totalRow[0].total,
    by_status: byStatus.reduce((acc, r) => { acc[r.status] = Number(r.total); return acc; }, {}),
    by_print_status: byPrint.reduce((acc, r) => { acc[r.print_status] = Number(r.total); return acc; }, {}),
    linked: Number(linked[0].total),
    unlinked: Number(unlinked[0].total),
  };
};

// Vincula un QR disponible a un usuario (transaccional, auditable, restringido).
const linkQrToUser = async ({ qrId, userId, actorId, ipAddress = null }) => {
  const conn = await db.getConnection();
  try {
    await conn.query('START TRANSACTION');

    const [qrRows] = await conn.query(
      'SELECT id, value, user_id, status, print_status FROM identifiers WHERE id = ? FOR UPDATE',
      [qrId]
    );
    if (qrRows.length === 0) {
      await conn.query('ROLLBACK');
      return { error: 'qr_not_found', status: 404 };
    }
    const qr = qrRows[0];

    // Nunca reasignar un QR ya impreso, entregado o vinculado a otro usuario.
    if (qr.user_id && qr.user_id !== userId) {
      await conn.query('ROLLBACK');
      return { error: 'qr_already_linked', status: 409 };
    }
    if (qr.print_status === 'printed' || qr.print_status === 'delivered' || qr.status === 'replaced') {
      await conn.query('ROLLBACK');
      return { error: 'qr_not_eligible', status: 409 };
    }

    // El usuario destino no puede tener otro QR vigente.
    const [userRows] = await conn.query(
      'SELECT id, value, status FROM identifiers WHERE user_id = ? AND status IN (?, ?) FOR UPDATE',
      [userId, 'active', 'pending_activation']
    );
    if (userRows.length > 0) {
      await conn.query('ROLLBACK');
      return { error: 'user_already_has_qr', status: 409 };
    }

    /* ───── Crear pedido automático al asignar QR desde admin ───── */
    const [products] = await conn.query(
      'SELECT id, name, price, currency FROM products WHERE slug = ? AND is_active = 1 LIMIT 1',
      ['sticker-qr-personalizado']
    );
    let orderId = null;
    let orderNumber = null;
    if (products.length > 0) {
      const product = products[0];
      const generateOrderNumber = () => {
        const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
        const random = crypto.randomBytes(3).toString('hex').toUpperCase();
        return `EID-${date}-${random}`;
      };
      orderNumber = generateOrderNumber();

      const [orderResult] = await conn.query(
        `INSERT INTO orders
          (order_number, user_id, product_id, design_id, design_name, sticker_quantity,
           commercial_status, payment_status, total_amount, currency, inventory_origin)
        VALUES (?, ?, ?, NULL, NULL, 2, 'paid', 'approved', 0.00, 'COP', 'on_demand')`,
        [orderNumber, userId, product.id]
      );
      orderId = orderResult.insertId;

      await conn.query(
        `INSERT INTO order_items (order_id, product_id, name, price, quantity)
         VALUES (?, ?, ?, ?, 1)`,
        [orderId, product.id, product.name, product.price || 0]
      );

      await conn.query(
        `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address) VALUES (?, ?, ?, ?, ?, ?)`,
        [
          actorId,
          'order.create_admin_qr_link',
          'orders',
          String(orderId),
          JSON.stringify({ order_number: orderNumber, user_id: userId, product_id: product.id, source: 'qr_link' }),
          ipAddress,
        ]
      );
    }

    /* ───── Vincular QR al usuario y activarlo (pending_activation → active) ───── */
    await conn.query(
      'UPDATE identifiers SET user_id = ?, status = ?, activation_at = COALESCE(activation_at, NOW()), order_id = ? WHERE id = ?',
      [userId, 'active', orderId, qrId]
    );

    /* Activar solo el perfil de emergencia principal del usuario. */
    const [mainProfileRows] = await conn.query(
      'SELECT id FROM emergency_profiles WHERE user_id = ? AND is_main = 1 LIMIT 1',
      [userId]
    );
    if (mainProfileRows.length > 0) {
      await conn.query('UPDATE emergency_profiles SET is_active = 1 WHERE id = ?', [mainProfileRows[0].id]);
    }
    await conn.query(
      'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address) VALUES (?, ?, ?, ?, ?, ?)',
      [
        actorId,
        'qr.link_to_user',
        'identifiers',
        String(qrId),
        JSON.stringify({ value: qr.value, user_id: userId, previous_user_id: qr.user_id, order_id: orderId, order_number: orderNumber }),
        ipAddress,
      ]
    );

    await conn.query('COMMIT');
    return {
      qr_id: qrId,
      value: qr.value,
      user_id: userId,
      status: 'active',
      order_id: orderId,
      order_number: orderNumber,
      activated: true,
    };
  } catch (error) {
    await conn.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
};

// Desvincula un QR de su usuario (transaccional, auditable). No borra historial.
const unlinkQrFromUser = async ({ qrId, actorId, ipAddress = null }) => {
  const conn = await db.getConnection();
  try {
    await conn.query('START TRANSACTION');

    const [qrRows] = await conn.query(
      'SELECT id, value, user_id, status, print_status FROM identifiers WHERE id = ? FOR UPDATE',
      [qrId]
    );
    if (qrRows.length === 0) {
      await conn.query('ROLLBACK');
      return { error: 'qr_not_found', status: 404 };
    }
    const qr = qrRows[0];
    if (!qr.user_id) {
      await conn.query('ROLLBACK');
      return { error: 'qr_not_linked', status: 409 };
    }
    // Nunca desvincular automáticamente un QR impreso/entregado: requiere acción explícita de admin y queda auditado.
    if (qr.print_status === 'delivered') {
      await conn.query('ROLLBACK');
      return { error: 'qr_delivered_cannot_unlink', status: 409 };
    }

    const previousUserId = qr.user_id;
    await conn.query(
      'UPDATE identifiers SET user_id = NULL, status = ? WHERE id = ?',
      ['deactivated', qrId]
    );
    await conn.query(
      'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address) VALUES (?, ?, ?, ?, ?, ?)',
      [
        actorId,
        'qr.unlink_from_user',
        'identifiers',
        String(qrId),
        JSON.stringify({ value: qr.value, previous_user_id: previousUserId }),
        ipAddress,
      ]
    );

    await conn.query('COMMIT');
    return { qr_id: qrId, value: qr.value, user_id: null, status: 'deactivated' };
  } catch (error) {
    await conn.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
};

// Cambia el estado de producción/impresión de un QR (independiente de activación).
const setQrPrintStatus = async ({ qrId, printStatus, actorId, ipAddress = null }) => {
  const valid = ['pending_print', 'sent_to_print', 'printed', 'delivered', 'cancelled'];
  if (!valid.includes(printStatus)) {
    return { error: 'invalid_print_status', status: 400 };
  }
  const conn = await db.getConnection();
  try {
    await conn.query('START TRANSACTION');

    const [qrRows] = await conn.query(
      'SELECT id, value, user_id, print_status, status FROM identifiers WHERE id = ? FOR UPDATE',
      [qrId]
    );
    if (qrRows.length === 0) {
      await conn.query('ROLLBACK');
      return { error: 'qr_not_found', status: 404 };
    }
    const qr = qrRows[0];
    const previous = qr.print_status;

    await conn.query(
      'UPDATE identifiers SET print_status = ? WHERE id = ?',
      [printStatus, qrId]
    );
    await conn.query(
      'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address) VALUES (?, ?, ?, ?, ?, ?)',
      [
        actorId,
        'qr.print_status_change',
        'identifiers',
        String(qrId),
        JSON.stringify({ value: qr.value, previous_print_status: previous, new_print_status: printStatus }),
        ipAddress,
      ]
    );

    await conn.query('COMMIT');
    return { qr_id: qrId, value: qr.value, previous_print_status: previous, print_status: printStatus };
  } catch (error) {
    await conn.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
};

// Obtiene identificadores por sus IDs (para exportación de producción), con usuario, pedido y diseño.
const fetchQrsByIds = async (qrIds) => {
  if (!qrIds || qrIds.length === 0) {return [];}
  const placeholders = qrIds.map(() => '?').join(',');
  return db.query(
    `SELECT i.id, i.user_id, i.value, i.status, i.activation_at, i.print_status, i.created_at, i.updated_at, i.order_id,
            i.design_id AS identifier_design_id,
            u.email, u.role,
            o.order_number, o.design_id AS order_design_id, o.design_name, o.sticker_quantity,
            pd.image_url AS design_image_url, pd.name AS design_name_from_table
     FROM identifiers i
     LEFT JOIN users u ON u.id = i.user_id
     LEFT JOIN orders o ON o.id = i.order_id
     LEFT JOIN product_designs pd ON pd.id = i.design_id
     WHERE i.id IN (${placeholders})
     ORDER BY i.created_at DESC`,
    qrIds
  );
};

// Exportación CSV de producción por IDs de QR.
const exportQrsByIdsCsv = async (qrIds) => {
  const rows = await fetchQrsByIds(qrIds);
  if (rows.length === 0) {
    return { error: 'no_qrs', status: 404 };
  }
  const csv = buildQrCsv(rows);
  return { csv };
};

// Exportación ZIP de producción por IDs de QR (imágenes individuales + CSV embebido).
// Estructura organizada:
//   PRODUCCION_QR_YYYYMMDD_HHMMSS/
//     ├── QR_PNG/
//     │     ├── QR_000001_emg_xxxx.png
//     │     └── ...
//     └── DOCUMENTACION/
//           ├── identificacion_qrs.csv
//           └── resumen_produccion.txt
const exportQrsByIdsZip = async (qrIds, res) => {
  const rows = await fetchQrsByIds(qrIds);
  if (rows.length === 0) {
    return { error: 'no_qrs', status: 404 };
  }

  const archiver = require('archiver');
  const archive = archiver('zip', { zlib: { level: 6 } });

  const timestamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
  const rootFolder = `PRODUCCION_QR_${timestamp}`;
  const pngFolder = `${rootFolder}/QR_PNG`;
  const docFolder = `${rootFolder}/DOCUMENTACION`;

  res.set('Content-Type', 'application/zip');
  res.set('Content-Disposition', `attachment; filename="${rootFolder}.zip"`);
  res.set('Cache-Control', 'private, no-store');

  archive.pipe(res);

  archive.on('error', () => {
    if (!res.headersSent) {
      return res.status(500).json({ error: 'Error generando el ZIP', code: 'zip_error' });
    }
    res.end();
  });

  let imagesGenerated = 0;
  const designSet = new Set();

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const paddedId = String(i + 1).padStart(6, '0');
    try {
      const png = await generateQrBuffer(row.value);
      if (png && png.length > 0) {
        archive.append(png, { name: `${pngFolder}/QR_${paddedId}_${row.value}.png` });
        imagesGenerated += 1;
      }
    } catch {
      // Si falla una imagen, se omite del ZIP pero continúa el resto.
    }
    if (row.identifier_design_id || row.design_id) {
      designSet.add(row.identifier_design_id || row.design_id);
    }
  }

  // CSV de identificación dentro de DOCUMENTACION/
  const csv = buildQrCsv(rows);
  archive.append(csv, { name: `${docFolder}/identificacion_qrs.csv` });

  // Resumen de producción dentro de DOCUMENTACION/
  const now = new Date();
  const summaryLines = [
    'RESUMEN DE PRODUCCIÓN - TU QR TE CUIDA',
    '=======================================',
    '',
    `Fecha de generación: ${now.toISOString()}`,
    `Cantidad total de QR solicitados: ${rows.length}`,
    `Cantidad de imágenes generadas: ${imagesGenerated}`,
    `Diseños involucrados: ${designSet.size > 0 ? Array.from(designSet).join(', ') : 'Ninguno'}`,
    `Proceso de exportación: ZIP de producción de códigos QR`,
    '',
    'Contenido del paquete:',
    `  - ${pngFolder}/ : imágenes PNG individuales de cada código QR`,
    `  - ${docFolder}/identificacion_qrs.csv : listado administrativo de QR`,
    `  - ${docFolder}/resumen_produccion.txt : este archivo`,
    '',
    'Nota: Este archivo contiene únicamente información necesaria para',
    'identificar y gestionar los códigos QR. No incluye datos privados,',
    'información médica, contactos de emergencia, contraseñas ni tokens.',
    '',
  ];
  archive.append(summaryLines.join('\n'), { name: `${docFolder}/resumen_produccion.txt` });

  await archive.finalize();
  return { sent: true };
};

// ---------------------------------------------------------------------------
// Utilidad: descargar imagen desde URL (para diseños de stickers)
// ---------------------------------------------------------------------------
const fetchImageBuffer = async (url) => {
  if (!url) { return null; }
  try {
    // Resolver URLs relativas contra el host del backend
    const fullUrl = url.startsWith('/') ? `${config.appUrl.replace(/\/+$/, '')}${url}` : url;
    const httpModule = /^https:/i.test(fullUrl) ? require('https') : require('http');
    return await new Promise((resolve, reject) => {
      httpModule.get(fullUrl, (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => resolve(Buffer.concat(chunks)));
      }).on('error', reject);
    });
  } catch {
    return null;
  }
};

// ---------------------------------------------------------------------------
// Generador de PDF para stickers personalizados (producción física)
// Cada QR se duplica (×2 stickers idénticos), agrupado por diseño.
// Páginas de tamaño físico real (no A4), escala 1:1.
// ---------------------------------------------------------------------------
const generateStickerPdf = async ({
  design,
  pages, // array de páginas, cada una con array de stickers (qr + copy)
  pageWidthMm,
  pageHeightMm,
  stickerWidthMm,
  stickerHeightMm,
  gapMm,
  marginMm,
  cut,
}) => {
  const PDFDocument = require('pdfkit');
  const MM_TO_PT = 2.834645669;

  const pageW = pageWidthMm * MM_TO_PT;
  const pageH = pageHeightMm * MM_TO_PT;
  const stickerW = stickerWidthMm * MM_TO_PT;
  const stickerH = stickerHeightMm * MM_TO_PT;
  const gap = gapMm * MM_TO_PT;
  const margin = marginMm * MM_TO_PT;

  const usableW = pageW - 2 * margin;
  const usableH = pageH - 2 * margin;

  // Calcular columnas y filas máximas que caben
  const colPitch = stickerW + gap;
  const rowPitch = stickerH + gap;
  const maxCols = Math.max(1, Math.floor((usableW + gap) / colPitch));
  const maxRows = Math.max(1, Math.floor((usableH + gap) / rowPitch));

  // Máximo 5 QR por página = 10 stickers físicos

  const buffers = [];
  const doc = new PDFDocument({ size: [pageW, pageH], layout: 'portrait', margin: 0 });
  doc.on('data', (b) => buffers.push(b));

  const designImageBuffer = await fetchImageBuffer(design.image_url);

  for (let p = 0; p < pages.length; p++) {
    if (p > 0) { doc.addPage(); }

    const stickers = pages[p];
    const stickerCount = stickers.length;

    // Calcular distribución real para esta página (no exceder maxStickersPerPage)
    const cols = Math.min(maxCols, Math.ceil(Math.sqrt(stickerCount)));
    const rowsNeeded = Math.ceil(stickerCount / cols);

    // Ajustar si hay demasiadas filas
    let finalCols = cols;
    let finalRows = rowsNeeded;
    while (finalRows > maxRows && finalCols < maxCols) {
      finalCols += 1;
      finalRows = Math.ceil(stickerCount / finalCols);
    }

    // Si todavía no cabe, usar máximo posible
    const effectiveCols = Math.min(finalCols, maxCols);
    const effectiveRows = Math.min(finalRows, maxRows);

    const cellW = stickerW;
    const cellH = stickerH;

    // Nota técnica fuera del área de impresión
    doc.fontSize(7).fillColor('#666666').text(
      'IMPRIMIR AL 100 % — NO AJUSTAR A PÁGINA',
      margin,
      margin / 2,
      { width: pageW - 2 * margin, align: 'center' }
    );

    // Dibujar stickers
    let stickerIndex = 0;
    for (let r = 0; r < effectiveRows && stickerIndex < stickerCount; r++) {
      for (let c = 0; c < effectiveCols && stickerIndex < stickerCount; c++) {
        const sticker = stickers[stickerIndex];
        const x = margin + c * colPitch;
        const y = margin + r * rowPitch;

        // Fondo: imagen del diseño (escalada proporcionalmente dentro del sticker)
        if (designImageBuffer) {
          try {
            doc.image(designImageBuffer, x, y, {
              fit: [cellW, cellH],
              align: 'center',
              valign: 'center',
            });
          } catch {
            // Si falla la imagen del diseño, dejar fondo blanco
            doc.rect(x, y, cellW, cellH).fill('#ffffff');
          }
        } else {
          doc.rect(x, y, cellW, cellH).fill('#ffffff');
        }

        // Código QR centrado sobre el diseño
        try {
          const qrBuffer = await generateQrBuffer(sticker.qr.value);
          const qrSize = Math.min(cellW, cellH) * 0.65; // 65% del sticker para el QR
          doc.image(qrBuffer, x + (cellW - qrSize) / 2, y + (cellH - qrSize) / 2, {
            width: qrSize,
            height: qrSize,
          });
        } catch {
          // Si falla el QR, dejar solo el diseño
        }

        // Línea de corte (contorno del sticker)
        if (cut !== 'none') {
          const cutColor = cut === 'die' ? '#ff0000' : '#0000ff';
          doc
            .rect(x, y, cellW, cellH)
            .stroke(cutColor)
            .lineWidth(0.5);
        }

        // Etiqueta del valor QR debajo del sticker (muy pequeña, informativa)
        doc.fontSize(4.5).fillColor('#999999').text(
          sticker.qr.value,
          x,
          y + cellH + 1,
          { width: cellW, align: 'center' }
        );

        stickerIndex += 1;
      }
    }
  }

  doc.end();
  return new Promise((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(buffers)));
    doc.on('error', reject);
  });
};

// Exportación PDF de stickers personalizados por IDs de QR.
// Soporta export_type=stickers para activar el nuevo flujo (agrupación por diseño, duplicación ×2, páginas físicas).
const exportQrsByIdsPdf = async (qrIds, res, query = {}) => {
  const rows = await fetchQrsByIds(qrIds);
  if (rows.length === 0) {
    return { error: 'no_qrs', status: 404 };
  }

  const exportType = query.export_type;

  // Si no es el flujo de stickers, usar el comportamiento original (PDF por cantidad simple)
  if (exportType !== 'stickers') {
    return exportQrsByIdsPdfOriginal(qrIds, res, query);
  }

  // Agrupar por design_id (del identificador, con fallback al pedido)
  const groups = {};
  for (const row of rows) {
    const did = String(row.identifier_design_id || row.design_id);
    if (!did) {
      continue; // QR sin diseño, se reportará como error abajo
    }
    if (!groups[did]) {
      groups[did] = { design_id: Number(did), qrs: [] };
    }
    groups[did].qrs.push(row);
  }

  // Validar que cada QR tenga un diseño asignado
  const qrsWithoutDesign = rows.filter((r) => !r.identifier_design_id && !r.design_id);
  if (qrsWithoutDesign.length > 0 || Object.keys(groups).length === 0) {
    return {
      error: 'qrs_without_design',
      status: 400,
      detail: 'Algunos QR no tienen diseño asignado',
      qrs: qrsWithoutDesign.map((r) => ({ id: r.id, value: r.value })),
    };
  }

  // Obtener información de diseños
  const designIds = Object.keys(groups).map(Number);
  const [designRows] = await db.query(
    `SELECT id, name, slug, image_url, is_available FROM product_designs WHERE id IN (${designIds.map(() => '?').join(',')})`,
    designIds
  );
  const designsById = {};
  for (const d of designRows) {
    designsById[d.id] = d;
  }

  // Validar diseños
  for (const [did, group] of Object.entries(groups)) {
    const design = designsById[Number(did)];
    if (!design) {
      return { error: 'design_not_found', status: 404, design_id: Number(did) };
    }
    if (!design.is_available) {
      return { error: 'design_not_available', status: 400, design_id: Number(did), design_name: design.name };
    }
    group.design = design;
  }

  // Parámetros de impresión
  const materialFormat = query.material_format || 'full'; // 'full' | 'half' | 'custom'
  let pageWidthMm, pageHeightMm;
  if (materialFormat === 'full') {
    pageWidthMm = 1000;
    pageHeightMm = 1000;
  } else if (materialFormat === 'half') {
    pageWidthMm = 1000;
    pageHeightMm = 500;
  } else {
    pageWidthMm = parseFloat(query.material_width_mm) || 1000;
    pageHeightMm = parseFloat(query.material_height_mm) || 500;
  }

  // Tamaño de sticker: solo 5×5 cm o 6×6 cm (escala 1:1, tamaño real de impresión)
  const stickerSizePreset = query.size || '5x5';
  const stickerWidthMm = stickerSizePreset === '6x6' ? 60 : 50;
  const stickerHeightMm = stickerSizePreset === '6x6' ? 60 : 50;
  const gapMm = Math.max(0, Math.min(30, parseFloat(query.gap_mm) || 3));
  const marginMm = Math.max(0, Math.min(40, parseFloat(query.margin_mm) || 12));

  // Calcular si al menos un sticker cabe
  const usableW = pageWidthMm - 2 * marginMm;
  const usableH = pageHeightMm - 2 * marginMm;
  if (usableW < stickerWidthMm || usableH < stickerHeightMm) {
    return { error: 'stickers_do_not_fit', status: 400 };
  }

  // Para cada diseño: crear stickers (×2), calcular páginas, generar PDF
  const pdfResults = [];
  for (const [did, group] of Object.entries(groups)) {
    const design = group.design;

    // Crear entradas de sticker: cada QR aparece dos veces (copia 1 y copia 2)
    const stickers = [];
    for (const qr of group.qrs) {
      stickers.push({ qr, copy: 1 });
      stickers.push({ qr, copy: 2 });
    }

    // Calcular páginas: máximo 5 QR por página (10 stickers), no dividir pares
    const maxQrPerPage = 5;
    const pages = [];
    let currentPage = [];
    let currentQrCount = 0;

    for (let i = 0; i < stickers.length; i += 2) {
      if (currentQrCount >= maxQrPerPage) {
        pages.push(currentPage);
        currentPage = [];
        currentQrCount = 0;
      }
      currentPage.push(stickers[i], stickers[i + 1]);
      currentQrCount += 1;
    }
    if (currentPage.length > 0) {
      pages.push(currentPage);
    }

    // Generar PDF para este diseño
    const pdfBuffer = await generateStickerPdf({
      design,
      pages,
      pageWidthMm,
      pageHeightMm,
      stickerWidthMm,
      stickerHeightMm,
      gapMm,
      marginMm,
      cut,
    });

    pdfResults.push({
      design_id: Number(did),
      design_name: design.name,
      design_slug: design.slug,
      qr_count: group.qrs.length,
      sticker_count: stickers.length,
      page_count: pages.length,
      pdf_buffer: pdfBuffer,
    });
  }

  // Devolver resultado
  if (pdfResults.length === 1) {
    const result = pdfResults[0];
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `attachment; filename="TUQR_${result.design_slug}_IMPRESION.pdf"`);
    res.set('Cache-Control', 'private, no-store');
    return res.send(result.pdf_buffer);
  }

  // Múltiples diseños: devolver ZIP con un PDF por diseño
  const archiver = require('archiver');
  const archive = archiver('zip', { zlib: { level: 6 } });

  res.set('Content-Type', 'application/zip');
  res.set('Content-Disposition', 'attachment; filename="TUQR_STICKERS_IMPRESION.zip"');
  res.set('Cache-Control', 'private, no-store');

  archive.pipe(res);

  archive.on('error', () => {
    if (!res.headersSent) {
      return res.status(500).json({ error: 'Error generando el ZIP', code: 'zip_error' });
    }
    res.end();
  });

  for (const result of pdfResults) {
    archive.append(result.pdf_buffer, { name: `TUQR_${result.design_slug}_IMPRESION.pdf` });
  }

  // CSV resumen dentro del ZIP
  const csvHeader = 'diseño,cantidad_qr,cantidad_stickers,cantidad_paginas\n';
  const csvRows = pdfResults.map((r) => `${r.design_name},${r.qr_count},${r.sticker_count},${r.page_count}`).join('\n');
  archive.append(csvHeader + csvRows, { name: 'resumen_impresion.csv' });

  await archive.finalize();
  return { sent: true };
};

// ---------------------------------------------------------------------------
// Exportación PDF original (estilo corporativo "Tu QR te Cuida")
// Cada sticker usa el diseño asignado individualmente a su QR.
// ---------------------------------------------------------------------------

// ───────────────────── TEMA + HELPERS ─────────────────────

// Paleta tomada de tailwind.config.js (brand borgoña + texto + bordes).
const PDF_THEME = {
  b50: '#fdf4f6',
  b100: '#f7e3ea',
  b200: '#efc7d4',
  b300: '#f7a1b8',
  b400: '#f0698f',
  b500: '#9F1239',
  b600: '#b5174a',
  b700: '#7d0f2e',
  b800: '#5c0b22',
  b900: '#3f0617',
  text: '#292024',
  muted: '#666666',
  line: '#e2e8f0',
};
const PDF_MM = 2.834645669;

// Texto en una sola línea (evita saltos de página automáticos de pdfkit).
const pdfText = (doc, str, x, y, opts = {}) =>
  doc.text(String(str), x, y, { lineBreak: false, ...opts });

// Recorta con "…" para que nunca se desborde de su columna.
// Llamar DESPUÉS de fijar font() y fontSize().
const fitPdfText = (doc, str, maxW) => {
  let s = String(str);
  if (doc.widthOfString(s) <= maxW) { return s; }
  while (s.length > 1 && doc.widthOfString(`${s}…`) > maxW) { s = s.slice(0, -1); }
  return `${s}…`;
};

// Emblema vectorial de marca (cuadro borgoña con "marcadores" de QR).
const drawPdfEmblem = (doc, x, y, s) => {
  doc.save();
  doc.roundedRect(x, y, s, s, s * 0.22).fill(PDF_THEME.b500);
  const f = s * 0.27;
  const pad = s * 0.13;
  const th = s * 0.055;
  [
    [x + pad, y + pad],
    [x + s - pad - f, y + pad],
    [x + pad, y + s - pad - f],
  ].forEach(([cx, cy]) => {
    doc.lineWidth(th).strokeColor('#ffffff').rect(cx + th / 2, cy + th / 2, f - th, f - th).stroke();
    doc.rect(cx + f * 0.33, cy + f * 0.33, f * 0.34, f * 0.34).fill('#ffffff');
  });
  const d = s * 0.1;
  [[0.58, 0.58], [0.74, 0.58], [0.58, 0.74], [0.74, 0.74]].forEach(([px, py]) => {
    doc.rect(x + s * px - d / 2, y + s * py - d / 2, d, d).fill('#ffffff');
  });
  doc.restore();
};

// Encabezado + franja de resumen + pie. Se dibuja igual en TODAS las páginas.
const drawPdfPageChrome = (doc, { pageW, pageH, marginPt, pageNum, totalPages, summary }) => {
  const MM = PDF_MM;
  const headerH = 32 * MM;
  const stripeH = 1.6 * MM;

  // 1) Banda superior: degradado de marca + rejilla técnica sutil (como .bg-grid del sitio)
  const grad = doc.linearGradient(0, 0, pageW, headerH);
  grad.stop(0, PDF_THEME.b900).stop(1, PDF_THEME.b700);
  doc.rect(0, 0, pageW, headerH).fill(grad);

  doc.save();
  doc.rect(0, 0, pageW, headerH).clip();
  doc.opacity(0.07).lineWidth(0.5).strokeColor('#ffffff');
  for (let gx = 0; gx <= pageW; gx += 11 * MM) {
    doc.moveTo(gx, 0).lineTo(gx, headerH).stroke();
  }
  for (let gy = 0; gy <= headerH; gy += 11 * MM) {
    doc.moveTo(0, gy).lineTo(pageW, gy).stroke();
  }
  doc.restore();

  // 2) Franja de acento
  doc.rect(0, headerH, pageW, stripeH).fill(PDF_THEME.b500);
  doc.rect(0, headerH, 42 * MM, stripeH).fill(PDF_THEME.b400);

  // 3) Marca (izquierda)
  const emb = 13 * MM;
  const embY = (headerH - emb) / 2;
  drawPdfEmblem(doc, marginPt, embY, emb);
  const tx = marginPt + emb + 4 * MM;
  doc.font('Helvetica-Bold').fontSize(17).fillColor('#ffffff');
  pdfText(doc, 'TU QR TE CUIDA', tx, embY + 1.5 * MM, { characterSpacing: 1.2 });
  doc.font('Helvetica').fontSize(7.5).fillColor(PDF_THEME.b200);
  pdfText(doc, 'PERFIL DIGITAL DE EMERGENCIA', tx, embY + 9 * MM, { characterSpacing: 1.6 });

  // 4) Título del documento (derecha)
  const rw = 90 * MM;
  const rx = pageW - marginPt - rw;
  doc.font('Helvetica-Bold').fontSize(11).fillColor('#ffffff');
  pdfText(doc, 'Exportación de stickers QR', rx, embY + 2.5 * MM, { width: rw, align: 'right' });
  doc.font('Helvetica').fontSize(7.5).fillColor(PDF_THEME.b200);
  pdfText(doc, 'Documento de producción · Uso interno', rx, embY + 9 * MM, { width: rw, align: 'right' });

  // 5) Franja de resumen (4 columnas)
  const stripY = headerH + stripeH;
  const stripH = 14 * MM;
  doc.rect(0, stripY, pageW, stripH).fill(PDF_THEME.b50);
  doc.moveTo(0, stripY + stripH).lineTo(pageW, stripY + stripH)
    .lineWidth(0.5).strokeColor(PDF_THEME.b200).stroke();

  const items = [
    ['QR EXPORTADOS', summary.qrCount],
    ['STICKERS (×2 POR QR)', summary.stickerCount],
    ['DISEÑO', summary.designName],
    ['GENERADO', summary.generatedAt],
  ];
  const colW = (pageW - 2 * marginPt) / items.length;
  const innerPad = 4 * MM;
  items.forEach(([label, value], i) => {
    const cx = marginPt + i * colW;
    const px = i > 0 ? cx + innerPad : cx;
    if (i > 0) {
      doc.moveTo(cx, stripY + 3 * MM).lineTo(cx, stripY + stripH - 3 * MM)
        .lineWidth(0.5).strokeColor(PDF_THEME.b200).stroke();
    }
    doc.font('Helvetica-Bold').fontSize(6).fillColor(PDF_THEME.b500);
    pdfText(doc, label, px, stripY + 3.6 * MM, { characterSpacing: 1 });
    doc.font('Helvetica-Bold').fontSize(10).fillColor(PDF_THEME.text);
    pdfText(doc, fitPdfText(doc, value, colW - innerPad - 2 * MM), px, stripY + 7.4 * MM);
  });

  // 6) Pie de página
  const fy = pageH - 14 * MM;
  doc.moveTo(marginPt, fy).lineTo(pageW - marginPt, fy)
    .lineWidth(0.5).strokeColor(PDF_THEME.b200).stroke();
  doc.font('Helvetica-Bold').fontSize(7).fillColor(PDF_THEME.b700);
  pdfText(doc, 'TU QR TE CUIDA', marginPt, fy + 3.5 * MM, { characterSpacing: 0.8 });
  doc.font('Helvetica').fontSize(7).fillColor(PDF_THEME.muted);
  pdfText(doc, 'Identificación de emergencia · tuqrcuida.com', marginPt + 29 * MM, fy + 3.5 * MM);
  doc.font('Helvetica-Bold').fillColor(PDF_THEME.b700);
  pdfText(doc, `Página ${pageNum} de ${totalPages}`, pageW - marginPt - 40 * MM, fy + 3.5 * MM, {
    width: 40 * MM,
    align: 'right',
  });
  doc.rect(0, pageH - 2 * MM, pageW, 2 * MM).fill(PDF_THEME.b500);
};

// ───────────────────── FUNCIÓN DE REEMPLAZO ─────────────────────

const exportQrsByIdsPdfOriginal = async (qrIds, res, query = {}) => {
  const rows = await fetchQrsByIds(qrIds);
  if (rows.length === 0) {
    return { error: 'no_qrs', status: 404 };
  }

  const MM = PDF_MM;
  const pageW = 210 * MM;
  const pageH = 297 * MM;
  const marginPt = 12 * MM;

  // Tamaño de sticker: solo 5×5 cm o 6×6 cm (escala 1:1, tamaño real de impresión)
  const sizePreset = query.size || '5x5';
  const stickerMm = sizePreset === '6x6' ? 60 : 50;
  const stickerW = stickerMm * MM;
  const stickerH = stickerMm * MM;
  const gapPt = 5 * MM;
  const cols = 3;
  const gridW = cols * stickerW + (cols - 1) * gapPt;
  const gridX = (pageW - gridW) / 2;
  const gridTop = 62 * MM;
  const gridBottom = pageH - 18 * MM;
  const rowsPerPage = Math.max(1, Math.floor((gridBottom - gridTop + gapPt) / (stickerH + gapPt)));
  // Siempre par para que las 2 copias de un mismo QR no queden en páginas distintas.
  const perPage = Math.max(2, Math.floor((cols * rowsPerPage) / 2) * 2);

  // Cargar diseños individuales por QR (caché por design_id). Solo URL de BD (no SSRF).
  const designMap = new Map();
  const designIds = new Set();
  for (const row of rows) {
    const did = row.identifier_design_id || row.order_design_id;
    if (did) { designIds.add(did); }
  }

  if (designIds.size > 0) {
    const didList = Array.from(designIds);
    const placeholders = didList.map(() => '?').join(',');
    // db.query devuelve rows directamente (no [rows]).
    const designRows = await db.query(
      `SELECT id, name, image_url FROM product_designs WHERE id IN (${placeholders}) AND is_available = 1`,
      didList
    );
    for (const d of designRows) {
      let img = null;
      if (d.image_url) {
        try {
          img = await fetchImageBuffer(d.image_url);
        } catch {
          img = null;
        }
      }
      designMap.set(d.id, { image: img, name: d.name });
    }
  }

  // Cada QR se duplica (×2 stickers idénticos)
  const stickers = [];
  for (const row of rows) {
    stickers.push({ qr: row, copy: 1 });
    stickers.push({ qr: row, copy: 2 });
  }

  const requestedQty = parseInt(query.quantity, 10);
  const totalStickers = Number.isFinite(requestedQty) && requestedQty > 0
    ? Math.min(stickers.length, Math.min(1000, requestedQty) * 2)
    : stickers.length;
  const totalPages = Math.max(1, Math.ceil(totalStickers / perPage));

  const now = new Date();

  // Nombre del diseño para el resumen (uno, varios o sin diseño)
  const designNames = new Set();
  for (const row of rows) {
    const did = row.identifier_design_id || row.order_design_id;
    if (did) {
      const d = designMap.get(did);
      if (d) { designNames.add(d.name); }
    }
  }
  const designName =
    designNames.size === 0 ? 'Sin diseño'
      : designNames.size === 1 ? Array.from(designNames)[0]
      : 'Varios diseños';

  const summary = {
    qrCount: rows.length,
    stickerCount: totalStickers,
    designName,
    generatedAt: `${now.toLocaleDateString('es-CO', { day: '2-digit', month: 'short', year: 'numeric' })} ${now.toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit' })}`,
  };

  const doc = new PDFDocument({
    size: 'A4',
    layout: 'portrait',
    margin: 0,
    info: {
      Title: 'Tu QR te Cuida — Exportación de stickers QR',
      Author: 'MasterCode Company',
      Subject: 'Documento de producción de stickers QR',
    },
  });
  const end = new Promise((resolve) => doc.on('end', resolve));

  res.set('Content-Type', 'application/pdf');
  const safeName = designName.replace(/[^a-z0-9]/gi, '_');
  res.set('Content-Disposition', `attachment; filename="TUQR_TE_CUIDA_Stickers_${safeName}.pdf"`);
  res.set('Cache-Control', 'private, no-store');
  doc.pipe(res);

  // Caché de imágenes por URL (pdfkit las incrusta una vez y las reutiliza).
  const imgCache = new Map();
  const loadImg = async (url) => {
    if (!url) { return null; }
    if (imgCache.has(url)) { return imgCache.get(url); }
    let img = null;
    try {
      const buf = await fetchImageBuffer(url);
      if (buf) {
        img = doc.openImage(buf); // pdfkit solo soporta JPG/PNG
      }
    } catch {
      img = null;
    }
    imgCache.set(url, img);
    return img;
  };

  const qrCache = new Map();
  const loadQrImage = async (value) => {
    if (!qrCache.has(value)) {
      qrCache.set(value, doc.openImage(await generateQrBuffer(value)));
    }
    return qrCache.get(value);
  };

  const drawStickerCell = async (x, y, item) => {
    const row = item.qr;

    // Fondo blanco
    doc.rect(x, y, stickerW, stickerH).fill('#ffffff');

    // Diseño del sticker (fondo, detrás del QR)
    const designUrl = row.design_image_url || null;
    if (designUrl) {
      try {
        const dImg = await loadImg(designUrl);
        if (dImg) {
          doc.image(dImg, x, y, { fit: [stickerW, stickerH], align: 'center', valign: 'center' });
        }
      } catch {
        // si falla el diseño, se mantiene el fondo blanco
      }
    }

    // QR centrado encima del diseño
    try {
      const qrImg = await loadQrImage(row.value);
      const qrSize = stickerW * 0.65;
      doc.image(qrImg, x + (stickerW - qrSize) / 2, y + (stickerH - qrSize) / 2, {
        width: qrSize,
        height: qrSize,
      });
    } catch {
      // QR no dibujado, continuar con el siguiente
    }

    // Guía de contorno discreta
    doc.lineWidth(0.6).strokeColor(PDF_THEME.b200).rect(x, y, stickerW, stickerH).stroke();
    // Leyenda bajo el sticker
    doc.font('Helvetica').fontSize(5).fillColor(PDF_THEME.muted);
    pdfText(doc, `${row.value}  ·  copia ${item.copy}/2`, x, y + stickerH + 1.4 * MM, {
      width: stickerW,
      align: 'center',
    });
  };

  for (let p = 0; p < totalPages; p++) {
    if (p > 0) { doc.addPage(); }
    drawPdfPageChrome(doc, { pageW, pageH, marginPt, pageNum: p + 1, totalPages, summary });

    // Título de sección (eyebrow, como .eyebrow del sitio)
    const ey = gridTop - 7 * MM;
    doc.moveTo(gridX, ey + 2 * MM).lineTo(gridX + 6 * MM, ey + 2 * MM)
      .lineWidth(1).strokeColor(PDF_THEME.b500).stroke();
    doc.font('Helvetica-Bold').fontSize(7.5).fillColor(PDF_THEME.b500);
    pdfText(doc, 'STICKERS DE PRODUCCIÓN  ·  ESCALA 1:1  ·  50 × 50 mm', gridX + 9 * MM, ey + 0.6 * MM, {
      characterSpacing: 1.2,
    });

    const start = p * perPage;
    const stop = Math.min(start + perPage, totalStickers);
    for (let i = start; i < stop; i++) {
      const k = i - start;
      const r = Math.floor(k / cols);
      const c = k % cols;
      await drawStickerCell(
        gridX + c * (stickerW + gapPt),
        gridTop + r * (stickerH + gapPt),
        stickers[i]
      );
    }
  }

  doc.end();
  await end;
  return { sent: true, printed: totalStickers, size: '50x50mm' };
};

/* ───────── Crear QR sin usuario (disponible para asignación posterior) ───────── */
const createQr = async ({ actorId, ipAddress = null }) => {
  const conn = await db.getConnection();
  try {
    await conn.query('START TRANSACTION');

    let value;
    let tries = 0;
    do {
      value = generateIdentifierValue();
      tries += 1;
      const [exists] = await conn.query(
        'SELECT id FROM identifiers WHERE value = ? FOR UPDATE',
        [value]
      );
      if (exists.length === 0) { break; }
    } while (tries < MAX_IDENTIFIER_TRIES);

    if (tries >= MAX_IDENTIFIER_TRIES) {
      await conn.query('ROLLBACK');
      return { error: 'identifier_generation_failed', status: 500 };
    }

    const qrUrl = buildPublicUrl(value);

    const [result] = await conn.query(
      'INSERT INTO identifiers (user_id, profile_id, order_id, value) VALUES (NULL, NULL, NULL, ?)',
      [value]
    );

    await conn.query(
      'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address) VALUES (?, ?, ?, ?, ?, ?)',
      [
        actorId,
        'qr.create.available',
        'identifiers',
        String(result.insertId),
        JSON.stringify({ value, qr_url: qrUrl, status: 'pending_activation', print_status: 'pending_print' }),
        ipAddress,
      ]
    );

    await conn.query('COMMIT');

    return {
      id: result.insertId,
      value,
      status: 'pending_activation',
      print_status: 'pending_print',
      qr_url: qrUrl,
      user_id: null,
      created_at: new Date(),
    };
  } catch (error) {
    await conn.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
};

// Registro de escaneos QR (métricas de uso). Tolerante a fallos: nunca rompe
// la carga del perfil público. No almacena GPS, IP completa ni datos médicos.
const recordScan = async ({ identifierValue, result, ipHash, userAgent } = {}) => {
  try {
    if (!['active', 'inactive', 'not_found'].includes(result)) {
      result = 'not_found';
    }
    let identifierId = null;
    if (identifierValue) {
      const idRows = await db.query('SELECT id FROM identifiers WHERE value = ? LIMIT 1', [identifierValue]);
      if (idRows.length) { identifierId = idRows[0].id; }
    }
    await db.query(
      'INSERT INTO qr_scans (identifier_id, identifier_value, result, ip_hash, user_agent) VALUES (?, ?, ?, ?, ?)',
      [identifierId, identifierValue || null, result, ipHash || null, userAgent || null]
    );
    return { recorded: true };
  } catch {
    return { recorded: false };
  }
};

module.exports = {
  generateIdentifierValue,
  buildPublicUrl,
  generateQrBuffer,
  getMyIdentifier,
  deactivateIdentifier,
  replaceIdentifier,
  downloadQr,
  getQrImage,
  getIdentifierDetail,
  exportQrsCsv,
  exportQrsZip,
  exportQrsPdf,
  bulkUpdatePrintStatus,
  ensureOrCreatePendingQr,
  activateQr,
  activateQrForProfile,
  ensureProfileTx,
  listQrsAdmin,
  qrStats,
  linkQrToUser,
  unlinkQrFromUser,
  setQrPrintStatus,
  fetchQrsByIds,
  exportQrsByIdsCsv,
  exportQrsByIdsZip,
  exportQrsByIdsPdf,
  createQr,
  archiveQr,
  setQrStatus,
  deleteQr,
  bulkUpdatePrintStatus,
  recordScan,
};

