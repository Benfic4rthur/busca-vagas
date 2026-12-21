import { normalizeText } from './textNormalize';

/**
 * Unified salary parser shared between the agent chat ("Não aceite salários inferiores a ...")
 * and the deterministic job filter ("R$ 7,5 mil", "7.5k", "R$ 7.000", "12,8 mil").
 */

// 1. Suffix form: "7,5 mil", "7.5k", "12,8 mil", "8 mil", "10k"
// 2. Grouped thousands form: "7.000", "12.800,00", "7 500"
// 3. Plain number form: "7000", "7500,50"
const SALARY_TOKEN_RE =
  /(\d+(?:[.,]\d{1,3})?)\s*(mil|k)(?![a-z0-9])|(\d{1,3}(?:[.\s]\d{3})+)(?:,(\d{1,2}))?(?!\d)|(\d+)(?:[.,](\d{1,2}))?(?!\d)/gi;

export function parseSalaryAmounts(text: string): number[] {
  if (!text) return [];
  const lower = normalizeText(text);
  const values: number[] = [];

  SALARY_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SALARY_TOKEN_RE.exec(lower)) !== null) {
    let value: number;
    if (m[1] !== undefined && m[2] !== undefined) {
      // Suffix "mil" or "k": comma or dot is decimal separator (e.g. 7,5 mil -> 7500, 7.5k -> 7500)
      value = Number(m[1].replace(',', '.')) * 1000;
    } else if (m[3] !== undefined) {
      // Thousands-grouped form: dots/spaces separate thousands, optional comma is decimal
      const intPart = m[3].replace(/[.\s]/g, '');
      const decPart = m[4] ? `.${m[4]}` : '';
      value = Number(`${intPart}${decPart}`);
    } else if (m[5] !== undefined) {
      // Plain integer / decimal
      const decPart = m[6] ? `.${m[6]}` : '';
      value = Number(`${m[5]}${decPart}`);
    } else {
      continue;
    }

    if (Number.isFinite(value) && value > 0) {
      values.push(Math.round(value * 100) / 100);
    }
  }

  return values;
}

/**
 * Parses a single monthly salary threshold from a natural-language chat command
 * (e.g. "R$ 7.000", "R$ 7,5 mil", "7.5k", "12,8 mil", "5 mil").
 */
export function parseChatSalaryAmount(text: string): number | null {
  if (!text) return null;
  // Strip standalone calendar years (19xx, 201x-203x) unless preceded by R$ or followed by mil/k
  const withoutYears = normalizeText(text).replace(
    /(?<!r\$\s*)\b(?:19\d{2}|20[1-3]\d)\b(?!\s*(?:mil|k)\b)/g,
    ' '
  );
  const amounts = parseSalaryAmounts(withoutYears).filter((v) => v >= 500 && v <= 1_000_000);
  if (amounts.length === 0) return null;
  return amounts[0];
}

/**
 * Parses an explicit monthly BRL salary from a job posting. Returns the highest value of a range,
 * or null when the salary is missing, in another currency, hourly, or yearly (never guessed).
 */
export function parseMonthlyBrlSalary(text: string | null | undefined): number | null {
  if (!text) return null;
  const lower = normalizeText(text);
  if (!/r\$|brl|reais/.test(lower)) return null;
  if (/(\/|por )\s*(hora|h\b|ano|year|hour|anual)|\banual\b|per year|per hour|a hora/.test(lower)) {
    return null;
  }
  const values = parseSalaryAmounts(lower).filter((v) => v >= 500 && v <= 200_000);
  return values.length > 0 ? Math.max(...values) : null;
}
