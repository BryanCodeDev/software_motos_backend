#!/usr/bin/env node
/**
 * Seed de diseños de stickers para producción.
 * Ejecutar en Railway: node backend/migrations/seed-designs.js
 */
const db = require('../src/config/db');

const DESIGNS = [
  { name: 'Casco circular', slug: 'diseno-1', image_url: '/img/sticker-1-rojo.jpeg', is_available: 1, sort_order: 1 },
  { name: 'Casco escudo', slug: 'diseno-2', image_url: '/img/sticker-2-rojo.jpeg', is_available: 1, sort_order: 2 },
  { name: 'Corazón', slug: 'diseno-3', image_url: '/img/sticker-3-rojo.jpeg', is_available: 1, sort_order: 3 },
  { name: 'Mascota', slug: 'diseno-4', image_url: '/img/sticker-4-rojo.jpeg', is_available: 1, sort_order: 4 },
  { name: 'Diseño 5', slug: 'diseno-5', image_url: '/img/sticker-5-rojo.jpeg', is_available: 1, sort_order: 5 },
  { name: 'Diseño 6', slug: 'diseno-6', image_url: '/img/sticker-6-rojo.jpeg', is_available: 1, sort_order: 6 },
];

(async () => {
  try {
    // Obtener o crear el producto sticker-qr-personalizado una sola vez
    let productId;
    const products = await db.query(
      "SELECT id FROM products WHERE slug = 'sticker-qr-personalizado' LIMIT 1"
    );

    if (!products || products.length === 0) {
      console.log('Creando producto sticker-qr-personalizado...');
      const result = await db.query(
        `INSERT INTO products (slug, name, price, currency, is_active, is_purchasable, is_visible, sort_order)
         VALUES ('sticker-qr-personalizado', 'Sticker QR personalizado', 29000, 'COP', 1, 1, 1, 1)`
      );
      productId = result.insertId;
      console.log(`Producto creado con id ${productId}`);
    } else {
      productId = products[0].id;
      console.log(`Producto sticker-qr-personalizado encontrado con id ${productId}`);
    }

    // Insertar o actualizar diseños
    for (const design of DESIGNS) {
      const existing = await db.query(
        'SELECT id FROM product_designs WHERE slug = ?',
        [design.slug]
      );

      if (existing.length > 0) {
        await db.query(
          `UPDATE product_designs SET name = ?, image_url = ?, is_available = ?, sort_order = ? WHERE slug = ?`,
          [design.name, design.image_url, design.is_available, design.sort_order, design.slug]
        );
        console.log(`Diseño actualizado: ${design.name}`);
      } else {
        await db.query(
          `INSERT INTO product_designs (product_id, name, slug, image_url, is_available, sort_order)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [productId, design.name, design.slug, design.image_url, design.is_available, design.sort_order]
        );
        console.log(`Diseño creado: ${design.name}`);
      }
    }

    await db.query(
      "UPDATE product_designs SET is_available = 0 WHERE slug IN ('diseno-7', 'diseno-8', 'diseno-9', 'diseno-10')"
    );
    console.log('Diseños legacy 7-10 desactivados (catálogo actual: 6)');

    console.log('\nDiseños de stickers cargados correctamente.');
    console.log('Puedes acceder a ellos en: GET /api/designs?product_id=<id_del_producto>');
  } catch (error) {
    console.error('Error cargando diseños:', error.message);
    process.exit(1);
  } finally {
    try { await db.close(); } catch {}
    process.exit(0);
  }
})();
