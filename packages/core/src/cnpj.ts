import { normalizeCnpj, normalizeText } from "./normalize.ts";
import type { CompanySize } from "./stages.ts";

/**
 * Receita Federal open CNPJ data ("Dados Abertos CNPJ"): layout of the monthly
 * files and which rows may become leads. Column order comes from the official
 * dictionary (cnpj-metadados.pdf). The partners file is never read: it is
 * about people.
 */

/** ESTABELECIMENTOS, 30 columns. Only the ones used are named. */
const E = {
  root: 0,
  order: 1,
  digits: 2,
  headOffice: 3,
  tradeName: 4,
  status: 5,
  openedOn: 10,
  cnae: 11,
  cnaes: 12,
  streetType: 13,
  street: 14,
  number: 15,
  district: 17,
  state: 19,
  city: 20,
  areaCode1: 21,
  phone1: 22,
  areaCode2: 23,
  phone2: 24,
  email: 27,
} as const;
export const ESTABLISHMENT_COLUMNS = 30;
export const COMPANY_COLUMNS = 7;

export interface Establishment {
  cnpj: string;
  root: string;
  headOffice: boolean;
  tradeName: string | null;
  openedOn: string | null;
  cnae: string;
  cnaes: string[];
  address: string | null;
  state: string;
  /** Receita's own 4-digit code, not IBGE's. */
  cityCode: string;
  phones: string[];
  email: string | null;
}

const value = (v: string | undefined) => v?.trim() || null;

/** Null for a row that is not an active company or has a broken CNPJ. */
export function readEstablishment(c: string[]): Establishment | null {
  if (c.length < ESTABLISHMENT_COLUMNS || c[E.status] !== "02") return null;
  const cnpj = normalizeCnpj(`${c[E.root]}${c[E.order]}${c[E.digits]}`);
  if (!cnpj) return null;
  const phone = (area: string | undefined, n: string | undefined) => {
    const digits = `${area ?? ""}${n ?? ""}`.replace(/\D/g, "").replace(/^0+/, "");
    return digits.length >= 10 ? [digits] : [];
  };
  const street = [c[E.streetType], c[E.street]].map(value).filter(Boolean).join(" ");
  return {
    cnpj,
    root: cnpj.slice(0, 8),
    headOffice: c[E.headOffice] === "1",
    tradeName: value(c[E.tradeName]),
    openedOn: readDate(c[E.openedOn]),
    cnae: c[E.cnae]?.trim() ?? "",
    cnaes: (c[E.cnaes] ?? "").split(",").filter(Boolean),
    address: [street, value(c[E.number]), value(c[E.district])].filter(Boolean).join(", ") || null,
    state: c[E.state]?.trim().toUpperCase() ?? "",
    cityCode: c[E.city]?.trim() ?? "",
    phones: [...phone(c[E.areaCode1], c[E.phone1]), ...phone(c[E.areaCode2], c[E.phone2])],
    email: value(c[E.email])?.toLowerCase() ?? null,
  };
}

/** YYYYMMDD → YYYY-MM-DD. The files use 0 or 00000000 for "no date". */
function readDate(v: string | undefined): string | null {
  const m = v?.trim().match(/^((?:18|19|20)\d{2})(\d{2})(\d{2})$/);
  if (!m) return null;
  const iso = `${m[1]}-${m[2]}-${m[3]}`;
  const d = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(iso) ? iso : null;
}

/** Whole years since an ISO date. */
export function yearsSince(isoDate: string | null, now: Date): number | null {
  if (!isoDate) return null;
  const from = new Date(`${isoDate}T00:00:00Z`).getTime();
  return Math.max(0, Math.floor((now.getTime() - from) / (365.25 * 86_400_000)));
}

export interface CompanyRecord {
  root: string;
  legalName: string;
  legalNature: string;
  size: CompanySize | null;
}

const SIZES: Record<string, CompanySize> = { "01": "micro", "03": "small", "05": "other" };

export function readCompany(c: string[]): CompanyRecord | null {
  if (c.length < COMPANY_COLUMNS || !c[0] || !value(c[1])) return null;
  return {
    root: c[0].trim().toUpperCase(),
    legalName: c[1]?.trim() ?? "",
    legalNature: c[2]?.trim() ?? "",
    size: SIZES[c[5]?.trim().padStart(2, "0") ?? ""] ?? null,
  };
}

/**
 * Sole traders (natureza 213-5, which includes every MEI) are a person in
 * business: the legal name is theirs, and often ends with their CPF. We
 * prospect companies, not people (LGPD), so these never come in.
 */
export const isNaturalPerson = (c: Pick<CompanyRecord, "legalNature">) => c.legalNature === "2135";

export interface CnpjFilter {
  /** CNAE codes, digits only; a short code matches every code that starts with it. */
  cnaes: string[];
  /** Receita's codes for the city. The files give no state with them, and names repeat across states. */
  cities: { state: string; codes: string[] }[];
}

/** "8630-5/04" or "8630504" → "8630504". A group such as "8630" is allowed. */
export function normalizeCnae(input: string): string | null {
  const digits = input.replace(/[\s./-]/g, "");
  return /^\d{2,7}$/.test(digits) ? digits : null;
}

export const formatCnae = (c: string) => (c.length === 7 ? `${c.slice(0, 4)}-${c[4]}/${c.slice(5)}` : c);

/** "Passo Fundo/RS", "Passo Fundo - RS" or "Passo Fundo, RS". */
export function parseCityUf(line: string): { name: string; state: string } | null {
  const m = line.trim().match(/^(.{2,80}?)\s*[/,-]\s*([a-z]{2})$/i);
  return m?.[1] && m[2] ? { name: m[1].trim(), state: m[2].toUpperCase() } : null;
}

/** By main activity only: a secondary CNAE is often there "just in case". */
export const matchesFilter = (e: Establishment, f: CnpjFilter) =>
  f.cities.some((c) => c.state === e.state && c.codes.includes(e.cityCode)) &&
  f.cnaes.some((c) => e.cnae.startsWith(c));

/** The files are in capitals. "CLINICA SORRISO DE PASSO FUNDO LTDA" → "Clinica Sorriso de Passo Fundo Ltda". */
export function titleCase(s: string): string {
  return s
    .toLowerCase()
    .split(/\s+/)
    .map((w, i) =>
      i > 0 && /^(d[aeo]s?|e|em|com|para)$/.test(w)
        ? w
        : /^(s\/?a|epp|me)$/.test(w)
          ? w.toUpperCase()
          : w.charAt(0).toUpperCase() + w.slice(1),
    )
    .join(" ");
}

/** The accountant's address, which many small companies register as their own. Not for accounting firms (CNAE 6920). */
export const isAccountantEmail = (email: string, cnae: string) =>
  /contab|contador/.test(normalizeText(email)) && !cnae.startsWith("6920");
