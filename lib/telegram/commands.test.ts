import { describe, expect, it } from 'vitest';
import {
  languageFromLocale,
  parseCommand,
  parseLanguage,
  parseRadiusKm,
} from './commands';

describe('parseCommand', () => {
  it('parses bot-suffixed commands and arguments', () => {
    expect(parseCommand('/language@travelseekbot en')).toEqual({
      name: 'language',
      args: ['en'],
    });
  });

  it('returns null for plain text', () => {
    expect(parseCommand('hello')).toBeNull();
  });
});

describe('parseLanguage', () => {
  it.each([
    ['en', 'en'],
    ['EN', 'en'],
    ['English', 'en'],
    ['ta', 'ta'],
    ['Tamil', 'ta'],
    ['தமிழ்', 'ta'],
  ] as const)('maps %s to %s', (raw, expected) => {
    expect(parseLanguage(raw)).toBe(expected);
  });

  it('returns null for unsupported or missing values', () => {
    expect(parseLanguage(undefined)).toBeNull();
    expect(parseLanguage('fr')).toBeNull();
  });
});

describe('languageFromLocale', () => {
  it('uses English for English locales and Tamil otherwise', () => {
    expect(languageFromLocale('en')).toBe('en');
    expect(languageFromLocale('en-US')).toBe('en');
    expect(languageFromLocale('ta')).toBe('ta');
    expect(languageFromLocale('hi')).toBe('ta');
    expect(languageFromLocale(undefined)).toBe('ta');
  });
});

describe('parseRadiusKm', () => {
  it('accepts the supported radius choices only', () => {
    expect(parseRadiusKm('15')).toBe(15000);
    expect(parseRadiusKm('12')).toBeNull();
    expect(parseRadiusKm(undefined)).toBeNull();
  });
});
