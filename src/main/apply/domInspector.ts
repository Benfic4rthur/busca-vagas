import crypto from 'node:crypto';
import type { Page } from 'playwright-core';
import type { InterventionReason } from '../../shared/types';

export interface InspectedField {
  selector: string;
  tag: 'input' | 'textarea' | 'select';
  type: string;
  name: string;
  id: string;
  label: string;
  placeholder: string;
  required: boolean;
  value: string;
  options: Array<{ value: string; text: string }>;
  isSensitiveLegal: boolean;
}

export interface InspectedButton {
  selector: string;
  text: string;
  type: string;
  role: 'submit' | 'next' | 'apply_entry' | 'other';
}

export interface PageInspection {
  url: string;
  title: string;
  stepSignature: string;
  fields: InspectedField[];
  buttons: InspectedButton[];
  validationErrors: string[];
  hasCaptcha: boolean;
  hasLoginWall: boolean;
  hasTechnicalTest: boolean;
  hasBehavioralAssessment: boolean;
  confirmationText: string | null;
  accessibilitySummary: string;
}

export const CONFIRMATION_PATTERNS = [
  /candidatura\s+(enviada|registrada|confirmada|conclu[ií]da|recebida)/i,
  /recebemos\s+sua\s+candidatura/i,
  /obrigad[oa]\s+por\s+se\s+candidatar/i,
  /application\s+(submitted|received|confirmed|complete)/i,
  /thank\s+you\s+for\s+applying/i,
  /successfully\s+(applied|submitted)/i,
];

const SENSITIVE_CONSENT_REGEX =
  /(declaro\s+que|termo\s+de\s+consentimento|lgpd|privacidade|diversidade|g[êe]nero|ra[çc]a|etnia|pcd|pessoa\s+com\s+defici[êe]ncia|autorizo\s+o\s+tratamento|legal\s+declaration|equal\s+opportunity|veteran|disability|ethnicity|gender)/i;

export async function inspectApplicationPage(page: Page): Promise<PageInspection> {
  const url = page.url();
  const title = await page.title().catch(() => '');

  const domData = await page.evaluate(() => {
    const isVisible = (el: Element): boolean => {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        return false;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const escapeAttr = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

    const buildSelector = (el: Element, idx: number): string => {
      const id = el.getAttribute('id');
      if (id && /^[A-Za-z][\w-]*$/.test(id)) return `#${id}`;
      const name = el.getAttribute('name');
      const tag = el.tagName.toLowerCase();
      if (name) return `${tag}[name="${escapeAttr(name)}"]`;
      const aria = el.getAttribute('aria-label');
      if (aria) return `${tag}[aria-label="${escapeAttr(aria)}"]`;
      return `${tag}:nth-of-type(${idx + 1})`;
    };

    const getLabelText = (el: HTMLElement): string => {
      const aria = el.getAttribute('aria-label');
      if (aria?.trim()) return aria.trim();
      const labelledBy = el.getAttribute('aria-labelledby');
      if (labelledBy) {
        const text = labelledBy
          .split(/\s+/)
          .map((id) => document.getElementById(id)?.textContent?.trim() || '')
          .filter(Boolean)
          .join(' ');
        if (text) return text;
      }
      const id = el.getAttribute('id');
      if (id) {
        const lbl = document.querySelector(`label[for="${escapeAttr(id)}"]`);
        if (lbl?.textContent?.trim()) return lbl.textContent.trim();
      }
      const parentLabel = el.closest('label');
      if (parentLabel?.textContent?.trim()) {
        return parentLabel.textContent.replace(/\s+/g, ' ').trim();
      }
      const prev = el.previousElementSibling;
      if (prev && ['LABEL', 'SPAN', 'P', 'DIV'].includes(prev.tagName)) {
        const txt = prev.textContent?.replace(/\s+/g, ' ').trim() || '';
        if (txt && txt.length <= 160) return txt;
      }
      return el.getAttribute('placeholder') || el.getAttribute('name') || '';
    };

    const fields: Array<{
      selector: string;
      tag: 'input' | 'textarea' | 'select';
      type: string;
      name: string;
      id: string;
      label: string;
      placeholder: string;
      required: boolean;
      value: string;
      options: Array<{ value: string; text: string }>;
    }> = [];

    const elements = Array.from(document.querySelectorAll('input, textarea, select'));
    elements.forEach((rawEl, idx) => {
      const el = rawEl as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
      const tag = el.tagName.toLowerCase() as 'input' | 'textarea' | 'select';
      const type = (el.getAttribute('type') || (tag === 'textarea' ? 'textarea' : tag === 'select' ? 'select' : 'text')).toLowerCase();
      if (['hidden', 'submit', 'button', 'image', 'reset'].includes(type)) return;
      if (type !== 'file' && !isVisible(el)) return;
      if (el.disabled) return;

      const options =
        tag === 'select'
          ? Array.from((el as HTMLSelectElement).options).map((o) => ({
              value: o.value,
              text: (o.textContent || '').trim(),
            }))
          : [];

      fields.push({
        selector: buildSelector(el, idx),
        tag,
        type,
        name: el.getAttribute('name') || '',
        id: el.getAttribute('id') || '',
        label: getLabelText(el),
        placeholder: el.getAttribute('placeholder') || '',
        required: el.required || el.getAttribute('aria-required') === 'true',
        value: type === 'checkbox' || type === 'radio' ? String((el as HTMLInputElement).checked) : el.value || '',
        options,
      });
    });

    const buttons: Array<{ selector: string; text: string; type: string }> = [];
    const btnEls = Array.from(
      document.querySelectorAll('button, input[type="submit"], a[role="button"], a.apply-button')
    );
    btnEls.forEach((el, idx) => {
      if (!isVisible(el)) return;
      const text = (el.textContent || el.getAttribute('value') || el.getAttribute('aria-label') || '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!text) return;
      buttons.push({
        selector: buildSelector(el, idx),
        text,
        type: (el.getAttribute('type') || '').toLowerCase(),
      });
    });

    const errorNodes = Array.from(
      document.querySelectorAll('[role="alert"], .error, .field-error, .invalid-feedback, [aria-invalid="true"]')
    );
    const validationErrors = errorNodes
      .filter((n) => isVisible(n))
      .map((n) => (n.textContent || '').replace(/\s+/g, ' ').trim())
      .filter((t) => t.length >= 3 && t.length <= 250);

    const bodyText = (document.body?.innerText || '').replace(/\s+/g, ' ').trim();
    const hasCaptcha = Boolean(
      document.querySelector(
        '.g-recaptcha, .h-captcha, .cf-turnstile, iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], [data-sitekey]'
      ) || /verify you are human|não sou um robô|nao sou um robo|captcha/i.test(bodyText)
    );

    const hasPasswordInput = fields.some((f) => f.type === 'password');
    const hasLoginWall =
      hasPasswordInput &&
      /(entrar|fazer login|sign in|log in|acessar conta|autentica[çc][ãa]o)/i.test(bodyText);

    const hasTechnicalTest =
      /(teste t[ée]cnico|desafio de c[óo]digo|coding challenge|hackerrank|codility|live coding)/i.test(
        bodyText
      );
    const hasBehavioralAssessment =
      /(avalia[çc][ãa]o comportamental|teste comportamental|teste de perfil|fit cultural|personality test)/i.test(
        bodyText
      );

    return {
      fields,
      buttons,
      validationErrors: Array.from(new Set(validationErrors)),
      bodyText: bodyText.slice(0, 8000),
      hasCaptcha,
      hasLoginWall,
      hasTechnicalTest,
      hasBehavioralAssessment,
    };
  });

  // Read accessibility tree snapshot where supported
  let accessibilitySummary = '';
  try {
    const pageWithA11y = page as Page & {
      accessibility?: { snapshot: (opts?: { interestingOnly?: boolean }) => Promise<unknown> };
    };
    if (pageWithA11y.accessibility?.snapshot) {
      const snap = await pageWithA11y.accessibility.snapshot({ interestingOnly: true });
      accessibilitySummary = JSON.stringify(snap ?? {}).slice(0, 3000);
    }
  } catch {
    accessibilitySummary = '';
  }

  const fields: InspectedField[] = domData.fields.map((f) => ({
    ...f,
    isSensitiveLegal:
      (f.type === 'checkbox' || f.type === 'radio' || f.tag === 'select') &&
      SENSITIVE_CONSENT_REGEX.test(`${f.label} ${f.name}`),
  }));

  const buttons: InspectedButton[] = domData.buttons.map((b) => {
    const lower = b.text.toLowerCase();
    let role: InspectedButton['role'] = 'other';
    if (
      b.type === 'submit' ||
      /(enviar candidatura|finalizar|concluir|confirmar envio|submit application|submit|apply now|enviar)/i.test(
        lower
      )
    ) {
      role = 'submit';
    } else if (/(pr[óo]xim[oa]|avan[çc]ar|continuar|next|continue|step)/i.test(lower)) {
      role = 'next';
    } else if (/(candidatar|aplicar|apply for this job|quero me candidatar)/i.test(lower)) {
      role = 'apply_entry';
    }
    return { ...b, role };
  });

  let confirmationText: string | null = null;
  for (const rx of CONFIRMATION_PATTERNS) {
    const m = domData.bodyText.match(rx);
    if (m) {
      confirmationText = m[0];
      break;
    }
  }

  const sigBasis = `${new URL(url).pathname}|${fields.map((f) => `${f.tag}:${f.type}:${f.name || f.label}`).join(',')}`;
  const stepSignature = crypto.createHash('sha1').update(sigBasis).digest('hex').slice(0, 16);

  return {
    url,
    title,
    stepSignature,
    fields,
    buttons,
    validationErrors: domData.validationErrors,
    hasCaptcha: domData.hasCaptcha,
    hasLoginWall: domData.hasLoginWall,
    hasTechnicalTest: domData.hasTechnicalTest,
    hasBehavioralAssessment: domData.hasBehavioralAssessment,
    confirmationText,
    accessibilitySummary,
  };
}

export function detectBlockingIntervention(
  inspection: PageInspection
): { reason: InterventionReason; title: string; question: string } | null {
  if (inspection.hasCaptcha) {
    return {
      reason: 'captcha',
      title: 'CAPTCHA detectado na plataforma',
      question:
        'A plataforma exibiu uma verificação humana (CAPTCHA). Conforme as regras de segurança, o agente não contorna CAPTCHAs. Resolva diretamente no navegador e confirme para retomar.',
    };
  }
  if (inspection.hasLoginWall) {
    return {
      reason: 'login_required',
      title: 'Autenticação necessária no portal',
      question:
        'A vaga exige login na plataforma. Faça login na sessão do aplicativo para permitir que o agente reutilize a sessão autenticada.',
    };
  }
  if (inspection.hasTechnicalTest) {
    return {
      reason: 'technical_test',
      title: 'Teste técnico detectado',
      question:
        'Esta etapa envolve um teste técnico ou desafio prático, que deve ser realizado pessoalmente por você.',
    };
  }
  if (inspection.hasBehavioralAssessment) {
    return {
      reason: 'behavioral_assessment',
      title: 'Avaliação comportamental detectada',
      question:
        'Esta etapa exige uma avaliação comportamental/fit cultural que requer preenchimento humano.',
    };
  }
  const sensitiveConsent = inspection.fields.find((f) => f.isSensitiveLegal && f.required);
  if (sensitiveConsent) {
    return {
      reason: 'legal_consent',
      title: 'Declaração legal ou consentimento sensível',
      question: `O formulário exige manifestação pessoal obrigatória para: "${sensitiveConsent.label || sensitiveConsent.name}". Confirme como deseja responder.`,
    };
  }
  return null;
}
