import { describe, it, expect } from 'vitest';
import { renderIngredient, renderStep, defaultUnitSystem, splitUnit } from './index';

describe('unit rendering', () => {
  it('converts metric to US customary within dimension', () => {
    expect(renderIngredient('250 g flour', 'en', 'us')).toBe('9 oz flour');
    expect(renderIngredient('500 ml milk', 'en', 'us')).toBe('2 ⅛ cups milk');
  });
  it('leaves a line alone when already in target system', () => {
    expect(renderIngredient('2 cups flour', 'en', 'us')).toBe('2 cups flour');
  });
  it('converts US to metric', () => {
    expect(renderIngredient('1 lb pork', 'en', 'metric')).toBe('455 g pork');
  });
  it('never converts volume to mass or counts', () => {
    expect(renderIngredient('3 eggs', 'en', 'us')).toBe('3 eggs');
    expect(renderIngredient('2 cloves garlic', 'en', 'metric')).toBe('2 cloves garlic');
  });
  it('does not touch lines with a second number', () => {
    expect(renderIngredient('1 cup (240 ml) milk', 'en', 'metric')).toBe('1 cup (240 ml) milk');
  });
  it('converts metric lines with cut-size notes after a comma or same-system parentheticals', () => {
    expect(renderIngredient('1 kg pork shoulder, in 4 cm pieces', 'en', 'us')).toBe('2 ¼ lb pork shoulder, in 4 cm pieces');
    expect(renderIngredient('2500 ml water (2.5 liters)', 'en', 'us')).toBe('10 ⅝ cups water');
    expect(renderIngredient('2500 ml water (2.5 liters)', 'en', 'metric')).toBe('2500 ml water (2.5 liters)');
    expect(renderIngredient('1 kg de espaldilla de cerdo, en trozos de 4 cm', 'es', 'us')).toBe('2 ¼ lb de espaldilla de cerdo, en trozos de 4 cm');
  });
  it('scales', () => {
    expect(renderIngredient('1 cup flour', 'en', 'us', 2)).toBe('2 cups flour');
  });
  it('understands Spanish units and localises labels', () => {
    expect(splitUnit('tazas de harina')?.unit).toBe('cup');
    expect(renderIngredient('2 tazas de harina', 'es', 'metric')).toBe('475 ml de harina');
  });
  it('renders structured ingredients and step tokens', () => {
    const ings = [{ ref: 'oil', qty: 1, unit: 'tbsp', name: 'oil' }];
    expect(renderStep('Heat {i:oil} to {t:350F}.', ings, 'en', 'metric')).toBe('Heat 15 ml to 177\u00b0C.');
    expect(renderStep('Heat {i:oil} to {t:350F}.', ings, 'en', 'us')).toBe('Heat 1 tbsp to 350\u00b0F.');
  });
  it('defaults: us customary only for us', () => {
    expect(defaultUnitSystem('us')).toBe('us');
    expect(defaultUnitSystem('mx')).toBe('metric');
  });
});

import { renderIngredient as _ri } from './render';
describe('metric output uses decimals, not fractions', () => {
  it('1 tsp -> 5 ml, 2.5 cups-ish litres stay decimal', () => {
    expect(_ri('1 teaspoon oregano', 'en', 'metric')).toBe('5 ml oregano');
    expect(_ri('1 cucharadita de orégano', 'es', 'metric')).toMatch(/^5 ml/);
  });
});

describe('structured rows keep localized wording', () => {
  it('es: spelled-out unit and "de"', () => {
    const e = { ref: 'sal', qty: 2, name: 'sal', unit: 'tsp', note: 'y más al gusto' } as any;
    expect(renderIngredient(e, 'es', 'us')).toBe('2 cucharaditas sal, y más al gusto'.replace('cucharaditas sal', 'cucharaditas de sal'));
    expect(renderIngredient(e, 'es', 'metric')).toBe('10 ml de sal, y más al gusto');
    expect(renderIngredient({ ref: 'o', qty: 1, name: 'orégano', unit: 'tsp' } as any, 'es', 'us')).toBe('1 cucharadita de orégano');
    expect(renderIngredient({ ref: 'm', qty: 800, name: 'maíz', unit: 'g' } as any, 'es', 'metric')).toBe('800 g de maíz');
  });
});

describe('step duration rendering', () => {
  it('renders {d:} tokens alongside temps and amount tokens', async () => {
    expect(renderStep('Bake at {t:350F} for {d:45m}.', [], 'en', 'us')).toBe('Bake at 350°F for 45 min.');
    expect(renderStep('Bake at {t:350F} for {d:45m}.', [], 'fr', 'metric')).toBe('Bake at 177°C for 45 min.');
  });
});

describe('dual-unit lines stay as written', () => {
  it('keeps "1.4 kg / 3 lb ..." verbatim instead of rewriting the decimal as a fraction', () => {
    expect(renderIngredient('1.4 kg / 3 lb de camotes (unos 4 grandes)', 'es', 'metric'))
      .toBe('1.4 kg / 3 lb de camotes (unos 4 grandes)');
    expect(renderIngredient('1.4 kg / 3 lb de camotes (unos 4 grandes)', 'en', 'us'))
      .toBe('1.4 kg / 3 lb de camotes (unos 4 grandes)');
    expect(renderIngredient('1.4 L / 6 tazas de caldo de res o pollo bajo en sodio', 'es', 'metric'))
      .toBe('1.4 L / 6 tazas de caldo de res o pollo bajo en sodio');
  });
  it('parses and preserves a decimal comma ("1,4 kg / 3 lb ...")', () => {
    expect(renderIngredient('1,4 kg / 3 lb de patates douces (environ 4 grosses)', 'fr', 'metric'))
      .toBe('1,4 kg / 3 lb de patates douces (environ 4 grosses)');
  });
});
