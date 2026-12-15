import { describe, expect, it } from 'vitest';
import { shouldRunAutocompleteSearch } from './autocomplete';

describe('one-character autocomplete threshold', () => {
  it('does not search for an empty or whitespace-only query', () => {
    expect(shouldRunAutocompleteSearch('')).toBe(false);
    expect(shouldRunAutocompleteSearch('   ')).toBe(false);
  });

  it('starts searching as soon as the first non-whitespace character is entered', () => {
    expect(shouldRunAutocompleteSearch('P')).toBe(true);
    expect(shouldRunAutocompleteSearch('ب')).toBe(true);
    expect(shouldRunAutocompleteSearch('Pa')).toBe(true);
  });
});
