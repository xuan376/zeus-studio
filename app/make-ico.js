// 把 256x256 PNG 转成 .ico
// ICO 格式支持内嵌 PNG（Vista+），这里直接用 PNG 数据嵌入，最简单可靠
const fs = require('fs');
const path = require('path');

const pngPath = path.join(__dirname, 'assets', 'icon.png');
const icoPath = path.join(__dirname, 'assets', 'icon.ico');

const png = fs.readFileSync(pngPath);

// 读 PNG 尺寸（IHDR 在第 16-24 字节）
const width = png.readUInt32BE(16);
const height = png.readUInt32BE(20);
console.log(`源 PNG: ${width}x${height}, ${png.length} 字节`);

// ICO 结构：
// ICONDIR (6 bytes): reserved(2) type(2)=1 count(2)
// ICONDIRENTRY (16 bytes each): width(1) height(1) colorCount(1) reserved(1)
//                               planes(2) bitCount(2) bytesInRes(4) imageOffset(4)
// 图像数据（PNG 原始字节）
function makeIco(images) {
  const count = images.length;
  const headerSize = 6 + 16 * count;
  const entries = [];
  let offset = headerSize;

  for (const img of images) {
    const entry = Buffer.alloc(16);
    // width/height: 256 表示为 0
    entry[0] = img.width >= 256 ? 0 : img.width;
    entry[1] = img.height >= 256 ? 0 : img.height;
    entry[2] = 0;      // colorCount
    entry[3] = 0;      // reserved
    entry.writeUInt16LE(1, 4);    // planes
    entry.writeUInt16LE(32, 6);   // bitCount
    entry.writeUInt32LE(img.data.length, 8);   // bytesInRes
    entry.writeUInt32LE(offset, 12);           // imageOffset
    entries.push(entry);
    offset += img.data.length;
  }

  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);  // reserved
  header.writeUInt16LE(1, 2);  // type: 1 = ICO
  header.writeUInt16LE(count, 4);

  return Buffer.concat([header, ...entries, ...images.map((i) => i.data)]);
}

// 单尺寸（256x256）—— electron-builder 会自己缩放
const ico = makeIco([{ width, height, data: png }]);
fs.writeFileSync(icoPath, ico);
console.log(`ICO 已生成: ${icoPath} (${(ico.length / 1024).toFixed(1)}KB)`);

// 验证 ICO 结构
const check = fs.readFileSync(icoPath);
console.log('验证: reserved=' + check.readUInt16LE(0) + ' type=' + check.readUInt16LE(2) + ' count=' + check.readUInt16LE(4));
