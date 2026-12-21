import type { PlatformId } from '../../shared/types';

/** Maps a job URL host to a known platform; anything else is a corporate career page. */
export function detectPlatformFromUrl(rawUrl: string): PlatformId {
  let host = '';
  try {
    host = new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return 'corporate';
  }
  const is = (domain: string) => host === domain || host.endsWith(`.${domain}`);
  if (is('greenhouse.io')) return 'greenhouse';
  if (is('lever.co')) return 'lever';
  if (is('ashbyhq.com')) return 'ashby';
  if (is('remotive.com')) return 'remotive';
  if (is('arbeitnow.com')) return 'arbeitnow';
  if (is('vagas.com.br')) return 'vagas';
  if (is('gupy.io')) return 'gupy';
  if (is('infojobs.com.br')) return 'infojobs';
  if (is('inhire.app')) return 'inhire';
  if (is('linkedin.com')) return 'linkedin';
  if (is('indeed.com') || is('indeed.com.br')) return 'indeed';
  if (is('glassdoor.com') || is('glassdoor.com.br')) return 'glassdoor';
  return 'corporate';
}
