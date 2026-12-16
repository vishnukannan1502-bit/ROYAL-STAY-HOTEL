import fs from 'node:fs';
import path from 'node:path';
import type { RID, Row, TableSchema } from '../types.ts';

export type WalRecordType =
  | 'BEGIN'
  | 'INSERT'
  | 'UPDATE'
  | 'DELETE'
  | 'DDL_CREATE_TABLE'
  | 'DDL_DROP_TABLE'
  | 'DDL_ALTER_TABLE'
  | 'DDL_CREATE_INDEX'
  | 'DDL_DROP_INDEX'
  | 'COMMIT'
  | 'ABORT'
  | 'CHECKPOINT';

export interface WalRecord {
  lsn: number;
  txId: number;
  type: WalRecordType;
  tableName?: string;
  rid?: RID;
  beforeRow?: Row;
  afterRow?: Row;
  schemaSnapshot?: TableSchema;
  timestamp: string;
}

// Standard IEEE 802.3 CRC32 table
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export class WriteAheadLog {
  private readonly filePath: string;
  private fd: number;
  private nextLsn = 1;

  constructor(filePath: string) {
    this.filePath = filePath;
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const exists = fs.existsSync(filePath);
    this.fd = fs.openSync(filePath, exists ? 'r+' : 'w+');
    if (exists) {
      const existing = this.readAllRecords();
      if (existing.length > 0) {
        this.nextLsn = existing[existing.length - 1].lsn + 1;
      }
    }
  }

  append(record: Omit<WalRecord, 'lsn' | 'timestamp'>, sync = false): WalRecord {
    const full: WalRecord = {
      ...record,
      lsn: this.nextLsn++,
      timestamp: new Date().toISOString(),
    };
    const payload = Buffer.from(JSON.stringify(full), 'utf8');
    const checksum = crc32(payload);

    // Frame: [uint32 length][uint32 crc32][payload bytes]
    const frame = Buffer.allocUnsafe(8 + payload.length);
    frame.writeUInt32LE(payload.length, 0);
    frame.writeUInt32LE(checksum, 4);
    payload.copy(frame, 8);

    const stat = fs.fstatSync(this.fd);
    fs.writeSync(this.fd, frame, 0, frame.length, stat.size);
    if (sync) {
      fs.fsyncSync(this.fd);
    }
    return full;
  }

  flush(): void {
    fs.fsyncSync(this.fd);
  }

  readAllRecords(): WalRecord[] {
    const stat = fs.fstatSync(this.fd);
    if (stat.size === 0) return [];

    const data = Buffer.alloc(stat.size);
    fs.readSync(this.fd, data, 0, stat.size, 0);

    const records: WalRecord[] = [];
    let offset = 0;
    while (offset + 8 <= data.length) {
      const len = data.readUInt32LE(offset);
      const expectedCrc = data.readUInt32LE(offset + 4);
      offset += 8;

      if (len === 0 || offset + len > data.length) {
        // Truncated tail frame (simulated crash mid-write) — stop cleanly
        break;
      }

      const payload = data.subarray(offset, offset + len);
      const actualCrc = crc32(payload);
      if (actualCrc !== expectedCrc) {
        // Corrupted frame — stop recovery scan at last valid record
        break;
      }

      try {
        const parsed = JSON.parse(payload.toString('utf8')) as WalRecord;
        records.push(parsed);
      } catch {
        break;
      }
      offset += len;
    }

    return records;
  }

  truncate(): void {
    fs.ftruncateSync(this.fd, 0);
    fs.fsyncSync(this.fd);
  }

  getSizeBytes(): number {
    try {
      return fs.fstatSync(this.fd).size;
    } catch {
      return 0;
    }
  }

  close(): void {
    fs.fsyncSync(this.fd);
    fs.closeSync(this.fd);
  }
}
