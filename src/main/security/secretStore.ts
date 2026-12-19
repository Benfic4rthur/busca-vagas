import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface SecretProvider {
  encrypt(plainText: string): string;
  decrypt(cipherText: string): string;
  isOsProtected(): boolean;
}

/**
 * Windows DPAPI secret protection via Electron `safeStorage`, with an explicit
 * AES-256-GCM fallback strictly for headless Node/Vitest environments where
 * Electron `safeStorage` is not active.
 */
export class SecretStore implements SecretProvider {
  private readonly fallbackKey: Buffer;
  private electronSafeStorage: {
    isEncryptionAvailable: () => boolean;
    encryptString: (plain: string) => Buffer;
    decryptString: (encrypted: Buffer) => string;
  } | null = null;

  constructor(dataDir: string, useElectronSafeStorage = true) {
    if (useElectronSafeStorage) {
      try {
        // Dynamic require so tests in plain Node do not crash trying to load Electron internals
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const electron = require('electron') as {
          safeStorage?: {
            isEncryptionAvailable: () => boolean;
            encryptString: (plain: string) => Buffer;
            decryptString: (encrypted: Buffer) => string;
          };
        };
        if (electron?.safeStorage && electron.safeStorage.isEncryptionAvailable()) {
          this.electronSafeStorage = electron.safeStorage;
        }
      } catch {
        this.electronSafeStorage = null;
      }
    }

    fs.mkdirSync(dataDir, { recursive: true });
    const keyFile = path.join(dataDir, '.local-vault.key');
    if (fs.existsSync(keyFile)) {
      this.fallbackKey = fs.readFileSync(keyFile);
    } else {
      this.fallbackKey = crypto.randomBytes(32);
      fs.writeFileSync(keyFile, this.fallbackKey, { mode: 0o600 });
    }
  }

  isOsProtected(): boolean {
    return this.electronSafeStorage !== null;
  }

  encrypt(plainText: string): string {
    if (this.electronSafeStorage) {
      const encrypted = this.electronSafeStorage.encryptString(plainText);
      return `dpapi:${encrypted.toString('base64')}`;
    }

    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.fallbackKey, iv);
    const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return `aesgcm:${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
  }

  decrypt(cipherText: string): string {
    if (cipherText.startsWith('dpapi:')) {
      if (!this.electronSafeStorage) {
        throw new Error('Credencial protegida por DPAPI do Windows só pode ser lida dentro do aplicativo Electron.');
      }
      const payload = Buffer.from(cipherText.slice('dpapi:'.length), 'base64');
      return this.electronSafeStorage.decryptString(payload);
    }

    if (cipherText.startsWith('aesgcm:')) {
      const parts = cipherText.slice('aesgcm:'.length).split(':');
      if (parts.length !== 3) {
        throw new Error('Formato de segredo criptografado inválido.');
      }
      const [ivB64, tagB64, dataB64] = parts;
      const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        this.fallbackKey,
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
