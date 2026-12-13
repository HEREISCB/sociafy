import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// The guide restates rules from docs/api.md. If the reference stops saying one
// of these, the guide is giving wrong advice about money — fail loudly.
const root = path.resolve(__dirname, '../../..');
const doc = fs.readFileSync(path.join(root, 'docs/api.md'), 'utf8').replace(/\s+/g, ' ');
const page = fs.readFileSync(path.join(__dirname, 'page.tsx'), 'utf8');

describe('idempotent-retries guide agrees with the API reference', () => {
  it.each([
    'A failed job *keeps* its key',
    'A failed attempt *releases* its key',
    'Same key, different body** → the original result',
    '3 immediately, then 1 per 100 s',
    'carries **no** `Retry-After`',
    '`generation_failed` | Generation started and did not produce a usable clip',
    'Please do not poll faster than once a second',
    'one job can overshoot the cap by its own cost',
  ])('reference still says: %s', (rule) => {
    expect(doc).toContain(rule);
  });

  it('is signed, canonical and linked from the reference and sitemap', () => {
    expect(page).toContain("url: 'https://chaitanya.velino.ai/'");
    expect(page).toContain("canonical: PATH");
    expect(fs.readFileSync(path.join(root, 'app/sitemap.ts'), 'utf8')).toContain('/developers/idempotent-retries');
    expect(fs.readFileSync(path.join(root, 'app/developers/reference/page.tsx'), 'utf8')).toContain('/developers/idempotent-retries');
  });
});
