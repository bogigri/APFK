'use strict';

// Assembles a portable Windows build without electron-packager:
// copies the Electron runtime, drops the app into resources/app and patches
// the executable icon/version with resedit.

const fs = require('fs');
const path = require('path');
const ResEdit = require('resedit');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const OUT = path.join(DIST, 'APFK-win32-x64');
const ELECTRON_DIST = path.join(ROOT, 'node_modules', 'electron', 'dist');
const EXE = path.join(OUT, 'APFK.exe');

if (!fs.existsSync(path.join(ELECTRON_DIST, 'electron.exe'))) {
  console.error('Electron runtime not found. Run: npm install');
  process.exit(1);
}

console.log('Cleaning dist...');
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

console.log('Copying Electron runtime...');
fs.cpSync(ELECTRON_DIST, OUT, { recursive: true });
fs.renameSync(path.join(OUT, 'electron.exe'), EXE);

console.log('Copying APFK files...');
const appDir = path.join(OUT, 'resources', 'app');
fs.mkdirSync(appDir, { recursive: true });

for (const file of ['main.js', 'preload.js', 'README.md', 'LICENSE']) {
  fs.copyFileSync(path.join(ROOT, file), path.join(appDir, file));
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
delete pkg.devDependencies;
delete pkg.scripts;
fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify(pkg, null, 2), 'utf8');

for (const dir of ['src', 'assets', 'docs']) {
  fs.cpSync(path.join(ROOT, dir), path.join(appDir, dir), { recursive: true });
}

fs.mkdirSync(path.join(appDir, 'scripts'), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'scripts', 'proxy.ps1'), path.join(appDir, 'scripts', 'proxy.ps1'));
fs.copyFileSync(path.join(ROOT, 'scripts', 'sign.ps1'), path.join(appDir, 'scripts', 'sign.ps1'));

fs.mkdirSync(path.join(appDir, 'core'), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'core', 'README.md'), path.join(appDir, 'core', 'README.md'));

console.log('Patching executable icon and version...');
try {
  const exe = ResEdit.NtExecutable.from(fs.readFileSync(EXE), { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(exe);
  const ico = ResEdit.Data.IconFile.from(fs.readFileSync(path.join(ROOT, 'assets', 'icon.ico')));
  const iconItems = ico.icons.map((item) => item.data);
  const groups = res.entries.filter((entry) => entry.type === 14 && entry.id !== undefined);
  for (const group of groups) {
    ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, group.id, group.lang, iconItems);
  }
  const versions = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
  if (versions.length) {
    const vi = versions[0];
    vi.setFileVersion(1, 1, 0, 0);
    vi.setProductVersion(1, 1, 0, 0);
    vi.setStringValues(
      { lang: 1033, codepage: 1200 },
      {
        ProductName: 'APFK',
        FileDescription: 'APFK - Xray client',
        CompanyName: 'APFK',
        LegalCopyright: 'MIT License',
        OriginalFilename: 'APFK.exe',
        InternalName: 'APFK',
        FileVersion: '1.1.0',
        ProductVersion: '1.1.0'
      }
    );
    vi.outputToResourceEntries(res.entries);
  }
  res.outputResource(exe);
  fs.writeFileSync(EXE, Buffer.from(exe.generate()));
} catch (err) {
  console.warn('Could not patch exe resources:', err.message);
}

const sizeMb = (fs.statSync(EXE).size / 1024 / 1024).toFixed(1);
console.log('');
console.log('Portable build ready:');
console.log('  ' + EXE);
console.log('  APFK.exe ' + sizeMb + ' MB');
console.log('Xray core is not bundled: download it from Settings on first run.');
