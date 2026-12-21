/* eslint-disable */
// electron-builder afterPack hook.
// `win.signAndEditExecutable` is disabled (no code-signing certificate and the winCodeSign
// bundle fails to extract on machines without symlink permission), which also makes
// electron-builder skip the icon/version resources of the .exe. This hook writes them with
// rcedit so the exe, desktop shortcut, Start menu and taskbar show the Busca Vagas icon
// instead of the default Electron one.
const path = require('node:path');
const fs = require('node:fs');

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return;

  const rcedit = require('rcedit');
  const appInfo = context.packager.appInfo;
  const exeName = `${appInfo.productFilename}.exe`;
  const exePath = path.join(context.appOutDir, exeName);
  const iconPath = path.resolve(context.packager.projectDir, 'build', 'icon.ico');

  if (!fs.existsSync(exePath)) throw new Error(`afterPack: executável não encontrado: ${exePath}`);
  if (!fs.existsSync(iconPath)) throw new Error(`afterPack: ícone não encontrado: ${iconPath}`);

  const version = appInfo.version;
  const fileVersion = /^\d+\.\d+\.\d+$/.test(version) ? `${version}.0` : version;

  await rcedit(exePath, {
    icon: iconPath,
    'file-version': fileVersion,
    'product-version': fileVersion,
    'version-string': {
      FileDescription: appInfo.productName,
      ProductName: appInfo.productName,
      CompanyName: appInfo.companyName || appInfo.productName,
      LegalCopyright: appInfo.copyright || '',
      OriginalFilename: exeName,
      InternalName: appInfo.productName,
    },
  });

  console.log(`  • afterPack: ícone e versão ${fileVersion} aplicados em ${exeName}`);
};
