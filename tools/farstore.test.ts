import assert from 'node:assert/strict';
import { test } from 'node:test';

import { cellAt, decode, encode, PAGE_BYTES, pageOf } from './farstore.ts';

const bytes = (s: string) => new TextEncoder().encode(s);

test('a page round-trips through its symbols, odd lengths included', () => {
  for (const text of ['', 'a', 'goo', 'x'.repeat(1001)]) {
    const r = decode('k', encode('k', bytes(text)));
    assert.ok(r.ok);
    assert.equal(new TextDecoder().decode(r.data), text);
  }
});

test('every symbol fits a 16-bit block', () => {
  assert.ok(encode('k', new Uint8Array(PAGE_BYTES).fill(255)).every((s) => s >= 0 && s <= 0xffff));
  assert.throws(() => encode('k', new Uint8Array(PAGE_BYTES + 1)));
});

test('damage, another key, or nothing at all is reported, never returned as data', () => {
  const sym = encode('k', bytes('the research log'));
  const hurt = [...sym];
  hurt[10] = hurt[10]! ^ 1;
  assert.deepEqual(decode('k', hurt), { ok: false, why: 'checksum failed: the page is damaged' });
  assert.equal((decode('other', sym) as { why: string }).why, 'the page belongs to another key');
  assert.equal((decode('k', Array(4096).fill(0)) as { why: string }).why, 'no page here (magic does not match)');
});

test('every page sits below 2^24, where block coordinates are exact', () => {
  for (let p = 0; p < 64 * 64; p += 1) {
    const far = cellAt(p, 4095);
    assert.ok(far.x < 16_777_216 && far.z < 16_777_216, `page ${p}`);
  }
  assert.ok(pageOf('anything') >= 0 && pageOf('anything') < 4096);
});
