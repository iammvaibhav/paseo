/**
 * IMA ADPCM, mono: 4 bits a sample instead of 16. It costs a few microseconds a chunk, needs no
 * library, and every chunk decodes by itself, so a call that ends in a crash is readable to there.
 */
const STEPS = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73,
  80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494,
  544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499,
  2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487,
  12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
];
const INDEX_CHANGE = [-1, -1, -1, -1, 2, 4, 6, 8];

export interface AdpcmState {
  predictor: number;
  index: number;
}

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

function apply(state: AdpcmState, code: number): void {
  const step = STEPS[state.index]!;
  let change = step >> 3;
  if (code & 4) change += step;
  if (code & 2) change += step >> 1;
  if (code & 1) change += step >> 2;
  state.predictor = clamp(state.predictor + (code & 8 ? -change : change), -32_768, 32_767);
  state.index = clamp(state.index + INDEX_CHANGE[code & 7]!, 0, STEPS.length - 1);
}

/** Writes the samples of `pcm` (16-bit little-endian) to `out` from `offset`; `state` goes on. */
export function encodeAdpcm(pcm: Buffer, state: AdpcmState, out: Buffer, offset: number): void {
  const count = pcm.length >> 1;
  for (let i = 0; i < count; i++) {
    const step = STEPS[state.index]!;
    let diff = pcm.readInt16LE(i * 2) - state.predictor;
    let code = 0;
    if (diff < 0) {
      code = 8;
      diff = -diff;
    }
    if (diff >= step) {
      code |= 4;
      diff -= step;
    }
    if (diff >= step >> 1) {
      code |= 2;
      diff -= step >> 1;
    }
    if (diff >= step >> 2) code |= 1;
    apply(state, code);
    const at = offset + (i >> 1);
    out[at] = i & 1 ? out[at]! | (code << 4) : code;
  }
}

export function decodeAdpcm(data: Buffer, count: number, start: AdpcmState): Int16Array {
  const state = { ...start };
  const samples = new Int16Array(count);
  for (let i = 0; i < count; i++) {
    const byte = data[i >> 1]!;
    apply(state, i & 1 ? byte >> 4 : byte & 15);
    samples[i] = state.predictor;
  }
  return samples;
}
