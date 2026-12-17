import * as THREE from 'three';
import {MeshBVH} from 'three-mesh-bvh';
import {updatePose} from './WorkspaceMeshPose.js';

const posedPositions = new WeakMap();
const vertex = new THREE.Vector3();
const caches = new WeakMap();
// Keep the existing small-mesh cutoff for direct ray tests.
const MIN_TRIANGLES = 384;

export function isEffectivelyVisible(object) {
  for (let current = object; current; current = current.parent)
    if (!current.visible) return false;
  return true;
}

export function hasHelperAncestor(object, stopBefore) {
  for (
    let current = object;
    current && current !== stopBefore;
    current = current.parent
  ) {
    if (
      current.userData?.isModelViewerHelper ||
      current.userData?.isWorkspaceAssetSelectionVisual
    )
      return true;
  }
  return false;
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

export function attributeVersion(attribute) {
  return attribute.version ?? attribute.data?.version;
}

export function queryPosition(mesh) {
  if (!mesh.isSkinnedMesh && !mesh.morphTargetInfluences?.length)
    return mesh.geometry.attributes.position;
  const geometry = mesh.geometry;
  const source = geometry.attributes.position;
  const version = attributeVersion(source);
  let cached = posedPositions.get(mesh);
  if (
    !cached ||
    cached.geometry !== geometry ||
    cached.sourceAttribute !== source
  ) {
    cached = {
      source: mesh,
      sourceAttribute: source,
      deformationInputs: [],
      geometry,
      position: new THREE.BufferAttribute(
        new Float32Array(source.count * 3),
        3
      ),
    };
    posedPositions.set(mesh, cached);
  }
  let changed = updatePose(cached) || cached.version !== version;
  // Segmentation may replace attributes while keeping the same object pose.
  const inputs = cached.deformationInputs;
  let offset = 0;
  function check(attribute) {
    const revision = attribute && attributeVersion(attribute);
    if (inputs[offset] !== attribute || inputs[offset + 1] !== revision)
      changed = true;
    inputs[offset++] = attribute;
    inputs[offset++] = revision;
  }
  if (mesh.isSkinnedMesh) {
    check(geometry.attributes.skinIndex);
    check(geometry.attributes.skinWeight);
  }
  for (const attribute of geometry.morphAttributes.position || [])
    check(attribute);
  if (offset !== inputs.length) {
    changed = true;
    inputs.length = offset;
  }
  if (changed) {
    for (let i = 0; i < source.count; i++) {
      mesh.getVertexPosition(i, vertex);
      cached.position.setXYZ(i, vertex.x, vertex.y, vertex.z);
    }
    cached.position.needsUpdate = true;
    cached.version = version;
  }
  return cached.position;
}

// Each static geometry shares one tree. Independently posed copies have
// separate position attributes and trees, all released with the geometry.
function releaseTrees(event) {
  caches.delete(event.target);
  event.target.removeEventListener('dispose', releaseTrees);
}

export function getTree(mesh, position) {
  const geometry = mesh.geometry;
  const index = geometry.index;
  const count = index?.count ?? geometry.attributes.position.count;
  if (
    geometry.boundsTree &&
    !mesh.isSkinnedMesh &&
    !mesh.morphTargetInfluences?.length
  ) {
    return geometry.boundsTree;
  }
  if (mesh.isBatchedMesh || count < MIN_TRIANGLES * 3 || count % 3) return null;

  position ??= queryPosition(mesh);
  let trees = caches.get(geometry);
  if (!trees) {
    trees = new WeakMap();
    caches.set(geometry, trees);
    geometry.addEventListener('dispose', releaseTrees);
  }
  const version = attributeVersion(position);
  let cached = trees.get(position);
  if (
    !cached ||
    cached.index !== index ||
    cached.indexVersion !== index?.version ||
    cached.count !== count
  ) {
    // Index the full buffer independently of live material groups and draw
    // ranges. Segmentation can change either without changing the topology.
    const view = new THREE.BufferGeometry();
    view.setAttribute('position', position);
    view.setIndex(index);
    const tree = new MeshBVH(view, {indirect: true, setBoundingBox: false});
    cached = {tree, index, indexVersion: index?.version, count, version};
    trees.set(position, cached);
  } else if (cached.version !== version) {
    cached.tree.refit();
    cached.version = version;
  }
  return cached.tree;
}

// Resolve indirect leaves back to the original draw order. Equal-distance
// ray and contact hits must pick the same triangle as a linear scan.
export function visitTriangles(tree, ranges, intersects, visit) {
  if (!tree || ranges.some(({start}) => start % 3)) {
    for (const {start, end} of ranges) visit(start, end);
    return;
  }
  const offsets = [];
  // Tree bounds are float32. Include rounding at grazing contacts, then
  // evaluate surviving triangles with Three's original vertex positions.
  const padded = new THREE.Box3();
  tree.shapecast({
    intersectsBounds(box) {
      const scale = Math.max(
        box.min.manhattanLength(),
        box.max.manhattanLength(),
        1
      );
      return intersects(padded.copy(box).expandByScalar(scale * 2 ** -22));
    },
    intersectsRange(start, count) {
      for (let i = start; i < start + count; i++) {
        offsets.push(tree.resolveTriangleIndex(i) * 3);
      }
      return false;
    },
  });
  offsets.sort((a, b) => a - b);
  for (const {start, end} of ranges) {
    let first = -1;
    let last = -1;
    for (const offset of offsets) {
      if (offset < start) continue;
      if (offset + 2 >= end) break;
      if (offset !== last) {
        if (first >= 0) visit(first, last);
        first = offset;
      }
      last = offset + 3;
    }
    if (first >= 0) visit(first, last);
  }
}
