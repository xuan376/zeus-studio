// 生成应用图标（256x256 PNG，Zepp 绿到 Accent 蓝渐变 + Z 字）
// 用纯 Node + 手写 PNG 编码（避免依赖 sharp/canvas）
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SIZE = 256;

// 创建 RGBA 像素缓冲
const pixels = Buffer.alloc(SIZE * SIZE * 4);

function setPixel(x, y, r, g, b, a = 255) {
  if (x < 0 || x >= SIZE || y < 0 || y >= SIZE) return;
  const i = (y * SIZE + x) * 4;
  // alpha 混合
  const srcA = a / 255;
  const dstA = pixels[i + 3] / 255;
  const outA = srcA + dstA * (1 - srcA);
  if (outA === 0) return;
  pixels[i] = Math.round((r * srcA + pixels[i] * dstA * (1 - srcA)) / outA);
  pixels[i + 1] = Math.round((g * srcA + pixels[i + 1] * dstA * (1 - srcA)) / outA);
  pixels[i + 2] = Math.round((b * srcA + pixels[i + 2] * dstA * (1 - srcA)) / outA);
  pixels[i + 3] = Math.round(outA * 255);
}

// 圆角矩形 + 渐变背景
const RADIUS = 56;
const zeppGreen = [0, 168, 120];
const accentBlue = [0, 103, 192];

for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    // 圆角矩形判定
    const cx = Math.min(Math.max(x, RADIUS), SIZE - 1 - RADIUS);
    const cy = Math.min(Math.max(y, RADIUS), SIZE - 1 - RADIUS);
    const dx = x - cx, dy = y - cy;
    if (dx * dx + dy * dy > RADIUS * RADIUS) continue;

    // 对角线渐变（左上绿 → 右下蓝）
    const t = (x + y) / (SIZE * 2 - 2);
    const r = Math.round(zeppGreen[0] + (accentBlue[0] - zeppGreen[0]) * t);
    const g = Math.round(zeppGreen[1] + (accentBlue[1] - zeppGreen[1]) * t);
    const b = Math.round(zeppGreen[2] + (accentBlue[2] - zeppGreen[2]) * t);
    setPixel(x, y, r, g, b, 255);
  }
}

// 画白色 "Z" 字（三条粗线）
const WHITE = [255, 255, 255];
const STROKE = 22;

// 上横线
for (let y = 78; y < 78 + STROKE; y++) {
  for (let x = 70; x < 186; x++) setPixel(x, y, ...WHITE);
}
// 下横线
for (let y = 178 - STROKE; y < 178; y++) {
  for (let x = 70; x < 186; x++) setPixel(x, y, ...WHITE);
}
// 斜线（从右上到左下）
for (let i = 0; i < 120; i++) {
  const t = i / 120;
  const x = 176 - t * 96;
  const y = 92 + t * 76;
  for (let dx = -STROKE / 2; dx <= STROKE / 2; dx++) {
    for (let dy = -STROKE / 2; dy <= STROKE / 2; dy++) {
      if (dx * dx + dy * dy <= (STROKE / 2) * (STROKE / 2)) {
        setPixel(Math.round(x + dx), Math.round(y + dy), ...WHITE);
      }
    }
  }
}

// 编码为 PNG
function encodePNG(width, height, rgba) {
  // 每行前加 filter byte 0
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const compressed = zlib.deflateSync(raw, { level: 9 });

  function chunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 6;   // color type: RGBA
  ihdr[10] = 0;  // compression
  ihdr[11] = 0;  // filter
  ihdr[12] = 0;  // interlace

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', compressed),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function crc32(buf) {
  let c;
  const table = crc32.table || (crc32.table = (() => {
    const t = [];
    for (let n = 0; n < 256; n++) {
      c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c;
    }
    return t;
  })());
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const png = encodePNG(SIZE, SIZE, pixels);
const outDir = path.join(__dirname, 'assets');
fs.mkdirSync(outDir, { recursive: true });
const outPath = path.join(outDir, 'icon.png');
fs.writeFileSync(outPath, png);
console.log('图标已生成:', outPath, `(${SIZE}x${SIZE}, ${(png.length / 1024).toFixed(1)}KB)`);
