// backend/src/modules/identifiers/sticker-designs.js  (archivo NUEVO)
// Lee sticker-designs.json (copia exacta del stickerDesigns.json del frontend) y carga las
// plantillas JPEG desde backend/assets/stickers/. pdfkit soporta JPEG, así que no hay que convertir nada.
const fs = require('fs');
const path = require('path');
const data = require('./sticker-designs.json');

const ASSETS_DIR =
  process.env.STICKER_ASSETS_DIR ||
  path.join(__dirname, '..', '..', '..', 'assets', 'stickers'); // backend/assets/stickers

const COLORS = data.colors;
const DESIGNS = data.designs;

const getVariant = (designId, color) => {
  const d = DESIGNS.find((x) => x.id === Number(designId));
  if (!d) { return null; }
  const v = d.variants.find((x) => x.color === color);
  return v ? { ...v, design_id: d.id, design_name: d.name, color_label: COLORS[v.color].label } : null;
};

const cache = new Map();
const loadStickerAsset = (variant) => {
  if (!variant) { return null; }
  if (cache.has(variant.file)) { return cache.get(variant.file); }
  try {
    const buf = fs.readFileSync(path.join(ASSETS_DIR, variant.file));
    cache.set(variant.file, buf);
    return buf;
  } catch {
    return null;
  }
};

module.exports = { getVariant, loadStickerAsset, ASSETS_DIR, DESIGNS, COLORS };