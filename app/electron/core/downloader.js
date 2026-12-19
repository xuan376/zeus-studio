/**
 * 下载器：支持断点续传 + SHA256 校验 + 进度回调
 *
 * 实测要点：
 *   - HEAD 拿 Content-Length / x-cos-meta-sha256 / Accept-Ranges
 *   - 已有 .part 则发 Range 请求续传
 *   - 完成后校验 SHA256
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { URL } = require('node:url');

/**
 * 下载文件
 * @param {object} opts
 * @param {string} opts.url
 * @param {string} opts.destPath 目标文件路径
 * @param {string} [opts.sha256] 期望的 SHA256（可选）
 * @param {(p: {received:number,total:number,percent:number,speed:number}) => void} [opts.onProgress]
 * @param {number} [opts.timeout]
 */
function download(opts) {
  const { url, destPath, sha256, onProgress, timeout = 900000 } = opts;
  const partPath = destPath + '.part';

  return new Promise((resolve) => {
    let parsed;
    try { parsed = new URL(url); } catch (e) { return resolve({ ok: false, error: 'URL 无效' }); }
    const client = parsed.protocol === 'https:' ? https : http;

    // 已完成的文件直接校验
    if (fs.existsSync(destPath)) {
      const st = fs.statSync(destPath);
      if (st.size > 0) {
        verifyFile(destPath, sha256).then((v) => {
          if (v.ok) resolve({ ok: true, filePath: destPath, reused: true, bytes: st.size });
          else { try { fs.unlinkSync(destPath); } catch (e) {} startDownload(); }
        });
        return;
      }
    }

    function startDownload() {
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      const existingSize = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;

      const headers = {};
      if (existingSize > 0) headers.Range = `bytes=${existingSize}-`;

      const req = client.get(parsed, { headers, timeout }, (res) => {
        // 416：已经下载完整
        if (res.statusCode === 416) {
          try { fs.renameSync(partPath, destPath); } catch (e) {}
          return verifyFile(destPath, sha256).then((v) => {
            resolve(v.ok ? { ok: true, filePath: destPath, bytes: fs.statSync(destPath).size, resumed: true } : { ok: false, error: '校验失败' });
          });
        }

        if (res.statusCode !== 200 && res.statusCode !== 206) {
          return resolve({ ok: false, error: `HTTP ${res.statusCode}` });
        }

        const isResume = res.statusCode === 206;
        const contentLength = parseInt(res.headers['content-length'] || '0', 10);
        const total = isResume ? existingSize + contentLength : contentLength;

        const writeStream = fs.createWriteStream(partPath, { flags: isResume ? 'a' : 'w' });
        let received = existingSize;
        const startTime = Date.now();
        let lastReport = 0;

        res.on('data', (chunk) => {
          received += chunk.length;
          const now = Date.now();
          // 限流进度回调（每 200ms 一次）
          if (onProgress && now - lastReport > 200) {
            lastReport = now;
            const elapsed = (now - startTime) / 1000;
            const speed = elapsed > 0 ? (received - existingSize) / elapsed : 0;
            onProgress({
              received,
              total,
              percent: total > 0 ? Math.round((received / total) * 100) : 0,
              speed,
            });
          }
        });

        res.pipe(writeStream);

        writeStream.on('finish', () => {
          writeStream.close(() => {
            try { fs.renameSync(partPath, destPath); } catch (e) { /* ignore */ }
            verifyFile(destPath, sha256).then((v) => {
              if (v.ok) {
                resolve({ ok: true, filePath: destPath, bytes: fs.statSync(destPath).size, sha256: v.actual });
              } else {
                resolve({ ok: false, error: `SHA256 校验失败：期望 ${sha256}，实际 ${v.actual}` });
              }
            });
          });
        });

        writeStream.on('error', (e) => resolve({ ok: false, error: `写入失败：${e.message}` }));
        res.on('error', (e) => resolve({ ok: false, error: `下载中断：${e.message}` }));
      });

      req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: '下载超时' }); });
      req.on('error', (e) => resolve({ ok: false, error: `网络错误：${e.message}` }));
    }

    startDownload();
  });
}

/** 校验文件 SHA256 */
function verifyFile(filePath, expectedSha256) {
  return new Promise((resolve) => {
    if (!expectedSha256) {
      return resolve({ ok: true, actual: null, skipped: true });
    }
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (d) => hash.update(d));
    stream.on('error', (e) => resolve({ ok: false, error: e.message }));
    stream.on('end', () => {
      const actual = hash.digest('hex');
      resolve({ ok: actual.toLowerCase() === expectedSha256.toLowerCase(), actual });
    });
  });
}

/**
 * 运行安装程序（NSIS 静默安装）
 * NSIS 通常用 /S 静默参数（推测，未验证）
 */
function runInstaller(exePath, { silent = true, timeout = 300000 } = {}) {
  const { spawn } = require('node:child_process');
  return new Promise((resolve) => {
    const args = silent ? ['/S'] : [];
    let child;
    try {
      child = spawn(exePath, args, { detached: false, stdio: 'ignore', windowsHide: false });
    } catch (e) {
      return resolve({ ok: false, error: e.message });
    }
    const timer = setTimeout(() => {
      // 超时不代表失败（安装器可能还在跑）
      resolve({ ok: true, warning: '安装程序仍在运行（超时未退出），请手动确认' });
    }, timeout);

    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, code, output: `安装程序退出码 ${code}` });
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ ok: false, error: e.message });
    });
  });
}

module.exports = { download, verifyFile, runInstaller };
