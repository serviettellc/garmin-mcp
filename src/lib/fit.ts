/**
 * Minimal FIT file writer for body-composition entries. Garmin Connect has no
 * JSON endpoint for a full body-composition reading; the scale uploads a FIT
 * "weight" file, so this builds one.
 *
 * Port of `FitEncoderWeight` from python-garminconnect (MIT, (c) Ron Klinkien).
 */

/** Seconds between the Unix epoch and the FIT epoch (1989-12-31T00:00:00Z). */
const FIT_EPOCH_OFFSET = 631_065_600;

interface BaseType {
  field: number;
  size: 1 | 2 | 4;
  /** Sentinel written when a field has no value. */
  invalid: number;
  max: number;
}

const ENUM: BaseType = { field: 0, size: 1, invalid: 0xff, max: 0xff };
const UINT8: BaseType = { field: 2, size: 1, invalid: 0xff, max: 0xff };
const UINT16: BaseType = { field: 132, size: 2, invalid: 0xffff, max: 0xffff };
const UINT32: BaseType = { field: 134, size: 4, invalid: 0xffff_ffff, max: 0xffff_ffff };
const UINT32Z: BaseType = { field: 140, size: 4, invalid: 0, max: 0xffff_ffff };

/** [field number, base type, value (undefined = "invalid"), scale] */
type Field = [number, BaseType, number | undefined, number | undefined];

const CRC_TABLE = [
  0x0000, 0xcc01, 0xd801, 0x1400, 0xf001, 0x3c00, 0x2800, 0xe401, 0xa001, 0x6c00, 0x7800, 0xb401, 0x5000, 0x9c01, 0x8801, 0x4400,
];

function crc16(bytes: Uint8Array): number {
  let crc = 0;
  for (const byte of bytes) {
    let tmp = CRC_TABLE[crc & 0xf]!;
    crc = (crc >> 4) & 0x0fff;
    crc = crc ^ tmp ^ CRC_TABLE[byte & 0xf]!;
    tmp = CRC_TABLE[crc & 0xf]!;
    crc = (crc >> 4) & 0x0fff;
    crc = crc ^ tmp ^ CRC_TABLE[(byte >> 4) & 0xf]!;
  }
  return crc;
}

class FitWriter {
  private readonly chunks: number[] = [];

  /** One definition record followed by its data record. */
  message(localType: number, globalNumber: number, fields: Field[]): void {
    // Definition: header (bit 6 set), reserved, little-endian architecture, global number, field count.
    this.chunks.push(0x40 | localType, 0, 0, globalNumber & 0xff, (globalNumber >> 8) & 0xff, fields.length);
    for (const [number, type] of fields) this.chunks.push(number, type.size, type.field);
    this.chunks.push(localType);
    for (const [, type, value, scale] of fields) {
      let raw = value === undefined ? type.invalid : Math.trunc(scale === undefined ? value : value * scale);
      if (!Number.isFinite(raw) || raw < 0 || raw > type.max) raw = type.invalid;
      for (let i = 0; i < type.size; i++) this.chunks.push((raw / 2 ** (8 * i)) & 0xff);
    }
  }

  finish(): Uint8Array<ArrayBuffer> {
    const dataSize = this.chunks.length;
    const out = new Uint8Array(12 + dataSize + 2);
    const view = new DataView(out.buffer);
    out[0] = 12; // header size
    out[1] = 16; // protocol version
    view.setUint16(2, 108, true); // profile version
    view.setUint32(4, dataSize, true);
    out.set([0x2e, 0x46, 0x49, 0x54], 8); // ".FIT"
    out.set(this.chunks, 12);
    view.setUint16(12 + dataSize, crc16(out.subarray(0, 12 + dataSize)), true);
    return out;
  }
}

export interface BodyComposition {
  /** Instant of the reading, milliseconds since the Unix epoch. */
  timestampMs: number;
  /** Kilograms. */
  weight: number;
  percentFat?: number;
  percentHydration?: number;
  visceralFatMass?: number;
  boneMass?: number;
  muscleMass?: number;
  basalMet?: number;
  activeMet?: number;
  physiqueRating?: number;
  metabolicAge?: number;
  visceralFatRating?: number;
  bmi?: number;
}

export function encodeWeightFit(entry: BodyComposition, createdMs = Date.now()): Uint8Array<ArrayBuffer> {
  const stamp = entry.timestampMs / 1000 - FIT_EPOCH_OFFSET;
  const writer = new FitWriter();

  // file_id (0): type 9 = weight
  writer.message(0, 0, [
    [3, UINT32Z, undefined, undefined],
    [4, UINT32, createdMs / 1000 - FIT_EPOCH_OFFSET, undefined],
    [1, UINT16, undefined, undefined],
    [2, UINT16, undefined, undefined],
    [5, UINT16, undefined, undefined],
    [0, ENUM, 9, undefined],
  ]);
  // file_creator (49)
  writer.message(1, 49, [
    [0, UINT16, undefined, undefined],
    [1, UINT8, undefined, undefined],
  ]);
  // device_info (23)
  writer.message(2, 23, [
    [253, UINT32, stamp, 1],
    [3, UINT32Z, undefined, 1],
    [7, UINT32, undefined, 1],
    [8, UINT32, undefined, undefined],
    [2, UINT16, undefined, 1],
    [4, UINT16, undefined, 1],
    [5, UINT16, undefined, 100],
    [10, UINT16, undefined, 256],
    [0, UINT8, undefined, 1],
    [1, UINT8, undefined, 1],
    [6, UINT8, undefined, 1],
    [11, UINT8, undefined, undefined],
  ]);
  // weight_scale (30)
  writer.message(3, 30, [
    [253, UINT32, stamp, 1],
    [0, UINT16, entry.weight, 100],
    [1, UINT16, entry.percentFat, 100],
    [2, UINT16, entry.percentHydration, 100],
    [3, UINT16, entry.visceralFatMass, 100],
    [4, UINT16, entry.boneMass, 100],
    [5, UINT16, entry.muscleMass, 100],
    [7, UINT16, entry.basalMet, 4],
    [9, UINT16, entry.activeMet, 4],
    [8, UINT8, entry.physiqueRating, 1],
    [10, UINT8, entry.metabolicAge, 1],
    [11, UINT8, entry.visceralFatRating, 1],
    [13, UINT16, entry.bmi, 10],
  ]);
  return writer.finish();
}
