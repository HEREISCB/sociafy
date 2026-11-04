import { describe, it, expect } from 'vitest';
import { errorHead, isOutOfCredit } from './piapi';

// The shape PiAPI returned on 3 Nov 2026 (trimmed): the reason comes last, after
// the echoed request, ~1.6KB in. We keep 500 chars, so it has to be lifted.
const OUT_OF_CREDIT = JSON.stringify({
  code: 500,
  data: {
    task_id: '2ddc21ea',
    model: 'seedance',
    input: { prompt: 'x'.repeat(1_400) },
    error: { code: 10002, raw_message: '', message: 'Insufficient credits.', detail: null },
  },
  message: 'failed to create task',
});

describe('PiAPI error strings', () => {
  it('lifts the reason to the front, so the 500-char cut keeps it', () => {
    const msg = `piapi_500: ${errorHead(OUT_OF_CREDIT)}${OUT_OF_CREDIT.slice(0, 500)}`;
    expect(msg.startsWith('piapi_500: [10002 Insufficient credits.]')).toBe(true);
    expect(isOutOfCredit(msg)).toBe(true);
  });

  it('adds nothing for a body that is not JSON or carries no error', () => {
    expect(errorHead('<html>502 Bad Gateway</html>')).toBe('');
    expect(errorHead('{"code":200,"data":{}}')).toBe('');
  });

  it('does not call an ordinary rejection out-of-credit', () => {
    expect(isOutOfCredit('piapi_400: [10001 invalid prompt] {}')).toBe(false);
    expect(isOutOfCredit('piapi_500: {"message":"internal"}')).toBe(false);
  });
});
