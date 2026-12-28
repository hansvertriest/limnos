import { describe, expect, it } from 'vitest';
import { parseSubjectKey, subjectFolder, subjectKey, subjectOfFolder } from './ui-api-contract.js';

describe('review subject keys', () => {
  it('keeps a PR key exactly as today, and its folder too', () => {
    expect(subjectKey({ kind: 'pr', pr: 'auth:2' })).toBe('auth:2');
    expect(parseSubjectKey('auth:2')).toEqual({ kind: 'pr', pr: 'auth:2' });
    expect(subjectFolder({ kind: 'pr', pr: 'web/app:2' })).toEqual(['web%2Fapp%3A2']);
    expect(subjectOfFolder(['web%2Fapp%3A2'])).toEqual({ kind: 'pr', pr: 'web/app:2' });
  });

  it('keys a step as ~steps/<storage path>, its folder as one encoded segment under ~steps', () => {
    const step = { kind: 'step', path: 'build/02-auth-api/implement' } as const;
    expect(subjectKey(step)).toBe('~steps/build/02-auth-api/implement');
    expect(parseSubjectKey('~steps/build/02-auth-api/implement')).toEqual(step);
    expect(subjectFolder(step)).toEqual(['~steps', 'build%2F02-auth-api%2Fimplement']);
    expect(subjectOfFolder(['~steps', 'build%2F02-auth-api%2Fimplement'])).toEqual(step);
  });

  it('names no subject for an empty key, a bare ~steps, or another folder', () => {
    expect(parseSubjectKey('')).toBeUndefined();
    expect(parseSubjectKey('~steps/')).toBeUndefined();
    expect(parseSubjectKey('~other')).toBeUndefined();
    expect(subjectOfFolder(['~steps'])).toBeUndefined();
    expect(subjectOfFolder(['auth', 'dyffle'])).toBeUndefined();
    expect(subjectOfFolder(['%E0%A4%A'])).toBeUndefined();
  });
});
