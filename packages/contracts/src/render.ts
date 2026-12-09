// Display-side unit conversion and scaling. Pure functions so every variant
// (system x multiplier) can be rendered on the server and tested; the browser
// only swaps pre-rendered text. No model is involved.
import { parseIngredient, formatQty } from './index';
import { convertQuantity, unitInfo, renderTemps, renderDurations, type IngredientEntry, type UnitSystem, type StructuredIngredient } from './units';

export const SCALE_MULTIPLIERS = [0.5, 1, 2, 3] as const;
export const UNIT_SYSTEMS: UnitSystem[] = ['metric', 'us'];

/** Written unit -> canonical unit key. Lowercase, no trailing dot. */
const ALIASES: Record<string, string> = {
  g: 'g', gram: 'g', grams: 'g', gramo: 'g', gramos: 'g', gr: 'g', gramme: 'g', grammes: 'g',
  kg: 'kg', kilo: 'kg', kilos: 'kg',
  ml: 'ml', l: 'l', litro: 'l', litros: 'l', litre: 'l', litres: 'l', liter: 'l', liters: 'l',
  oz: 'oz', ounce: 'oz', ounces: 'oz', onza: 'oz', onzas: 'oz',
  lb: 'lb', lbs: 'lb', pound: 'lb', pounds: 'lb', libra: 'lb', libras: 'lb', livre: 'lb',
  tsp: 'tsp', teaspoon: 'tsp', teaspoons: 'tsp', cucharadita: 'tsp', cucharaditas: 'tsp',
  tbsp: 'tbsp', tablespoon: 'tbsp', tablespoons: 'tbsp', cucharada: 'tbsp', cucharadas: 'tbsp',
  cup: 'cup', cups: 'cup', taza: 'cup', tazas: 'cup', tasse: 'cup', tasses: 'cup',
  qt: 'qt', quart: 'qt', quarts: 'qt',
  // Italian. Plural of 'oncia' is 'once'; 'oncie' stays as typo tolerance.
  grammo: 'g', grammi: 'g', chilo: 'kg', chilogrammo: 'kg', chilogrammi: 'kg', litri: 'l', millilitro: 'ml', millilitri: 'ml',
  oncia: 'oz', once: 'oz', oncie: 'oz', libbra: 'lb', libbre: 'lb',
  cucchiaio: 'tbsp', cucchiai: 'tbsp', cucchiaino: 'tsp', cucchiaini: 'tsp', tazza: 'cup', tazze: 'cup',
  // Portuguese (Portugal). 'colher' alone is ambiguous (soup vs tea spoon) and stays unmapped.
  grama: 'g', gramas: 'g', quilo: 'kg', quilos: 'kg', quilograma: 'kg', quilogramas: 'kg', 'on\u00e7a': 'oz', 'on\u00e7as': 'oz',
  mililitro: 'ml', mililitros: 'ml', 'ch\u00e1vena': 'cup', 'ch\u00e1venas': 'cup',
};

const LABELS: Record<string, Record<string, [string, string]>> = {
  en: {},
  es: { cup: ['taza', 'tazas'], tbsp: ['cucharada', 'cucharadas'], tsp: ['cucharadita', 'cucharaditas'], oz: ['oz', 'oz'], lb: ['lb', 'lb'] },
  fr: { cup: ['tasse', 'tasses'], tbsp: ['c. \u00e0 soupe', 'c. \u00e0 soupe'], tsp: ['c. \u00e0 caf\u00e9', 'c. \u00e0 caf\u00e9'] },
  it: { cup: ['tazza', 'tazze'], tbsp: ['cucchiaio', 'cucchiai'], tsp: ['cucchiaino', 'cucchiaini'], oz: ['oz', 'oz'], lb: ['lb', 'lb'] },
  pt: { cup: ['ch\u00e1vena', 'ch\u00e1venas'], tbsp: ['colher de sopa', 'colheres de sopa'], tsp: ['colher de ch\u00e1', 'colheres de ch\u00e1'], oz: ['oz', 'oz'], lb: ['lb', 'lb'] },
};

function label(unit: string, lang: string, qty = 1): string {
  if (unit === 'cup' && qty > 1 && !LABELS[lang]?.cup) return 'cups';
  const l = LABELS[lang]?.[unit];
  if (l) return qty > 1 ? l[1] : l[0];
  return unitInfo(unit)?.label ?? unit;
}

/** Spanish and French join a measure and its ingredient with "de" / "d'"
 * ("2 cucharaditas de sal", "1 c. à soupe d'huile"). Written-out text rows
 * already carry it; structured names do not. */
function joinText(lang: string, text: string): string {
  if (!text) return text;
  if (lang === 'es') return /^(de|del)\s/i.test(text) ? text : `de ${text}`;
  if (lang === 'fr') {
    if (/^(de|d'|d\u2019|du|des)[\s'\u2019]/i.test(text)) return text;
    return /^[aeiouyh\u00e0\u00e2\u00e9\u00e8\u00ea\u0153]/i.test(text) ? `d\u2019${text}` : `de ${text}`;
  }
  if (lang === 'it') {
    if (/^(di|del|della|dello|dei|degli)\s/i.test(text) || /^dell['\u2019]/i.test(text) || /^d['\u2019]/i.test(text)) return text;
    // no 'y': in Italian it is consonantal here ("di yogurt", not "d'yogurt")
    return /^[aeiou\u00e0\u00e8\u00e9\u00ec\u00f2\u00f9]/i.test(text) ? `d\u2019${text}` : `di ${text}`;
  }
  if (lang === 'pt') {
    if (/^(de|do|da|dos|das)\s/i.test(text) || /^d['\u2019]/i.test(text)) return text;
    return `de ${text}`;
  }
  return text;
}

/** Split a leading unit word off "cups all-purpose flour". */
export function splitUnit(rest: string): { unit: string; after: string; written: string } | null {
  const m = /^([A-Za-z\u00c0-\u00ff]+)\.?\s*(.*)$/.exec(rest);
  if (!m) return null;
  const key = m[1]!.toLowerCase();
  const unit = ALIASES[key];
  if (!unit) return null;
  // "fl oz" and similar two-word units are left as written (never guessed).
  return { unit, after: m[2] ?? '', written: m[1]! };
}

interface Line { qtyText?: string; qty: number | null; qtyEnd: number | null; unit: string | null; written: string; text: string; convertedText?: string }

function analyzeStringRest(rest: string): { su: ReturnType<typeof splitUnit>; convertedAfter?: string } {
  const su = splitUnit(rest);
  if (!su) return { su: null };
  const headBeforeComma = su.after.split(',')[0] ?? '';
  const parenMatch = /\(\s*([\d.,/]+)\s*([A-Za-z\u00c0-\u00ff.]+)\s*\)/.exec(headBeforeComma);
  if (parenMatch) {
    const pKey = parenMatch[2]!.replace(/\.$/, '').toLowerCase();
    const pUnit = ALIASES[pKey];
    const mainSys = unitInfo(su.unit)?.system;
    const parenSys = pUnit ? unitInfo(pUnit)?.system : undefined;
    if (pUnit && mainSys && parenSys === mainSys) {
      const stripped = su.after.replace(/\s*\(\s*[\d.,/]+\s*[A-Za-z\u00c0-\u00ff.]+\s*\)/, '').trim();
      return { su, convertedAfter: stripped };
    }
    return { su: null };
  }
  if (/\d/.test(headBeforeComma)) return { su: null };
  return { su };
}

function toLine(entry: IngredientEntry): Line {
  if (typeof entry === 'string') {
    const p = parseIngredient(entry);
    if (p.qty === null) return { qty: null, qtyEnd: null, unit: null, written: '', text: p.rest };
    // Dual-system lines ("1 cup (240 ml)") stay as written; prep notes after a
    // comma ("1 kg pork shoulder, in 4 cm pieces") and same-system restatements
    // ("2500 ml water (2.5 liters)") convert cleanly.
    const { su, convertedAfter } = analyzeStringRest(p.rest);
    return su
      ? { qty: p.qty, qtyEnd: p.qtyEnd, unit: su.unit, written: su.written, text: su.after, convertedText: convertedAfter }
      : { qty: p.qty, qtyEnd: p.qtyEnd, unit: null, written: '', text: p.rest, qtyText: splitUnit(p.rest) ? p.qtyText : undefined };
  }
  const s = entry as StructuredIngredient;
  const text = s.note ? `${s.name}, ${s.note}` : s.name;
  return { qty: s.qty, qtyEnd: s.qtyEnd ?? null, unit: s.unit && unitInfo(s.unit) ? s.unit : null, written: s.unit ?? '', text };
}

function asWritten(l: Line, mult: number, structured = false, lang = 'en'): string {
  if (structured && l.unit) return label(l.unit, lang, (l.qtyEnd ?? l.qty ?? 1) * mult);
  const q = (l.qtyEnd ?? l.qty ?? 1) * mult;
  const cupWord = /^(cup|taza|tasse|tazza|ch\u00e1vena)$/i.exec(l.written)?.[1]?.toLowerCase();
  if (l.unit === 'cup' && cupWord) {
    const cupLang = cupWord === 'taza' ? 'es' : cupWord === 'tasse' ? 'fr' : cupWord === 'tazza' ? 'it' : cupWord === 'ch\u00e1vena' ? 'pt' : 'en';
    return label('cup', cupLang, q);
  }
  return l.written || label(l.unit!, 'en');
}

function fmtRange(a: number, b: number | null, dec = false): string {
  const f = (n: number) => (dec ? String(Math.round(n * 100) / 100) : formatQty(n));
  return b !== null ? `${f(a)}-${f(b)}` : f(a);
}

/** One ingredient line in one unit system at one scale. Converts only within
 * a dimension and only when the written unit is in the other system. */
export function renderIngredient(entry: IngredientEntry, lang: string, system: UnitSystem, mult = 1): string {
  const l = toLine(entry);
  if (l.qty === null) return l.text;
  if (!l.unit) {
    const unitPart = l.written && typeof entry !== 'string' ? ` ${l.written}` : '';
    // A decimal the author wrote ("1.4 kg / 3 lb ...") stays as written: it is
    // not a quantity this renderer converted, so no unicode-fraction rewrite.
    const shown = l.qtyText && mult === 1 ? l.qtyText : fmtRange(l.qty * mult, l.qtyEnd === null ? null : l.qtyEnd * mult);
    return `${shown}${unitPart} ${l.text}`.trim();
  }
  const a = convertQuantity({ qty: l.qty * mult, unit: l.unit }, system);
  if (!a) return `${fmtRange(l.qty * mult, l.qtyEnd === null ? null : l.qtyEnd * mult)} ${asWritten(l, mult, typeof entry !== 'string', lang)} ${typeof entry !== 'string' ? joinText(lang, l.text) : l.text}`.trim();
  const cText = l.convertedText ?? l.text;
  if (l.qtyEnd !== null) {
    const b = convertQuantity({ qty: l.qtyEnd * mult, unit: l.unit }, system)!;
    if (b.unit === a.unit) return `${fmtRange(a.qty, b.qty, system === 'metric')} ${label(a.unit, lang, b.qty)} ${typeof entry !== 'string' ? joinText(lang, cText) : cText}`.trim();
    // Range straddles two display units: keep the unit as written.
    return `${fmtRange(l.qty * mult, l.qtyEnd * mult)} ${l.written} ${l.text}`.trim();
  }
  return `${system === 'metric' ? fmtRange(a.qty, null, true) : formatQty(a.qty)} ${label(a.unit, lang, a.qty)} ${typeof entry !== 'string' ? joinText(lang, cText) : cText}`.trim();
}

export function isConvertible(entry: IngredientEntry, system: UnitSystem): boolean {
  const l = toLine(entry);
  return l.qty !== null && l.unit !== null && unitInfo(l.unit)!.system !== system;
}

/** Steps: only tokens are rendered ({t:350F}, {i:ref}); free text is never
 * rewritten, because a model-free regex over prose would be a guess. */
export function renderStep(step: string, entries: IngredientEntry[], lang: string, system: UnitSystem, mult = 1): string {
  const byRef = new Map<string, StructuredIngredient>();
  for (const e of entries) if (typeof e !== 'string') byRef.set(e.ref, e);
  const withIng = step.replace(/\{i:([a-z0-9-]+)\}/g, (_m, ref: string) => {
    const e = byRef.get(ref);
    if (!e) return '';
    const full = renderIngredient({ ...e, name: '', note: undefined }, lang, system, mult);
    return full.trim();
  });
  return renderDurations(renderTemps(withIng, system));
}

export function hasStepTokens(steps: string[]): boolean {
  return steps.some((s) => /\{[tid]:/.test(s));
}

export type Variants = Record<UnitSystem, Record<string, string>>;

export function ingredientVariants(entry: IngredientEntry, lang: string, mults: readonly number[]): Variants {
  const v: Variants = { metric: {}, us: {} };
  for (const s of UNIT_SYSTEMS) for (const m of mults) v[s][String(m)] = renderIngredient(entry, lang, s, m);
  return v;
}

export function stepVariants(step: string, entries: IngredientEntry[], lang: string, mults: readonly number[]): Variants {
  const v: Variants = { metric: {}, us: {} };
  for (const s of UNIT_SYSTEMS) for (const m of mults) v[s][String(m)] = renderStep(step, entries, lang, s, m);
  return v;
}

/** Per-country default. US customary only where the market uses it. */
export function defaultUnitSystem(country: string): UnitSystem {
  return country === 'us' ? 'us' : 'metric';
}
