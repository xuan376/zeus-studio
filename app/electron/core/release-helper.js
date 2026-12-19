/**
 * 发布助手（Release Helper）
 *
 * 发布助手要点：
 *   打包与产物检查  —— 解析 .zab，校验 appId / 版本 / 机型 / 体积
 *   提审材料生成    —— icon 240×240 透明圆形、截图 360×360 透明背景
 *   提审清单核对    —— 12 项必填清单 + 导出 release-checklist.md
 *
 * 官方提审规格（已核实）：
 *   | 应用介绍截图 | 360×360 px，PNG，透明背景 |
 *   | 应用 icon    | 240×240 px，PNG，透明圆形，四周无填充 |
 *   | 服务类别     | 普通 / 医疗 / 保险 / 商品销售 / 食品药品医疗器械（后四类需资质） |
 *   | 必填项       | 上架地区、分类、安装包、支持设备、版本号、语种、icon、隐私声明、调用权限、是否含 SDK |
 *
 * 设计要点：
 *   1. **纯 Node，零新增依赖**。ZIP 读取用内置 zlib.inflateRawSync 手写中央目录解析，
 *      PNG 解码/编码同样手写（参考 app/make-icon.js 的 zlib + CRC32 编码器）。
 *      这样本模块不依赖 jszip / sharp / canvas，可独立测试。
 *   2. **全部同步**。electron/main.js 里 `const r = rh.inspectZab(target)` 是同步用法，
 *      因此这里不使用 jszip 的异步 API（JSZip 3 已无同步接口）。
 *   3. **绝不抛异常**。每个导出函数都 try/catch 包裹，失败返回 `{ ok:false, error }`。
 *   4. 设备名解析复用 core/validator.js 的 devices.json（41 款 / 103 个 deviceSource）。
 *
 * 产物结构（实测 spike 下 68 个真实 .zab）：
 *   .zab (zip)
 *     ├── manifest.json        configVersion / zpks[]（version、platforms、md5）
 *     ├── .ip-package          zip（部分产物有；内含 app.json + 源码）
 *     └── <md5>.zpk × N        zip，内含 device.zip + app-side.zip
 *           └── device.zip     zip，内含 app.json（appId / appName / version / platforms）
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

// ───────────────────────────── 常量 ─────────────────────────────

/** 官方截图规格：360×360 */
const SCREENSHOT_SIZE = 360;
/** 官方 icon 规格：240×240 */
const ICON_SIZE = 240;
/** 提审要求的最少截图张数 */
const MIN_SCREENSHOTS = 3;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** 服务类别（后四类需要上传资质附件） */
const SERVICE_CATEGORIES = ['普通', '医疗', '保险', '商品销售', '食品药品医疗器械'];
const SERVICE_CATEGORIES_NEED_QUALIFICATION = ['医疗', '保险', '商品销售', '食品药品医疗器械'];

/** 透明度判定阈值：alpha <= 该值视为「透明」（容忍压缩噪声） */
const ALPHA_TRANSPARENT_MAX = 8;

/** 隐私声明文本最短长度（太短说明只是占位） */
const PRIVACY_MIN_LENGTH = 50;

/** 支持的屏幕形状 */
const SCREENSHOT_SHAPES = ['round', 'square'];

// ───────────────────────── 小工具 ─────────────────────────

/** 字节数 → 人类可读 */
function humanSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

/** 安全读取文件（失败返回 null，不抛） */
function readFileSafe(p) {
  try {
    return fs.readFileSync(p);
  } catch (e) {
    return null;
  }
}

/** 安全解析 JSON（失败返回 null，不抛） */
function parseJsonSafe(bufOrStr) {
  try {
    const s = Buffer.isBuffer(bufOrStr) ? bufOrStr.toString('utf8') : String(bufOrStr);
    return JSON.parse(s.replace(/^\uFEFF/, ''));
  } catch (e) {
    return null;
  }
}

/** 统一的问题条目 */
function issue(level, code, message) {
  return { level, code, message };
}

/** 从 issues 里挑出 error 级别 */
function countLevel(issues, level) {
  return issues.filter((i) => i.level === level).length;
}

/** 发布产物检查的提示摘要：把 info 与真正的问题分开 */
function summarizeInspectResult(result) {
  const r = result && typeof result === 'object' ? result : {};
  const issues = Array.isArray(r.issues) ? r.issues : [];
  const info = issues.filter((i) => i.level === 'info').length;
  const warn = issues.filter((i) => i.level === 'warn').length;
  const error = issues.filter((i) => i.level === 'error').length;
  return {
    ok: r.ok === true && error === 0,
    issues,
    counts: { error, warn, info, total: issues.length },
    hasBlockingIssue: error > 0,
    hasWarning: warn > 0,
  };
}

// ═══════════════════════════════════════════════════════════════
// 一、同步 ZIP 读取（纯 Node，支持 store / deflate）
// ═══════════════════════════════════════════════════════════════

const EOCD_SIG = 0x06054b50; // End of Central Directory
const CEN_SIG = 0x02014b50; // Central Directory File Header
const LOC_SIG = 0x04034b50; // Local File Header

/**
 * 从尾部向前找 EOCD（End of Central Directory）
 * 注释最长 65535 字节，所以最多回扫 22 + 65535
 *
 * ★ ZIP 全部多字节字段都是**小端**（little-endian），PNG 才是大端。
 * @returns {number} EOCD 起始偏移，找不到返回 -1
 */
function findEocd(buf) {
  const minLen = 22;
  if (buf.length < minLen) return -1;
  const lowest = Math.max(0, buf.length - minLen - 0xffff);
  for (let i = buf.length - minLen; i >= lowest; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) return i;
  }
  return -1;
}

/**
 * 解析 ZIP 中央目录，列出全部条目（不读数据）
 * @param {Buffer} buf
 * @returns {Array<object>} 条目数组
 */
function listZipEntries(buf) {
  const eocd = findEocd(buf);
  if (eocd < 0) throw new Error('不是有效的 ZIP（找不到 EOCD）');

  const total = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (total === 0xffff || cdOffset === 0xffffffff) {
    throw new Error('暂不支持 ZIP64 格式');
  }

  const entries = [];
  let p = cdOffset;
  for (let i = 0; i < total; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CEN_SIG) {
      throw new Error('ZIP 中央目录损坏');
    }
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const uncompSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const externalAttr = buf.readUInt32LE(p + 38);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');

    entries.push({
      name,
      method,
      crc,
      compSize,
      uncompSize,
      localOffset,
      flags,
      // 目录判定：名字以 / 结尾，或外部属性里 DOS 目录位（0x10）
      isDir: name.endsWith('/') || ((externalAttr >>> 16) & 0x10) !== 0,
    });

    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/**
 * 读取单个条目的解压后数据
 * @param {Buffer} buf 整个 ZIP
 * @param {object} entry listZipEntries 的条目
 * @returns {Buffer}
 */
function readZipEntry(buf, entry) {
  if (entry.isDir) return Buffer.alloc(0);
  const lh = entry.localOffset;
  if (lh + 30 > buf.length || buf.readUInt32LE(lh) !== LOC_SIG) {
    throw new Error(`ZIP 本地头损坏：${entry.name}`);
  }
  // 本地头里的 nameLen/extraLen 可能与中央目录不同（含 data descriptor 时），以本地头为准
  const nameLen = buf.readUInt16LE(lh + 26);
  const extraLen = buf.readUInt16LE(lh + 28);
  const dataStart = lh + 30 + nameLen + extraLen;
  const raw = buf.subarray(dataStart, dataStart + entry.compSize);

  if (entry.method === 0) return Buffer.from(raw); // stored
  if (entry.method === 8) return zlib.inflateRawSync(raw); // deflate
  throw new Error(`不支持的 ZIP 压缩方式 ${entry.method}：${entry.name}`);
}

/**
 * 把 ZIP Buffer 包成一个可查询的对象
 * @param {Buffer} buf
 * @returns {{names:string[], entries:object[], has:Function, get:Function, find:Function}}
 */
function openZip(buf) {
  const entries = listZipEntries(buf);
  const map = new Map();
  for (const e of entries) map.set(e.name, e);

  return {
    names: entries.map((e) => e.name),
    entries,
    has(name) {
      return map.has(name);
    },
    /** 取数据；不存在返回 null */
    get(name) {
      const e = map.get(name);
      if (!e) return null;
      try {
        return readZipEntry(buf, e);
      } catch (err) {
        return null;
      }
    },
    /** 按谓词找第一个条目 */
    find(pred) {
      return entries.find(pred) || null;
    },
  };
}

// ═══════════════════════════════════════════════════════════════
// 二、PNG 读取 / 解码 / 编码（纯 Node，手写）
// ═══════════════════════════════════════════════════════════════

/**
 * 读 PNG 头（IHDR），不解压像素。开销极小。
 * @param {Buffer} buf
 * @returns {{ok:boolean, width?:number, height?:number, bitDepth?:number, colorType?:number,
 *            interlace?:number, hasAlpha?:boolean, error?:string}}
 */
function readPngHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33) {
    return { ok: false, error: '文件太小，不是有效 PNG' };
  }
  if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return { ok: false, error: '不是 PNG 文件（签名不匹配）' };
  }
  if (buf.readUInt32BE(8) !== 13 || buf.subarray(12, 16).toString('ascii') !== 'IHDR') {
    return { ok: false, error: 'PNG 缺少 IHDR 块' };
  }

  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24];
  const colorType = buf[25];
  const compression = buf[26];
  const filter = buf[27];
  const interlace = buf[28];

  // 只有 colorType 4（灰度+alpha）/ 6（RGBA）才有真正的 alpha 通道。
  // colorType 3（调色板）可能带 tRNS 做透明，需要扫块才知道，这里保守返回 false，
  // 由 decodePng 精确还原像素后判断。
  const hasAlphaChannel = colorType === 4 || colorType === 6;

  return {
    ok: true,
    width,
    height,
    bitDepth,
    colorType,
    compression,
    filter,
    interlace,
    hasAlpha: hasAlphaChannel,
    hasAlphaChannel,
  };
}

/** CRC32（PNG 每个 chunk 结尾校验用；与 make-icon.js 同一套表驱动实现） */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Paeth 预测器（PNG filter type 4） */
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * 解码 PNG 为 RGBA8888 像素。
 * 支持：bitDepth 8、colorType 0/2/3/4/6、非隔行（interlace=0）。
 * 不支持的情况返回明确错误（而不是猜）。
 * @param {Buffer} buf
 * @returns {{ok:boolean, width?:number, height?:number, rgba?:Buffer, error?:string}}
 */
function decodePng(buf) {
  const head = readPngHeader(buf);
  if (!head.ok) return head;
  if (head.interlace !== 0) {
    return { ok: false, error: '暂不支持隔行扫描（interlaced）PNG，请另存为普通 PNG' };
  }
  if (head.bitDepth !== 8) {
    return { ok: false, error: `暂不支持 ${head.bitDepth} 位深 PNG（仅支持 8 位）` };
  }
  // 内存保护：宽×高×4 超过 256MB 的图不处理（提审素材远小于此）
  if (head.width * head.height * 4 > 256 * 1024 * 1024) {
    return { ok: false, error: `图片过大（${head.width}×${head.height}），拒绝解码以免耗尽内存` };
  }

  // 收集 IDAT，记录 PLTE / tRNS
  let idatParts = [];
  let palette = null;
  let trns = null;
  let p = 8;
  let sawIend = false;

  while (p + 8 <= buf.length) {
    const len = buf.readUInt32BE(p);
    const type = buf.subarray(p + 4, p + 8).toString('ascii');
    const dataStart = p + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) break;
    const data = buf.subarray(dataStart, dataEnd);

    if (type === 'IDAT') idatParts.push(data);
    else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IEND') {
      sawIend = true;
      break;
    }
    p = dataEnd + 4; // 跳过 CRC
  }

  if (!idatParts.length) return { ok: false, error: 'PNG 没有 IDAT 数据块' };
  if (!sawIend) {
    // 缺 IEND 不致命，但提示（部分工具截断导出）
  }

  let raw;
  try {
    raw = zlib.inflateSync(Buffer.concat(idatParts));
  } catch (e) {
    return { ok: false, error: `PNG 像素解压失败：${e.message}` };
  }

  const { width, height, colorType } = head;
  const bppMap = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const bpp = bppMap[colorType];
  if (!bpp) return { ok: false, error: `不支持的 PNG 颜色类型 ${colorType}` };
  if (colorType === 3 && !palette) return { ok: false, error: '调色板 PNG 缺少 PLTE' };

  const stride = width * bpp;
  const expected = (stride + 1) * height;
  if (raw.length < expected) {
    return { ok: false, error: `PNG 像素数据不完整（期望 ${expected} 字节，实际 ${raw.length}）` };
  }

  // 反滤波
  const pixels = Buffer.alloc(stride * height);
  let prevRow = Buffer.alloc(stride); // 第一行的上一行视为全 0
  for (let y = 0; y < height; y++) {
    const filterType = raw[y * (stride + 1)];
    const rowStart = y * (stride + 1) + 1;
    const curRow = pixels.subarray(y * stride, (y + 1) * stride);
    raw.copy(curRow, 0, rowStart, rowStart + stride);

    switch (filterType) {
      case 0: // None
        break;
      case 1: // Sub
        for (let i = bpp; i < stride; i++) {
          curRow[i] = (curRow[i] + curRow[i - bpp]) & 0xff;
        }
        break;
      case 2: // Up
        for (let i = 0; i < stride; i++) {
          curRow[i] = (curRow[i] + prevRow[i]) & 0xff;
        }
        break;
      case 3: // Average
        for (let i = 0; i < stride; i++) {
          const left = i >= bpp ? curRow[i - bpp] : 0;
          curRow[i] = (curRow[i] + ((left + prevRow[i]) >> 1)) & 0xff;
        }
        break;
      case 4: // Paeth
        for (let i = 0; i < stride; i++) {
          const left = i >= bpp ? curRow[i - bpp] : 0;
          const upLeft = i >= bpp ? prevRow[i - bpp] : 0;
          curRow[i] = (curRow[i] + paeth(left, prevRow[i], upLeft)) & 0xff;
        }
        break;
      default:
        return { ok: false, error: `PNG 第 ${y} 行滤波类型非法：${filterType}` };
    }
    prevRow = curRow;
  }

  // 展开成 RGBA
  const rgba = Buffer.alloc(width * height * 4);
  const trnsGray = colorType === 0 && trns && trns.length >= 2 ? trns.readUInt16BE(0) : -1;
  const trnsRgb =
    colorType === 2 && trns && trns.length >= 6
      ? [trns.readUInt16BE(0), trns.readUInt16BE(2), trns.readUInt16BE(4)]
      : null;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const si = y * stride + x * bpp;
      const di = (y * width + x) * 4;
      if (colorType === 6) {
        rgba[di] = pixels[si];
        rgba[di + 1] = pixels[si + 1];
        rgba[di + 2] = pixels[si + 2];
        rgba[di + 3] = pixels[si + 3];
      } else if (colorType === 2) {
        rgba[di] = pixels[si];
        rgba[di + 1] = pixels[si + 1];
        rgba[di + 2] = pixels[si + 2];
        const isTransparent =
          trnsRgb &&
          trnsRgb[0] === pixels[si] &&
          trnsRgb[1] === pixels[si + 1] &&
          trnsRgb[2] === pixels[si + 2];
        rgba[di + 3] = isTransparent ? 0 : 255;
      } else if (colorType === 0) {
        const g = pixels[si];
        rgba[di] = g;
        rgba[di + 1] = g;
        rgba[di + 2] = g;
        rgba[di + 3] = g === trnsGray ? 0 : 255;
      } else if (colorType === 4) {
        const g = pixels[si];
        rgba[di] = g;
        rgba[di + 1] = g;
        rgba[di + 2] = g;
        rgba[di + 3] = pixels[si + 1];
      } else {
        // colorType 3：调色板
        const idx = pixels[si];
        const pi = idx * 3;
        rgba[di] = palette[pi] || 0;
        rgba[di + 1] = palette[pi + 1] || 0;
        rgba[di + 2] = palette[pi + 2] || 0;
        rgba[di + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
  }

  return { ok: true, width, height, colorType, bitDepth: head.bitDepth, rgba };
}

/**
 * 编码 RGBA8888 为 PNG（filter=None，zlib level 9）
 * 逻辑来自 app/make-icon.js 的 encodePNG
 * @param {number} width
 * @param {number} height
 * @param {Buffer} rgba 长度 = width*height*4
 * @returns {Buffer}
 */
function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const compressed = zlib.deflateSync(raw, { level: 9 });

  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  return Buffer.concat([
    PNG_SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', compressed),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ═══════════════════════════════════════════════════════════════
// 三、产物检查：inspectZab
// ═══════════════════════════════════════════════════════════════

/** 设备表懒加载（validator.js 已把 devices.json 建成 bySource / byName 索引） */
let _devices = null;
let _devicesError = null;
function getDevices() {
  if (_devices || _devicesError) return _devices;
  try {
    // 延迟 require，避免本模块被单独 require 时因路径问题整体失败
    const validator = require('./validator');
    _devices = validator.loadDevices();
  } catch (e) {
    _devicesError = e.message;
    _devices = null;
  }
  return _devices;
}

/** 由 deviceSource 查设备名（查不到返回 null） */
function deviceNameOf(deviceSource) {
  const dev = getDevices();
  if (!dev || !dev.bySource) return null;
  const hit = dev.bySource.get(deviceSource);
  return hit ? hit.device.name : null;
}

/**
 * 规范化 inspectZab 的第二个参数：
 *   - 直接传 app.json 对象（含 app / appId）
 *   - 传 { appJson, projectDir }
 * @returns {{appJson:object|null, projectDir:string|null}}
 */
function normalizeAppJsonHint(opts) {
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
    return { appJson: null, projectDir: null };
  }
  if (opts.app || opts.appId != null) {
    return { appJson: opts, projectDir: null };
  }
  return { appJson: opts.appJson || null, projectDir: opts.projectDir || null };
}

/**
 * 自动找项目 app.json：从 .zab 所在目录向上最多 4 层找 app.json。
 * 常规布局是 <project>/dist/xxx.zab，所以第 2 层就能命中。
 */
function findProjectAppJson(zabPath, projectDirHint) {
  const tried = [];
  const roots = [];
  if (projectDirHint) roots.push(path.resolve(projectDirHint));
  let dir = path.dirname(path.resolve(zabPath));
  for (let i = 0; i < 4 && dir; i++) {
    roots.push(dir);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  for (const root of roots) {
    const p = path.join(root, 'app.json');
    tried.push(p);
    if (!fs.existsSync(p)) continue;
    const buf = readFileSafe(p);
    const json = buf ? parseJsonSafe(buf) : null;
    if (json) return { path: p, appJson: json };
  }
  return { path: null, appJson: null, tried };
}

/**
 * 解析一个 .zpk（Buffer）→ 里面的 device.zip → app.json
 * @param {Buffer} zpkBuf
 * @param {string} label 用于错误信息
 */
function readZpkAppJson(zpkBuf, label) {
  const zpk = openZip(zpkBuf);
  const deviceEntry = zpk.get('device.zip');
  if (!deviceEntry) {
    // 少数产物把 app.json 直接放在 zpk 里
    const direct = zpk.get('app.json');
    if (direct) {
      const json = parseJsonSafe(direct);
      if (json) return { ok: true, appJson: json, appJsons: [json] };
    }
    return { ok: false, error: `${label} 里没有 device.zip` };
  }
  const dz = openZip(deviceEntry);
  const appJsonBuf = dz.get('app.json');
  if (!appJsonBuf) return { ok: false, error: `${label}/device.zip 里没有 app.json` };
  const json = parseJsonSafe(appJsonBuf);
  if (!json) return { ok: false, error: `${label}/device.zip 内 app.json 不是合法 JSON` };
  return { ok: true, appJson: json };
}

/**
 * 产物检查
 *
 * @param {string} zabPath .zab 路径
 * @param {object|string} [opts] 可传 app.json 对象，或 { appJson, projectDir }
 * @returns {{
 *   ok: boolean,
 *   info?: object,
 *   issues: Array<{level:'error'|'warn'|'info', code:string, message:string}>,
 *   error?: string
 * }}
 */
function inspectZab(zabPath, opts) {
  try {
    if (!zabPath || typeof zabPath !== 'string') {
      return { ok: false, error: '缺少 .zab 路径', issues: [] };
    }
    const abs = path.resolve(zabPath);
    if (!fs.existsSync(abs)) {
      return { ok: false, error: `.zab 不存在：${abs}`, issues: [] };
    }

    const stat = fs.statSync(abs);
    const buf = readFileSafe(abs);
    if (!buf) return { ok: false, error: `读取失败：${abs}`, issues: [] };

    const issues = [];
    let outer;
    try {
      outer = openZip(buf);
    } catch (e) {
      return { ok: false, error: `.zab 解析失败：${e.message}`, issues: [] };
    }

    // ── 1) manifest.json ──
    const manifestBuf = outer.get('manifest.json');
    const manifest = manifestBuf ? parseJsonSafe(manifestBuf) : null;
    if (!manifest) {
      issues.push(issue('error', 'NO_MANIFEST', '.zab 里缺少 manifest.json（不是 zeus build 的产物？）'));
    }

    const manifestZpks = Array.isArray(manifest?.zpks) ? manifest.zpks : [];

    // ── 2) 逐个 .zpk 解析 device.zip 里的 app.json ──
    // 兼容两种布局：根级 <md5>.zpk 多设备包；或根级 device.zip 单包
    const zpkNames = outer.entries
      .filter((e) => !e.isDir && /\.zpk$/i.test(e.name))
      .map((e) => e.name);
    const rootDeviceZip = outer.get('device.zip');

    const devices = [];
    const zpkReports = [];
    let appId = null;
    let appName = null;
    let version = null;
    let appType = null;
    let configVersion = manifest?.configVersion || null;
    const appIdsSeen = new Map(); // appId -> 出现的设备包数
    const versionSeen = new Map(); // `${code}|${name}` -> 次数

    const collectFromAppJson = (aj, label) => {
      const a = aj.app || {};
      if (a.appId != null) {
        appIdsSeen.set(a.appId, (appIdsSeen.get(a.appId) || 0) + 1);
        if (appId == null) appId = a.appId;
      }
      if (a.appName && !appName) appName = a.appName;
      if (a.appType && !appType) appType = a.appType;
      if (a.version && typeof a.version === 'object') {
        const key = `${a.version.code}|${a.version.name}`;
        versionSeen.set(key, (versionSeen.get(key) || 0) + 1);
        if (!version) version = { code: a.version.code, name: a.version.name };
      }
      const platforms = Array.isArray(aj.platforms) ? aj.platforms : [];
      const sources = platforms
        .map((p) => (p && p.deviceSource != null ? p.deviceSource : null))
        .filter((x) => x != null);
      return { sources, platforms, designWidth: aj.designWidth ?? null, label };
    };

    if (zpkNames.length) {
      for (const name of zpkNames) {
        const zpkBuf = outer.get(name);
        if (!zpkBuf) {
          issues.push(issue('error', 'ZPK_UNREADABLE', `设备包 ${name} 读取失败`));
          continue;
        }
        const r = readZpkAppJson(zpkBuf, name);
        if (!r.ok) {
          issues.push(issue('error', 'ZPK_BAD_APPJSON', r.error));
          continue;
        }
        const c = collectFromAppJson(r.appJson, name);
        const mz = manifestZpks.find((z) => z.name === name) || null;

        // manifest 里的平台信息（screenType / screenResolution / cpuPlatform）
        const manPlatforms = Array.isArray(mz?.platforms) ? mz.platforms : [];
        const deviceNames = [];
        for (const s of c.sources) {
          const dn = deviceNameOf(s);
          if (dn && !deviceNames.includes(dn)) deviceNames.push(dn);
        }
        // deviceSource 查不到时，用 manifest 的屏幕分辨率反查设备名兜底
        if (!deviceNames.length && manPlatforms.length) {
          const dev = getDevices();
          if (dev && dev.devices) {
            for (const mp of manPlatforms) {
              const res = String(mp.screenResolution || '');
              const m = /^(\d+)x(\d+)$/.exec(res);
              if (!m) continue;
              const w = Number(m[1]);
              const h = Number(m[2]);
              for (const d of dev.devices) {
                if (d.shape === mp.screenType && d.resolution.width === w && d.resolution.height === h) {
                  if (!deviceNames.includes(d.name)) deviceNames.push(d.name);
                }
              }
            }
          }
        }

        devices.push({
          zpk: name,
          appId: r.appJson.app?.appId ?? null,
          appName: r.appJson.app?.appName ?? null,
          appType: r.appJson.app?.appType ?? null,
          version: r.appJson.app?.version || null,
          configVersion: r.appJson.configVersion || null,
          deviceSources: c.sources,
          deviceNames,
          unknownDeviceSources: c.sources.filter((s) => !deviceNameOf(s)),
          platforms: manPlatforms.map((p) => ({
            screenType: p.screenType || null,
            screenResolution: p.screenResolution || null,
            cpuPlatform: p.cpuPlatform || null,
          })),
          designWidth: c.designWidth,
          size: zpkBuf.length,
          sizeText: humanSize(zpkBuf.length),
        });
        zpkReports.push({ name, ok: true });
      }
    } else if (rootDeviceZip) {
      // 单包布局：根级 device.zip
      const dz = openZip(rootDeviceZip);
      const appJsonBuf = dz.get('app.json');
      const aj = appJsonBuf ? parseJsonSafe(appJsonBuf) : null;
      if (!aj) {
        issues.push(issue('error', 'NO_APPJSON', '根级 device.zip 里没有可解析的 app.json'));
      } else {
        const c = collectFromAppJson(aj, 'device.zip');
        const deviceNames = [];
        for (const s of c.sources) {
          const dn = deviceNameOf(s);
          if (dn && !deviceNames.includes(dn)) deviceNames.push(dn);
        }
        devices.push({
          zpk: 'device.zip',
          appId: aj.app?.appId ?? null,
          appName: aj.app?.appName ?? null,
          appType: aj.app?.appType ?? null,
          version: aj.app?.version || null,
          configVersion: aj.configVersion || null,
          deviceSources: c.sources,
          deviceNames,
          unknownDeviceSources: c.sources.filter((s) => !deviceNameOf(s)),
          platforms: [],
          designWidth: c.designWidth,
          size: rootDeviceZip.length,
          sizeText: humanSize(rootDeviceZip.length),
        });
      }
    } else {
      issues.push(
        issue('error', 'NO_DEVICE_PACKAGE', '.zab 里既没有 .zpk 设备包，也没有根级 device.zip')
      );
    }

    // ── 3) 一致性检查：多个设备包 appId / 版本不一致 ──
    if (appIdsSeen.size > 1) {
      const detail = [...appIdsSeen.entries()].map(([id, n]) => `${id}×${n}`).join(', ');
      issues.push(
        issue('error', 'APPID_INCONSISTENT', `同一 .zab 内设备包的 appId 不一致：${detail}`)
      );
    }
    if (versionSeen.size > 1) {
      const detail = [...versionSeen.keys()].join(', ');
      issues.push(
        issue('error', 'VERSION_INCONSISTENT', `同一 .zab 内设备包的版本号不一致：${detail}`)
      );
    }

    // ── 4) 与项目 app.json 对比（官方要求 appId 必须一致） ──
    const hint = normalizeAppJsonHint(opts);
    let project = { path: null, appJson: hint.appJson };
    if (!project.appJson) {
      const found = findProjectAppJson(abs, hint.projectDir);
      project = { path: found.path, appJson: found.appJson };
    } else if (hint.projectDir) {
      project.path = path.join(hint.projectDir, 'app.json');
    }

    if (!project.appJson) {
      issues.push(
        issue(
          'warn',
          'NO_PROJECT_APPJSON',
          '找不到项目 app.json，跳过 appId / 版本一致性对比（可用第二参数传入 app.json）'
        )
      );
    } else {
      const pa = project.appJson.app || {};
      if (pa.appId != null && appId != null && pa.appId !== appId) {
        issues.push(
          issue(
            'error',
            'APPID_MISMATCH',
            `.zab 内 appId=${appId} 但项目 app.json 是 ${pa.appId}（官方要求两者必须一致，否则提审会被打回）`
          )
        );
      }
      if (pa.appId == null) {
        issues.push(issue('warn', 'PROJECT_NO_APPID', '项目 app.json 缺少 app.appId'));
      }

      const pv = pa.version || {};
      if (version) {
        if (pv.code != null && Number(pv.code) !== Number(version.code)) {
          issues.push(
            issue(
              'error',
              'VERSION_CODE_MISMATCH',
              `.zab 内 version.code=${version.code} 但项目 app.json 是 ${pv.code}（产物不是用当前 app.json 构建的？）`
            )
          );
        }
        if (pv.name != null && String(pv.name) !== String(version.name)) {
          issues.push(
            issue(
              'warn',
              'VERSION_NAME_MISMATCH',
              `.zab 内 version.name=${version.name} 但项目 app.json 是 ${pv.name}`
            )
          );
        }
      }
      if (pa.appName && appName && pa.appName !== appName) {
        issues.push(
          issue('warn', 'APPNAME_MISMATCH', `.zab 内 appName="${appName}" 但项目 app.json 是 "${pa.appName}"`)
        );
      }
    }

    // ── 5) 其他健康检查 ──
    if (appId != null && Number(appId) <= 0) {
      issues.push(issue('error', 'APPID_ZERO', `appId=${appId}，提审前必须换成 Zepp 控制台分配的正式 appId`));
    }
    if (version && Number(version.code) <= 0) {
      issues.push(issue('warn', 'VERSION_CODE_ZERO', `version.code=${version.code}，上架版本号应从 1 开始递增`));
    }
    if (!devices.length) {
      issues.push(issue('error', 'NO_DEVICES', '解析不到任何支持设备'));
    }

    const allSources = [...new Set(devices.flatMap((d) => d.deviceSources))];
    const allDeviceNames = [...new Set(devices.flatMap((d) => d.deviceNames))];
    const unknownSources = [...new Set(devices.flatMap((d) => d.unknownDeviceSources))];

    if (unknownSources.length) {
      issues.push(
        issue(
          'info',
          'UNKNOWN_DEVICE_SOURCE',
          `${unknownSources.length} 个 deviceSource 不在官方设备表快照里（${unknownSources
            .slice(0, 6)
            .join(', ')}${unknownSources.length > 6 ? ' 等' : ''}），通常是设备表更新滞后，不影响提审`
        )
      );
    }
    if (devices.length && !allSources.length && !allDeviceNames.length) {
      issues.push(
        issue('warn', 'NO_DEVICE_SOURCE', '设备包里没有 platforms[].deviceSource，无法列出具体支持设备')
      );
    }

    // 体积提示（仅提示，官方未公开硬上限）
    if (stat.size > 20 * 1024 * 1024) {
      issues.push(issue('warn', 'PACKAGE_LARGE', `产物 ${humanSize(stat.size)}，偏大，建议检查是否打包了多余资源`));
    }
    if (manifest && !manifest.configVersion) {
      issues.push(issue('info', 'NO_CONFIG_VERSION', 'manifest.json 缺少 configVersion'));
    }
    if (!outer.has('.ip-package')) {
      issues.push(
        issue('info', 'NO_IP_PACKAGE', '产物里没有 .ip-package（通常仍可提审，但缺少 app.json 快照）')
      );
    }

    const errorCount = countLevel(issues, 'error');
    const warnCount = countLevel(issues, 'warn');

    return {
      ok: errorCount === 0,
      info: {
        path: abs,
        fileName: path.basename(abs),
        size: stat.size,
        sizeText: humanSize(stat.size),
        configVersion,
        appId,
        appName,
        appType,
        version,
        zpkCount: zpkNames.length || (rootDeviceZip ? 1 : 0),
        zpkNames,
        devices,
        deviceSources: allSources,
        deviceNames: allDeviceNames,
        unknownDeviceSources: unknownSources,
        supportedDeviceCount: allDeviceNames.length,
        manifest: manifest
          ? {
              configVersion: manifest.configVersion || null,
              zpkCount: manifestZpks.length,
              bundleInfo: manifest.bundleInfo || null,
            }
          : null,
        projectAppJsonPath: project.path || null,
        counts: { error: errorCount, warn: warnCount, info: countLevel(issues, 'info') },
      },
      issues,
    };
  } catch (e) {
    return { ok: false, error: `产物检查异常：${e.message}`, issues: [] };
  }
}

// ═══════════════════════════════════════════════════════════════
// 四、icon 规格检查：checkIcon
// ═══════════════════════════════════════════════════════════════

/** 读某个像素的 alpha（越界返回 0） */
function alphaAt(rgba, width, height, x, y) {
  if (x < 0 || y < 0 || x >= width || y >= height) return 0;
  return rgba[(y * width + x) * 4 + 3];
}

/**
 * icon 规格检查：240×240 / PNG / 有 alpha / 四角透明（四周无填充）
 *
 * @param {string} iconPath
 * @returns {{ok:boolean, width:number|null, height:number|null, hasAlpha:boolean,
 *            cornersTransparent:boolean, issues:Array, error?:string}}
 */
function checkIcon(iconPath) {
  const issues = [];
  const fail = (error) => ({
    ok: false,
    width: null,
    height: null,
    hasAlpha: false,
    cornersTransparent: false,
    issues,
    error,
  });

  try {
    if (!iconPath || typeof iconPath !== 'string') return fail('缺少 icon 路径');
    const abs = path.resolve(iconPath);
    if (!fs.existsSync(abs)) return fail(`icon 文件不存在：${abs}`);

    const buf = readFileSafe(abs);
    if (!buf) return fail(`icon 读取失败：${abs}`);

    const head = readPngHeader(buf);
    if (!head.ok) {
      issues.push(issue('error', 'NOT_PNG', `不是有效 PNG：${head.error}`));
      return {
        ok: false,
        width: null,
        height: null,
        hasAlpha: false,
        cornersTransparent: false,
        issues,
        error: head.error,
      };
    }

    const { width, height } = head;

    // 1) 尺寸
    if (width !== ICON_SIZE || height !== ICON_SIZE) {
      issues.push(
        issue(
          'error',
          'ICON_SIZE',
          `icon 尺寸 ${width}×${height}，官方要求 ${ICON_SIZE}×${ICON_SIZE}`
        )
      );
    }

    // 2) alpha 通道
    const hasAlpha = head.colorType === 4 || head.colorType === 6;
    if (!hasAlpha) {
      issues.push(
        issue(
          'error',
          'ICON_NO_ALPHA',
          `PNG colorType=${head.colorType}（${head.colorType === 0 ? '灰度' : head.colorType === 2 ? 'RGB' : '调色板'}），没有 alpha 通道，无法做透明圆形`
        )
      );
    }

    // 3) 四角透明（需要真实解码像素）
    let cornersTransparent = false;
    if (hasAlpha) {
      const dec = decodePng(buf);
      if (!dec.ok) {
        issues.push(issue('warn', 'ICON_DECODE', `像素解码失败，无法判断四角透明：${dec.error}`));
      } else {
        const corners = [
          { name: '左上', x: 0, y: 0 },
          { name: '右上', x: dec.width - 1, y: 0 },
          { name: '左下', x: 0, y: dec.height - 1 },
          { name: '右下', x: dec.width - 1, y: dec.height - 1 },
        ].map((c) => ({ ...c, alpha: alphaAt(dec.rgba, dec.width, dec.height, c.x, c.y) }));

        cornersTransparent = corners.every((c) => c.alpha <= ALPHA_TRANSPARENT_MAX);
        if (!cornersTransparent) {
          const bad = corners
            .filter((c) => c.alpha > ALPHA_TRANSPARENT_MAX)
            .map((c) => `${c.name}(alpha=${c.alpha})`)
            .join('、');
          issues.push(
            issue(
              'error',
              'ICON_CORNER_OPAQUE',
              `四角不透明：${bad}。官方要求透明圆形且四周无填充（圆外必须完全透明）`
            )
          );
        }

        // 额外提示：透明区域占比过小 → 可能是方形实底图
        let transparent = 0;
        const total = dec.width * dec.height;
        for (let i = 3; i < dec.rgba.length; i += 4) {
          if (dec.rgba[i] <= ALPHA_TRANSPARENT_MAX) transparent++;
        }
        const ratio = transparent / total;
        if (ratio < 0.1) {
          issues.push(
            issue(
              'warn',
              'ICON_LOW_TRANSPARENT_RATIO',
              `透明像素仅占 ${(ratio * 100).toFixed(1)}%，看起来是方形实底图；圆形 icon 的透明区域通常占 20% 以上`
            )
          );
        }
      }
    }

    const errorCount = countLevel(issues, 'error');
    return {
      ok: errorCount === 0,
      width,
      height,
      hasAlpha,
      cornersTransparent,
      colorType: head.colorType,
      bitDepth: head.bitDepth,
      issues,
      path: abs,
    };
  } catch (e) {
    return fail(`icon 检查异常：${e.message}`);
  }
}

// ═══════════════════════════════════════════════════════════════
// 五、截图规格检查：checkScreenshot
// ═══════════════════════════════════════════════════════════════

/**
 * 截图规格检查：360×360 / PNG / 有 alpha（透明背景）
 *
 * @param {string} pngPath
 * @returns {{ok:boolean, width:number|null, height:number|null, hasAlpha:boolean,
 *            issues:Array, error?:string}}
 */
function checkScreenshot(pngPath) {
  const issues = [];
  const fail = (error) => ({
    ok: false,
    width: null,
    height: null,
    hasAlpha: false,
    issues,
    error,
  });

  try {
    if (!pngPath || typeof pngPath !== 'string') return fail('缺少截图路径');
    const abs = path.resolve(pngPath);
    if (!fs.existsSync(abs)) return fail(`截图文件不存在：${abs}`);

    const buf = readFileSafe(abs);
    if (!buf) return fail(`截图读取失败：${abs}`);

    const head = readPngHeader(buf);
    if (!head.ok) {
      issues.push(issue('error', 'NOT_PNG', `不是有效 PNG：${head.error}`));
      return {
        ok: false,
        width: null,
        height: null,
        hasAlpha: false,
        issues,
        error: head.error,
      };
    }

    const { width, height } = head;

    if (width !== SCREENSHOT_SIZE || height !== SCREENSHOT_SIZE) {
      issues.push(
        issue(
          'error',
          'SHOT_SIZE',
          `截图尺寸 ${width}×${height}，官方要求 ${SCREENSHOT_SIZE}×${SCREENSHOT_SIZE}`
        )
      );
    }

    const hasAlpha = head.colorType === 4 || head.colorType === 6;
    if (!hasAlpha) {
      issues.push(
        issue(
          'error',
          'SHOT_NO_ALPHA',
          `PNG colorType=${head.colorType}，没有 alpha 通道；官方要求透明背景，需用 composeScreenshot 合成`
        )
      );
    }

    // 透明像素检测（有 alpha 但全不透明 = 背景没做透明）
    let transparentPixels = 0;
    if (hasAlpha) {
      const dec = decodePng(buf);
      if (!dec.ok) {
        issues.push(issue('warn', 'SHOT_DECODE', `像素解码失败，无法判断背景透明：${dec.error}`));
      } else {
        for (let i = 3; i < dec.rgba.length; i += 4) {
          if (dec.rgba[i] <= ALPHA_TRANSPARENT_MAX) transparentPixels++;
        }
        if (transparentPixels === 0) {
          issues.push(
            issue(
              'warn',
              'SHOT_NOT_TRANSPARENT',
              '有 alpha 通道但检测不到透明像素，背景可能未做透明处理（圆屏截图四角应为透明）'
            )
          );
        }
      }
    }

    const errorCount = countLevel(issues, 'error');
    return {
      ok: errorCount === 0,
      width,
      height,
      hasAlpha,
      transparentPixels,
      colorType: head.colorType,
      bitDepth: head.bitDepth,
      issues,
      path: abs,
    };
  } catch (e) {
    return fail(`截图检查异常：${e.message}`);
  }
}

// ═══════════════════════════════════════════════════════════════
// 六、截图合成：composeScreenshot
// ═══════════════════════════════════════════════════════════════

/**
 * 把设备截图合成到 360×360 透明画布中央。
 *
 * 规则：
 *   - 等比缩放到能放进 360×360 的最大尺寸（最近邻，保持像素锐利）
 *   - 居中放置，画布其余部分保持全透明
 *   - shape='round' 时对合成结果套圆形遮罩（圆屏设备）
 *
 * @param {string} devicePngPath 设备截图（任意尺寸 PNG）
 * @param {string} outputPath 输出 PNG 路径（目录会自动创建）
 * @param {{shape?:'round'|'square', size?:number, background?:Buffer}} [opts]
 * @returns {{ok:boolean, path?:string, width?:number, height?:number,
 *            srcWidth?:number, srcHeight?:number, scale?:number,
 *            shape?:string, error?:string}}
 */
function composeScreenshot(devicePngPath, outputPath, opts) {
  try {
    const options = opts && typeof opts === 'object' ? opts : {};
    const shape = SCREENSHOT_SHAPES.includes(options.shape) ? options.shape : 'round';
    const size = Number.isFinite(options.size) && options.size > 0 ? Math.round(options.size) : SCREENSHOT_SIZE;

    if (!devicePngPath || typeof devicePngPath !== 'string') {
      return { ok: false, error: '缺少设备截图路径' };
    }
    if (!outputPath || typeof outputPath !== 'string') {
      return { ok: false, error: '缺少输出路径' };
    }

    const srcAbs = path.resolve(devicePngPath);
    if (!fs.existsSync(srcAbs)) return { ok: false, error: `设备截图不存在：${srcAbs}` };

    const srcBuf = readFileSafe(srcAbs);
    if (!srcBuf) return { ok: false, error: `设备截图读取失败：${srcAbs}` };

    const dec = decodePng(srcBuf);
    if (!dec.ok) return { ok: false, error: `设备截图解码失败：${dec.error}` };

    const sw = dec.width;
    const sh = dec.height;
    if (!sw || !sh) return { ok: false, error: '设备截图尺寸非法' };

    // 等比缩放到画布内最大尺寸（小图也放大，避免四周大片留白）
    const scale = Math.min(size / sw, size / sh);
    const dw = Math.max(1, Math.round(sw * scale));
    const dh = Math.max(1, Math.round(sh * scale));
    const offsetX = Math.floor((size - dw) / 2);
    const offsetY = Math.floor((size - dh) / 2);

    const canvas = Buffer.alloc(size * size * 4); // 全透明画布

    // 最近邻缩放 + 贴到画布中央
    for (let dy = 0; dy < dh; dy++) {
      const sy = Math.min(sh - 1, Math.floor(dy / scale));
      const ty = offsetY + dy;
      if (ty < 0 || ty >= size) continue;
      for (let dx = 0; dx < dw; dx++) {
        const sx = Math.min(sw - 1, Math.floor(dx / scale));
        const tx = offsetX + dx;
        if (tx < 0 || tx >= size) continue;
        const si = (sy * sw + sx) * 4;
        const di = (ty * size + tx) * 4;
        canvas[di] = dec.rgba[si];
        canvas[di + 1] = dec.rgba[si + 1];
        canvas[di + 2] = dec.rgba[si + 2];
        canvas[di + 3] = dec.rgba[si + 3];
      }
    }

    // 圆形遮罩：圆外 alpha 归零（圆屏设备提审要求）
    if (shape === 'round') {
      const cx = (size - 1) / 2;
      const cy = (size - 1) / 2;
      const r = size / 2;
      const r2 = r * r;
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const dx = x - cx;
          const dy = y - cy;
          if (dx * dx + dy * dy > r2) {
            canvas[(y * size + x) * 4 + 3] = 0;
          }
        }
      }
    }

    const png = encodePng(size, size, canvas);

    const outAbs = path.resolve(outputPath);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    fs.writeFileSync(outAbs, png);

    return {
      ok: true,
      path: outAbs,
      width: size,
      height: size,
      srcWidth: sw,
      srcHeight: sh,
      scale: Number(scale.toFixed(4)),
      shape,
      bytes: png.length,
    };
  } catch (e) {
    return { ok: false, error: `截图合成异常：${e.message}` };
  }
}

// ═══════════════════════════════════════════════════════════════
// 七、提审清单：buildReleaseChecklist
// ═══════════════════════════════════════════════════════════════

/** 取发布元数据：options 显式传值优先，其次 appJson.release.*，最后 appJson._release.* */
function pickReleaseMeta(appJson, options, key, fallback) {
  if (options && options[key] !== undefined && options[key] !== null) return options[key];
  const meta = appJson?.release || appJson?._release || appJson?.releaseMeta || null;
  if (meta && typeof meta === 'object' && meta[key] !== undefined && meta[key] !== null) {
    return meta[key];
  }
  return fallback;
}

/** 生成一条清单项 */
function checklistItem(id, label, required, status, detail, action) {
  return { id, label, required, status, detail, action: action || '' };
}

/**
 * 提审清单
 *
 * 清单项状态：'ok' | 'warn' | 'missing'
 *   ok      = 满足官方要求
 *   warn    = 不阻塞，但有风险/需注意
 *   missing = 必填项缺失，不能提交
 *
 * @param {{
 *   appJson?: object,           项目 app.json（main.js 传 state.currentProject.appJson）
 *   zabInfo?: object,           inspectZab() 的返回值
 *   iconCheck?: object,         checkIcon() 的返回值
 *   screenshotChecks?: object[],checkScreenshot() 的返回值数组
 *   targetRegions?: string[],   已选上架地区
 *   serviceCategory?: string,   服务类别
 *   category?: string,          应用分类
 *   privacyStatement?: string,  隐私声明正文
 *   hasSdk?: boolean,           是否集成第三方 SDK
 *   sdkList?: string[],         SDK 清单（hasSdk=true 时建议填写）
 *   qualificationFiles?: string[], 资质附件（特殊服务类别用）
 * }} input
 * @returns {{ok:boolean, items:Array, summary:object, readyToSubmit:boolean}}
 */
function buildReleaseChecklist(input) {
  try {
    const o = input && typeof input === 'object' ? input : {};
    const appJson = o.appJson && typeof o.appJson === 'object' ? o.appJson : null;
    const zabInfo = o.zabInfo && typeof o.zabInfo === 'object' ? o.zabInfo : null;
    const iconCheck = o.iconCheck && typeof o.iconCheck === 'object' ? o.iconCheck : null;
    const screenshotChecks = Array.isArray(o.screenshotChecks) ? o.screenshotChecks.filter(Boolean) : [];
    const targetRegions = Array.isArray(o.targetRegions) ? o.targetRegions.filter(Boolean) : [];
    // 有些老版本调用方只传一个“发布配置”对象；兼容 appJson.release 里保存的元数据。
    const releaseMeta = appJson?.release && typeof appJson.release === 'object' ? appJson.release : {};
    const optOrMeta = (key, fallback = null) => {
      if (o[key] !== undefined && o[key] !== null) return o[key];
      if (releaseMeta[key] !== undefined && releaseMeta[key] !== null) return releaseMeta[key];
      return fallback;
    };

    const items = [];

    // ── 1) 上架地区 ──
    if (targetRegions.length) {
      items.push(
        checklistItem('region', '上架地区', true, 'ok', `已选 ${targetRegions.length} 个：${targetRegions.join('、')}`, '')
      );
    } else {
      items.push(
        checklistItem(
          'region',
          '上架地区',
          true,
          'missing',
          '未选择上架地区',
          '在控制台勾选至少一个可发布地区（中国大陆 / 海外），并注意部分地区需要额外合规材料'
        )
      );
    }

    // ── 2) 服务类别 ──
    const serviceCategory = pickReleaseMeta(appJson, o, 'serviceCategory', optOrMeta('serviceCategory', null));
    const qualificationFiles = Array.isArray(o.qualificationFiles) ? o.qualificationFiles : [];
    if (!serviceCategory) {
      items.push(
        checklistItem(
          'service-category',
          '服务类别',
          true,
          'missing',
          '未选择服务类别',
          `选择 ${SERVICE_CATEGORIES.join(' / ')} 之一`
        )
      );
    } else if (!SERVICE_CATEGORIES.includes(serviceCategory)) {
      items.push(
        checklistItem(
          'service-category',
          '服务类别',
          true,
          'warn',
          `"${serviceCategory}" 不在官方 5 个类别里（${SERVICE_CATEGORIES.join(' / ')}），请确认`,
          '改为官方类别名'
        )
      );
    } else if (SERVICE_CATEGORIES_NEED_QUALIFICATION.includes(serviceCategory)) {
      if (qualificationFiles.length) {
        items.push(
          checklistItem(
            'service-category',
            '服务类别',
            true,
            'ok',
            `${serviceCategory}（需资质），已附 ${qualificationFiles.length} 个资质文件`,
            ''
          )
        );
      } else {
        items.push(
          checklistItem(
            'service-category',
            '服务类别',
            true,
            'warn',
            `${serviceCategory} 属于需资质类别，尚未上传资质附件`,
            '上传对应资质（医疗：执业许可证；保险：经营保险业务许可证；商品销售：营业执照+品牌授权；食品药品医疗器械：生产经营许可证 + 注册证）'
          )
        );
      }
    } else {
      items.push(
        checklistItem('service-category', '服务类别', true, 'ok', `${serviceCategory}（普通类，无需额外资质）`, '')
      );
    }

    // ── 3) 应用分类 ──
    const category = pickReleaseMeta(appJson, o, 'category', optOrMeta('category', null));
    if (!category) {
      items.push(
        checklistItem('category', '应用分类', true, 'missing', '未填写应用分类', '在控制台选择应用分类（如 健康/运动/工具/表盘）')
      );
    } else {
      items.push(checklistItem('category', '应用分类', true, 'ok', String(category), ''));
    }

    // ── 4) 安装包（.zab 检查结果） ──
    if (!zabInfo) {
      items.push(
        checklistItem('package', '安装包（.zab）', true, 'missing', '还没有构建产物', '先执行 zeus build 生成 dist/*.zab')
      );
    } else if (zabInfo.ok === false && !zabInfo.info) {
      items.push(
        checklistItem('package', '安装包（.zab）', true, 'missing', `产物检查失败：${zabInfo.error || '未知错误'}`, '重新构建后再试')
      );
    } else {
      const zi = zabInfo.info || {};
      const errs = (zabInfo.issues || []).filter((i) => i.level === 'error');
      const warns = (zabInfo.issues || []).filter((i) => i.level === 'warn');
      const infos = (zabInfo.issues || []).filter((i) => i.level === 'info');
      const base = `${zi.fileName || '未知产物'} · ${zi.sizeText || '?'} · ${zi.zpkCount || 0} 个设备包 · v${
        zi.version ? `${zi.version.name}(${zi.version.code})` : '?'
      }`;
      if (errs.length) {
        items.push(
          checklistItem(
            'package',
            '安装包（.zab）',
            true,
            'missing',
            `${base}；${errs.length} 个阻塞问题：${errs.map((e) => e.message).join('；')}`,
            '按上述问题修正后重新构建（最常见是 appId 与项目 app.json 不一致）'
          )
        );
      } else if (warns.length) {
        items.push(
          checklistItem(
            'package',
            '安装包（.zab）',
            true,
            'warn',
            `${base}；${warns.length} 条提醒：${warns.map((e) => e.message).join('；')}`,
            '确认提醒项无风险后再提交'
          )
        );
      } else {
        items.push(checklistItem('package', '安装包（.zab）', true, 'ok', base, ''));
      }
      if (infos.length) {
        items.push(
          checklistItem('package-info', '安装包提示', false, 'ok', infos.map((i) => i.message).join('；'), '')
        );
      }
    }

    // ── 5) 支持设备 ──
    const devices = zabInfo?.info?.devices || [];
    const deviceNames = zabInfo?.info?.deviceNames || [];
    const allSources = zabInfo?.info?.deviceSources || [];
    if (!devices.length) {
      items.push(
        checklistItem('devices', '支持设备', true, 'missing', '无法从产物解析支持设备', '检查 .zab 是否包含 .zpk 设备包')
      );
    } else if (deviceNames.length) {
      items.push(
        checklistItem(
          'devices',
          '支持设备',
          true,
          'ok',
          `${deviceNames.length} 款设备 / ${devices.length} 个设备包 / ${allSources.length} 个 deviceSource：${deviceNames.join('、')}`,
          ''
        )
      );
    } else {
      items.push(
        checklistItem(
          'devices',
          '支持设备',
          true,
          'warn',
          `${devices.length} 个设备包，但 deviceSource 都不在官方设备表里，无法给出机型名`,
          '在控制台按设备包里的 deviceSource 手工核对支持设备列表'
        )
      );
    }

    // ── 6) 版本号 ──
    const version = zabInfo?.info?.version || appJson?.app?.version || null;
    if (!version || version.code == null || !version.name) {
      items.push(
        checklistItem('version', '版本号', true, 'missing', '读不到版本号', '在 app.json 里填写 app.version.code（整数，递增）与 app.version.name（语义化版本）')
      );
    } else if (Number(version.code) <= 0) {
      items.push(
        checklistItem('version', '版本号', true, 'warn', `version.code=${version.code}，上架版本号应从 1 开始`, '把 app.version.code 改成 >=1 的整数')
      );
    } else {
      items.push(
        checklistItem('version', '版本号', true, 'ok', `${version.name}（version.code=${version.code}）`, '')
      );
    }

    // ── 7) 应用语种 ──
    const i18n = appJson?.i18n && typeof appJson.i18n === 'object' ? appJson.i18n : null;
    const langs = i18n ? Object.keys(i18n) : [];
    const defaultLanguage = appJson?.defaultLanguage || null;
    if (!langs.length) {
      items.push(
        checklistItem('language', '应用语种', true, 'missing', 'app.json 没有 i18n 配置', '在 app.json 增加 i18n 与 defaultLanguage（如 en-US）')
      );
    } else if (!defaultLanguage) {
      items.push(
        checklistItem('language', '应用语种', true, 'warn', `i18n 有 ${langs.length} 种语言（${langs.join('、')}），但缺少 defaultLanguage`, '补上 defaultLanguage')
      );
    } else if (!langs.includes(defaultLanguage)) {
      items.push(
        checklistItem(
          'language',
          '应用语种',
          true,
          'warn',
          `defaultLanguage=${defaultLanguage} 不在 i18n 列表里（${langs.join('、')}）`,
          '确保 defaultLanguage 在 i18n 中有对应条目'
        )
      );
    } else {
      items.push(
        checklistItem('language', '应用语种', true, 'ok', `${langs.length} 种：${langs.join('、')}（默认 ${defaultLanguage}）`, '')
      );
    }

    // ── 8) 应用 icon ──
    if (!iconCheck) {
      items.push(
        checklistItem('icon', '应用 icon', true, 'missing', '尚未校验 icon', '选择 240×240 透明圆形 PNG 后点「校验 icon」')
      );
    } else if (iconCheck.ok) {
      items.push(
        checklistItem(
          'icon',
          '应用 icon',
          true,
          'ok',
          `${iconCheck.width}×${iconCheck.height} PNG，有 alpha 通道，四角透明`,
          ''
        )
      );
    } else {
      const errs = (iconCheck.issues || []).filter((i) => i.level === 'error');
      const warns = (iconCheck.issues || []).filter((i) => i.level === 'warn');
      // 尺寸/PNG/alpha 是硬伤 → missing；只有角/占比问题 → warn
      const hard = errs.filter((e) =>
        ['NOT_PNG', 'ICON_SIZE', 'ICON_NO_ALPHA'].includes(e.code)
      );
      const soft = errs.filter((e) => !hard.includes(e));
      const detail = [...hard, ...soft, ...warns].map((i) => i.message).join('；') || iconCheck.error || 'icon 不符合规格';
      items.push(
        checklistItem(
          'icon',
          '应用 icon',
          true,
          hard.length ? 'missing' : 'warn',
          detail,
          hard.length
            ? '用 240×240 透明圆形 PNG 替换（四周不要留填充/底色）'
            : '四角需完全透明，建议用圆形遮罩重新导出'
        )
      );
    }

    // 提醒：项目里用于运行时的设备 icon 不能直接当作 240×240 提审图标。
    // 这里只做静态提醒，不把正常设备资源误判成错误。
    if (appJson?.app?.icon) {
      // 只要项目引用了运行图标，就提醒提审图标必须单独按 240×240 校验；
      // 这是 info 级提示，不阻塞提审。
      const iconItem = items.find((i) => i.id === 'icon');
      if (iconItem && iconItem.status === 'ok') {
        iconItem.detail += '；注意：app.json 中的设备运行图标不能直接当作提审 icon，需单独按本规格准备';
      }
    }

    // ── 9) 应用截图（至少 3 张） ──
    if (!screenshotChecks.length) {
      items.push(
        checklistItem(
          'screenshots',
          '应用截图',
          true,
          'missing',
          `还没有截图（官方要求至少 ${MIN_SCREENSHOTS} 张 360×360 透明背景 PNG）`,
          '从模拟器截图后用「合成截图」生成 360×360 透明底图，至少 3 张'
        )
      );
    } else {
      const bad = screenshotChecks.filter((s) => !s || s.ok === false);
      if (screenshotChecks.length < MIN_SCREENSHOTS) {
        items.push(
          checklistItem(
            'screenshots',
            '应用截图',
            true,
            'missing',
            `只有 ${screenshotChecks.length} 张，官方要求至少 ${MIN_SCREENSHOTS} 张`,
            `再补 ${MIN_SCREENSHOTS - screenshotChecks.length} 张`
          )
        );
      } else if (bad.length) {
        items.push(
          checklistItem(
            'screenshots',
            '应用截图',
            true,
            'missing',
            `${screenshotChecks.length} 张里有 ${bad.length} 张不合格：${bad
              .map((s) => (s && s.issues ? s.issues.map((i) => i.message).join('/') : '未知'))
              .join('；')}`,
            '用 composeScreenshot 重新合成为 360×360 透明背景 PNG'
          )
        );
      } else {
        items.push(
          checklistItem('screenshots', '应用截图', true, 'ok', `${screenshotChecks.length} 张，全部 360×360 透明背景`, '')
        );
      }
    }

    // ── 10) 隐私声明 ──
    const privacy = pickReleaseMeta(appJson, o, 'privacyStatement', optOrMeta('privacyStatement', null));
    if (!privacy || !String(privacy).trim()) {
      items.push(
        checklistItem(
          'privacy',
          '隐私声明',
          true,
          'missing',
          '未填写隐私声明',
          '至少说明收集哪些数据（设备信息/健康数据/位置）、用途、存储与共享方式、联系方式；可用模板骨架起步'
        )
      );
    } else if (String(privacy).trim().length < PRIVACY_MIN_LENGTH) {
      items.push(
        checklistItem(
          'privacy',
          '隐私声明',
          true,
          'warn',
          `隐私声明仅 ${String(privacy).trim().length} 字，内容可能不完整`,
          '补充数据收集范围、用途、第三方共享、用户权利、联系方式'
        )
      );
    } else {
      items.push(
        checklistItem('privacy', '隐私声明', true, 'ok', `${String(privacy).trim().length} 字`, '')
      );
    }

    // ── 11) 调用权限 ──
    const permissions = Array.isArray(appJson?.permissions) ? appJson.permissions : null;
    if (!permissions) {
      items.push(
        checklistItem('permissions', '调用权限', true, 'missing', 'app.json 缺少 permissions 数组', '补上 permissions（没有权限需求就写空数组）')
      );
    } else if (!permissions.length) {
      items.push(checklistItem('permissions', '调用权限', true, 'ok', '未申请任何权限', ''));
    } else {
      const malformed = permissions.filter(
        (p) => typeof p !== 'string' || !/^[A-Za-z0-9_.-]+:[A-Za-z0-9_./*-]+$/.test(p)
      );
      if (malformed.length) {
        items.push(
          checklistItem(
            'permissions',
            '调用权限',
            true,
            'warn',
            `${permissions.length} 个权限里有 ${malformed.length} 个格式可疑：${malformed.join('、')}`,
            '核对官方权限名（形如 data:os.device.info / device:os.local_storage）'
          )
        );
      } else {
        items.push(
          checklistItem('permissions', '调用权限', true, 'ok', `${permissions.length} 个：${permissions.join('、')}`, '')
        );
      }
    }

    // ── 12) 是否含 SDK ──
    const hasSdk = pickReleaseMeta(appJson, o, 'hasSdk', optOrMeta('hasSdk', undefined));
    const sdkList = Array.isArray(o.sdkList) ? o.sdkList : [];
    if (hasSdk === undefined || hasSdk === null) {
      items.push(
        checklistItem(
          'sdk',
          '是否含 SDK',
          true,
          'missing',
          '未声明是否集成第三方 SDK',
          '在控制台明确勾选「含 SDK / 不含 SDK」'
        )
      );
    } else if (hasSdk === true) {
      if (sdkList.length) {
        items.push(
          checklistItem('sdk', '是否含 SDK', true, 'ok', `含 ${sdkList.length} 个 SDK：${sdkList.join('、')}`, '')
        );
      } else {
        items.push(
          checklistItem(
            'sdk',
            '是否含 SDK',
            true,
            'warn',
            '声明含 SDK，但未列出 SDK 清单',
            '在隐私声明中披露 SDK 名称、提供方、收集的数据类型与用途（合规硬要求）'
          )
        );
      }
    } else {
      items.push(checklistItem('sdk', '是否含 SDK', true, 'ok', '不含第三方 SDK', ''));
    }

    // ── 13) 发布身份 ──
    const appId = appJson?.app?.appId ?? null;
    if (appId == null) {
      items.push(checklistItem('app-id', '正式 appId', true, 'missing', 'app.json 缺少 app.appId', '填入 Zepp 控制台分配的正式 appId'));
    } else if (Number(appId) === 20001) {
      items.push(checklistItem('app-id', '正式 appId', true, 'warn', `appId=${appId} 是测试号/占位号（模板默认 20001），不能作为正式应用提交`, '在 Zepp 控制台创建应用并替换为正式 appId'));
    } else {
      items.push(checklistItem('app-id', '正式 appId', true, 'ok', String(appId), ''));
    }
    const vender = appJson?.app?.vender ?? null;
    if (vender === 'zepp') {
      items.push(checklistItem('vender', '厂商标识 vender', true, 'warn', 'vender=zepp 是模板默认占位值', '改为开发者自己的厂商标识，避免发布后身份信息错误'));
    } else if (!vender) {
      items.push(checklistItem('vender', '厂商标识 vender', true, 'warn', '未填写 app.vender', '按目标模板/控制台要求补上厂商标识'));
    } else {
      items.push(checklistItem('vender', '厂商标识 vender', true, 'ok', String(vender), ''));
    }

    // ── 汇总 ──
    const summary = { total: items.length, ok: 0, warn: 0, missing: 0 };
    for (const it of items) {
      if (it.status === 'ok') summary.ok++;
      else if (it.status === 'warn') summary.warn++;
      else summary.missing++;
    }
    const readyToSubmit = summary.missing === 0;

    // meta：供 markdown 导出/UI 头部展示
    const meta = {
      appName: zabInfo?.info?.appName || appJson?.app?.appName || null,
      appId: zabInfo?.info?.appId ?? appJson?.app?.appId ?? null,
      version: zabInfo?.info?.version || appJson?.app?.version || null,
      packageFile: zabInfo?.info?.fileName || null,
      packageSize: zabInfo?.info?.sizeText || null,
      generatedAt: new Date().toISOString(),
    };

    // 说明：ok 表示「清单生成成功」（函数层面），能否提交看 readyToSubmit
    return { ok: true, items, summary, readyToSubmit, meta };
  } catch (e) {
    return {
      ok: false,
      error: `提审清单生成异常：${e.message}`,
      items: [],
      summary: { total: 0, ok: 0, warn: 0, missing: 0 },
      readyToSubmit: false,
      meta: null,
    };
  }
}

// ═══════════════════════════════════════════════════════════════
// 八、导出：exportChecklistMarkdown
// ═══════════════════════════════════════════════════════════════

const STATUS_TEXT = { ok: '✅ 通过', warn: '⚠️ 注意', missing: '❌ 缺失' };
const STATUS_BADGE = { ok: 'OK', warn: 'WARN', missing: 'MISSING' };

/** markdown 表格单元格转义（| 和换行） */
function mdCell(s) {
  return String(s == null ? '' : s)
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
}

/**
 * 导出提审清单为 markdown
 *
 * @param {object|Array} checklist buildReleaseChecklist() 的返回值（也接受 items 数组）
 * @param {string} destPath 目标 .md 路径（目录会自动创建）
 * @returns {{ok:boolean, path?:string, bytes?:number, content?:string, error?:string}}
 */
function exportChecklistMarkdown(checklist, destPath) {
  try {
    if (!destPath || typeof destPath !== 'string') return { ok: false, error: '缺少导出路径' };

    // 兼容两种入参：完整 checklist 对象 / 纯 items 数组
    let items = [];
    let summary = null;
    let readyToSubmit = null;
    let meta = null;
    if (Array.isArray(checklist)) {
      items = checklist;
    } else if (checklist && typeof checklist === 'object') {
      items = Array.isArray(checklist.items) ? checklist.items : [];
      summary = checklist.summary || null;
      readyToSubmit = typeof checklist.readyToSubmit === 'boolean' ? checklist.readyToSubmit : null;
      meta = checklist.meta || null;
    }
    if (!items.length) return { ok: false, error: '清单为空，没有可导出的内容' };

    if (!summary) {
      summary = { total: items.length, ok: 0, warn: 0, missing: 0 };
      for (const it of items) {
        if (it.status === 'ok') summary.ok++;
        else if (it.status === 'warn') summary.warn++;
        else summary.missing++;
      }
    }
    if (readyToSubmit == null) readyToSubmit = summary.missing === 0;

    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const timeText = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(
      now.getHours()
    )}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;

    const lines = [];
    lines.push('# Zepp OS 提审清单');
    lines.push('');
    lines.push(`> 由 Zeus Studio 发布助手生成 · ${timeText}`);
    if (meta && (meta.appName || meta.appId != null)) {
      lines.push(
        `> 项目：${meta.appName || '未命名'}（appId ${meta.appId != null ? meta.appId : '?'}${
          meta.version && meta.version.name ? ` · v${meta.version.name}(${meta.version.code})` : ''
        }）`
      );
    }
    if (meta && meta.packageFile) {
      lines.push(`> 安装包：${meta.packageFile}（${meta.packageSize || '?'}）`);
    }
    lines.push('');

    // 结论
    lines.push('## 结论');
    lines.push('');
    if (readyToSubmit) {
      lines.push(
        `**✅ 可以提交**：${summary.total} 项全部就绪${summary.warn ? `（其中 ${summary.warn} 项需注意）` : ''}。`
      );
    } else {
      lines.push(`**❌ 暂不可提交**：还有 ${summary.missing} 项必填内容缺失。`);
    }
    lines.push('');
    lines.push(`| 状态 | 数量 |`);
    lines.push(`| --- | ---: |`);
    lines.push(`| ✅ 通过 | ${summary.ok} |`);
    lines.push(`| ⚠️ 注意 | ${summary.warn} |`);
    lines.push(`| ❌ 缺失 | ${summary.missing} |`);
    lines.push(`| **合计** | **${summary.total}** |`);
    lines.push('');

    // 明细表
    lines.push('## 清单明细');
    lines.push('');
    lines.push('| # | 检查项 | 必填 | 状态 | 说明 |');
    lines.push('| ---: | --- | :---: | :---: | --- |');
    items.forEach((it, i) => {
      lines.push(
        `| ${i + 1} | ${mdCell(it.label)} | ${it.required ? '是' : '否'} | ${
          STATUS_TEXT[it.status] || it.status
        } | ${mdCell(it.detail)} |`
      );
    });
    lines.push('');

    // 待办
    const todos = items.filter((it) => it.status !== 'ok');
    lines.push('## 待办动作');
    lines.push('');
    if (!todos.length) {
      lines.push('- [x] 全部通过，无需处理');
    } else {
      for (const it of todos) {
        lines.push(`- [ ] **${it.label}**（${STATUS_BADGE[it.status] || it.status}）：${it.action || it.detail}`);
      }
    }
    lines.push('');

    // 官方规格附录
    lines.push('## 官方规格速查');
    lines.push('');
    lines.push('| 材料 | 规格 |');
    lines.push('| --- | --- |');
    lines.push(`| 应用介绍截图 | ${SCREENSHOT_SIZE}×${SCREENSHOT_SIZE} px，PNG，透明背景，至少 ${MIN_SCREENSHOTS} 张 |`);
    lines.push(`| 应用 icon | ${ICON_SIZE}×${ICON_SIZE} px，PNG，透明圆形，四周无填充 |`);
    lines.push('| 服务类别 | 普通 / 医疗 / 保险 / 商品销售 / 食品药品医疗器械（后四类需资质） |');
    lines.push('| 必填项 | 上架地区、分类、安装包、支持设备、版本号、语种、icon、隐私声明、调用权限、是否含 SDK |');
    lines.push('');

    const content = lines.join('\n');
    const outAbs = path.resolve(destPath);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    fs.writeFileSync(outAbs, content, 'utf8');

    return { ok: true, path: outAbs, bytes: Buffer.byteLength(content, 'utf8'), content };
  } catch (e) {
    return { ok: false, error: `导出清单失败：${e.message}` };
  }
}

// ═══════════════════════════════════════════════════════════════
// 导出
// ═══════════════════════════════════════════════════════════════

module.exports = {
  // 六个核心 API
  inspectZab,
  checkIcon,
  checkScreenshot,
  composeScreenshot,
  buildReleaseChecklist,
  exportChecklistMarkdown,
  summarizeInspectResult,

  // 供测试 / 上层复用的底层能力
  readPngHeader,
  decodePng,
  encodePng,
  openZip,
  listZipEntries,

  // 常量
  SCREENSHOT_SIZE,
  ICON_SIZE,
  MIN_SCREENSHOTS,
  SERVICE_CATEGORIES,
  SERVICE_CATEGORIES_NEED_QUALIFICATION,
  SCREENSHOT_SHAPES,
};
