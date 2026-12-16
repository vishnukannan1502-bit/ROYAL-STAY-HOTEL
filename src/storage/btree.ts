import { INVALID_PAGE_ID, Pager } from './pager.ts';
import type { RID, Value } from '../types.ts';

export type IndexKey = number | string | boolean;

export function compareIndexKeys(a: IndexKey, b: IndexKey): number {
  if (typeof a === 'number' && typeof b === 'number') {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (typeof a === 'boolean' && typeof b === 'boolean') {
    return a === b ? 0 : a ? 1 : -1;
  }
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

export function isIndexableKey(v: Value): v is IndexKey {
  return v !== null && v !== undefined;
}

interface LeafEntry {
  key: IndexKey;
  rids: RID[];
}

interface LeafNode {
  kind: 'leaf';
  entries: LeafEntry[];
  next: LeafNode | null;
}

interface InternalNode {
  kind: 'internal';
  keys: IndexKey[];
  children: BTreeNode[];
}

type BTreeNode = LeafNode | InternalNode;

export interface BTreeStats {
  height: number;
  nodeCount: number;
  leafCount: number;
  distinctKeys: number;
  totalEntries: number;
  maxKeys: number;
}

interface SerializedBTree {
  unique: boolean;
  maxKeys: number;
  entries: Array<{ key: IndexKey; rids: RID[] }>;
}

export class BPlusTree {
  private root: BTreeNode;
  private readonly unique: boolean;
  private readonly maxKeys: number;
  private dirty = false;

  constructor(unique = false, maxKeys = 32) {
    this.unique = unique;
    this.maxKeys = Math.max(3, maxKeys);
    this.root = { kind: 'leaf', entries: [], next: null };
  }

  isUnique(): boolean {
    return this.unique;
  }

  isDirty(): boolean {
    return this.dirty;
  }

  markClean(): void {
    this.dirty = false;
  }

  private findLeaf(key: IndexKey): LeafNode {
    let node = this.root;
    while (node.kind === 'internal') {
      let idx = 0;
      // Binary search for child index
      let lo = 0;
      let hi = node.keys.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (compareIndexKeys(key, node.keys[mid]) >= 0) {
          idx = mid + 1;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      node = node.children[idx];
    }
    return node;
  }

  private findEntryIndex(entries: LeafEntry[], key: IndexKey): { found: boolean; index: number } {
    let lo = 0;
    let hi = entries.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const cmp = compareIndexKeys(entries[mid].key, key);
      if (cmp === 0) return { found: true, index: mid };
      if (cmp < 0) lo = mid + 1;
      else hi = mid - 1;
    }
    return { found: false, index: lo };
  }

  search(key: IndexKey): RID[] {
    const leaf = this.findLeaf(key);
    const { found, index } = this.findEntryIndex(leaf.entries, key);
    if (!found) return [];
    return leaf.entries[index].rids.map((r) => ({ ...r }));
  }

  rangeScan(
    minKey: IndexKey | null,
    includeMin: boolean,
    maxKey: IndexKey | null,
    includeMax: boolean
  ): RID[] {
    const results: RID[] = [];
    let leaf: LeafNode | null =
      minKey !== null ? this.findLeaf(minKey) : this.getLeftmostLeaf();

    while (leaf !== null) {
      for (const entry of leaf.entries) {
        if (minKey !== null) {
          const cmpMin = compareIndexKeys(entry.key, minKey);
          if (cmpMin < 0 || (!includeMin && cmpMin === 0)) {
            continue;
          }
        }
        if (maxKey !== null) {
          const cmpMax = compareIndexKeys(entry.key, maxKey);
          if (cmpMax > 0 || (!includeMax && cmpMax === 0)) {
            return results;
          }
        }
        for (const rid of entry.rids) {
          results.push({ ...rid });
        }
      }
      leaf = leaf.next;
    }

    return results;
  }

  private getLeftmostLeaf(): LeafNode {
    let node = this.root;
    while (node.kind === 'internal') {
      node = node.children[0];
    }
    return node;
  }

  insert(key: IndexKey, rid: RID): void {
    const split = this.insertRecursive(this.root, key, rid);
    if (split) {
      this.root = {
        kind: 'internal',
        keys: [split.promotedKey],
        children: [this.root, split.rightNode],
      };
    }
    this.dirty = true;
  }

  private insertRecursive(
    node: BTreeNode,
    key: IndexKey,
    rid: RID
  ): { promotedKey: IndexKey; rightNode: BTreeNode } | null {
    if (node.kind === 'leaf') {
      const { found, index } = this.findEntryIndex(node.entries, key);
      if (found) {
        if (this.unique) {
          throw new Error(`UNIQUE constraint failed: duplicate key '${String(key)}'`);
        }
        const exists = node.entries[index].rids.some(
          (r) => r.pageId === rid.pageId && r.slotId === rid.slotId
        );
        if (!exists) {
          node.entries[index].rids.push({ ...rid });
        }
        return null;
      }

      node.entries.splice(index, 0, { key, rids: [{ ...rid }] });
      if (node.entries.length <= this.maxKeys) {
        return null;
      }

      // Split leaf
      const mid = Math.ceil(node.entries.length / 2);
      const rightEntries = node.entries.splice(mid);
      const rightLeaf: LeafNode = {
        kind: 'leaf',
        entries: rightEntries,
        next: node.next,
      };
      node.next = rightLeaf;

      return {
        promotedKey: rightLeaf.entries[0].key,
        rightNode: rightLeaf,
      };
    }

    // Internal node: find child
    let childIdx = 0;
    let lo = 0;
    let hi = node.keys.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (compareIndexKeys(key, node.keys[mid]) >= 0) {
        childIdx = mid + 1;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    const childSplit = this.insertRecursive(node.children[childIdx], key, rid);
    if (!childSplit) return null;

    node.keys.splice(childIdx, 0, childSplit.promotedKey);
    node.children.splice(childIdx + 1, 0, childSplit.rightNode);

    if (node.keys.length <= this.maxKeys) {
      return null;
    }

    // Split internal node
    const mid = Math.floor(node.keys.length / 2);
    const promotedKey = node.keys[mid];
    const rightKeys = node.keys.splice(mid + 1);
    node.keys.pop(); // remove promotedKey from left
    const rightChildren = node.children.splice(mid + 1);

    const rightInternal: InternalNode = {
      kind: 'internal',
      keys: rightKeys,
      children: rightChildren,
    };

    return {
      promotedKey,
      rightNode: rightInternal,
    };
  }

  delete(key: IndexKey, rid?: RID): boolean {
    const leaf = this.findLeaf(key);
    const { found, index } = this.findEntryIndex(leaf.entries, key);
    if (!found) return false;

    if (!rid) {
      leaf.entries.splice(index, 1);
      this.dirty = true;
      return true;
    }

    const entry = leaf.entries[index];
    const ridIdx = entry.rids.findIndex(
      (r) => r.pageId === rid.pageId && r.slotId === rid.slotId
    );
    if (ridIdx === -1) return false;

    entry.rids.splice(ridIdx, 1);
    if (entry.rids.length === 0) {
      leaf.entries.splice(index, 1);
    }
    this.dirty = true;
    return true;
  }

  allEntries(): Array<{ key: IndexKey; rids: RID[] }> {
    const out: Array<{ key: IndexKey; rids: RID[] }> = [];
    let leaf: LeafNode | null = this.getLeftmostLeaf();
    while (leaf !== null) {
      for (const e of leaf.entries) {
        out.push({ key: e.key, rids: e.rids.map((r) => ({ ...r })) });
      }
      leaf = leaf.next;
    }
    return out;
  }

  getStats(): BTreeStats {
    let height = 1;
    let cursor = this.root;
    while (cursor.kind === 'internal') {
      height++;
      cursor = cursor.children[0];
    }

    let nodeCount = 0;
    let leafCount = 0;
    let distinctKeys = 0;
    let totalEntries = 0;

    const stack: BTreeNode[] = [this.root];
    while (stack.length > 0) {
      const n = stack.pop()!;
      nodeCount++;
      if (n.kind === 'leaf') {
        leafCount++;
        distinctKeys += n.entries.length;
        for (const e of n.entries) {
          totalEntries += e.rids.length;
        }
      } else {
        for (const c of n.children) {
          stack.push(c);
        }
      }
    }

    return {
      height,
      nodeCount,
      leafCount,
      distinctKeys,
      totalEntries,
      maxKeys: this.maxKeys,
    };
  }

  clear(): void {
    this.root = { kind: 'leaf', entries: [], next: null };
    this.dirty = true;
  }

  saveToPager(pager: Pager, existingRootPageId = INVALID_PAGE_ID): number {
    const payload: SerializedBTree = {
      unique: this.unique,
      maxKeys: this.maxKeys,
      entries: this.allEntries(),
    };
    const buf = Buffer.from(JSON.stringify(payload), 'utf8');
    const headPageId = pager.writeBlobPages(buf, existingRootPageId);
    this.dirty = false;
    return headPageId;
  }

  static loadFromPager(pager: Pager, rootPageId: number): BPlusTree {
    if (rootPageId === INVALID_PAGE_ID) {
      return new BPlusTree();
    }
    const buf = pager.readBlobPages(rootPageId);
    const parsed = JSON.parse(buf.toString('utf8')) as SerializedBTree;
    const tree = new BPlusTree(parsed.unique, parsed.maxKeys);
    for (const entry of parsed.entries) {
      for (const rid of entry.rids) {
        tree.insert(entry.key, rid);
      }
    }
    tree.markClean();
    return tree;
  }
}
