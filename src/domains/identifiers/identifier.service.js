const db = require('../../config/db');
const config = require('../../config');
const PDFDocument = require('pdfkit');
const QRCode = require('qrcode');

const MM = 2.8346456692913385;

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

const pdfText = (doc, str, x, y, opts = {}) =>
  doc.text(String(str), x, y, { lineBreak: false, ...opts });

const fitPdfText = (doc, str, maxW) => {
  let s = String(str);
  if (doc.widthOfString(s) <= maxW) { return s; }
  while (s.length > 1 && doc.widthOfString(`${s}…`) > maxW) { s = s.slice(0, -1); }
  return `${s}…`;
};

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

const drawPdfPageChrome = (doc, { pageW, pageH, marginPt, pageNum, totalPages, summary }) => {
  const headerH = 32 * MM;
  const stripeH = 1.6 * MM;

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

  doc.rect(0, headerH, pageW, stripeH).fill(PDF_THEME.b500);
  doc.rect(0, headerH, 42 * MM, stripeH).fill(PDF_THEME.b400);

  const emb = 13 * MM;
  const embY = (headerH - emb) / 2;
  drawPdfEmblem(doc, marginPt, embY, emb);
  const tx = marginPt + emb + 4 * MM;
  doc.font('Helvetica-Bold').fontSize(17).fillColor('#ffffff');
  pdfText(doc, 'TU QR TE CUIDA', tx, embY + 1.5 * MM, { characterSpacing: 1.2 });
  doc.font('Helvetica').fontSize(7.5).fillColor(PDF_THEME.b200);
  pdfText(doc, 'PERFIL DIGITAL DE EMERGENCIA', tx, embY + 9 * MM, { characterSpacing: 1.6 });

  const rw = 90 * MM;
  const rx = pageW - marginPt - rw;
  doc.font('Helvetica-Bold').fontSize(11).fillColor('#ffffff');
  pdfText(doc, summary.docTitle || 'Exportación de stickers QR', rx, embY + 2.5 * MM, { width: rw, align: 'right' });
  doc.font('Helvetica').fontSize(7.5).fillColor(PDF_THEME.b200);
  pdfText(doc, 'Documento de producción · Uso interno', rx, embY + 9 * MM, { width: rw, align: 'right' });

  const stripY = headerH + stripeH;
  const stripH = 14 * MM;
  doc.rect(0, stripY, pageW, stripH).fill(PDF_THEME.b50);
  doc.moveTo(0, stripY + stripH).lineTo(pageW, stripY + stripH)
    .lineWidth(0.5).strokeColor(PDF_THEME.b200).stroke();

  const items = [
    ['QR EXPORTADOS', summary.qrCount],
    [summary.stickerLabel || 'STICKERS (×2 POR QR)', summary.stickerCount],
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

const RESERVATION_TTL_MINUTES = parseInt(
  process.env.QR_RESERVATION_TTL_MINUTES || '30',
  10
);

const MAX_IDENTIFIER_TRIES = 10;

const generateIdentifierValue = () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let result = '';
  for (let i = 0; i < 12; i += 1) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
};

const buildPublicUrl = (value) => {
  const base = (config.frontendUrl || 'http://localhost:5173').replace(/\/+$/, '');
  return `${base}/e/${encodeURIComponent(value)}`;
};

const generateUniqueValue = async (conn) => {
  let value;
  let tries = 0;
  do {
    value = generateIdentifierValue();
    tries += 1;
    const [exists] = await conn.query(
      'SELECT id FROM qr_inventory_packages WHERE value = ? FOR UPDATE',
      [value]
    );
    if (exists.length === 0) {break;}
  } while (tries < MAX_IDENTIFIER_TRIES);
  if (tries >= MAX_IDENTIFIER_TRIES) {return null;}
  return value;
};

const generateUniqueIdentifierValue = async (conn) => {
  let value;
  let tries = 0;
  do {
    value = generateIdentifierValue();
    tries += 1;
    const [exists] = await conn.query(
      'SELECT id FROM identifiers WHERE value = ? FOR UPDATE',
      [value]
    );
    if (exists.length === 0) {break;}
  } while (tries < MAX_IDENTIFIER_TRIES);
  if (tries >= MAX_IDENTIFIER_TRIES) {return null;}
  return value;
};

const releaseExpiredReservations = async () => {
  const result = await db.query(
    `UPDATE qr_inventory_packages
     SET status = 'available', reserved_until = NULL, order_id = NULL
     WHERE status = 'reserved'
       AND reserved_until IS NOT NULL
       AND reserved_until < NOW()`
  );
  return result && result.affectedRows ? Number(result.affectedRows) : 0;
};

const releaseUserUnpaidReservations = async (conn, userId, exceptOrderId) => {
  await conn.query(
    `UPDATE qr_inventory_packages
     SET status = 'available', reserved_until = NULL, order_id = NULL
     WHERE status = 'reserved'
       AND order_id IN (SELECT id FROM orders WHERE user_id = ? AND id <> ? AND payment_status = 'unpaid' AND commercial_status <> 'paid')`,
    [userId, exceptOrderId]
  );
};

const hasBlockingQr = async (conn, userId) => {
  const [rows] = await conn.query(
    `SELECT id FROM identifiers
     WHERE user_id = ?
       AND (status = 'active' OR print_status IN ('printed', 'delivered'))
     LIMIT 1`,
    [userId]
  );
  return rows.length > 0;
};

const retirePendingUnprintedIdentifier = async (conn, userId, ipAddress, reason) => {
  const [rows] = await conn.query(
    `SELECT id, value, print_status FROM identifiers
     WHERE user_id = ? AND status = 'pending_activation' AND print_status = 'pending_print'
     ORDER BY created_at ASC LIMIT 1`,
    [userId]
  );
  for (const row of rows) {
    await conn.query(
      'UPDATE identifiers SET status = ?, updated_at = NOW() WHERE id = ?',
      ['retired', row.id]
    );
    await conn.query(
      `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        userId,
        'identifier.retire.pending',
        'identifiers',
        String(row.id),
        JSON.stringify({
          value: row.value,
          reason,
          print_status: row.print_status,
        }),
        ipAddress,
      ]
    );
  }
};

const ensureProfileTx = async (conn, userId) => {
  const [profiles] = await conn.query(
    'SELECT id FROM emergency_profiles WHERE user_id = ? AND is_active = 1 ORDER BY is_main DESC, id ASC LIMIT 1',
    [userId]
  );
  if (profiles.length > 0) {
    return { id: profiles[0].id };
  }
  const [result] = await conn.query(
    `INSERT INTO emergency_profiles (user_id, display_name, is_active, is_main, created_at, updated_at)
     VALUES (?, '', 1, 1, NOW(), NOW())`,
    [userId]
  );
  return { id: result.insertId };
};

const ensureProfile = async (conn, userId) => {
  return ensureProfileTx(conn, userId);
};

const createIdentifierRow = async (conn, userId, profileId, orderId, value, packageId, ipAddress) => {
  const qrUrl = buildPublicUrl(value);
  const [result] = await conn.query(
    `INSERT INTO identifiers (user_id, profile_id, order_id, package_id, value, status, activation_at)
     VALUES (?, ?, ?, ?, ?, 'active', NOW())`,
    [userId, profileId, orderId, packageId || null, value]
  );
  await conn.query(
    `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      userId,
      'identifier.create.active',
      'identifiers',
      String(result.insertId),
      JSON.stringify({ value, qr_url: qrUrl, order_id: orderId, package_id: packageId || null }),
      ipAddress,
    ]
  );
  return {
    id: result.insertId,
    user_id: userId,
    value,
    status: 'active',
    activation_at: new Date(),
    qr_url: qrUrl,
    package_id: packageId || null,
  };
};

const assignPackageToUserTx = async (conn, userId, orderId, packageId, ipAddress) => {
  const [pkgs] = await conn.query(
    'SELECT id, value, status, origin, order_id FROM qr_inventory_packages WHERE id = ? FOR UPDATE',
    [packageId]
  );
  if (pkgs.length === 0) {return { error: 'package_not_found', status: 404 };}
  const pkg = pkgs[0];
  if (pkg.origin !== 'inventory') {return { error: 'package_not_inventory', status: 400 };}
  if (!['available', 'reserved', 'assigned'].includes(pkg.status)) {
    return { error: 'package_not_available', status: 409 };
  }
  if (pkg.order_id && pkg.order_id !== orderId) {return { error: 'package_order_mismatch', status: 409 };}
  if (pkg.status === 'assigned') {
    const [idents] = await conn.query(
      'SELECT id, value, status, activation_at FROM identifiers WHERE package_id = ? AND user_id = ? LIMIT 1',
      [packageId, userId]
    );
    if (idents.length > 0) {
      return { identifier: idents[0], package: pkg, already: true };
    }
    return { error: 'package_assigned_elsewhere', status: 409 };
  }

  if (await hasBlockingQr(conn, userId)) {
    return { error: 'user_already_has_qr', status: 409 };
  }
  await retirePendingUnprintedIdentifier(conn, userId, ipAddress, 'asignacion_paquete_inventario_compra');

  const profile = await ensureProfile(conn, userId);
  const identifier = await createIdentifierRow(
    conn, userId, profile.id, orderId, pkg.value, pkg.id, ipAddress
  );

  await conn.query(
    `UPDATE qr_inventory_packages
     SET status = 'assigned', user_id = ?, order_id = ?, identifier_id = ?, updated_at = NOW()
     WHERE id = ?`,
    [userId, orderId, identifier.id, pkg.id]
  );

  await conn.query(
    `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      userId,
      'qr.package.assign',
      'qr_inventory_packages',
      String(pkg.id),
      JSON.stringify({ value: pkg.value, user_id: userId, order_id: orderId, identifier_id: identifier.id, origin: 'inventory' }),
      ipAddress,
    ]
  );

  return { identifier, package: { ...pkg, status: 'assigned', user_id: userId, order_id: orderId, identifier_id: identifier.id } };
};

const createOnDemandPackageTx = async (conn, userId, orderId, designId, ipAddress) => {
  if (await hasBlockingQr(conn, userId)) {
    return { error: 'user_already_has_qr', status: 409 };
  }
  await retirePendingUnprintedIdentifier(conn, userId, ipAddress, 'produccion_bajo_pedido_compra');

  const profile = await ensureProfile(conn, userId);
  const value = await generateUniqueIdentifierValue(conn);
  if (!value) {
    return { error: 'identifier_generation_failed', status: 500 };
  }
  const publicUrl = buildPublicUrl(value);
  const packageCode = `OND_${new Date().toISOString().slice(0, 10).replace(/-/g, '')}_${generateIdentifierValue().slice(0, 8)}`;

  const identifier = await createIdentifierRow(
    conn, userId, profile.id, orderId, value, null, ipAddress
  );

  const [pkgResult] = await conn.query(
    `INSERT INTO qr_inventory_packages
     (package_code, batch_id, design_id, identifier_id, value, public_url, status, user_id, order_id, origin, quantity_stickers)
     VALUES (?, NULL, ?, ?, ?, ?, 'in_production', ?, ?, 'on_demand', 2)`,
    [packageCode, designId, identifier.id, value, publicUrl, userId, orderId]
  );

  await conn.query(
    `UPDATE orders SET package_id = ?, inventory_origin = 'on_demand' WHERE id = ?`,
    [pkgResult.insertId, orderId]
  );

  await conn.query(
    `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      userId,
      'qr.package.create.on_demand',
      'qr_inventory_packages',
      String(pkgResult.insertId),
      JSON.stringify({ value, public_url: publicUrl, design_id: designId, order_id: orderId }),
      ipAddress,
    ]
  );

  return {
    identifier,
    package: {
      id: pkgResult.insertId,
      package_code: packageCode,
      design_id: designId,
      value,
      public_url: publicUrl,
      status: 'in_production',
      origin: 'on_demand',
      user_id: userId,
      order_id: orderId,
      identifier_id: identifier.id,
      quantity_stickers: 2,
    },
  };
};

const assignOrCreateForOrder = async (orderId, ipAddress = null) => {
  const conn = await db.getConnection();
  try {
    await conn.query('START TRANSACTION');
    const [orders] = await conn.query(
      `SELECT id, user_id, design_id, inventory_origin, package_id, payment_status, commercial_status
       FROM orders WHERE id = ? FOR UPDATE`,
      [orderId]
    );
    if (orders.length === 0) {
      await conn.query('ROLLBACK');
      return { error: 'order_not_found', status: 404 };
    }
    const order = orders[0];
    if (order.payment_status !== 'approved') {
      await conn.query('ROLLBACK');
      return { error: 'order_not_paid', status: 409 };
    }
    let result;
    if (order.package_id) {
      result = await assignPackageToUserTx(conn, order.user_id, orderId, order.package_id, ipAddress);
    } else {
      result = await createOnDemandPackageTx(conn, order.user_id, orderId, order.design_id, ipAddress);
    }
    await conn.query('COMMIT');
    return result;
  } catch (error) {
    await conn.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
};

const listQrsAdmin = async (query = {}) => {
  const { status, linked, q, page = 1, limit = 24, print_status, user_id, created_from, created_to } = query;
  const where = [];
  const params = [];
  if (status) { where.push('i.status = ?'); params.push(status); }
  if (print_status) { where.push('i.print_status = ?'); params.push(print_status); }
  if (linked === 'true') { where.push('i.user_id IS NOT NULL'); }
  else if (linked === 'false') { where.push('i.user_id IS NULL'); }
  if (user_id) { where.push('i.user_id = ?'); params.push(user_id); }
  if (created_from) { where.push('i.created_at >= ?'); params.push(created_from); }
  if (created_to) { where.push('i.created_at <= ?'); params.push(created_to); }
  if (q) { where.push('(i.value LIKE ? OR u.email LIKE ?)'); params.push(`%${q}%`, `%${q}%`); }
  const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const p = Math.max(1, parseInt(page, 10) || 1);
  const l = Math.min(100, Math.max(1, parseInt(limit, 10) || 24));
  const offset = (p - 1) * l;
  const rows = await db.query(
    `SELECT i.id, i.value, i.status, i.print_status, i.activation_at, i.created_at, i.design_id, i.package_id, i.order_id,
            u.id AS user_id, u.email AS user_email,
            d.id AS design_id, d.name AS design_name, d.slug AS design_slug, d.image_url AS design_image_url,
            o.order_number AS order_number
     FROM identifiers i
     LEFT JOIN users u ON u.id = i.user_id
     LEFT JOIN product_designs d ON d.id = i.design_id
     LEFT JOIN orders o ON o.id = i.order_id
     ${whereSql}
     ORDER BY i.created_at DESC, i.id DESC
     LIMIT ? OFFSET ?`,
    params.concat([l, offset])
  );
  const [countRow] = await db.query(
    `SELECT COUNT(*) AS total FROM identifiers i
     LEFT JOIN users u ON u.id = i.user_id
     ${whereSql}`,
    params
  );
  return {
    qrs: rows.map((r) => ({
      id: r.id,
      value: r.value,
      status: r.status,
      print_status: r.print_status,
      activation_at: r.activation_at,
      created_at: r.created_at,
      design_id: r.design_id,
      package_id: r.package_id,
      order_id: r.order_id,
      user_id: r.user_id,
      user: r.user_email ? { id: r.user_id, email: r.user_email } : null,
      order: r.order_number ? { order_number: r.order_number } : null,
      design: r.design_id ? {
        id: r.design_id,
        name: r.design_name,
        slug: r.design_slug,
        image_url: r.design_image_url,
      } : null,
    })),
    pagination: { page: p, limit: l, total: countRow.total, pages: Math.ceil(countRow.total / l) },
  };
};

const qrStats = async () => {
  const byStatus = await db.query(
    `SELECT status AS status, COUNT(*) AS total FROM identifiers GROUP BY status`
  );
  const byPrint = await db.query(
    `SELECT print_status AS print_status, COUNT(*) AS total FROM identifiers GROUP BY print_status`
  );
  const activeRows = await db.query("SELECT COUNT(*) AS total FROM identifiers WHERE status = 'active'");
  const pendingRows = await db.query("SELECT COUNT(*) AS total FROM identifiers WHERE status = 'pending_activation'");
  return {
    by_status: byStatus.reduce((acc, r) => { acc[r.status] = Number(r.total); return acc; }, {}),
    by_print_status: byPrint.reduce((acc, r) => { acc[r.print_status] = Number(r.total); return acc; }, {}),
    active: Number(activeRows[0]?.total || 0),
    pending_activation: Number(pendingRows[0]?.total || 0),
    total: Number(activeRows[0]?.total || 0) + Number(pendingRows[0]?.total || 0),
  };
};

const createQr = async ({ actorId, ipAddress }) => {
  const conn = await db.getConnection();
  try {
    await conn.query('START TRANSACTION');
    const value = await generateUniqueIdentifierValue(conn);
    if (!value) {
      await conn.query('ROLLBACK');
      return { error: 'identifier_generation_failed', status: 500 };
    }
    const publicUrl = buildPublicUrl(value);
    const [result] = await conn.query(
      `INSERT INTO identifiers (user_id, profile_id, order_id, package_id, value, status, activation_at)
       VALUES (NULL, NULL, NULL, NULL, ?, 'pending_activation', NULL)`,
      [value]
    );
    await conn.query(
      `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        actorId,
        'identifier.create.auto',
        'identifiers',
        String(result.insertId),
        JSON.stringify({ value, qr_url: publicUrl }),
        ipAddress,
      ]
    );
    await conn.query('COMMIT');
    return {
      identifier: {
        id: result.insertId,
        value,
        status: 'pending_activation',
        qr_url: publicUrl,
      },
    };
  } catch (error) {
    await conn.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
};

const linkQrToUser = async ({ qrId, userId, actorId, ipAddress }) => {
  const conn = await db.getConnection();
  try {
    await conn.query('START TRANSACTION');
    const [qrs] = await conn.query(
      'SELECT id, user_id, status, print_status FROM identifiers WHERE id = ? FOR UPDATE',
      [qrId]
    );
    if (qrs.length === 0) {
      await conn.query('ROLLBACK');
      return { error: 'qr_not_found', status: 404 };
    }
    const qr = qrs[0];
    if (qr.user_id && qr.user_id !== userId) {
      await conn.query('ROLLBACK');
      return { error: 'qr_already_linked', status: 409 };
    }
    if (qr.print_status === 'delivered') {
      await conn.query('ROLLBACK');
      return { error: 'qr_delivered', status: 409 };
    }
    const [blocking] = await conn.query(
      `SELECT id FROM identifiers WHERE user_id = ? AND (status = 'active' OR print_status IN ('printed', 'delivered')) LIMIT 1`,
      [userId]
    );
    if (blocking.length) {
      await conn.query('ROLLBACK');
      return { error: 'user_already_has_qr', status: 409 };
    }
    await conn.query(
      "UPDATE identifiers SET user_id = ?, status = 'active', updated_at = NOW() WHERE id = ?",
      [userId, qrId]
    );

    /* Crear/vincular el perfil de emergencia para que el QR funcione públicamente */
    const profile = await ensureProfileTx(conn, userId);
    await conn.query(
      'UPDATE identifiers SET profile_id = ? WHERE id = ?',
      [profile.id, qrId]
    );
    await conn.query(
      `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        actorId,
        'qr.link_to_user',
        'identifiers',
        String(qrId),
        JSON.stringify({ user_id: userId }),
        ipAddress,
      ]
    );
    await conn.query('COMMIT');
    return { id: qrId, user_id: userId, status: 'active' };
  } catch (error) {
    await conn.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
};

const unlinkQrFromUser = async ({ qrId, actorId, ipAddress }) => {
  const conn = await db.getConnection();
  try {
    await conn.query('START TRANSACTION');
    const [qrs] = await conn.query(
      'SELECT id, user_id, print_status FROM identifiers WHERE id = ? FOR UPDATE',
      [qrId]
    );
    if (qrs.length === 0) {
      await conn.query('ROLLBACK');
      return { error: 'qr_not_found', status: 404 };
    }
    const qr = qrs[0];
    if (!qr.user_id) {
      await conn.query('ROLLBACK');
      return { error: 'qr_not_linked', status: 400 };
    }
    if (qr.print_status === 'delivered') {
      await conn.query('ROLLBACK');
      return { error: 'qr_delivered', status: 409 };
    }
    await conn.query(
      "UPDATE identifiers SET user_id = NULL, status = 'pending_activation', updated_at = NOW() WHERE id = ?",
      [qrId]
    );
    await conn.query(
      `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        actorId,
        'qr.unlink_from_user',
        'identifiers',
        String(qrId),
        JSON.stringify({ previous_user_id: qr.user_id }),
        ipAddress,
      ]
    );
    await conn.query('COMMIT');
    return { id: qrId, user_id: null };
  } catch (error) {
    await conn.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
};

const setQrPrintStatus = async ({ qrId, printStatus, actorId, ipAddress }) => {
  const conn = await db.getConnection();
  try {
    await conn.query('START TRANSACTION');
    const [qrs] = await conn.query(
      'SELECT id, print_status FROM identifiers WHERE id = ? FOR UPDATE',
      [qrId]
    );
    if (qrs.length === 0) {
      await conn.query('ROLLBACK');
      return { error: 'qr_not_found', status: 404 };
    }
    await conn.query(
      'UPDATE identifiers SET print_status = ?, updated_at = NOW() WHERE id = ?',
      [printStatus, qrId]
    );
    await conn.query(
      `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        actorId,
        'qr.print_status_change',
        'identifiers',
        String(qrId),
        JSON.stringify({ new_print_status: printStatus, previous_print_status: qrs[0].print_status }),
        ipAddress,
      ]
    );
    await conn.query('COMMIT');
    return { id: qrId, print_status: printStatus };
  } catch (error) {
    await conn.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
};

const archiveQr = async ({ qrId, actorId, reason, ipAddress, force = false }) => {
  const conn = await db.getConnection();
  try {
    await conn.query('START TRANSACTION');
    const [qrs] = await conn.query(
      'SELECT id, status, archived_at FROM identifiers WHERE id = ? FOR UPDATE',
      [qrId]
    );
    if (qrs.length === 0) {
      await conn.query('ROLLBACK');
      return { error: 'qr_not_found', status: 404 };
    }
    const qr = qrs[0];
    if (qr.archived_at && !force) {
      await conn.query('ROLLBACK');
      return { error: 'qr_already_archived', status: 409 };
    }
    await conn.query(
      'UPDATE identifiers SET archived_at = NOW(), archived_by = ?, updated_at = NOW() WHERE id = ?',
      [actorId, qrId]
    );
    await conn.query(
      `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        actorId,
        'qr.archive',
        'identifiers',
        String(qrId),
        JSON.stringify({ reason, force }),
        ipAddress,
      ]
    );
    await conn.query('COMMIT');
    return { id: qrId, archived: true };
  } catch (error) {
    await conn.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
};

const setQrStatus = async ({ qrId, status, actorId, ipAddress }) => {
  const conn = await db.getConnection();
  try {
    await conn.query('START TRANSACTION');
    const [qrs] = await conn.query(
      'SELECT id, status FROM identifiers WHERE id = ? FOR UPDATE',
      [qrId]
    );
    if (qrs.length === 0) {
      await conn.query('ROLLBACK');
      return { error: 'qr_not_found', status: 404 };
    }
    const now = new Date();
    const updates = { status, updated_at: now };
    if (status === 'active') { updates.activation_at = now; }
    if (status === 'disabled' || status === 'deactivated') { updates.deactivated_at = now; }
    const fields = Object.keys(updates).map((k) => `${k} = ?`).join(', ');
    const values = Object.values(updates);
    await conn.query(`UPDATE identifiers SET ${fields} WHERE id = ?`, [...values, qrId]);
    await conn.query(
      `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        actorId,
        `qr.status_${status}`,
        'identifiers',
        String(qrId),
        JSON.stringify({ status }),
        ipAddress,
      ]
    );
    await conn.query('COMMIT');
    return { id: qrId, status };
  } catch (error) {
    await conn.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
};

const deleteQr = async ({ qrId, actorId, ipAddress, force = false }) => {
  const conn = await db.getConnection();
  try {
    await conn.query('START TRANSACTION');
    const [qrs] = await conn.query(
      'SELECT id, status, print_status FROM identifiers WHERE id = ? FOR UPDATE',
      [qrId]
    );
    if (qrs.length === 0) {
      await conn.query('ROLLBACK');
      return { error: 'qr_not_found', status: 404 };
    }
    const qr = qrs[0];
    if (!force && qr.print_status === 'delivered') {
      await conn.query('ROLLBACK');
      return { error: 'qr_delivered_cannot_delete', status: 409 };
    }
    await conn.query('DELETE FROM identifiers WHERE id = ?', [qrId]);
    await conn.query(
      `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        actorId,
        'qr.delete',
        'identifiers',
        String(qrId),
        JSON.stringify({ value: qr.value, force }),
        ipAddress,
      ]
    );
    await conn.query('COMMIT');
    return { id: qrId, deleted: true };
  } catch (error) {
    await conn.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
};

const bulkUpdatePrintStatus = async ({ qr_ids, print_status, actorId, ipAddress }) => {
  const conn = await db.getConnection();
  try {
    await conn.query('START TRANSACTION');
    const idList = qr_ids.map((x) => parseInt(x, 10)).filter((x) => Number.isFinite(x));
    if (idList.length === 0) {
      await conn.query('ROLLBACK');
      return { error: 'invalid_qr_ids', status: 400 };
    }
    const placeholders = idList.map(() => '?').join(',');
    await conn.query(
      `UPDATE identifiers SET print_status = ?, updated_at = NOW() WHERE id IN (${placeholders})`,
      [print_status, ...idList]
    );
    await conn.query(
      `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        actorId,
        'identifier.bulk_print_status_change',
        'identifiers',
        String(idList.length),
        JSON.stringify({ print_status, count: idList.length }),
        ipAddress,
      ]
    );
    await conn.query('COMMIT');
    return { ok: idList.length, print_status };
  } catch (error) {
    await conn.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
};

const exportQrsByIdsCsv = async (idList) => {
  if (idList.length === 0) {
    return { error: 'invalid_ids', status: 400 };
  }
  const placeholders = idList.map(() => '?').join(',');
  const rows = await db.query(
    `SELECT i.id, i.value, i.status, i.print_status, i.activation_at, i.created_at,
            u.email AS user_email, o.order_number AS order_number
     FROM identifiers i
     LEFT JOIN users u ON u.id = i.user_id
     LEFT JOIN orders o ON o.id = i.order_id
     WHERE i.id IN (${placeholders})
     ORDER BY i.id ASC`,
    idList
  );
  const lines = ['id,value,status,print_status,user_email,order_number,created_at'];
  for (const r of rows) {
    lines.push([
      r.id,
      r.value,
      r.status,
      r.print_status,
      r.user_email || '',
      r.order_number || '',
      r.created_at ? new Date(r.created_at).toLocaleString('es-CO', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '',
    ].join(','));
  }
  return { csv: lines.join('\n') };
};

const exportQrsByIdsZip = async (idList, res) => {
  if (!idList.length) {
    res.status(400).json({ error: 'invalid_ids', code: 'invalid_ids' });
    return { error: 'invalid_ids', status: 400 };
  }
  const rows = await fetchQrsByIds(idList);
  if (!rows.length) {
    res.status(404).json({ error: 'no_qrs', code: 'no_qrs' });
    return { error: 'no_qrs', status: 404 };
  }
  const archiver = require('archiver');
  const archive = archiver('zip', { zlib: { level: 9 } });
  res.set('Content-Type', 'application/zip');
  res.set('Content-Disposition', 'attachment; filename="qrs-produccion.zip"');
  res.set('Cache-Control', 'private, no-store');
  archive.pipe(res);
  const csvResult = await exportQrsByIdsCsv(idList);
  if (csvResult.csv) {
    archive.append(csvResult.csv, { name: 'qrs.csv' });
  }
  for (const row of rows) {
    const png = await QRCode.toBuffer(buildPublicUrl(row.value), { width: 512, margin: 2 });
    archive.append(png, { name: `qr-${row.value}.png` });
  }
  const done = new Promise((resolve, reject) => {
    archive.on('finish', resolve);
    archive.on('error', reject);
  });
  await archive.finalize();
  await done;
  return { sent: true, count: rows.length };
};

const fetchQrsByIds = async (qrIds) => {
  if (qrIds.length === 0) {return [];}
  const placeholders = qrIds.map(() => '?').join(',');
  return db.query(
    `SELECT i.id, i.value, i.status, i.print_status, i.activation_at, i.created_at,
            i.design_id, i.package_id, i.order_id,
            u.email AS user_email, o.order_number AS order_number,
            d.name AS design_name, d.slug AS design_slug, d.image_url AS design_image_url
     FROM identifiers i
     LEFT JOIN users u ON u.id = i.user_id
     LEFT JOIN product_designs d ON d.id = i.design_id
     LEFT JOIN orders o ON o.id = i.order_id
     WHERE i.id IN (${placeholders})
     ORDER BY i.id ASC`,
    qrIds
  );
};

const exportQrsByIdsPdf = async (qrIds, res, query = {}) => {
  const rows = await fetchQrsByIds(qrIds);
  if (rows.length === 0) {
    return { error: 'no_qrs', status: 404 };
  }

  const qrOnly = ['1', 1, true, 'true'].includes(query.qr_only);
  const designId = qrOnly ? null : (parseInt(query.design_id, 10) || null);

  let designBuf = null;
  let variant = null;
  if (designId) {
    const { getVariant, loadStickerAsset, DESIGNS, COLORS } = require('../../modules/dentifiers/sticker-designs');
    variant = getVariant(designId, query.variant);
    // Si no se especifica color, usa el primer variant disponible del diseño.
    if (!variant) {
      const design = DESIGNS.find((x) => x.id === designId);
      if (design && design.variants.length) {
        const first = design.variants[0];
        variant = { ...first, design_id: design.id, design_name: design.name, color_label: (COLORS[first.color] || {}).label };
      }
    }
    if (!variant) {
      return { error: 'design_not_found', status: 404, detail: `El diseño ${designId} no existe en el color «${query.variant}»` };
    }
    designBuf = loadStickerAsset(variant);
    if (!designBuf) {
      return {
        error: 'design_asset_missing',
        status: 500,
        detail: `Falta assets/stickers/${variant.file} en el backend`,
      };
    }
  }

  const sizePreset = query.size || '5x5';
  const stickerMm = sizePreset === '6x6' ? 60 : 50;
  const stickerW = stickerMm * MM;
  const stickerH = stickerMm * MM;
  const gapPt = 5 * MM;
  const cols = 3;
  const pageW = 210 * MM;
  const pageH = 297 * MM;
  const gridW = cols * stickerW + (cols - 1) * gapPt;
  const gridX = (pageW - gridW) / 2;
  const gridTop = 62 * MM;
  const gridBottom = pageH - 18 * MM;
  const rowsPerPage = Math.max(1, Math.floor((gridBottom - gridTop + gapPt) / (stickerH + gapPt)));
  const copies = qrOnly ? 1 : 2;
  const perPage = copies === 2
    ? Math.max(2, Math.floor((cols * rowsPerPage) / 2) * 2)
    : Math.max(1, cols * rowsPerPage);

  const stickers = [];
  for (const row of rows) {
    for (let c = 1; c <= copies; c += 1) { stickers.push({ qr: row, copy: c }); }
  }

  const requestedQty = parseInt(query.quantity, 10);
  const totalStickers = Number.isFinite(requestedQty) && requestedQty > 0
    ? Math.min(stickers.length, Math.min(1000, requestedQty) * copies)
    : stickers.length;
  const totalPages = Math.max(1, Math.ceil(totalStickers / perPage));

  const now = new Date();
  const designName = qrOnly ? 'Solo QR' : `${variant ? variant.design_name : 'Diseño'} · ${variant ? variant.color_label : ''}`;

  const summary = {
    qrCount: rows.length,
    stickerCount: totalStickers,
    designName,
    docTitle: qrOnly ? 'Exportación de QR' : 'Exportación de stickers QR',
    stickerLabel: qrOnly ? 'QR EN LA HOJA' : 'STICKERS (×2 POR QR)',
    generatedAt: `${now.toLocaleDateString('es-CO', { day: '2-digit', month: 'short', year: 'numeric' })} ${now.toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`,
  };

  const doc = new PDFDocument({
    size: 'A4',
    layout: 'portrait',
    margin: 0,
    info: {
      Title: qrOnly ? 'Tu QR te Cuida — Exportación de QR' : 'Tu QR te Cuida — Exportación de stickers QR',
      Author: 'MasterCode Company',
      Subject: 'Documento de producción',
    },
  });
  const end = new Promise((resolve) => doc.on('end', resolve));

  const designImg = designBuf ? doc.openImage(designBuf) : null;

  res.set('Content-Type', 'application/pdf');
  const safeName = designName.replace(/[^a-z0-9]/gi, '_');
  res.set('Content-Disposition', `attachment; filename="TUQR_TE_CUIDA_${qrOnly ? 'QR' : 'Stickers'}_${safeName}.pdf"`);
  res.set('Cache-Control', 'private, no-store');
  doc.pipe(res);

  const qrCache = new Map();
  const loadQrImage = async (value) => {
    if (!qrCache.has(value)) {
      qrCache.set(value, doc.openImage(await QRCode.toBuffer(buildPublicUrl(value), { width: 1024, margin: 1 })));
    }
    return qrCache.get(value);
  };

  const drawStickerCell = async (x, y, item) => {
    const row = item.qr;
    doc.rect(x, y, stickerW, stickerH).fill('#ffffff');
    try {
      const qrImg = await loadQrImage(row.value);
      if (designImg) {
        const s = Math.min(stickerW / designImg.width, stickerH / designImg.height);
        const dw = designImg.width * s;
        const dh = designImg.height * s;
        const dx = x + (stickerW - dw) / 2;
        const dy = y + (stickerH - dh) / 2;
        doc.image(designImg, dx, dy, { width: dw, height: dh });
        const pos = variant?.qr;
        if (!pos) {
          const padPt = 2 * MM;
          const qrSize = stickerW - padPt * 2;
          doc.image(qrImg, x + (stickerW - qrSize) / 2, y + (stickerH - qrSize) / 2, { width: qrSize, height: qrSize });
        } else {
          const bx = dx + dw * pos.x;
          const by = dy + dh * pos.y;
          const bw = dw * pos.width;
          const bh = dh * pos.height;
          const cornerRadius = pos.radius ? Math.min(bw, bh) * pos.radius : Math.min(bw, bh) * 0.06;
          if (pos.rotation) {
            const cx = bx + bw / 2;
            const cy = by + bh / 2;
            doc.save();
            doc.translate(cx, cy);
            doc.rotate(pos.rotation * Math.PI / 180);
            doc.roundedRect(-bw / 2, -bh / 2, bw, bh, cornerRadius).fill('#ffffff');
            const pad = Math.min(bw, bh) * 0.015;
            const qrSize = Math.min(bw, bh) - pad * 2;
            doc.image(qrImg, -qrSize / 2, -qrSize / 2, { width: qrSize, height: qrSize });
            doc.restore();
          } else {
            doc.roundedRect(bx, by, bw, bh, cornerRadius).fill('#ffffff');
            const pad = Math.min(bw, bh) * 0.015;
            const qrSize = Math.min(bw, bh) - pad * 2;
            doc.image(qrImg, bx + (bw - qrSize) / 2, by + (bh - qrSize) / 2, { width: qrSize, height: qrSize });
          }
        }
      } else {
        const padPt = 2 * MM;
        const qrSize = stickerW - padPt * 2;
        doc.image(qrImg, x + (stickerW - qrSize) / 2, y + (stickerH - qrSize) / 2, { width: qrSize, height: qrSize });
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[drawStickerCell] Error:', err.message);
    }
    doc.lineWidth(0.6).strokeColor(PDF_THEME.b200).rect(x, y, stickerW, stickerH).stroke();
    doc.font('Helvetica').fontSize(5).fillColor(PDF_THEME.muted);
    const legend = copies === 2 ? `${row.value}  ·  copia ${item.copy}/2` : row.value;
    pdfText(doc, legend, x, y + stickerH + 1.4 * MM, { width: stickerW, align: 'center' });
  };

  for (let p = 0; p < totalPages; p++) {
    if (p > 0) { doc.addPage(); }
    drawPdfPageChrome(doc, { pageW, pageH, marginPt: 12 * MM, pageNum: p + 1, totalPages, summary });

    const ey = gridTop - 7 * MM;
    doc.moveTo(gridX, ey + 2 * MM).lineTo(gridX + 6 * MM, ey + 2 * MM)
      .lineWidth(1).strokeColor(PDF_THEME.b500).stroke();
    doc.font('Helvetica-Bold').fontSize(7.5).fillColor(PDF_THEME.b500);
    pdfText(
      doc,
      `${qrOnly ? 'CÓDIGOS QR' : 'STICKERS DE PRODUCCIÓN'}  ·  ESCALA 1:1  ·  ${stickerMm} × ${stickerMm} mm`,
      gridX + 9 * MM, ey + 0.6 * MM, { characterSpacing: 1.2 }
    );

    const start = p * perPage;
    const stop = Math.min(start + perPage, totalStickers);
    for (let i = start; i < stop; i++) {
      const k = i - start;
      await drawStickerCell(
        gridX + (k % cols) * (stickerW + gapPt),
        gridTop + Math.floor(k / cols) * (stickerH + gapPt),
        stickers[i]
      );
    }
  }

  doc.end();
  await end;
  return { sent: true, printed: totalStickers, size: `${stickerMm}x${stickerMm}mm` };
};

const getMyIdentifier = async (req, res) => {
  const userId = req.user && req.user.id ? req.user.id : null;
  if (!userId) {
    return res.status(401).json({ error: 'no_auth', status: 401 });
  }
  const rows = await db.query(
    `SELECT i.id, i.value, i.status, i.print_status, i.activation_at, i.created_at,
            i.package_id, i.order_id,
            p.package_code, p.public_url, p.origin, p.status AS package_status,
            d.name AS design_name
     FROM identifiers i
     LEFT JOIN qr_inventory_packages p ON p.id = i.package_id
     LEFT JOIN product_designs d ON d.id = p.design_id
     WHERE i.user_id = ?
     ORDER BY i.created_at DESC LIMIT 1`,
    [userId]
  );
  return res.json(rows[0] || null);
};

const deactivateIdentifier = async (req, res) => {
  const userId = req.user && req.user.id ? req.user.id : null;
  const { qr_id } = req.body || {};
  if (!qr_id) {
    return res.status(400).json({ error: 'missing_qr_id', status: 400 });
  }
  const conn = await db.getConnection();
  try {
    await conn.query('START TRANSACTION');
    const [qrs] = await conn.query(
      'SELECT id, user_id, status FROM identifiers WHERE id = ? FOR UPDATE',
      [qr_id]
    );
    if (qrs.length === 0) {
      await conn.query('ROLLBACK');
      return res.status(404).json({ error: 'qr_not_found', status: 404 });
    }
    if (qrs[0].user_id !== userId) {
      await conn.query('ROLLBACK');
      return res.status(403).json({ error: 'not_owner', status: 403 });
    }
    await conn.query(
      "UPDATE identifiers SET status = 'disabled', updated_at = NOW() WHERE id = ?",
      [qr_id]
    );
    await conn.query(
      `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [userId, 'identifier.deactivate', 'identifiers', String(qr_id), JSON.stringify({}), req.ip]
    );
    await conn.query('COMMIT');
    return res.json({ id: qr_id, status: 'disabled' });
  } catch {
    await conn.query('ROLLBACK').catch(() => {});
    return res.status(500).json({ error: 'server_error', status: 500 });
  } finally {
    conn.release();
  }
};

const replaceIdentifier = async (req, res) => {
  const userId = req.user && req.user.id ? req.user.id : null;
  const { qr_id } = req.body || {};
  if (!qr_id) {
    return res.status(400).json({ error: 'missing_qr_id', status: 400 });
  }
  const conn = await db.getConnection();
  try {
    await conn.query('START TRANSACTION');
    const [qrs] = await conn.query(
      'SELECT id, user_id, status, print_status FROM identifiers WHERE id = ? FOR UPDATE',
      [qr_id]
    );
    if (qrs.length === 0) {
      await conn.query('ROLLBACK');
      return res.status(404).json({ error: 'qr_not_found', status: 404 });
    }
    if (qrs[0].user_id !== userId) {
      await conn.query('ROLLBACK');
      return res.status(403).json({ error: 'not_owner', status: 403 });
    }
    await conn.query(
      "UPDATE identifiers SET status = 'replaced', updated_at = NOW() WHERE id = ?",
      [qr_id]
    );
    const value = await generateUniqueIdentifierValue(conn);
    if (!value) {
      await conn.query('ROLLBACK');
      return res.status(500).json({ error: 'identifier_generation_failed', status: 500 });
    }
    const qrUrl = buildPublicUrl(value);
    const [result] = await conn.query(
      `INSERT INTO identifiers (user_id, profile_id, order_id, package_id, value, status, activation_at, replaced_by_id)
       VALUES (?, NULL, NULL, NULL, ?, 'active', NOW(), ?)`,
      [userId, value, qr_id]
    );
    await conn.query(
      `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata, ip_address)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        userId,
        'identifier.replace',
        'identifiers',
        String(result.insertId),
        JSON.stringify({ value, qr_url: qrUrl, replaced_qr_id: qr_id }),
        req.ip,
      ]
    );
    await conn.query('COMMIT');
    return res.status(201).json({
      identifier: {
        id: result.insertId,
        value,
        status: 'active',
        qr_url: qrUrl,
      },
    });
  } catch {
    await conn.query('ROLLBACK').catch(() => {});
    return res.status(500).json({ error: 'server_error', status: 500 });
  } finally {
    conn.release();
  }
};

const downloadQr = async (req, res) => {
  const userId = req.user && req.user.id ? req.user.id : null;
  const rows = await db.query(
    `SELECT i.value FROM identifiers i WHERE i.user_id = ? ORDER BY i.created_at DESC LIMIT 1`,
    [userId]
  );
  if (!rows.length) {
    return res.status(404).json({ error: 'qr_not_found', status: 404 });
  }
  const buffer = await QRCode.toBuffer(buildPublicUrl(rows[0].value), { width: 512, margin: 2 });
  res.set('Content-Type', 'image/png');
  res.set('Content-Disposition', `attachment; filename="qr-${rows[0].value}.png"`);
  return res.send(buffer);
};

const getIdentifierDetail = async (req, res) => {
  const id = (req.validated && req.validated.params && req.validated.params.id) || req.params.id;
  const rows = await db.query(
    `SELECT i.id, i.value, i.status, i.print_status, i.activation_at, i.created_at,
            i.design_id, i.package_id, i.order_id,
            u.id AS user_id, u.email AS user_email,
            o.order_number AS order_number, d.name AS design_name
     FROM identifiers i
     LEFT JOIN users u ON u.id = i.user_id
     LEFT JOIN orders o ON o.id = i.order_id
     LEFT JOIN product_designs d ON d.id = o.design_id
     WHERE i.id = ? LIMIT 1`,
    [id]
  );
  if (!rows.length) {
    return res.status(404).json({ error: 'qr_not_found', code: 'qr_not_found' });
  }
  const r = rows[0];
  const history = await db.query(
    `SELECT id, action, metadata, created_at
     FROM audit_logs
     WHERE entity_type = 'identifiers' AND entity_id = ?
     ORDER BY created_at DESC, id DESC LIMIT 100`,
    [String(id)]
  );
  return res.json({
    identifier: {
      id: r.id,
      value: r.value,
      status: r.status,
      print_status: r.print_status,
      activation_at: r.activation_at,
      created_at: r.created_at,
      design_id: r.design_id,
      package_id: r.package_id,
      order_id: r.order_id,
      qr_url: buildPublicUrl(r.value),
      user: r.user_email ? { id: r.user_id, email: r.user_email } : null,
      order: r.order_number ? { order_number: r.order_number, design_name: r.design_name } : null,
    },
    history,
  });
};

const getQrImage = async (req, res) => {
  const id = (req.validated && req.validated.params && req.validated.params.id) || req.params.id;
  const rows = await db.query('SELECT value FROM identifiers WHERE id = ? LIMIT 1', [id]);
  if (!rows.length) {
    return res.status(404).json({ error: 'qr_not_found', code: 'qr_not_found' });
  }
  const buffer = await QRCode.toBuffer(buildPublicUrl(rows[0].value), { width: 512, margin: 2 });
  res.set('Content-Type', 'image/png');
  res.set('Cache-Control', 'private, no-store');
  return res.send(buffer);
};

const parseIdList = (raw) =>
  String(raw || '').split(',').map((x) => parseInt(x, 10)).filter((x) => Number.isFinite(x));

const exportQrsCsv = async (req, res) => {
  const idList = parseIdList(req.query && req.query.ids);
  if (!idList.length) {
    return res.status(400).json({ error: 'invalid_ids', code: 'invalid_ids' });
  }
  const result = await exportQrsByIdsCsv(idList);
  if (result.error) {
    return res.status(result.status || 500).json({ error: result.error, code: result.error });
  }
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="qrs-produccion.csv"');
  res.set('Cache-Control', 'private, no-store');
  return res.send(result.csv);
};

const exportQrsZip = async (req, res) => {
  const idList = parseIdList(req.query && req.query.ids);
  if (!idList.length) {
    return res.status(400).json({ error: 'invalid_ids', code: 'invalid_ids' });
  }
  return exportQrsByIdsZip(idList, res);
};

const exportQrsPdf = async (req, res) => {
  const idList = parseIdList(req.query && req.query.ids);
  if (!idList.length) {
    return res.status(400).json({ error: 'invalid_ids', code: 'invalid_ids' });
  }
  const result = await exportQrsByIdsPdf(idList, res, req.query || {});
  if (result && result.sent) { return; }
  if (result && result.error) {
    return res.status(result.status || 500).json({ error: result.error, code: result.error, detail: result.detail });
  }
  return;
};

const recordScan = async ({ identifierValue, result, ipHash, userAgent }) => {
  try {
    await db.query(
      `INSERT INTO qr_scans (identifier_value, result, ip_hash, user_agent)
       VALUES (?, ?, ?, ?)`,
      [identifierValue, result, ipHash, userAgent]
    );
  } catch {}
  return { recorded: true };
};

module.exports = {
  RESERVATION_TTL_MINUTES,
  releaseExpiredReservations,
  releaseUserUnpaidReservations,
  hasBlockingQr,
  generateIdentifierValue,
  buildPublicUrl,
  ensureProfile,
  ensureProfileTx,
  generateUniqueValue,
  generateUniqueIdentifierValue,
  createIdentifierRow,
  assignPackageToUserTx,
  createOnDemandPackageTx,
  assignOrCreateForOrder,
  listQrsAdmin,
  qrStats,
  createQr,
  linkQrToUser,
  unlinkQrFromUser,
  setQrPrintStatus,
  archiveQr,
  setQrStatus,
  deleteQr,
  bulkUpdatePrintStatus,
  exportQrsByIdsCsv,
  exportQrsByIdsZip,
  exportQrsByIdsPdf,
  fetchQrsByIds,
  getMyIdentifier,
  getIdentifierDetail,
  getQrImage,
  exportQrsCsv,
  exportQrsZip,
  exportQrsPdf,
  deactivateIdentifier,
  replaceIdentifier,
  downloadQr,
  recordScan,
};
