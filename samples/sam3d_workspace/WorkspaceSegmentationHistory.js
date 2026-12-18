// Segmentation deltas contain vertex membership changes only. Mesh data and
// workspace serialization remain owned by the caller.
class SegmentationDelta {
  #nodes;
  #keep;

  constructor(keep, nodes) {
    this.#keep = keep;
    this.#nodes = nodes;
    this.changedVertexCount = nodes.reduce((sum, node) => sum + node.count, 0);
    this.byteLength = nodes.reduce((sum, node) => sum + node.data.byteLength, 0);
    // Include an allowance for node records and path strings in the budget.
    this.estimatedBytes = 64 + nodes.reduce(
      (sum, node) => sum + 64 + node.path.length * 2 + node.data.byteLength, 0
    );
    Object.freeze(this);
  }

  get encodings() {
    return this.#nodes.map(({path, encoding}) => ({path, encoding}));
  }

  /**
   * Apply to distinct, materialized masks. Resolve and validate every mask
   * before writing any of them. Returns signed count changes for the caller.
   */
  apply(direction, resolveMask) {
    if (direction !== 'undo' && direction !== 'redo') {
      throw new Error('Direction must be undo or redo.');
    }
    const value = direction === 'redo' ? this.#keep : !this.#keep;
    const masks = [];
    const seen = new Set();
    for (const node of this.#nodes) {
      const mask = resolveMask(node.path, node.vertexCount);
      if (!mask || mask.length !== node.vertexCount || seen.has(mask)) {
        throw new Error(`Invalid segmentation mask for ${node.path}.`);
      }
      seen.add(mask);
      visitIndices(node, (index) => {
        if (Boolean(mask[index]) === value) {
          throw new Error(`Segmentation history does not match ${node.path}.`);
        }
      });
      masks.push(mask);
    }
    const changes = [];
    this.#nodes.forEach((node, i) => {
      visitIndices(node, (index) => { masks[i][index] = value; });
      changes.push({path: node.path, countChange: value ? node.count : -node.count});
    });
    return changes;
  }
}

function visitIndices(node, visit) {
  if (node.encoding === 'indices') {
    for (const index of node.data) visit(index);
    return;
  }
  for (let i = 0; i < node.data.length; i++) {
    let word = node.data[i];
    while (word) {
      const bit = 31 - Math.clz32(word & -word);
      visit(i * 32 + bit);
      word = (word & (word - 1)) >>> 0;
    }
  }
}

/** Collect changed vertices in ascending order for each source mesh. */
export class SegmentationDeltaBuilder {
  #keep;
  #nodes = [];
  #paths = new Set();
  #current = null;
  #finished = false;

  constructor(keep) {
    if (typeof keep !== 'boolean') throw new Error('Keep must be a boolean.');
    this.#keep = keep;
  }

  beginNode(path, vertexCount) {
    if (this.#finished) throw new Error('Delta is already finished.');
    if (typeof path !== 'string' || !path || this.#paths.has(path) ||
        !Number.isSafeInteger(vertexCount) || vertexCount < 1 || vertexCount > 2 ** 32) {
      throw new Error('Invalid or repeated segmentation node.');
    }
    this.#finishNode();
    this.#paths.add(path);
    this.#current = {
      path, vertexCount, count: 0, last: -1, encoding: 'indices', data: null,
    };
    return this;
  }

  addVertex(index) {
    const node = this.#current;
    if (this.#finished || !node || !Number.isSafeInteger(index) ||
        index <= node.last || index >= node.vertexCount) {
      throw new Error('Changed vertex indices must be valid and ascending.');
    }
    // One bit per vertex becomes smaller than a Uint32 index list above
    // this threshold. Switch while collecting to avoid a large JS array.
    const words = Math.ceil(node.vertexCount / 32);
    if (node.encoding === 'indices' && node.count + 1 > words) {
      const bits = new Uint32Array(words);
      for (let i = 0; i < node.count; i++) {
        const previous = node.data[i];
        bits[previous >>> 5] |= 1 << (previous & 31);
      }
      node.encoding = 'bits';
      node.data = bits;
    }
    if (node.encoding === 'bits') {
      node.data[index >>> 5] |= 1 << (index & 31);
    } else {
      if (!node.data || node.count === node.data.length) {
        const capacity = Math.min(words, Math.max(1, (node.data?.length || 0) * 2));
        const grown = new Uint32Array(capacity);
        if (node.data) grown.set(node.data);
        node.data = grown;
      }
      node.data[node.count] = index;
    }
    node.last = index;
    node.count++;
    return this;
  }

  #finishNode() {
    const node = this.#current;
    if (node?.count) {
      if (node.encoding === 'indices' && node.data.length !== node.count) {
        node.data = node.data.slice(0, node.count);
      }
      this.#nodes.push(node);
    }
    this.#current = null;
  }

  finish() {
    if (this.#finished) throw new Error('Delta is already finished.');
    this.#finishNode();
    this.#finished = true;
    const delta = new SegmentationDelta(this.#keep, this.#nodes);
    this.#nodes = [];
    this.#paths.clear();
    return delta;
  }
}

/** Bounded, independent histories for workspace asset instances. */
export class WorkspaceSegmentationHistory {
  #assets = new Map();
  #sequence = 0;
  #bytes = 0;
  #applying = false;
  #maxOperations;
  #assetBytes;
  #workspaceBytes;

  constructor({maxOperations = 32, assetBytes = 8 * 1024 ** 2,
    workspaceBytes = 32 * 1024 ** 2} = {}) {
    for (const limit of [maxOperations, assetBytes, workspaceBytes]) {
      if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid history limit.');
    }
    this.#maxOperations = maxOperations;
    this.#assetBytes = assetBytes;
    this.#workspaceBytes = workspaceBytes;
  }

  #assertIdle() {
    if (this.#applying) throw new Error('Segmentation history is being applied.');
  }

  get estimatedBytes() { return this.#bytes; }

  getStatus(assetId) {
    const asset = this.#assets.get(assetId);
    const undoCount = asset?.undo.length || 0;
    const redoCount = asset?.redo.length || 0;
    return {canUndo: undoCount > 0, canRedo: redoCount > 0,
      undoCount, redoCount, estimatedBytes: asset?.bytes || 0};
  }

  record(assetId, delta) {
    this.#assertIdle();
    if (typeof assetId !== 'string' || !assetId || !(delta instanceof SegmentationDelta)) {
      throw new Error('A workspace asset ID and segmentation delta are required.');
    }
    if (!delta.changedVertexCount) return false;
    let asset = this.#assets.get(assetId);
    if (!asset) {
      asset = {undo: [], redo: [], bytes: 0};
      this.#assets.set(assetId, asset);
    }
    while (asset.redo.length) this.#discard(asset, asset.redo.pop());
    const entry = {delta, sequence: ++this.#sequence, assetId};
    asset.undo.push(entry);
    asset.bytes += delta.estimatedBytes;
    this.#bytes += delta.estimatedBytes;

    // Keep the newest operation even when it alone exceeds a budget.
    while (asset.undo.length + asset.redo.length > 1 &&
      (asset.undo.length + asset.redo.length > this.#maxOperations ||
        asset.bytes > this.#assetBytes)) {
      this.#evictOldest([[assetId, asset]], entry);
    }
    while (this.#bytes > this.#workspaceBytes && this.#entryCount() > 1) {
      this.#evictOldest(this.#assets.entries(), entry);
    }
    return true;
  }

  #entryCount() {
    let count = 0;
    for (const asset of this.#assets.values()) count += asset.undo.length + asset.redo.length;
    return count;
  }

  #discard(asset, entry) {
    asset.bytes -= entry.delta.estimatedBytes;
    this.#bytes -= entry.delta.estimatedBytes;
  }

  #evictOldest(assets, protectedEntry) {
    let oldest = null;
    for (const [id, asset] of assets) {
      // The bottom of undo is oldest, and the bottom of redo is farthest
      // away. Removing either keeps the remaining sequence usable.
      for (const stack of [asset.undo, asset.redo]) {
        const entry = stack[0];
        if (entry && entry !== protectedEntry && (!oldest || entry.sequence < oldest.entry.sequence)) {
          oldest = {id, asset, stack, entry};
        }
      }
    }
    if (!oldest) return;
    oldest.stack.shift();
    this.#discard(oldest.asset, oldest.entry);
    if (!oldest.asset.undo.length && !oldest.asset.redo.length) this.#assets.delete(oldest.id);
  }

  /** The callback applies the delta. Throw or return false to leave stacks unchanged. */
  undo(assetId, applyDelta) { return this.#move(assetId, 'undo', 'redo', applyDelta); }
  redo(assetId, applyDelta) { return this.#move(assetId, 'redo', 'undo', applyDelta); }

  #move(assetId, from, to, applyDelta) {
    this.#assertIdle();
    const asset = this.#assets.get(assetId);
    const entry = asset?.[from].at(-1);
    if (!entry) return false;
    this.#applying = true;
    try {
      if (applyDelta(entry.delta, from) === false) return false;
    } finally {
      this.#applying = false;
    }
    asset[from].pop();
    asset[to].push(entry);
    return true;
  }

  removeAsset(assetId) {
    this.#assertIdle();
    const asset = this.#assets.get(assetId);
    if (!asset) return;
    this.#bytes -= asset.bytes;
    this.#assets.delete(assetId);
  }

  clear() {
    this.#assertIdle();
    this.#assets.clear();
    this.#bytes = 0;
  }
}
