import { isJsonBody } from './github.service.js';

describe('isJsonBody', () => {
  it('parses GitHub API JSON', () => {
    expect(isJsonBody('application/json; charset=utf-8')).toBe(true);
    expect(isJsonBody('application/vnd.github+json')).toBe(true);
  });
  it('keeps raw file reads as text, even though the media type says json', () => {
    // poof.yaml read with Accept: application/vnd.github.raw+json (the Publish pilot's first failure)
    expect(isJsonBody('application/vnd.github.raw+json; charset=utf-8')).toBe(false);
    expect(isJsonBody('text/plain; charset=utf-8')).toBe(false);
    expect(isJsonBody(null)).toBe(false);
  });
});
