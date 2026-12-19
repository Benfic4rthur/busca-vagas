import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface SecretProvider {
  encrypt(plainText: string): string;
  decrypt(cipherText: string): string;
  isOsProtected(): boolean;
}

export interface ElectronSafeStorageLike {
  isEncryptionAvailable: () => boolean;
  encryptString: (plain: string) => Buffer;
  decryptString: (encrypted: Buffer) => string;
}

/**
 * Windows DPAPI secret protection via Electron `safeStorage`, with an explicit
 * AES-256-GCM fallback strictly for headless Node/Vitest environments where
 * Electron `safeStorage` is not active.
 *
 * When Windows DPAPI (`safeStorage`) is available, `.local-vault.key` is NEVER
 * created on disk.
 */
export class SecretStore implements SecretProvider {
  private readonly keyFilePath: string;
  private fallbackKey: Buffer | null = null;
  private electronSafeStorage: ElectronSafeStorageLike | null = null;

  constructor(
    private readonly dataDir: string,
    useElectronSafeStorage = true,
    injectedSafeStorage?: ElectronSafeStorageLike | null
  ) {
    this.keyFilePath = path.join(dataDir, '.local-vault.key');

    if (injectedSafeStorage !== undefined) {
      if (injectedSafeStorage && injectedSafeStorage.isEncryptionAvailable()) {
        this.electronSafeStorage = injectedSafeStorage;
      }
    } else if (useElectronSafeStorage) {
      try {
        // Dynamic require so tests in plain Node do not crash trying to load Electron internals
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const electron = require('electron') as {
          safeStorage?: ElectronSafeStorageLike;
        };
        if (electron?.safeStorage && electron.safeStorage.isEncryptionAvailable()) {
          this.electronSafeStorage = electron.safeStorage;
        }
      } catch {
        this.electronSafeStorage = null;
      }
    }

    fs.mkdirSync(dataDir, { recursive: true });
  }

  private getOrCreateFallbackKey(createIfMissing: boolean): Buffer {
    if (this.fallbackKey) return this.fallbackKey;
    if (fs.existsSync(this.keyFilePath)) {
      this.fallbackKey = fs.readFileSync(this.keyFilePath);
      return this.fallbackKey;
    }
    if (!createIfMissing) {
      throw new Error('Chave local de fallback (.local-vault.key) não encontrada para descriptografar o dado legado.');
    }
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.fallbackKey = crypto.randomBytes(32);
    fs.writeFileSync(this.keyFilePath, this.fallbackKey, { mode: 0o600 });
    return this.fallbackKey;
  }

  isOsProtected(): boolean {
    return this.electronSafeStorage !== null;
  }

  encrypt(plainText: string): string {
    if (this.electronSafeStorage) {
      const encrypted = this.electronSafeStorage.encryptString(plainText);
      return `dpapi:${encrypted.toString('base64')}`;
    }

    const key = this.getOrCreateFallbackKey(true);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return `aesgcm:${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
  }

  decrypt(cipherText: string): string {
    if (cipherText.startsWith('dpapi:')) {
      if (!this.electronSafeStorage) {
        throw new Error(
          'Credencial protegida por DPAPI do Windows só pode ser lida dentro do aplicativo Electron.'
        );
      }
      const payload = Buffer.from(cipherText.slice('dpapi:'.length), 'base64');
      return this.electronSafeStorage.decryptString(payload);
    }

    if (cipherText.startsWith('aesgcm:')) {
      const parts = cipherText.slice('aesgcm:'.length).split(':');
      if (parts.length !== 3) {
        throw new Error('Formato de segredo criptografado inválido.');
      }
      const key = this.getOrCreateFallbackKey(false);
      const [ivB64, tagB64, dataB64] = parts;
      const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        key,
        Buffer.from(ivB64, 'base64')
      );
      decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
      const decrypted = Buffer.concat([
        decipher.update(Buffer.from(dataB64, 'base64')),
        decipher.final(),
      ]);
      return decrypted.toString('utf8');
    }

    throw new Error('Esquema de criptografia desconhecido.');
  }
}
