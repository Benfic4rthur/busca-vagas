import fs from 'node:fs';
import path from 'node:path';

const ALLOWED_RESUME_EXTENSIONS = new Set(['.pdf', '.docx', '.txt']);

/**
 * Verifies that a resume path selected for upload resides strictly inside the
 * application's managed private storage (`<storageDir>/resumes` or
 * `<storageDir>/tailored-resumes`), has an allowed resume extension, and does
 * not escape via path traversal or symlinks.
 */
export function isManagedResumePath(
  candidatePath: string | null | undefined,
  storageDir: string
): boolean {
  if (!candidatePath || typeof candidatePath !== 'string') return false;
  const trimmed = candidatePath.trim();
  if (!trimmed) return false;

  const ext = path.extname(trimmed).toLowerCase();
  if (!ALLOWED_RESUME_EXTENSIONS.has(ext)) return false;

  if (!fs.existsSync(trimmed)) return false;

  let realCandidate: string;
  try {
    const stat = fs.statSync(trimmed);
    if (!stat.isFile()) return false;
    realCandidate = fs.realpathSync(trimmed);
  } catch {
    return false;
  }

  const allowedRoots = [
    path.join(storageDir, 'resumes'),
    path.join(storageDir, 'tailored-resumes'),
  ];

  for (const root of allowedRoots) {
    if (!fs.existsSync(root)) continue;
    try {
      const realRoot = fs.realpathSync(root);
      const rel = path.relative(realRoot, realCandidate);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        return true;
      }
    } catch {
      continue;
    }
  }

  return false;
}
