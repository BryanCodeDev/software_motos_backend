// backend/scripts/convert-stickers.js  (se corre UNA vez)
//   cd backend && npm i -D sharp && node scripts/convert-stickers.js
const sharp = require('sharp');
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', '..', 'frontend', 'public', 'img'); // ajusta si tu carpeta se llama distinto
const OUT = path.join(__dirname, '..', 'assets', 'stickers');
fs.mkdirSync(OUT, { recursive: true });

(async () => {
  for (let n = 1; n <= 6; n += 1) {
    const src = path.join(SRC, `sticker-${n}.jpeg`);
    await sharp(src).png().toFile(path.join(OUT, `sticker-${n}.png`));
    console.log(`OK sticker-${n}.png`);
  }
})().catch((e) => { console.error(e.message); process.exit(1); });