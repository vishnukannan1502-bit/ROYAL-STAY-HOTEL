import fs from 'node:fs';
import path from 'node:path';

export const PAGE_SIZE = 4096;
export const INVALID_PAGE_ID = 0xffffffff;
const MAGIC = 'STRATA01';

// Page 0 header offsets
const OFF_MAGIC = 0; // 8 bytes
const OFF_PAGE_SIZE = 8; // uint32
const OFF_TOTAL_PAGES = 12; // uint32
const OFF_FREE_HEAD = 16; // uint32
const OFF_CATALOG_PAGE = 20; // uint32

interface BufferFrame {
  pageId: number;
  data: Buffer;
  dirty: boolean;
  pinCount: number;
}

export interface PagerMetrics {
  totalPages: number;
  bufferPoolSize: number;
  bufferPoolCapacity: number;
  pagesRead: number;
  pagesWritten: number;
  cacheHits: number;
  cacheMisses: number;
}

export class Pager {
  private readonly filePath: string;
  private fd: number;
  private readonly capacity: number;
  // Map preserves insertion order; we delete + re-insert on access for O(1) LRU
  private readonly pool = new Map<number, BufferFrame>();

  private totalPages = 1;
  private freeHead = INVALID_PAGE_ID;
  private catalogPageId = INVALID_PAGE_ID;

  private pagesRead = 0;
  private pagesWritten = 0;
  private cacheHits = 0;
  private cacheMisses = 0;

  constructor(filePath: string, bufferPoolCapacity = 256) {
    this.filePath = filePath;
    this.capacity = Math.max(8, bufferPoolCapacity);

    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const exists = fs.existsSync(filePath) && fs.statSync(filePath).size >= PAGE_SIZE;
    this.fd = fs.openSync(filePath, exists ? 'r+' : 'w+');

    if (exists) {
      this.loadHeader();
    } else {
      this.initNewFile();
    }
  }

  private initNewFile(): void {
    const header = Buffer.alloc(PAGE_SIZE, 0);
    header.write(MAGIC, OFF_MAGIC, 8, 'ascii');
    header.writeUInt32LE(PAGE_SIZE, OFF_PAGE_SIZE);
    header.writeUInt32LE(1, OFF_TOTAL_PAGES);
    header.writeUInt32LE(INVALID_PAGE_ID, OFF_FREE_HEAD);
    header.writeUInt32LE(INVALID_PAGE_ID, OFF_CATALOG_PAGE);

    this.totalPages = 1;
    this.freeHead = INVALID_PAGE_ID;
    this.catalogPageId = INVALID_PAGE_ID;

    fs.writeSync(this.fd, header, 0, PAGE_SIZE, 0);
    fs.fsyncSync(this.fd);
    this.pagesWritten++;
  }

  private loadHeader(): void {
    const header = Buffer.alloc(PAGE_SIZE);
    const bytesRead = fs.readSync(this.fd, header, 0, PAGE_SIZE, 0);
    if (bytesRead < PAGE_SIZE) {
      throw new Error(`Corrupt database file header: expected ${PAGE_SIZE} bytes, got ${bytesRead}`);
    }
    this.pagesRead++;

    const magic = header.toString('ascii', OFF_MAGIC, OFF_MAGIC + 8);
    if (magic !== MAGIC) {
      throw new Error(`Invalid database file magic: "${magic}" (expected "${MAGIC}")`);
    }
    const pageSize = header.readUInt32LE(OFF_PAGE_SIZE);
    if (pageSize !== PAGE_SIZE) {
      throw new Error(`Unsupported page size ${pageSize} (expected ${PAGE_SIZE})`);
    }

    this.totalPages = header.readUInt32LE(OFF_TOTAL_PAGES);
    this.freeHead = header.readUInt32LE(OFF_FREE_HEAD);
    this.catalogPageId = header.readUInt32LE(OFF_CATALOG_PAGE);
  }

  private writeHeader(): void {
    const header = Buffer.alloc(PAGE_SIZE, 0);
    header.write(MAGIC, OFF_MAGIC, 8, 'ascii');
    header.writeUInt32LE(PAGE_SIZE, OFF_PAGE_SIZE);
    header.writeUInt32LE(this.totalPages, OFF_TOTAL_PAGES);
    header.writeUInt32LE(this.freeHead, OFF_FREE_HEAD);
    header.writeUInt32LE(this.catalogPageId, OFF_CATALOG_PAGE);

    fs.writeSync(this.fd, header, 0, PAGE_SIZE, 0);
    this.pagesWritten++;
  }

  getTotalPages(): number {
    return this.totalPages;
  }

  getCatalogPageId(): number {
    return this.catalogPageId;
  }

  setCatalogPageId(pageId: number): void {
    this.catalogPageId = pageId;
    this.writeHeader();
  }

  getDiskSizeBytes(): number {
    try {
      return fs.fstatSync(this.fd).size;
    } catch {
      return this.totalPages * PAGE_SIZE;
    }
  }

  getMetrics(): PagerMetrics {
    return {
      totalPages: this.totalPages,
      bufferPoolSize: this.pool.size,
      bufferPoolCapacity: this.capacity,
      pagesRead: this.pagesRead,
      pagesWritten: this.pagesWritten,
      cacheHits: this.cacheHits,
      cacheMisses: this.cacheMisses,
    };
  }

  resetQueryCounters(): void {
    this.pagesRead = 0;
    this.pagesWritten = 0;
    this.cacheHits = 0;
    this.cacheMisses = 0;
  }

  private evictIfNeeded(): void {
    if (this.pool.size < this.capacity) return;

    for (const [pageId, frame] of this.pool.entries()) {
      if (frame.pinCount === 0) {
        if (frame.dirty) {
          this.writePageToDisk(frame);
        }
        this.pool.delete(pageId);
        return;
      }
    }
    throw new Error('Buffer pool full: all pages are pinned');
  }

  private writePageToDisk(frame: BufferFrame): void {
    fs.writeSync(this.fd, frame.data, 0, PAGE_SIZE, frame.pageId * PAGE_SIZE);
    frame.dirty = false;
    this.pagesWritten++;
  }

  readPage(pageId: number): Buffer {
    if (pageId === 0 || pageId >= this.totalPages) {
      throw new Error(`Page ID out of bounds: ${pageId} (totalPages=${this.totalPages})`);
    }

    const cached = this.pool.get(pageId);
    if (cached) {
      this.cacheHits++;
      // Move to MRU position
      this.pool.delete(pageId);
      this.pool.set(pageId, cached);
      return cached.data;
    }

    this.cacheMisses++;
    this.evictIfNeeded();

    const buf = Buffer.alloc(PAGE_SIZE, 0);
    const bytesRead = fs.readSync(this.fd, buf, 0, PAGE_SIZE, pageId * PAGE_SIZE);
    if (bytesRead < PAGE_SIZE && bytesRead > 0) {
      // Partial tail page zero-padded
    }
    this.pagesRead++;

    const frame: BufferFrame = {
      pageId,
      data: buf,
      dirty: false,
      pinCount: 0,
    };
    this.pool.set(pageId, frame);
    return frame.data;
  }

  pinPage(pageId: number): Buffer {
    const data = this.readPage(pageId);
    const frame = this.pool.get(pageId)!;
    frame.pinCount++;
    return data;
  }

  unpinPage(pageId: number, dirty = false): void {
    const frame = this.pool.get(pageId);
    if (!frame) return;
    if (dirty) {
      frame.dirty = true;
    }
    if (frame.pinCount > 0) {
      frame.pinCount--;
    }
  }

  markDirty(pageId: number): void {
    const frame = this.pool.get(pageId);
    if (frame) {
      frame.dirty = true;
    }
  }

  allocatePage(): number {
    let pageId: number;
    if (this.freeHead !== INVALID_PAGE_ID) {
      pageId = this.freeHead;
      const buf = this.readPage(pageId);
      this.freeHead = buf.readUInt32LE(0);
      buf.fill(0);
      this.markDirty(pageId);
      this.writeHeader();
      return pageId;
    }

    pageId = this.totalPages;
    this.totalPages++;
    this.evictIfNeeded();

    const buf = Buffer.alloc(PAGE_SIZE, 0);
    const frame: BufferFrame = {
      pageId,
      data: buf,
      dirty: true,
      pinCount: 0,
    };
    this.pool.set(pageId, frame);
    this.writePageToDisk(frame);
    this.writeHeader();
    return pageId;
  }

  freePage(pageId: number): void {
    if (pageId === 0 || pageId >= this.totalPages) return;
    const buf = this.readPage(pageId);
    buf.fill(0);
    buf.writeUInt32LE(this.freeHead, 0);
    this.freeHead = pageId;
    this.markDirty(pageId);
    this.writeHeader();
  }

  /**
   * Writes an arbitrary binary payload across a linked list of pages.
   * Each page stores: [0..3] nextPageId, [4..7] payloadChunkLen (on first page [4..7] = totalLen, [8..11] = chunkLen).
   */
  writeBlobPages(payload: Buffer, existingHeadPageId = INVALID_PAGE_ID): number {
    if (existingHeadPageId !== INVALID_PAGE_ID) {
      this.freeBlobPages(existingHeadPageId);
    }

    const totalLen = payload.length;
    let offset = 0;
    let headPageId = INVALID_PAGE_ID;
    let prevPageId = INVALID_PAGE_ID;
    let isFirst = true;

    do {
      const pageId = this.allocatePage();
      const pageBuf = this.readPage(pageId);
      pageBuf.fill(0);
      pageBuf.writeUInt32LE(INVALID_PAGE_ID, 0);

      const headerSize = isFirst ? 12 : 8;
      const maxChunk = PAGE_SIZE - headerSize;
      const chunkLen = Math.min(maxChunk, totalLen - offset);

      if (isFirst) {
        pageBuf.writeUInt32LE(totalLen, 4);
        pageBuf.writeUInt32LE(chunkLen, 8);
      } else {
        pageBuf.writeUInt32LE(chunkLen, 4);
      }

      if (chunkLen > 0) {
        payload.copy(pageBuf, headerSize, offset, offset + chunkLen);
      }
      offset += chunkLen;
      this.markDirty(pageId);

      if (headPageId === INVALID_PAGE_ID) {
        headPageId = pageId;
      }
      if (prevPageId !== INVALID_PAGE_ID) {
        const prevBuf = this.readPage(prevPageId);
        prevBuf.writeUInt32LE(pageId, 0);
        this.markDirty(prevPageId);
      }
      prevPageId = pageId;
      isFirst = false;
    } while (offset < totalLen);

    return headPageId;
  }

  readBlobPages(headPageId: number): Buffer {
    if (headPageId === INVALID_PAGE_ID) {
      return Buffer.alloc(0);
    }

    const chunks: Buffer[] = [];
    let current = headPageId;
    let totalLen = -1;
    let isFirst = true;

    while (current !== INVALID_PAGE_ID) {
      const pageBuf = this.readPage(current);
      const nextPageId = pageBuf.readUInt32LE(0);
      const headerSize = isFirst ? 12 : 8;
      let chunkLen: number;

      if (isFirst) {
        totalLen = pageBuf.readUInt32LE(4);
        chunkLen = pageBuf.readUInt32LE(8);
      } else {
        chunkLen = pageBuf.readUInt32LE(4);
      }

      chunks.push(Buffer.from(pageBuf.subarray(headerSize, headerSize + chunkLen)));
      current = nextPageId;
      isFirst = false;
    }

    const combined = Buffer.concat(chunks);
    return totalLen >= 0 ? combined.subarray(0, totalLen) : combined;
  }

  freeBlobPages(headPageId: number): void {
    let current = headPageId;
    while (current !== INVALID_PAGE_ID) {
      const pageBuf = this.readPage(current);
      const next = pageBuf.readUInt32LE(0);
      this.freePage(current);
      current = next;
    }
  }

  flushAll(): void {
    for (const frame of this.pool.values()) {
      if (frame.dirty) {
        this.writePageToDisk(frame);
      }
    }
    this.writeHeader();
    fs.fsyncSync(this.fd);
  }

  close(): void {
    this.flushAll();
    this.pool.clear();
    fs.closeSync(this.fd);
  }

  getFilePath(): string {
    return this.filePath;
  }
}
