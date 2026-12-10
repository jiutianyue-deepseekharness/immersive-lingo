import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');
const DIST = path.join(ROOT, 'dist');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const manifest = JSON.parse(fs.readFileSync(path.join(SRC, 'manifest.json'), 'utf8'));

function fail(message) {
  console.error('✖ ' + message);
  process.exit(1);
}

function assertFile(relative, label) {
  const full = path.join(DIST, relative);
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
    fail(`${label || 'manifest'} 引用的文件不存在: ${relative}`);
  }
}

if (manifest.manifest_version !== 3) fail('manifest_version 必须为 3');
if (manifest.version !== pkg.version) {
  fail(`manifest.version (${manifest.version}) 与 package.json (${pkg.version}) 不一致`);
}

fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(DIST, { recursive: true });

function copyTree(from, to) {
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(target, { recursive: true });
      copyTree(source, target);
    } else if (entry.isFile()) {
      fs.copyFileSync(source, target);
    }
  }
}

copyTree(SRC, DIST);
const license = path.join(ROOT, 'LICENSE');
if (fs.existsSync(license)) fs.copyFileSync(license, path.join(DIST, 'LICENSE'));

// Validate everything Chrome will load before writing the archive.
assertFile('manifest.json');
for (const [size, icon] of Object.entries(manifest.icons || {})) assertFile(icon, `icons.${size}`);
for (const [size, icon] of Object.entries(manifest.action?.default_icon || {})) assertFile(icon, `action.default_icon.${size}`);
if (manifest.action?.default_popup) assertFile(manifest.action.default_popup, 'action.default_popup');
if (manifest.background?.service_worker) assertFile(manifest.background.service_worker, 'background.service_worker');
if (manifest.options_ui?.page) assertFile(manifest.options_ui.page, 'options_ui.page');
for (const script of manifest.content_scripts || []) {
  for (const file of script.js || []) assertFile(file, 'content_scripts.js');
  for (const file of script.css || []) assertFile(file, 'content_scripts.css');
}

function walk(dir, base = dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(full, base));
    else if (entry.isFile()) files.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return files.sort((a, b) => a.localeCompare(b));
}

const files = walk(DIST);
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

const now = new Date();
const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
const dosDate = (((now.getFullYear() - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f);

const localParts = [];
const centralParts = [];
let offset = 0;

for (const name of files) {
  const data = fs.readFileSync(path.join(DIST, name));
  const deflated = zlib.deflateRawSync(data, { level: 9 });
  const useDeflate = deflated.length < data.length;
  const body = useDeflate ? deflated : data;
  const method = useDeflate ? 8 : 0;
  const nameBuffer = Buffer.from(name, 'utf8');
  const checksum = crc32(data);
  const flags = 0x0800; // UTF-8 file name

  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(flags, 6);
  local.writeUInt16LE(method, 8);
  local.writeUInt16LE(dosTime, 10);
  local.writeUInt16LE(dosDate, 12);
  local.writeUInt32LE(checksum, 14);
  local.writeUInt32LE(body.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuffer.length, 26);
  local.writeUInt16LE(0, 28);
  localParts.push(local, nameBuffer, body);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(flags, 8);
  central.writeUInt16LE(method, 10);
  central.writeUInt16LE(dosTime, 12);
  central.writeUInt16LE(dosDate, 14);
  central.writeUInt32LE(checksum, 16);
  central.writeUInt32LE(body.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBuffer.length, 28);
  central.writeUInt16LE(0, 30);
  central.writeUInt16LE(0, 32);
  central.writeUInt16LE(0, 34);
  central.writeUInt16LE(0, 36);
  central.writeUInt32LE(0, 38);
  central.writeUInt32LE(offset, 42);
  centralParts.push(central, nameBuffer);

  offset += local.length + nameBuffer.length + body.length;
}

const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0);
end.writeUInt16LE(0, 4);
end.writeUInt16LE(0, 6);
end.writeUInt16LE(files.length, 8);
end.writeUInt16LE(files.length, 10);
end.writeUInt32LE(centralSize, 12);
end.writeUInt32LE(offset, 16);
end.writeUInt16LE(0, 20);

const archive = Buffer.concat([...localParts, ...centralParts, end]);
const zipName = `immersive-lingo-chrome-v${manifest.version}.zip`;
const zipPath = path.join(ROOT, zipName);
fs.writeFileSync(zipPath, archive);

const bytes = archive.length;
const pretty = bytes > 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(2)} MB` : `${(bytes / 1024).toFixed(1)} KB`;
console.log(`✔ dist/  ${files.length} 个文件，已生成`);
console.log(`✔ ${zipName}  ${pretty}`);
console.log('  在 chrome://extensions 打开“开发者模式” → “加载已解压的扩展程序” → 选择 dist 文件夹。');
