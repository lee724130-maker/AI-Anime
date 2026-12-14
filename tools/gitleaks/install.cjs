#!/usr/bin/env node
/**
 * gitleaks 安装脚本 —— 下载 Windows x64 二进制到本目录（不入库）。
 *
 * 用法：node tools/gitleaks/install.cjs
 *
 * 背景：2026-12-14 公开仓库历史泄露 SSH 密码后建立提交前扫描。
 * 二进制约 22MB，已写入根 .gitignore，不会误提交。
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const { execFileSync } = require('child_process');

const VERSION = '8.28.0';
const URL = `https://github.com/gitleaks/gitleaks/releases/download/v${VERSION}/gitleaks_${VERSION}_windows_x64.zip`;
const HERE = __dirname;
const BIN = path.join(HERE, 'gitleaks.exe');
const ZIP = path.join(HERE, '_gitleaks.zip');

function main() {
  if (fs.existsSync(BIN)) {
    console.log(`gitleaks 已存在: ${BIN}`);
    try {
      const v = execFileSync(BIN, ['version'], { encoding: 'utf8' }).trim();
      console.log(`版本: ${v}`);
    } catch { /* 存在但跑不动则重新下载 */ }
    return;
  }
  console.log(`下载 gitleaks ${VERSION} ...\n${URL}`);
  // 优先走环境变量里的代理（本机 7890 可用），失败则直连
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy || '';
  download(URL, ZIP, proxy, () => {
    const AdmZip = tryLoadAdmZip();
    if (AdmZip) {
      new AdmZip(ZIP).extractAllTo(HERE, true);
    } else {
      // 无 adm-zip 时用 PowerShell 解压（Windows 自带）
      execFileSync('powershell', [
        '-NoProfile', '-Command',
        `Expand-Archive -Force -Path "${ZIP}" -DestinationPath "${HERE}"`,
      ], { stdio: 'inherit' });
    }
    fs.unlinkSync(ZIP);
    console.log(`完成: ${BIN}`);
  });
}

function tryLoadAdmZip() {
  try { return require('adm-zip'); } catch { return null; }
}

function download(url, dest, proxy, done) {
  const httpsMod = require('https');
  // Node 原生 https 不自动读代理，用 curl 兜底最省事
  const { spawnSync } = require('child_process');
  let args = ['-sL', '-m', '120', '-o', dest, '-w', '%{http_code}', url];
  if (proxy) args = ['-x', proxy, ...args];
  const r = spawnSync('curl', args, { encoding: 'utf8' });
  const code = (r.stdout || '').trim();
  if (r.status !== 0 || code !== '200') {
    throw new Error(`下载失败 (curl status=${r.status}, http=${code}): ${r.stderr || ''}`);
  }
  done();
}

if (require.main === module) main();
