import * as THREE from 'three';

// Keep original triangle order and indices for painting and depth ties.
const chunkCache = new WeakMap();
export const CHUNK_INDICES = 96 * 3;

export function visitChunks(node, start, end, intersects, visit) {
  if (!node || node.end <= start || node.start >= end || !intersects(node.box)) return;
  if (node.left) {
    visitChunks(node.left, start, end, intersects, visit);
    visitChunks(node.right, start, end, intersects, visit);
  } else {
    visit(Math.max(start, node.start), Math.min(end, node.end));
  }
}

export function displayedRanges(geometry, material) {
  const count = geometry.index?.count ?? geometry.attributes.position.count;
  const range = geometry.drawRange;
  const groups = Array.isArray(material)
    ? geometry.groups.filter(
        (group) =>
          material[group.materialIndex]?.visible !== false &&
          material[group.materialIndex]
      )
    : material.visible !== false
      ? [{start: 0, count}]
      : [];
  return groups
    .map((group) => ({
      start: Math.max(0, range.start, group.start),
      end: Math.min(
        count,
        range.start + range.count,
        group.start + group.count
      ),
    }))
    .filter(({start, end}) => end - start >= 3);
}

export function getChunks(position, index) {
  const cached = chunkCache.get(position);
  const positionVersion = attributeVersion(position);
  if (
    cached?.position === position &&
    cached.positionVersion === positionVersion &&
    cached.index === index &&
    cached.indexVersion === index?.version
  )
    return cached.root;
  const count = index?.count ?? position.count;
  const chunks = [];
  const vertex = new THREE.Vector3();
  for (let start = 0; start < count; start += CHUNK_INDICES) {
    const box = new THREE.Box3();
    for (let i = start; i < Math.min(start + CHUNK_INDICES, count); i++) {
      box.expandByPoint(
        vertex.fromBufferAttribute(position, index ? index.getX(i) : i)
      );
    }
    chunks.push({box, start, end: Math.min(start + CHUNK_INDICES, count)});
  }
  function build(start, end) {
    if (start >= end) return null;
    if (end - start === 1) return chunks[start];
    const middle = Math.floor((start + end) / 2);
    const left = build(start, middle);
    const right = build(middle, end);
    return {
      left,
      right,
      start: left.start,
      end: right.end,
      box: left.box.clone().union(right.box),
    };
  }
  const root = build(0, chunks.length);
  chunkCache.set(position, {
    position,
    positionVersion,
    index,
    indexVersion: index?.version,
    root,
  });
  return root;
}

export function attributeVersion(attribute) {
  return attribute.version ?? attribute.data?.version;
}
