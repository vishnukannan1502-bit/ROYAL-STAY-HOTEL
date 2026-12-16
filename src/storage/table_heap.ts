import { INVALID_PAGE_ID, PAGE_SIZE, Pager } from './pager.ts';
import type { ColumnDef, RID, Row, TableSchema, Value } from '../types.ts';

const SLOTTED_HEADER_SIZE = 16;
const SLOT_ENTRY_SIZE = 4;
const MAX_RECORD_SIZE = PAGE_SIZE - SLOTTED_HEADER_SIZE - SLOT_ENTRY_SIZE;

// Header offsets
const OFF_NEXT_PAGE = 0;
const OFF_PREV_PAGE = 4;
const OFF_SLOT_COUNT = 8;
const OFF_FREE_OFFSET = 10;
const OFF_LIVE_COUNT = 12;

export function serializeRow(schema: TableSchema, row: Row): Buffer {
  const cols = schema.columns;
  const bitmapSize = Math.ceil(cols.length / 8);
  const bitmap = Buffer.alloc(bitmapSize, 0);
  const parts: Buffer[] = [bitmap];

  for (let i = 0; i < cols.length; i++) {
    const col = cols[i];
    const val = row[col.name] ?? null;

    if (val === null || val === undefined) {
      bitmap[Math.floor(i / 8)] |= 1 << (i % 8);
      continue;
    }

    switch (col.type) {
      case 'INT': {
        const b = Buffer.allocUnsafe(8);
        b.writeBigInt64LE(BigInt(Math.trunc(Number(val))), 0);
        parts.push(b);
        break;
      }
      case 'FLOAT': {
        const b = Buffer.allocUnsafe(8);
        b.writeDoubleLE(Number(val), 0);
        parts.push(b);
        break;
      }
      case 'BOOLEAN': {
        const b = Buffer.allocUnsafe(1);
        b.writeUInt8(val ? 1 : 0, 0);
        parts.push(b);
        break;
      }
      case 'TEXT':
      case 'TIMESTAMP': {
        const strBuf = Buffer.from(String(val), 'utf8');
        const lenBuf = Buffer.allocUnsafe(4);
        lenBuf.writeUInt32LE(strBuf.length, 0);
        parts.push(lenBuf, strBuf);
        break;
      }
    }
  }

  return Buffer.concat(parts);
}

export function deserializeRow(schema: TableSchema, buf: Buffer): Row {
  const cols = schema.columns;
  const bitmapSize = Math.ceil(cols.length / 8);
  let offset = bitmapSize;
  const row: Row = {};

  for (let i = 0; i < cols.length; i++) {
    const col: ColumnDef = cols[i];
    const isNull = (buf[Math.floor(i / 8)] & (1 << (i % 8))) !== 0;

    if (isNull) {
      row[col.name] = null;
      continue;
    }

    let value: Value;
    switch (col.type) {
      case 'INT': {
        value = Number(buf.readBigInt64LE(offset));
        offset += 8;
        break;
      }
      case 'FLOAT': {
        value = buf.readDoubleLE(offset);
        offset += 8;
        break;
      }
      case 'BOOLEAN': {
        value = buf.readUInt8(offset) !== 0;
        offset += 1;
        break;
      }
      case 'TEXT':
      case 'TIMESTAMP': {
        const len = buf.readUInt32LE(offset);
        offset += 4;
        value = buf.toString('utf8', offset, offset + len);
        offset += len;
        break;
      }
    }
    row[col.name] = value;
  }

  return row;
}

export class TableHeap {
  private readonly pager: Pager;

  constructor(pager: Pager) {
    this.pager = pager;
  }

  private initSlottedPage(pageId: number, prevPageId: number, nextPageId: number): void {
    const buf = this.pager.readPage(pageId);
    buf.fill(0);
    buf.writeUInt32LE(nextPageId, OFF_NEXT_PAGE);
    buf.writeUInt32LE(prevPageId, OFF_PREV_PAGE);
    buf.writeUInt16LE(0, OFF_SLOT_COUNT);
    buf.writeUInt16LE(PAGE_SIZE, OFF_FREE_OFFSET);
    buf.writeUInt16LE(0, OFF_LIVE_COUNT);
    this.pager.markDirty(pageId);
  }

  private compactPage(buf: Buffer): void {
    const slotCount = buf.readUInt16LE(OFF_SLOT_COUNT);
    const records: Array<{ slotId: number; data: Buffer }> = [];

    for (let s = 0; s < slotCount; s++) {
      const slotPos = SLOTTED_HEADER_SIZE + s * SLOT_ENTRY_SIZE;
      const off = buf.readUInt16LE(slotPos);
      const len = buf.readUInt16LE(slotPos + 2);
      if (off !== 0 && len > 0) {
        records.push({
          slotId: s,
          data: Buffer.from(buf.subarray(off, off + len)),
        });
      }
    }

    let writeCursor = PAGE_SIZE;
    // Clear data area above slot directory
    const dirEnd = SLOTTED_HEADER_SIZE + slotCount * SLOT_ENTRY_SIZE;
    buf.fill(0, dirEnd, PAGE_SIZE);

    for (const rec of records) {
      writeCursor -= rec.data.length;
      rec.data.copy(buf, writeCursor);
      const slotPos = SLOTTED_HEADER_SIZE + rec.slotId * SLOT_ENTRY_SIZE;
      buf.writeUInt16LE(writeCursor, slotPos);
      buf.writeUInt16LE(rec.data.length, slotPos + 2);
    }

    buf.writeUInt16LE(writeCursor, OFF_FREE_OFFSET);
  }

  private tryInsertIntoPage(pageId: number, record: Buffer): number | null {
    const buf = this.pager.readPage(pageId);
    let slotCount = buf.readUInt16LE(OFF_SLOT_COUNT);
    let freeOffset = buf.readUInt16LE(OFF_FREE_OFFSET);

    // Check if there's an empty (deleted) slot we can reuse
    let reusableSlot = -1;
    for (let s = 0; s < slotCount; s++) {
      const slotPos = SLOTTED_HEADER_SIZE + s * SLOT_ENTRY_SIZE;
      const off = buf.readUInt16LE(slotPos);
      if (off === 0) {
        reusableSlot = s;
        break;
      }
    }

    const extraSlotBytes = reusableSlot === -1 ? SLOT_ENTRY_SIZE : 0;
    const dirEnd = SLOTTED_HEADER_SIZE + slotCount * SLOT_ENTRY_SIZE;
    let contiguousFree = freeOffset - dirEnd;

    if (contiguousFree < record.length + extraSlotBytes) {
      // Compact page to reclaim deleted tuple bytes and re-check
      this.compactPage(buf);
      freeOffset = buf.readUInt16LE(OFF_FREE_OFFSET);
      contiguousFree = freeOffset - dirEnd;
      if (contiguousFree < record.length + extraSlotBytes) {
        return null;
      }
    }

    const targetSlot = reusableSlot !== -1 ? reusableSlot : slotCount;
    if (reusableSlot === -1) {
      slotCount++;
      buf.writeUInt16LE(slotCount, OFF_SLOT_COUNT);
    }

    const newRecordOffset = freeOffset - record.length;
    record.copy(buf, newRecordOffset);
    buf.writeUInt16LE(newRecordOffset, OFF_FREE_OFFSET);

    const slotPos = SLOTTED_HEADER_SIZE + targetSlot * SLOT_ENTRY_SIZE;
    buf.writeUInt16LE(newRecordOffset, slotPos);
    buf.writeUInt16LE(record.length, slotPos + 2);

    const liveCount = buf.readUInt16LE(OFF_LIVE_COUNT);
    buf.writeUInt16LE(liveCount + 1, OFF_LIVE_COUNT);
    this.pager.markDirty(pageId);

    return targetSlot;
  }

  insertRow(schema: TableSchema, row: Row): RID {
    const record = serializeRow(schema, row);
    if (record.length > MAX_RECORD_SIZE) {
      throw new Error(
        `Row size (${record.length} bytes) exceeds maximum page record capacity (${MAX_RECORD_SIZE} bytes)`
      );
    }

    // Try last page first (fast append path)
    if (schema.lastPageId !== INVALID_PAGE_ID) {
      const slotId = this.tryInsertIntoPage(schema.lastPageId, record);
      if (slotId !== null) {
        schema.rowCount++;
        return { pageId: schema.lastPageId, slotId };
      }
    }

    // Scan existing pages in case earlier pages have freed space
    let current = schema.firstPageId;
    while (current !== INVALID_PAGE_ID) {
      if (current !== schema.lastPageId) {
        const slotId = this.tryInsertIntoPage(current, record);
        if (slotId !== null) {
          schema.rowCount++;
          return { pageId: current, slotId };
        }
      }
      const buf = this.pager.readPage(current);
      current = buf.readUInt32LE(OFF_NEXT_PAGE);
    }

    // Allocate a new slotted page and append to table page chain
    const newPageId = this.pager.allocatePage();
    this.initSlottedPage(newPageId, schema.lastPageId, INVALID_PAGE_ID);

    if (schema.firstPageId === INVALID_PAGE_ID) {
      schema.firstPageId = newPageId;
    } else if (schema.lastPageId !== INVALID_PAGE_ID) {
      const prevBuf = this.pager.readPage(schema.lastPageId);
      prevBuf.writeUInt32LE(newPageId, OFF_NEXT_PAGE);
      this.pager.markDirty(schema.lastPageId);
    }
    schema.lastPageId = newPageId;

    const slotId = this.tryInsertIntoPage(newPageId, record);
    if (slotId === null) {
      throw new Error('Failed to insert row into newly allocated page');
    }
    schema.rowCount++;
    return { pageId: newPageId, slotId };
  }

  getRow(schema: TableSchema, rid: RID): Row | null {
    const buf = this.pager.readPage(rid.pageId);
    const slotCount = buf.readUInt16LE(OFF_SLOT_COUNT);
    if (rid.slotId < 0 || rid.slotId >= slotCount) {
      return null;
    }

    const slotPos = SLOTTED_HEADER_SIZE + rid.slotId * SLOT_ENTRY_SIZE;
    const off = buf.readUInt16LE(slotPos);
    const len = buf.readUInt16LE(slotPos + 2);
    if (off === 0 || len === 0) {
      return null;
    }

    return deserializeRow(schema, buf.subarray(off, off + len));
  }

  deleteRow(schema: TableSchema, rid: RID): Row | null {
    const buf = this.pager.readPage(rid.pageId);
    const slotCount = buf.readUInt16LE(OFF_SLOT_COUNT);
    if (rid.slotId < 0 || rid.slotId >= slotCount) {
      return null;
    }

    const slotPos = SLOTTED_HEADER_SIZE + rid.slotId * SLOT_ENTRY_SIZE;
    const off = buf.readUInt16LE(slotPos);
    const len = buf.readUInt16LE(slotPos + 2);
    if (off === 0 || len === 0) {
      return null;
    }

    const oldRow = deserializeRow(schema, buf.subarray(off, off + len));
    buf.writeUInt16LE(0, slotPos);
    buf.writeUInt16LE(0, slotPos + 2);

    const liveCount = buf.readUInt16LE(OFF_LIVE_COUNT);
    if (liveCount > 0) {
      buf.writeUInt16LE(liveCount - 1, OFF_LIVE_COUNT);
    }
    if (schema.rowCount > 0) {
      schema.rowCount--;
    }

    this.pager.markDirty(rid.pageId);
    return oldRow;
  }

  updateRow(schema: TableSchema, rid: RID, newRow: Row): { rid: RID; oldRow: Row } {
    const newRecord = serializeRow(schema, newRow);
    if (newRecord.length > MAX_RECORD_SIZE) {
      throw new Error(
        `Updated row size (${newRecord.length} bytes) exceeds maximum page record capacity (${MAX_RECORD_SIZE} bytes)`
      );
    }

    const buf = this.pager.readPage(rid.pageId);
    const slotCount = buf.readUInt16LE(OFF_SLOT_COUNT);
    if (rid.slotId < 0 || rid.slotId >= slotCount) {
      throw new Error(`Invalid RID ${rid.pageId}:${rid.slotId}`);
    }

    const slotPos = SLOTTED_HEADER_SIZE + rid.slotId * SLOT_ENTRY_SIZE;
    const off = buf.readUInt16LE(slotPos);
    const oldLen = buf.readUInt16LE(slotPos + 2);
    if (off === 0 || oldLen === 0) {
      throw new Error(`Cannot update deleted RID ${rid.pageId}:${rid.slotId}`);
    }

    const oldRow = deserializeRow(schema, buf.subarray(off, off + oldLen));

    // In-place overwrite if new record fits within existing allocation
    if (newRecord.length <= oldLen) {
      newRecord.copy(buf, off);
      buf.writeUInt16LE(newRecord.length, slotPos + 2);
      this.pager.markDirty(rid.pageId);
      return { rid, oldRow };
    }

    // Otherwise delete and re-insert
    this.deleteRow(schema, rid);
    const newRid = this.insertRow(schema, newRow);
    return { rid: newRid, oldRow };
  }

  *scan(schema: TableSchema): Generator<{ rid: RID; row: Row }> {
    let current = schema.firstPageId;
    while (current !== INVALID_PAGE_ID) {
      const buf = this.pager.readPage(current);
      const nextPageId = buf.readUInt32LE(OFF_NEXT_PAGE);
      const slotCount = buf.readUInt16LE(OFF_SLOT_COUNT);

      for (let s = 0; s < slotCount; s++) {
        const slotPos = SLOTTED_HEADER_SIZE + s * SLOT_ENTRY_SIZE;
        const off = buf.readUInt16LE(slotPos);
        const len = buf.readUInt16LE(slotPos + 2);
        if (off !== 0 && len > 0) {
          const row = deserializeRow(schema, buf.subarray(off, off + len));
          yield { rid: { pageId: current, slotId: s }, row };
        }
      }

      current = nextPageId;
    }
  }

  countPages(schema: TableSchema): number {
    let count = 0;
    let current = schema.firstPageId;
    while (current !== INVALID_PAGE_ID) {
      count++;
      const buf = this.pager.readPage(current);
      current = buf.readUInt32LE(OFF_NEXT_PAGE);
    }
    return count;
  }

  dropTablePages(schema: TableSchema): void {
    let current = schema.firstPageId;
    while (current !== INVALID_PAGE_ID) {
      const buf = this.pager.readPage(current);
      const next = buf.readUInt32LE(OFF_NEXT_PAGE);
      this.pager.freePage(current);
      current = next;
    }
    schema.firstPageId = INVALID_PAGE_ID;
    schema.lastPageId = INVALID_PAGE_ID;
    schema.rowCount = 0;
  }
}
