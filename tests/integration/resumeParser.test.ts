import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  extractDeterministicProfileHints,
  extractResumeText,
} from '../../src/main/profile/resumeParser';

describe('Local Resume Parser & Deterministic Hints', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-resume-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('extracts contact data and technical skills locally without calling external APIs', async () => {
    const resumeFile = path.join(tmpDir, 'curriculo_teste.txt');
    fs.writeFileSync(
      resumeFile,
      [
        'Arthur Benfica',
        'arthur.teste@exemplo.com.br | (11) 98765-4321',
        'https://www.linkedin.com/in/arthur-teste',
        'https://github.com/arthur-teste',
        '',
        'Experiência sólida com TypeScript, React, Node.js, Electron, Playwright, SQLite e Docker.',
      ].join('\n'),
      'utf8'
    );

    const parsed = await extractResumeText(resumeFile);
    expect(parsed.charCount).toBeGreaterThan(80);

    const hints = extractDeterministicProfileHints(parsed.rawText);
    expect(hints.fullName).toBe('Arthur Benfica');
    expect(hints.email).toBe('arthur.teste@exemplo.com.br');
    expect(hints.phone).toContain('98765-4321');
    expect(hints.linkedinUrl).toContain('linkedin.com/in/arthur-teste');
    expect(hints.githubUrl).toContain('github.com/arthur-teste');
    expect(hints.skills).toEqual(
      expect.arrayContaining(['TypeScript', 'React', 'Node.js', 'Playwright', 'SQLite', 'Docker'])
    );
  });

  it('rejects unsupported file extensions cleanly', async () => {
    const bad = path.join(tmpDir, 'foto.png');
    fs.writeFileSync(bad, 'fake');
    await expect(extractResumeText(bad)).rejects.toThrow(/Formato não suportado/);
  });
});
