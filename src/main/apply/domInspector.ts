import crypto from 'node:crypto';
import type { Page } from 'playwright-core';
import type { InterventionReason } from '../../shared/types';

export interface FieldOption {
  value: string;
  text: string;
  selector?: string;
}

export interface InspectedField {
  selector: string;
  logicalKey: string;
  tag: 'input' | 'textarea' | 'select';
  type: string;
  name: string;
  id: string;
  label: string;
  placeholder: string;
  required: boolean;
  value: string;
  options: FieldOption[];
  isSensitiveLegal: boolean;
}

export interface InspectedButton {
  selector: string;
  text: string;
  type: string;
  tag: string;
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
  confirmationMatches: string[];
  accessibilitySummary: string;
}

export const CONFIRMATION_PATTERNS = [
  /candidatura\s+(enviada|registrada|confirmada|conclu[ií]da|recebida)/i,
  /recebemos\s+sua\s+candidatura/i,
  /obrigad[oa]\s+por\s+se\s+candidatar/i,
  /sua\s+candidatura\s+foi\s+(enviada|registrada|confirmada|recebida)/i,
  /application\s+(submitted|received|confirmed|complete)/i,
  /thank\s+you\s+for\s+applying/i,
  /successfully\s+(applied|submitted)/i,
];

const SENSITIVE_CONSENT_REGEX =
  /(declaro\s+que|termo\s+de\s+consentimento|lgpd|privacidade|diversidade|g[êe]nero|ra[çc]a|etnia|pcd|pessoa\s+com\s+defici[êe]ncia|autorizo\s+o\s+tratamento|legal\s+declaration|equal\s+opportunity|veteran|disability|ethnicity|gender|consentimento)/i;

const PIPELINE_DESCRIPTION_REGEX =
  /(etapas\s+do\s+processo|fases\s+do\s+processo|nosso\s+processo\s+seletivo|processo\s+seletivo\s+(inclui|conta\s+com|possui|ter[áa])|haver[áa]\s+(um\s+)?teste|pr[óo]ximas\s+etapas|interview\s+process|hiring\s+process|stages\s+include)/i;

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

    let uniqueCounter = 0;
    const buildUniqueSelector = (el: Element, prefix: string): string => {
      const id = el.getAttribute('id');
      if (id && /^[A-Za-z][\w-]*$/.test(id)) {
        const candidate = `#${id}`;
        if (document.querySelectorAll(candidate).length === 1) return candidate;
      }
      const tag = el.tagName.toLowerCase();
      const name = el.getAttribute('name');
      const value = el.getAttribute('value');
      if (name && tag === 'input' && (el.getAttribute('type') || '').toLowerCase() === 'radio' && value !== null) {
        const candidate = `input[type="radio"][name="${escapeAttr(name)}"][value="${escapeAttr(value)}"]`;
        if (document.querySelectorAll(candidate).length === 1) return candidate;
      }
      if (name) {
        const candidate = `${tag}[name="${escapeAttr(name)}"]`;
        if (document.querySelectorAll(candidate).length === 1) return candidate;
      }
      const aria = el.getAttribute('aria-label');
      if (aria) {
        const candidate = `${tag}[aria-label="${escapeAttr(aria)}"]`;
        if (document.querySelectorAll(candidate).length === 1) return candidate;
      }
      // Stamp deterministic unique attribute on live DOM node to avoid ambiguous selectors
      const token = `${prefix}-${++uniqueCounter}`;
      el.setAttribute('data-bv-el', token);
      return `[data-bv-el="${token}"]`;
    };

    const buildLogicalKey = (el: Element, label: string): string => {
      const tag = el.tagName.toLowerCase();
      const name = el.getAttribute('name');
      const id = el.getAttribute('id');
      if (id) return `${tag}#${id}`;
      if (name) return `${tag}[name=${name}]`;
      return `${tag}:${label.slice(0, 60)}`;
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
        if (lbl?.textContent?.trim()) return lbl.textContent.replace(/\s+/g, ' ').trim();
      }
      const parentLabel = el.closest('label');
      if (parentLabel?.textContent?.trim()) {
        return parentLabel.textContent.replace(/\s+/g, ' ').trim();
      }
      const prev = el.previousElementSibling;
      if (prev && ['LABEL', 'SPAN', 'P', 'DIV', 'LEGEND'].includes(prev.tagName)) {
        const txt = prev.textContent?.replace(/\s+/g, ' ').trim() || '';
        if (txt && txt.length <= 180) return txt;
      }
      return el.getAttribute('placeholder') || el.getAttribute('name') || '';
    };

    const getRadioGroupLabel = (firstRadio: HTMLInputElement): string => {
      const fieldset = firstRadio.closest('fieldset');
      const legend = fieldset?.querySelector('legend')?.textContent?.replace(/\s+/g, ' ').trim();
      if (legend) return legend;

      const roleGroup = firstRadio.closest('[role="radiogroup"]');
      if (roleGroup) {
        const aria = roleGroup.getAttribute('aria-label')?.trim();
        if (aria) return aria;
        const labelledBy = roleGroup.getAttribute('aria-labelledby');
        if (labelledBy) {
          const text = labelledBy
            .split(/\s+/)
            .map((id) => document.getElementById(id)?.textContent?.trim() || '')
            .filter(Boolean)
            .join(' ');
          if (text) return text;
        }
      }

      const container = firstRadio.closest('.form-group, .field, .question, div');
      const heading = container?.querySelector('label.group-label, p, h3, h4, strong');
      if (heading?.textContent?.trim()) {
        const txt = heading.textContent.replace(/\s+/g, ' ').trim();
        if (txt.length <= 200) return txt;
      }

      return firstRadio.getAttribute('name') || getLabelText(firstRadio);
    };

    const fields: Array<{
      selector: string;
      logicalKey: string;
      tag: 'input' | 'textarea' | 'select';
      type: string;
      name: string;
      id: string;
      label: string;
      placeholder: string;
      required: boolean;
      value: string;
      options: Array<{ value: string; text: string; selector?: string }>;
    }> = [];

    const radioGroups = new Map<string, HTMLInputElement[]>();
    const elements = Array.from(document.querySelectorAll('input, textarea, select'));

    elements.forEach((rawEl) => {
      const el = rawEl as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
      const tag = el.tagName.toLowerCase() as 'input' | 'textarea' | 'select';
      const type = (
        el.getAttribute('type') ||
        (tag === 'textarea' ? 'textarea' : tag === 'select' ? 'select' : 'text')
      ).toLowerCase();

      if (['hidden', 'submit', 'button', 'image', 'reset'].includes(type)) return;
      if (type !== 'file' && !isVisible(el)) return;
      if (el.disabled) return;

      if (tag === 'input' && type === 'radio') {
        const groupName = el.getAttribute('name') || `__anon_radio_${uniqueCounter++}`;
        const list = radioGroups.get(groupName) ?? [];
        list.push(el as HTMLInputElement);
        radioGroups.set(groupName, list);
        return;
      }

      const options =
        tag === 'select'
          ? Array.from((el as HTMLSelectElement).options).map((o) => ({
              value: o.value,
              text: (o.textContent || '').trim(),
            }))
          : [];

      const label = getLabelText(el);
      fields.push({
        selector: buildUniqueSelector(el, 'f'),
        logicalKey: buildLogicalKey(el, label),
        tag,
        type,
        name: el.getAttribute('name') || '',
        id: el.getAttribute('id') || '',
        label,
        placeholder: el.getAttribute('placeholder') || '',
        required: el.required || el.getAttribute('aria-required') === 'true',
        value: type === 'checkbox' ? String((el as HTMLInputElement).checked) : el.value || '',
        options,
      });
    });

    // Emit each radio group as a single structured field with per-option unique selectors
    for (const [groupName, radios] of radioGroups.entries()) {
      const first = radios[0];
      const groupLabel = getRadioGroupLabel(first);
      const checkedRadio = radios.find((r) => r.checked);
      const options = radios.map((r) => ({
        value: r.value || '',
        text: getLabelText(r) || r.value || '',
        selector: buildUniqueSelector(r, 'r'),
      }));

      fields.push({
        selector: options[0]?.selector || buildUniqueSelector(first, 'rg'),
        logicalKey: `radio[name=${groupName}]`,
        tag: 'input',
        type: 'radio',
        name: first.getAttribute('name') || '',
        id: first.getAttribute('id') || '',
        label: groupLabel,
        placeholder: '',
        required: radios.some((r) => r.required || r.getAttribute('aria-required') === 'true'),
        value: checkedRadio ? checkedRadio.value || getLabelText(checkedRadio) : '',
        options,
      });
    }

    const buttons: Array<{ selector: string; text: string; type: string; tag: string }> = [];
    const seenBtnEls = new Set<Element>();
    const btnEls = Array.from(
      document.querySelectorAll(
        'button, input[type="submit"], input[type="button"], a[role="button"], a.apply-button, a[href*="apply"], a[href*="candidat"]'
      )
    );
    btnEls.forEach((el) => {
      if (seenBtnEls.has(el)) return;
      seenBtnEls.add(el);
      if (!isVisible(el)) return;
      if ((el as HTMLButtonElement | HTMLInputElement).disabled) return;
      const text = (
        el.textContent ||
        el.getAttribute('value') ||
        el.getAttribute('aria-label') ||
        ''
      )
        .replace(/\s+/g, ' ')
        .trim();
      if (!text) return;
      buttons.push({
        selector: buildUniqueSelector(el, 'b'),
        text,
        type: (el.getAttribute('type') || '').toLowerCase(),
        tag: el.tagName.toLowerCase(),
      });
    });

    const errorNodes = Array.from(
      document.querySelectorAll(
        '[role="alert"], .error, .field-error, .invalid-feedback, [aria-invalid="true"]'
      )
    );
    const validationErrors = errorNodes
      .filter((n) => isVisible(n))
      .map((n) => (n.textContent || '').replace(/\s+/g, ' ').trim())
      .filter((t) => t.length >= 3 && t.length <= 250);

    const bodyText = (document.body?.innerText || '').replace(/\s+/g, ' ').trim();
    const headingText = Array.from(document.querySelectorAll('h1, h2, h3, [role="heading"], legend'))
      .filter((n) => isVisible(n))
      .map((n) => (n.textContent || '').replace(/\s+/g, ' ').trim())
      .join(' | ');

    const formText = Array.from(document.querySelectorAll('form'))
      .filter((f) => isVisible(f))
      .map((f) => (f.textContent || '').replace(/\s+/g, ' ').trim())
      .join(' | ');

    // Status / confirmation elements outside job descriptions
    const statusCandidates = Array.from(
      document.querySelectorAll(
        '[role="status"], [role="alert"], .confirmation, .success, .thank-you, [data-confirmation], h1, h2'
      )
    )
      .filter((n) => isVisible(n) && !n.closest('.job-description, #job-description, [data-job-description]'))
      .map((n) => (n.textContent || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean);

    // Non-description body text for fallback confirmation scan
    const nonDescriptionText = (() => {
      const clone = document.body?.cloneNode(true) as HTMLElement | null;
      if (!clone) return bodyText;
      clone
        .querySelectorAll('.job-description, #job-description, [data-job-description], .vaga-descricao')
        .forEach((n) => n.remove());
      return (clone.innerText || clone.textContent || '').replace(/\s+/g, ' ').trim();
    })();

    const hasCaptcha = Boolean(
      document.querySelector(
        '.g-recaptcha, .h-captcha, .cf-turnstile, iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], [data-sitekey]'
      ) || /verify you are human|não sou um robô|nao sou um robo|captcha/i.test(bodyText)
    );

    const hasPasswordInput = fields.some((f) => f.type === 'password');
    const hasLoginWall =
      hasPasswordInput &&
      /(entrar|fazer login|sign in|log in|acessar conta|autentica[çc][ãa]o)/i.test(bodyText);

    // Structural detection of ACTIVE technical tests (not job description mentions of interview stages)
    const hasCodeEditorOrTestIframe = Boolean(
      document.querySelector(
        '.monaco-editor, .CodeMirror, .ace_editor, iframe[src*="hackerrank"], iframe[src*="codility"], iframe[src*="coderpad"], iframe[src*="testgorilla"], iframe[src*="leetcode"], [data-technical-test]'
      )
    );
    const hasCodeTextarea = fields.some(
      (f) =>
        f.tag === 'textarea' &&
        /(c[óo]digo|code|solu[çc][ãa]o|algoritmo|sql|script|implemente|programming)/i.test(
          `${f.label} ${f.name} ${f.placeholder}`
        )
    );
    const hasTechnicalHeadingActive =
      /(teste t[ée]cnico|desafio de c[óo]digo|desafio t[ée]cnico|coding challenge|technical assessment|live coding)/i.test(
        headingText
      ) &&
      (fields.length > 0 ||
        buttons.some((b) => /(iniciar teste|come[çc]ar desafio|start test|start challenge|executar c[óo]digo)/i.test(b.text)));

    // Structural detection of ACTIVE behavioral assessments (not job description mentions of hiring steps)
    const hasBehavioralIframe = Boolean(
      document.querySelector(
        'iframe[src*="mindsight"], iframe[src*="solides"], iframe[src*="pymetrics"], iframe[src*="assessment"], [data-behavioral-assessment]'
      )
    );
    const radioCount = fields.filter((f) => f.type === 'radio').length;
    const hasBehavioralHeadingActive =
      /(avalia[çc][ãa]o comportamental|teste comportamental|teste de perfil|fit cultural|personality test|behavioral assessment)/i.test(
        headingText
      ) &&
      (radioCount >= 2 ||
        buttons.some((b) =>
          /(iniciar avalia[çc][ãa]o|iniciar teste|come[çc]ar teste|start assessment)/i.test(b.text)
        ));

    const hasBehavioralFormPrompt =
      radioCount >= 3 &&
      /(concordo totalmente|discordo totalmente|strongly agree|comportamental|fit cultural|perfil)/i.test(
        formText
      );

    return {
      fields,
      buttons,
      validationErrors: Array.from(new Set(validationErrors)),
      bodyText: bodyText.slice(0, 8000),
      nonDescriptionText: nonDescriptionText.slice(0, 8000),
      statusCandidates,
      headingText,
      hasCaptcha,
      hasLoginWall,
      hasCodeEditorOrTestIframe,
      hasCodeTextarea,
      hasTechnicalHeadingActive,
      hasBehavioralIframe,
      hasBehavioralHeadingActive,
      hasBehavioralFormPrompt,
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

  const hasFormFields = fields.length > 0;
  const buttons: InspectedButton[] = domData.buttons.map((b) => {
    const lower = b.text.toLowerCase();
    let role: InspectedButton['role'] = 'other';

    // Check explicit multi-step navigation first (even if rendered as <button type="submit">Próximo</button>)
    if (/(pr[óo]xim[oa]|avan[çc]ar|continuar|next|continue|etapa seguinte|step\s*\d)/i.test(lower)) {
      role = 'next';
    } else if (
      !hasFormFields &&
      /(candidatar|aplicar|apply for this job|quero me candidatar|apply now|iniciar candidatura)/i.test(
        lower
      )
    ) {
      role = 'apply_entry';
    } else if (
      b.type === 'submit' ||
      /(enviar candidatura|finalizar|concluir|confirmar envio|submit application|submit|enviar)/i.test(
        lower
      )
    ) {
      role = 'submit';
    } else if (
      /(candidatar|aplicar|apply for this job|quero me candidatar|apply now)/i.test(lower)
    ) {
      role = hasFormFields ? 'submit' : 'apply_entry';
    }
    return { ...b, role };
  });

  const confirmationMatchesSet = new Set<string>();
  let confirmationText: string | null = null;
  const scanSources = [...domData.statusCandidates, domData.nonDescriptionText];
  for (const src of scanSources) {
    for (const rx of CONFIRMATION_PATTERNS) {
      const m = src.match(rx);
      if (m) {
        const matched = m[0].trim();
        confirmationMatchesSet.add(matched.toLowerCase());
        if (!confirmationText) confirmationText = matched;
      }
    }
  }

  // Guard against job descriptions merely describing pipeline stages
  const headingIsOnlyPipelineOverview = PIPELINE_DESCRIPTION_REGEX.test(domData.headingText);
  const hasTechnicalTest =
    domData.hasCodeEditorOrTestIframe ||
    domData.hasCodeTextarea ||
    (domData.hasTechnicalHeadingActive && !headingIsOnlyPipelineOverview);

  const hasBehavioralAssessment =
    domData.hasBehavioralIframe ||
    domData.hasBehavioralFormPrompt ||
    (domData.hasBehavioralHeadingActive && !headingIsOnlyPipelineOverview);

  const sigBasis = `${new URL(url).pathname}|${fields
    .map((f) => `${f.tag}:${f.type}:${f.logicalKey}`)
    .join(',')}|${buttons.map((b) => `${b.role}:${b.text.toLowerCase()}`).join(',')}`;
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
    hasTechnicalTest,
    hasBehavioralAssessment,
    confirmationText,
    confirmationMatches: Array.from(confirmationMatchesSet),
    accessibilitySummary,
  };
}

export function detectBlockingIntervention(
  inspection: PageInspection
): {
  reason: InterventionReason;
  title: string;
  question: string;
  fieldSelector?: string | null;
} | null {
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
      title: 'Teste técnico ativo detectado',
      question:
        'Esta etapa apresenta um teste técnico ou desafio prático ativo, que deve ser realizado pessoalmente por você.',
    };
  }
  if (inspection.hasBehavioralAssessment) {
    return {
      reason: 'behavioral_assessment',
      title: 'Avaliação comportamental ativa detectada',
      question:
        'Esta etapa apresenta uma avaliação comportamental/fit cultural que requer preenchimento humano.',
    };
  }
  const sensitiveConsent = inspection.fields.find((f) => f.isSensitiveLegal && f.required);
  if (sensitiveConsent) {
    return {
      reason: 'legal_consent',
      title: 'Declaração legal ou consentimento sensível',
      question: `O formulário exige manifestação pessoal obrigatória para: "${sensitiveConsent.label || sensitiveConsent.name}". Confirme explicitamente como deseja responder nesta candidatura.`,
      fieldSelector: sensitiveConsent.logicalKey,
    };
  }
  return null;
}
