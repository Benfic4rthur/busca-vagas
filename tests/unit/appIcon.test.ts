import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(root, rel));

function icoEntries(buf: Buffer) {
  expect(buf.readUInt16LE(0)).toBe(0);
  expect(buf.readUInt16LE(2)).toBe(1); // icon type
  const count = buf.readUInt16LE(4);
  return Array.from({ length: count }, (_, i) => {
    const o = 6 + i * 16;
    const size = buf[o] === 0 ? 256 : buf[o];
    const length = buf.readUInt32LE(o + 8);
    const offset = buf.readUInt32LE(o + 12);
    const data = buf.subarray(offset, offset + length);
    const isPng = data.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    return { size, bpp: buf.readUInt16LE(o + 6), length, isPng, data };
  });
}

describe('identidade visual do app', () => {
  it('icon.ico tem todos os tamanhos do Windows (16 a 256) em 32 bits', () => {
    const entries = icoEntries(read('build/icon.ico'));
    expect(entries.map((e) => e.size).sort((a, b) => a - b)).toEqual([16, 20, 24, 32, 40, 48, 64, 128, 256]);
    for (const e of entries) {
      expect(e.bpp).toBe(32);
      // 256 em PNG; os menores em BMP (compatível com NSIS / atalhos antigos)
      expect(e.isPng).toBe(e.size === 256);
      if (!e.isPng) expect(e.data.readInt32LE(8)).toBe(e.size * 2);
    }
  });

  it('o ícone é azul (Busca Vagas) e não o padrão do Electron', () => {
    const entries = icoEntries(read('build/icon.ico'));
    const e32 = entries.find((e) => e.size === 32)!;
    // pixel (row 16 from top -> bottom-up row 15), column 3: fundo azul
    const header = 40;
    const row = 32 - 1 - 16;
    const px = header + (row * 32 + 3) * 4;
    const [b, g, r, a] = [e32.data[px], e32.data[px + 1], e32.data[px + 2], e32.data[px + 3]];
    expect(a).toBe(255);
    expect(b).toBeGreaterThan(r + 60);
    expect(b).toBeGreaterThan(g);
  });

  it('PNG da janela e da bandeja existem com o tamanho certo', () => {
    const size = (rel: string) => {
      const buf = read(rel);
      return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
    };
    expect(size('build/icon.png')).toEqual([512, 512]);
    expect(size('build/tray.png')).toEqual([32, 32]);
    expect(size('build/tray@2x.png')).toEqual([64, 64]);
  });

  it('electron-builder aplica o ícone no exe, instalador, desinstalador e atalhos', () => {
    const yml = read('electron-builder.yml').toString('utf8');
    expect(yml).toMatch(/afterPack:\s*scripts\/after-pack\.cjs/);
    expect(yml).toMatch(/win:[\s\S]*icon:\s*build\/icon\.ico/);
    expect(yml).toMatch(/installerIcon:\s*build\/icon\.ico/);
    expect(yml).toMatch(/uninstallerIcon:\s*build\/icon\.ico/);
    expect(yml).toMatch(/appId:\s*br\.com\.buscavagas\.desktop/);
    expect(yml).toMatch(/deleteAppDataOnUninstall:\s*false/);
    const hook = read('scripts/after-pack.cjs').toString('utf8');
    expect(hook).toContain("require('rcedit')");
    expect(hook).toContain('icon: iconPath');
  });

  it('AppUserModelId da janela bate com o appId dos atalhos (ícone certo na barra de tarefas)', () => {
    const main = read('src/main/index.ts').toString('utf8');
    expect(main).toContain("app.setAppUserModelId('br.com.buscavagas.desktop')");
    expect(main).toContain("resolveAssetPath('icon.ico')");
  });
});
