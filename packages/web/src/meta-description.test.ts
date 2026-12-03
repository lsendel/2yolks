import { describe, expect, it } from 'vitest';
import { META_DESCRIPTION_MAX, metaDescription } from './server';

describe('metaDescription', () => {
  it('leaves short text alone', () => {
    expect(metaDescription('Honest, ad-free recipes.')).toBe('Honest, ad-free recipes.');
  });
  it('trims long intros at a word boundary with an ellipsis', () => {
    const long = 'Un pavo abierto en mariposa con salmuera seca nocturna de sal y azúcar morena para lograr piel crujiente, mantequilla con hierbas bajo la piel y un glaseado de maple y soya aplicado con brocha al final.';
    const out = metaDescription(long);
    expect(out.length).toBeLessThanOrEqual(META_DESCRIPTION_MAX);
    expect(out.endsWith('…')).toBe(true);
    expect(long.startsWith(out.slice(0, -1))).toBe(true);
    expect(long.charAt(out.length - 1)).toBe(' ');
  });
  it('does not leave trailing punctuation before the ellipsis', () => {
    const out = metaDescription('word '.repeat(60) + 'end');
    expect(out).not.toMatch(/[\s,;:.\-]…$/);
  });
  it('collapses whitespace', () => {
    expect(metaDescription('a  b\n c')).toBe('a b c');
  });
});
