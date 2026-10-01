/**
 * farstore -- the firmware model, v0: state kept as blocks in the far lands, read on demand.
 *
 * A prototype of the paged-world-state technique (docs/TECHNIQUES.md), driven from the test server
 * through reflection so it can be tried on a device with no pack change. Every assumption it makes is
 * a row measured on an iPad on 2026-10-01:
 *
 *   storage.region.loads_without_a_player      far chunks load by ticking area, no player needed
 *   storage.block.exact_at_extreme_coordinates exact below 2^24; aliases past it -- so stay below
 *   storage.block.state_permutation_bits       16 bits a block, from probe_states_4x16
 *   storage.block.permutations_round_trip_exactly
 *
 * LAYOUT
 *   region   x, z from 16,000,000: deep in the far lands, safely under 2^24 = 16,777,216
 *   page n   the chunk-aligned 16x16x16 cube at (X0 + 16*(n % 64), Y0, Z0 + 16*floor(n / 64))
 *   cell i   x = i % 16, z = floor(i / 16) % 16, y = floor(i / 256)    (4,096 cells, 16 bits each)
 *   header   cells 0..7: magic, version, keyHash hi/lo, length hi/lo (bytes), crc32 hi/lo
 *   body     cells 8..: the bytes, two to a cell, big end first
 *
 * WRITES ARE BODY FIRST, HEADER LAST, so a page interrupted mid-write has a stale or missing header
 * and reads as absent rather than as half of something. Reads check magic, key and CRC; anything that
 * does not check out is reported, never returned as data.
 */

import { createHash } from 'node:crypto';

import type { Director, Step } from './director.ts';

export const BLOCK = 'bedshock:probe_states_4x16';
const STATE = (i: number) => `bedshock:d${i}`;
const X0 = 16_000_000;
const Z0 = 16_000_000;
const Y0 = -63; // just above the bedrock floor, out of everyone's way
const CELLS = 4096;
const HEADER = 8;
const MAGIC = 0xb5d0;
const VERSION = 1;
/** Bytes a page can hold: (4096 - 8) cells x 2 bytes. */
export const PAGE_BYTES = (CELLS - HEADER) * 2;
/** Cells per write request: keeps each program a reasonable size on the wire. */
const BATCH = 160;
/**
 * Cells per READ request. Packs to 0.1.4 send back at most 50 objects in a list, so a read of 160
 * cells silently returned 50 and every later cell slid down -- caught by the CRC on the first run,
 * which refused the misread rather than return it.
 */
const READ_BATCH = 50;

export interface Vec {
  x: number;
  y: number;
  z: number;
}

const hash32 = (s: string) => createHash('sha256').update(s).digest().readUInt32BE(0);

function crc32(buf: Uint8Array): number {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

/** The page a key lives on. v0: one page per key, by hash; a collision is detected, not resolved. */
export const pageOf = (key: string) => hash32(key) % (64 * 64);

export function cellAt(page: number, i: number): Vec {
  const px = X0 + 16 * (page % 64);
  const pz = Z0 + 16 * Math.floor(page / 64);
  return { x: px + (i % 16), y: Y0 + Math.floor(i / 256), z: pz + (Math.floor(i / 16) % 16) };
}

/** A 16-bit symbol as the four nibble states of the 4x16 block. */
const states = (sym: number) => Object.fromEntries([0, 1, 2, 3].map((d) => [STATE(d), (sym >> (4 * d)) & 15]));
const symbolOf = (st: Record<string, unknown> | null | undefined) =>
  st ? [0, 1, 2, 3].reduce((n, d) => n | ((Number(st[STATE(d)]) & 15) << (4 * d)), 0) : -1;

/** The symbols a page holds for `data` under `key`, header included. */
export function encode(key: string, data: Uint8Array): number[] {
  if (data.length > PAGE_BYTES) throw new Error(`${data.length} bytes is more than a page (${PAGE_BYTES})`);
  const kh = hash32(key), crc = crc32(data);
  const header = [MAGIC, VERSION, kh >>> 16, kh & 0xffff, data.length >>> 16, data.length & 0xffff, crc >>> 16, crc & 0xffff];
  const body: number[] = [];
  for (let i = 0; i < data.length; i += 2) body.push((data[i]! << 8) | (data[i + 1] ?? 0));
  return [...header, ...body];
}

export type Decoded = { ok: true; data: Uint8Array } | { ok: false; why: string };

export function decode(key: string, symbols: number[]): Decoded {
  const [magic, version, khHi, khLo, lenHi, lenLo, crcHi, crcLo] = symbols;
  if (magic !== MAGIC) return { ok: false, why: 'no page here (magic does not match)' };
  if (version !== VERSION) return { ok: false, why: `page format ${version}, expected ${VERSION}` };
  if ((((khHi! << 16) | khLo!) >>> 0) !== hash32(key)) return { ok: false, why: 'the page belongs to another key' };
  const length = ((lenHi! << 16) | lenLo!) >>> 0;
  const data = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    const sym = symbols[HEADER + (i >> 1)]!;
    data[i] = i % 2 === 0 ? sym >> 8 : sym & 0xff;
  }
  const want = ((crcHi! << 16) | crcLo!) >>> 0;
  return crc32(data) === want ? { ok: true, data } : { ok: false, why: 'checksum failed: the page is damaged' };
}

// --- on the device ---------------------------------------------------------------------------------

async function withPage<T>(d: Director, page: number, act: () => Promise<T>): Promise<T> {
  const name = `bedshock_page_${page}`;
  const a = cellAt(page, 0), b = cellAt(page, CELLS - 1);
  await d.tickingArea(name, a, b);
  try {
    return await act();
  } finally {
    await d.call('world.tickingAreaManager.removeTickingArea', [name]).catch(() => {});
  }
}

async function writeCells(d: Director, page: number, from: number, symbols: number[]): Promise<void> {
  for (let s = 0; s < symbols.length; s += BATCH) {
    const steps: Step[] = [];
    const resolved = new Map<number, number>();
    symbols.slice(s, s + BATCH).forEach((sym, k) => {
      if (!resolved.has(sym)) {
        resolved.set(sym, steps.length);
        steps.push({ call: ['mc', 'BlockPermutation', 'resolve'], args: [BLOCK, states(sym)] });
      }
      steps.push({ call: ['player', 'dimension', 'setBlockPermutation'], args: [cellAt(page, from + s + k), { $: resolved.get(sym)! }] });
    });
    await d.program(steps);
  }
}

export async function readCells(d: Director, page: number, from: number, count: number): Promise<number[]> {
  const out: number[] = [];
  for (let s = 0; s < count; s += READ_BATCH) {
    const n = Math.min(READ_BATCH, count - s);
    const steps: Step[] = [];
    const refs: { $: number }[] = [];
    for (let k = 0; k < n; k++) {
      steps.push({ call: ['player', 'dimension', 'getBlock'], args: [cellAt(page, from + s + k)] });
      steps.push({ call: [`$${steps.length - 1}`, 'permutation', 'getAllStates'] });
      refs.push({ $: steps.length - 1 });
    }
    // The program answers its last step, so gather every reading into one array on the device.
    steps.push({ call: ['player', 'getTags'] }, { get: [`$${steps.length}`, 'constructor'] });
    steps.push({ call: [`$${steps.length - 1}`, 'of'], args: refs });
    const got = (await d.program(steps)) as (Record<string, unknown> | null)[];
    if (got.length !== n) throw new Error(`asked for ${n} cells, the device answered ${got.length}`);
    out.push(...got.map(symbolOf));
  }
  return out;
}

export async function put(d: Director, key: string, data: Uint8Array): Promise<{ page: number; cells: number }> {
  const page = pageOf(key);
  const symbols = encode(key, data);
  await withPage(d, page, async () => {
    // Body first, header last: an interrupted write leaves no header claiming a whole page.
    await writeCells(d, page, HEADER, symbols.slice(HEADER));
    await writeCells(d, page, 0, symbols.slice(0, HEADER));
  });
  return { page, cells: symbols.length };
}

export async function get(d: Director, key: string): Promise<Decoded & { page: number }> {
  const page = pageOf(key);
  return withPage(d, page, async () => {
    const header = await readCells(d, page, 0, HEADER);
    const pre = decode(key, [...header, ...Array(CELLS).fill(0)]);
    if (!pre.ok && !pre.why.startsWith('checksum')) return { ...pre, page };
    const length = ((header[4]! << 16) | header[5]!) >>> 0;
    const body = await readCells(d, page, HEADER, Math.ceil(length / 2));
    return { ...decode(key, [...header, ...body]), page };
  });
}
