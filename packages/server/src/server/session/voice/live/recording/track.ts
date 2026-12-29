import { type AdpcmState, decodeAdpcm, encodeAdpcm } from "./adpcm.js";

/**
 * One side of a call: the audio chunks as they came, each with the time it came at. Silence between
 * chunks takes no room, and a late chunk is visible as one.
 *
 * File: "PVA1", u32 sample rate, then per chunk u32 ms since the call began, u16 samples, u16 turn
 * of the voice model (0 for the microphone), i16 predictor, u8 step index, u8 unused, and the
 * samples as IMA ADPCM. All little-endian.
 */
const MAGIC = "PVA1";
const FILE_HEADER_BYTES = 8;
const CHUNK_HEADER_BYTES = 12;
const MAX_CHUNK_SAMPLES = 0xffff;

export interface TrackChunk {
  atMs: number;
  turn: number;
  samples: Int16Array;
}

export class TrackWriter {
  private readonly state: AdpcmState = { predictor: 0, index: 0 };
  readonly header: Buffer;

  constructor(rate: number) {
    this.header = Buffer.alloc(FILE_HEADER_BYTES);
    this.header.write(MAGIC, "latin1");
    this.header.writeUInt32LE(rate, 4);
  }

  encode(pcm: Buffer, atMs: number, turn: number): Buffer {
    const parts: Buffer[] = [];
    for (let from = 0; from < pcm.length; from += MAX_CHUNK_SAMPLES * 2) {
      const piece = pcm.subarray(from, from + MAX_CHUNK_SAMPLES * 2);
      const count = piece.length >> 1;
      const out = Buffer.alloc(CHUNK_HEADER_BYTES + ((count + 1) >> 1));
      out.writeUInt32LE(Math.max(0, Math.round(atMs)), 0);
      out.writeUInt16LE(count, 4);
      out.writeUInt16LE(turn & 0xffff, 6);
      out.writeInt16LE(this.state.predictor, 8);
      out.writeUInt8(this.state.index, 10);
      encodeAdpcm(piece, this.state, out, CHUNK_HEADER_BYTES);
      parts.push(out);
    }
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts);
  }
}

/** Reads what is there; a chunk cut off by a crash is left out. */
export function readTrack(file: Buffer): { rate: number; chunks: TrackChunk[] } {
  if (file.toString("latin1", 0, 4) !== MAGIC) throw new Error("Not a voice call recording");
  const chunks: TrackChunk[] = [];
  let at = FILE_HEADER_BYTES;
  while (at + CHUNK_HEADER_BYTES <= file.length) {
    const count = file.readUInt16LE(at + 4);
    const end = at + CHUNK_HEADER_BYTES + ((count + 1) >> 1);
    if (end > file.length) break;
    chunks.push({
      atMs: file.readUInt32LE(at),
      turn: file.readUInt16LE(at + 6),
      samples: decodeAdpcm(file.subarray(at + CHUNK_HEADER_BYTES, end), count, {
        predictor: file.readInt16LE(at + 8),
        index: file.readUInt8(at + 10),
      }),
    });
    at = end;
  }
  return { rate: file.readUInt32LE(4), chunks };
}
