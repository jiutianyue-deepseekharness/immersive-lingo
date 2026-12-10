import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');
const errors = [];
const warnings = [];

function walk(dir, base = dir, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, base, files);
    else if (entry.isFile()) files.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return files;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

const manifest = readJson(path.join(SRC, 'manifest.json'));
const pkg = readJson(path.join(ROOT, 'package.json'));

if (manifest.manifest_version !== 3) errors.push('manifest_version 不是 3');
if (manifest.version !== pkg.version) errors.push('manifest 与 package.json 版本不一致');

const files = new Set(walk(SRC));
function requireFile(relative, label) {
  if (!relative) return;
  if (!files.has(relative)) errors.push(`${label} 引用的文件不存在: ${relative}`);
}

for (const [size, icon] of Object.entries(manifest.icons || {})) requireFile(icon, `icons.${size}`);
for (const [size, icon] of Object.entries(manifest.action?.default_icon || {})) requireFile(icon, `action.default_icon.${size}`);
requireFile(manifest.action?.default_popup, 'action.default_popup');
requireFile(manifest.background?.service_worker, 'background.service_worker');
requireFile(manifest.options_ui?.page, 'options_ui.page');
for (const script of manifest.content_scripts || []) {
  for (const file of script.js || []) requireFile(file, 'content_scripts.js');
  for (const file of script.css || []) requireFile(file, 'content_scripts.css');
}

// Syntax check every classic script without executing it.
for (const file of files) {
  if (!file.endsWith('.js')) continue;
  try {
    new vm.Script(fs.readFileSync(path.join(SRC, file), 'utf8'), { filename: file });
  } catch (error) {
    errors.push(`${file} 语法错误: ${error.message}`);
  }
}

// PNG dimensions must match their declared icon sizes.
for (const [size, icon] of Object.entries(manifest.icons || {})) {
  const full = path.join(SRC, icon);
  if (!fs.existsSync(full)) continue;
  const buffer = fs.readFileSync(full);
  if (buffer.readUInt32BE(0) !== 0x89504e47) {
    errors.push(`${icon} 不是 PNG`);
    continue;
  }
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width !== Number(size) || height !== Number(size)) {
    errors.push(`${icon} 实际尺寸 ${width}x${height}，manifest 声明 ${size}x${size}`);
  }
}

function idsIn(html) {
  const ids = new Set();
  const duplicates = [];
  const pattern = /\bid="([^"]+)"/g;
  let match;
  while ((match = pattern.exec(html))) {
    if (ids.has(match[1])) duplicates.push(match[1]);
    ids.add(match[1]);
  }
  return { ids, duplicates };
}

function checkPage(htmlName, jsName) {
  const html = fs.readFileSync(path.join(SRC, htmlName), 'utf8');
  const { ids, duplicates } = idsIn(html);
  for (const id of duplicates) errors.push(`${htmlName} 存在重复 id: ${id}`);

  const scripts = [...html.matchAll(/<script\b[^>]*>/gi)];
  for (const [tag] of scripts) {
    if (!/\bsrc\s*=/i.test(tag)) errors.push(`${htmlName} 含有内联 <script>（CSP 会拦截）`);
    if (/\bsrc\s*=\s*["']https?:/i.test(tag)) errors.push(`${htmlName} 引用了远程脚本`);
  }

  const js = fs.readFileSync(path.join(SRC, jsName), 'utf8');
  const dynamicIds = new Set();
  for (const match of js.matchAll(/\bid="([^"]+)"/g)) dynamicIds.add(match[1]);
  const refs = new Set();
  for (const match of js.matchAll(/\$\(\s*['"]([^'"]+)['"]\s*\)/g)) refs.add(match[1]);
  for (const match of js.matchAll(/getElementById\(\s*['"]([^'"]+)['"]\s*\)/g)) refs.add(match[1]);
  for (const id of refs) {
    if (!ids.has(id) && !dynamicIds.has(id)) errors.push(`${jsName} 引用了 ${htmlName} 中不存在的 id: ${id}`);
  }

  for (const match of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
    const ref = match[1];
    if (/^(?:https?:|data:|mailto:|#|javascript:)/i.test(ref)) continue;
    requireFile(path.posix.join(path.posix.dirname(htmlName), ref), `${htmlName} 静态资源`);
  }
}

checkPage('popup/popup.html', 'popup/popup.js');
checkPage('options/options.html', 'options/options.js');

// The worker references these names; keep the manifest and implementation aligned.
const worker = fs.readFileSync(path.join(SRC, 'background/service-worker.js'), 'utf8');
for (const command of Object.keys(manifest.commands || {})) {
  if (!worker.includes(`'${command}'`) && !worker.includes(`"${command}"`)) {
    errors.push(`service-worker.js 未处理快捷键命令: ${command}`);
  }
}
for (const permission of ['storage', 'scripting', 'contextMenus']) {
  if (!(manifest.permissions || []).includes(permission)) warnings.push(`缺少权限: ${permission}`);
}

// Dangerous remote code paths should never appear in extension pages.
for (const file of files) {
  if (!/\.(?:js|html)$/.test(file)) continue;
  const content = fs.readFileSync(path.join(SRC, file), 'utf8');
  if (/new\s+Function\s*\(|eval\s*\(/.test(content)) warnings.push(`${file} 含 eval / new Function`);
  if (/\bimport\s*\(\s*['"]https?:/.test(content)) errors.push(`${file} 动态导入远程模块`);
}

if (warnings.length) {
  console.warn('⚠ 警告');
  for (const warning of warnings) console.warn('  - ' + warning);
}
if (errors.length) {
  console.error('✖ 检查失败');
  for (const error of errors) console.error('  - ' + error);
  process.exit(1);
}
console.log(`✔ 检查通过：${files.size} 个源文件，manifest v${manifest.version}`);
