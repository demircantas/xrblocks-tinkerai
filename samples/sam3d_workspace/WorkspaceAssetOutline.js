import * as THREE from 'three';
import {ConvexHull} from 'three/addons/math/ConvexHull.js';

export const DEFAULT_OUTLINE_OPTIONS = {
  hoverColor: 0xfbbf24,
  selectedColor: 0x22d3ee,
  paintingColor: 0xf97316,
  widthPx: 2,
  visibleOpacity: 0.9,
  occludedOpacity: 0.3,
};

const NO_RAYCAST = () => {};

// Expand only silhouette and boundary edges in each eye's clip space.
const VERTEX_SHADER = `
  attribute vec3 edgeStart;
  attribute vec3 edgeEnd;
  attribute vec3 faceNormalA;
  attribute vec3 faceNormalB;
  uniform vec2 viewportSize;
  uniform float widthPx;
  uniform float depthBias;

  void main() {
    vec4 viewStart = modelViewMatrix * vec4(edgeStart, 1.0);
    vec4 viewEnd = modelViewMatrix * vec4(edgeEnd, 1.0);
    vec3 viewDirection = isOrthographic ? vec3(0.0, 0.0, 1.0) : -viewStart.xyz;
    float facingA = dot(normalMatrix * faceNormalA, viewDirection);
    float facingB = dot(normalMatrix * faceNormalB, viewDirection);
    bool boundary = dot(faceNormalB, faceNormalB) < 0.000001;
    if (!boundary && ((facingA >= 0.0) == (facingB >= 0.0))) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }

    vec4 start = projectionMatrix * viewStart;
    vec4 end = projectionMatrix * viewEnd;
    // Clip the segment at the near plane before dividing by w.
    float nearStart = start.z + start.w;
    float nearEnd = end.z + end.w;
    if (nearStart < 0.0 && nearEnd < 0.0) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }
    if (nearStart < 0.0) start = mix(start, end, nearStart / (nearStart - nearEnd));
    else if (nearEnd < 0.0) end = mix(end, start, nearEnd / (nearEnd - nearStart));
    vec2 delta = (end.xy / end.w - start.xy / start.w) * viewportSize;
    float lengthPx = length(delta);
    if (lengthPx < 0.0001) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }
    vec2 perpendicular = vec2(-delta.y, delta.x) / lengthPx;
    vec4 clip = mix(start, end, position.x);
    clip.xy += perpendicular * position.y * widthPx / viewportSize * clip.w;
    clip.z -= depthBias * clip.w;
    gl_Position = clip;
  }
`;

const FRAGMENT_SHADER = `
  uniform vec3 outlineColor;
  uniform float opacity;
  void main() {
    gl_FragColor = vec4(outlineColor, opacity);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

/** Owns outline geometry and materials independently of the asset meshes. */
export class WorkspaceAssetOutline {
  constructor(sceneRoot, options = {}) {
    this.options = {...DEFAULT_OUTLINE_OPTIONS, ...options};
    this.useSourceMesh = options.geometry === 'mesh';
    this.useWebGPU = options.useWebGPU === true;
    this.options.widthPx = positiveOr(this.options.widthPx, DEFAULT_OUTLINE_OPTIONS.widthPx);
    this.options.visibleOpacity = opacityOr(this.options.visibleOpacity, DEFAULT_OUTLINE_OPTIONS.visibleOpacity);
    this.options.occludedOpacity = opacityOr(this.options.occludedOpacity, DEFAULT_OUTLINE_OPTIONS.occludedOpacity);
    this.root = new THREE.Group();
    this.root.name = 'WorkspaceAssetOutlines';
    markVisual(this.root);
    sceneRoot.add(this.root);
    this.assets = new Map();
    this.emptyAssets = new Map();
    this.materials = new Map();
    this.inverseRoot = new THREE.Matrix4();
    this.localMatrix = new THREE.Matrix4();
    this.instanceMatrix = new THREE.Matrix4();
    this.viewport = new THREE.Vector4();
  }

  prepareAsset(assetId, content, sources = displayedSources(content)) {
    const existing = this.assets.get(assetId);
    if (existing && sameSources(existing.sources, sources)) return existing;
    if (this.emptyAssets.has(assetId) && sameSources(this.emptyAssets.get(assetId), sources)) return null;
    this.removeAsset(assetId);
    content.updateWorldMatrix(true, true);
    const hull = this.useSourceMesh ? null : buildHull(content, sources);
    const outlineSources = this.useSourceMesh ? sources.map(({source}) => source) : hull ? [hull.mesh] : [];
    const group = new THREE.Group();
    markVisual(group);
    group.visible = false;
    const meshes = [];
    for (const source of outlineSources) {
      if (source.isInstancedMesh && source.count === 0) continue;
      const edges = buildEdges(source);
      if (edges) meshes.push(this.createMesh(source, edges, group));
    }
    if (!meshes.length) {
      hull?.mesh.geometry.dispose();
      this.emptyAssets.set(assetId, sources);
      return null;
    }
    this.root.add(group);
    const entry = {group, hull, sources, meshes};
    this.assets.set(assetId, entry);
    return entry;
  }

  syncAsset(assetId, content, style) {
    let entry = this.assets.get(assetId);
    if (!style) {
      if (entry) entry.group.visible = false;
      return;
    }
    const sources = displayedSources(content);
    if (!entry || !sameSources(entry.sources, sources)) {
      entry = this.prepareAsset(assetId, content, sources);
    }
    if (!entry) return;
    entry.group.visible = true;
    this.root.updateWorldMatrix(true, false);
    this.inverseRoot.copy(this.root.matrixWorld).invert();
    content.updateWorldMatrix(true, true);
    const materials = this.getMaterials(style);
    for (const mesh of entry.meshes) {
      const {source, edges, instances} = mesh;
      const poseChanged = entry.hull ? updateHullPose(entry.hull, content) :
        edges.vertexIndices && updatePose(mesh);
      if (poseChanged) updateDeformedEdges(source, edges);
      const worldMatrix = entry.hull ? content.matrixWorld : source.matrixWorld;
      for (const [index, pair] of instances.entries()) {
        this.localMatrix.multiplyMatrices(this.inverseRoot, worldMatrix);
        if (source.isInstancedMesh) {
          source.getMatrixAt(index, this.instanceMatrix);
          this.localMatrix.multiply(this.instanceMatrix);
        }
        for (const [pass, visual] of pair.entries()) {
          visual.material = materials[pass];
          visual.matrix.copy(this.localMatrix);
          visual.matrixWorldNeedsUpdate = true;
        }
      }
    }
  }

  createMesh(source, edges, group) {
    const instances = [];
    const instanceCount = source.isInstancedMesh ? source.count : 1;
    for (let index = 0; index < instanceCount; index++) {
      const pair = [];
      for (let pass = 0; pass < 2; pass++) {
        const projected = this.useWebGPU ? createProjectedGeometry(edges.geometry.instanceCount) : null;
        const visual = new THREE.Mesh(projected || edges.geometry, this.getMaterials('hover')[pass]);
        markVisual(visual);
        visual.matrixAutoUpdate = false;
        visual.frustumCulled = false;
        visual.renderOrder = 30 + pass;
        visual.onBeforeRender = (renderer, _scene, camera, _geometry, material) => {
          if (projected) {
            const eye = camera.isArrayCamera ? camera.cameras[0] : camera;
            if (!eye) return;
            const size = eye.viewport || renderer.getDrawingBufferSize(new THREE.Vector2());
            updateProjectedGeometry(edges.geometry, projected, visual, eye, size,
              this.options.widthPx, pass === 0 ? 0.0002 : 0.00002);
            return;
          }
          // ArrayCamera supplies a viewport for each eye in WebXR.
          if (camera.viewport) this.viewport.copy(camera.viewport);
          else renderer.getCurrentViewport(this.viewport);
          material.uniforms.viewportSize.value.set(Math.max(1, this.viewport.z), Math.max(1, this.viewport.w));
          material.uniformsNeedUpdate = true;
        };
        group.add(visual);
        pair.push(visual);
      }
      instances.push(pair);
    }
    return {source, edges, instances};
  }

  getMaterials(style) {
    if (!this.materials.has(style)) {
      const color = this.options[`${style}Color`];
      this.materials.set(style, [
        this.makeMaterial(color, this.options.occludedOpacity, THREE.GreaterDepth),
        this.makeMaterial(color, this.options.visibleOpacity, THREE.LessEqualDepth),
      ]);
    }
    return this.materials.get(style);
  }

  makeMaterial(color, opacity, depthFunc) {
    if (this.useWebGPU) {
      return new THREE.MeshBasicMaterial({
        color, opacity, depthFunc, transparent: true, depthTest: true, depthWrite: false,
        side: THREE.DoubleSide, forceSinglePass: true, toneMapped: false, visible: opacity > 0,
      });
    }
    return new THREE.ShaderMaterial({
      uniforms: {
        outlineColor: {value: new THREE.Color(color)},
        opacity: {value: opacity},
        widthPx: {value: this.options.widthPx},
        // Keep the X-ray pass from showing the mesh's own grazing edges.
        depthBias: {value: depthFunc === THREE.GreaterDepth ? 0.0002 : 0.00002},
        viewportSize: {value: new THREE.Vector2(1, 1)},
      },
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      depthFunc,
      side: THREE.DoubleSide,
      forceSinglePass: true,
      toneMapped: false,
      visible: opacity > 0,
    });
  }

  disposeMesh(entry) {
    for (const pair of entry.instances) {
      if (this.useWebGPU) for (const visual of pair) visual.geometry.dispose();
      for (const visual of pair) visual.removeFromParent();
    }
    entry.edges.geometry.dispose();
  }

  removeAsset(assetId) {
    this.emptyAssets.delete(assetId);
    const entry = this.assets.get(assetId);
    if (!entry) return;
    for (const mesh of entry.meshes) this.disposeMesh(mesh);
    entry.hull?.mesh.geometry.dispose();
    entry.group.removeFromParent();
    this.assets.delete(assetId);
  }

  dispose() {
    for (const assetId of this.assets.keys()) this.removeAsset(assetId);
    this.emptyAssets.clear();
    for (const materials of this.materials.values()) for (const material of materials) material.dispose();
    this.materials.clear();
    this.root.removeFromParent();
  }
}

function markVisual(object) {
  object.xb = {pointerEvents: 'none'};
  object.ignoreReticleRaycast = true;
  object.userData.isWorkspaceAssetSelectionVisual = true;
  object.raycast = NO_RAYCAST;
}

function isDisplayed(object) {
  for (let current = object; current; current = current.parent) {
    if (!current.visible || current.userData?.isModelViewerHelper) return false;
  }
  const materials = Array.isArray(object.material) ? object.material : [object.material];
  return materials.some((material) => material && material.visible !== false);
}

function geometrySignature(source) {
  const geometry = source.geometry;
  const position = geometry.attributes.position;
  const materials = Array.isArray(source.material) ? source.material : [source.material];
  return [position.version ?? position.data?.version, geometry.index?.version, geometry.drawRange.start, geometry.drawRange.count,
    ...geometry.groups.flatMap((group) => [group.start, group.count, group.materialIndex]),
    ...materials.map((material) => material?.visible)].join(':');
}

function positiveOr(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function opacityOr(value, fallback) {
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : fallback;
}

function displayedSources(content) {
  const sources = [];
  content.traverse((source) => {
    if (!source.isMesh || !source.geometry?.attributes.position || !isDisplayed(source)) return;
    sources.push({
      source, geometry: source.geometry, position: source.geometry.attributes.position,
      index: source.geometry.index, signature: geometrySignature(source),
      count: source.isInstancedMesh ? source.count : 1,
    });
  });
  return sources;
}

function sameSources(previous, current) {
  return previous.length === current.length && previous.every((part, index) => {
    const next = current[index];
    return part.source === next.source && part.geometry === next.geometry &&
      part.position === next.position && part.index === next.index &&
      part.signature === next.signature && part.count === next.count;
  });
}

// Only include vertices referenced by the currently displayed triangles. Kept-only
// indexed geometries can retain the original, larger position buffer.
function displayedVertexIndices(source) {
  const geometry = source.geometry;
  const index = geometry.index;
  const count = index ? index.count : geometry.attributes.position.count;
  const range = geometry.drawRange;
  const groups = Array.isArray(source.material)
    ? geometry.groups.filter((group) => source.material[group.materialIndex]?.visible !== false &&
      source.material[group.materialIndex])
    : [{start: 0, count}];
  const vertices = new Set();
  for (const group of groups) {
    const start = Math.max(0, range.start, group.start);
    const end = Math.min(count, range.start + range.count, group.start + group.count);
    for (let offset = start; offset + 2 < end; offset += 3) {
      for (let corner = 0; corner < 3; corner++) {
        vertices.add(index ? index.getX(offset + corner) : offset + corner);
      }
    }
  }
  return vertices;
}

function buildHull(content, sources) {
  const inverse = new THREE.Matrix4().copy(content.matrixWorld).invert();
  const instance = new THREE.Matrix4();
  const point = new THREE.Vector3();
  const points = [];
  const references = [];
  const parts = [];
  for (const {source, count} of sources) {
    const indices = displayedVertexIndices(source);
    for (let i = 0; i < count; i++) {
      const matrix = new THREE.Matrix4().multiplyMatrices(inverse, source.matrixWorld);
      if (source.isInstancedMesh) {
        source.getMatrixAt(i, instance);
        matrix.multiply(instance);
      }
      const part = {source, instance: i, matrix};
      updatePose(part);
      parts.push(part);
      for (const index of indices) {
        const position = source.getVertexPosition(index, point).applyMatrix4(matrix).clone();
        points.push(position);
        references.push({part, index});
      }
    }
  }
  const faces = hullFaces(points);
  if (!faces) return null;
  const pointIndices = new Map(points.map((position, index) => [position, index]));
  const compact = new Map();
  const positions = [];
  const hullReferences = [];
  const indices = [];
  for (const face of faces) {
    for (const position of face) {
      if (!compact.has(position)) {
        compact.set(position, compact.size);
        position.toArray(positions, positions.length);
        hullReferences.push(references[pointIndices.get(position)]);
      }
      indices.push(compact.get(position));
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  const mesh = new THREE.Mesh(geometry, null);
  mesh.userData.isOutlineHull = true;
  return {mesh, references: hullReferences, parts};
}

// Quickhull requires a volume. Use a projected 2D hull for flat assets.
function hullFaces(points) {
  if (points.length < 3) return null;
  const bounds = new THREE.Box3().setFromPoints(points);
  const tolerance = bounds.getSize(new THREE.Vector3()).length() * 1e-7;
  const origin = points[0];
  const direction = new THREE.Vector3();
  let second = origin;
  let longest = 0;
  for (const point of points) {
    const distance = point.distanceToSquared(origin);
    if (distance > longest) { longest = distance; second = point; }
  }
  if (longest <= tolerance * tolerance) return null;
  direction.subVectors(second, origin).normalize();
  const normal = new THREE.Vector3();
  const scratch = new THREE.Vector3();
  let largestArea = 0;
  for (const point of points) {
    scratch.subVectors(point, origin).cross(direction);
    if (scratch.lengthSq() > largestArea) { largestArea = scratch.lengthSq(); normal.copy(scratch); }
  }
  if (largestArea <= tolerance * tolerance) return null;
  normal.normalize();
  let depth = 0;
  for (const point of points) depth = Math.max(depth, Math.abs(scratch.subVectors(point, origin).dot(normal)));
  if (depth <= tolerance) {
    const vertical = new THREE.Vector3().crossVectors(normal, direction);
    const projected = points.map((point) => {
      scratch.subVectors(point, origin);
      return {point, x: scratch.dot(direction), y: scratch.dot(vertical)};
    }).sort((a, b) => a.x - b.x || a.y - b.y);
    const cross = (a, b, c) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
    const half = (ordered) => {
      const chain = [];
      for (const point of ordered) {
        while (chain.length >= 2 && cross(chain.at(-2), chain.at(-1), point) <= tolerance * tolerance) chain.pop();
        chain.push(point);
      }
      chain.pop();
      return chain;
    };
    const polygon = [...half(projected), ...half([...projected].reverse())].map((entry) => entry.point);
    return Array.from({length: Math.max(0, polygon.length - 2)}, (_, i) => [polygon[0], polygon[i + 1], polygon[i + 2]]);
  }
  const hull = new ConvexHull().setFromPoints(points);
  const faces = [];
  for (const face of hull.faces) {
    const vertices = [];
    let edge = face.edge;
    do { vertices.push(edge.head().point); edge = edge.next; } while (edge !== face.edge);
    for (let i = 1; i + 1 < vertices.length; i++) faces.push([vertices[0], vertices[i], vertices[i + 1]]);
  }
  return faces.length ? faces : null;
}

// Cache deformation inputs so a stationary skinned asset costs no vertex updates.
function updatePose(part) {
  const source = part.source;
  const bones = source.isSkinnedMesh ? source.skeleton?.bones || [] : [];
  const morphs = source.morphTargetInfluences || [];
  if (!source.isSkinnedMesh && !morphs.length) return false;
  if (source.isSkinnedMesh) source.updateMatrixWorld(true);
  const size = morphs.length + bones.length * 16 + (source.isSkinnedMesh ? 32 : 0);
  const changedSize = !part.pose || part.pose.length !== size;
  if (changedSize) part.pose = new Float64Array(size);
  let changed = changedSize;
  let offset = 0;
  const save = (value) => {
    if (part.pose[offset] !== value) changed = true;
    part.pose[offset++] = value;
  };
  for (const value of morphs) save(value);
  if (source.isSkinnedMesh) {
    for (const value of source.bindMatrix.elements) save(value);
    for (const value of source.bindMatrixInverse.elements) save(value);
    for (const bone of bones) for (const value of bone.matrixWorld.elements) save(value);
  }
  return changed;
}

// Track the cached hull's source vertices through local transforms and skinning.
function updateHullPose(hull, content) {
  const inverse = new THREE.Matrix4().copy(content.matrixWorld).invert();
  const matrix = new THREE.Matrix4();
  const instance = new THREE.Matrix4();
  let changed = false;
  for (const part of hull.parts) {
    matrix.multiplyMatrices(inverse, part.source.matrixWorld);
    if (part.source.isInstancedMesh) {
      part.source.getMatrixAt(part.instance, instance);
      matrix.multiply(instance);
    }
    if (updatePose(part) ||
        matrix.elements.some((value, i) => Math.abs(value - part.matrix.elements[i]) > 1e-7)) changed = true;
    part.matrix.copy(matrix);
  }
  if (!changed) return false;
  const position = hull.mesh.geometry.attributes.position;
  const point = new THREE.Vector3();
  hull.references.forEach(({part, index}, i) => {
    part.source.getVertexPosition(index, point).applyMatrix4(part.matrix);
    position.setXYZ(i, point.x, point.y, point.z);
  });
  return true;
}

// Weld positions across UV and normal seams so triangulation stays invisible.
function buildEdges(source) {
  const geometry = source.geometry;
  const position = geometry.attributes.position;
  const index = geometry.index;
  const vertexCount = position.count;
  const welded = new Uint32Array(vertexCount);
  const positions = new Map();
  const bounds = new THREE.Box3().setFromBufferAttribute(position);
  const size = bounds.getSize(new THREE.Vector3());
  const tolerance = Math.max(size.x, size.y, size.z, 1e-12) * 1e-7;
  for (let vertex = 0; vertex < vertexCount; vertex++) {
    const key = [position.getX(vertex) - bounds.min.x, position.getY(vertex) - bounds.min.y,
      position.getZ(vertex) - bounds.min.z].map((value) => Math.round(value / tolerance)).join(':');
    if (!positions.has(key)) positions.set(key, positions.size);
    welded[vertex] = positions.get(key);
  }

  const edges = new Map();
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const normal = new THREE.Vector3();
  const count = index ? index.count : vertexCount;
  const range = geometry.drawRange;
  const ranges = Array.isArray(source.material)
    ? geometry.groups.filter((group) => source.material[group.materialIndex]?.visible !== false &&
      source.material[group.materialIndex])
    : [{start: 0, count}];
  for (const group of ranges) {
    const start = Math.max(range.start, group.start, 0);
    const end = Math.min(count, range.start + range.count, group.start + group.count);
    for (let offset = start; offset + 2 < end; offset += 3) {
      const triangle = [0, 1, 2].map((i) => index ? index.getX(offset + i) : offset + i);
      a.fromBufferAttribute(position, triangle[0]);
      b.fromBufferAttribute(position, triangle[1]);
      c.fromBufferAttribute(position, triangle[2]);
      normal.subVectors(b, a).cross(c.sub(a));
      if (normal.lengthSq() < 1e-20) continue;
      normal.normalize();
      const faceNormal = normal.clone();
      for (let side = 0; side < 3; side++) {
        const first = triangle[side];
        const second = triangle[(side + 1) % 3];
        const opposite = triangle[(side + 2) % 3];
        const low = Math.min(welded[first], welded[second]);
        const high = Math.max(welded[first], welded[second]);
        if (low === high) continue;
        const key = `${low}:${high}`;
        const edge = edges.get(key);
        if (!edge) {
          edges.set(key, {first, second, opposite, other: -1, normalA: faceNormal, normalB: null});
        } else if (edge.other === -1) {
          edge.other = opposite;
          // Orient the adjacent face consistently with the first edge.
          edge.normalB = faceNormal.clone();
          if (welded[first] === welded[edge.first]) edge.normalB.negate();
        } else {
          // Non-manifold edges remain visible as boundaries.
          edge.other = -2;
          edge.normalB = null;
        }
      }
    }
  }

  const deformed = source.userData?.isOutlineHull || source.isSkinnedMesh || !!source.morphTargetInfluences?.length;
  const retained = [];
  for (const edge of edges.values()) {
    if (!deformed && edge.normalB && edge.normalA.dot(edge.normalB) > 0.999999) continue;
    retained.push(edge);
  }
  if (!retained.length) return null;

  const outline = new THREE.InstancedBufferGeometry();
  outline.setAttribute('position', new THREE.Float32BufferAttribute([
    0, -1, 0, 0, 1, 0, 1, -1, 0, 1, 1, 0,
  ], 3));
  outline.setIndex([0, 2, 1, 2, 3, 1]);
  const starts = new Float32Array(retained.length * 3);
  const ends = new Float32Array(retained.length * 3);
  const normalsA = new Float32Array(retained.length * 3);
  const normalsB = new Float32Array(retained.length * 3);
  const vertexIndices = deformed ? new Int32Array(retained.length * 4) : null;
  retained.forEach((edge, i) => {
    a.fromBufferAttribute(position, edge.first).toArray(starts, i * 3);
    a.fromBufferAttribute(position, edge.second).toArray(ends, i * 3);
    edge.normalA.toArray(normalsA, i * 3);
    edge.normalB?.toArray(normalsB, i * 3);
    if (vertexIndices) vertexIndices.set([edge.first, edge.second, edge.opposite, edge.other], i * 4);
  });
  for (const [name, data] of Object.entries({
    edgeStart: starts, edgeEnd: ends, faceNormalA: normalsA, faceNormalB: normalsB,
  })) {
    outline.setAttribute(name, new THREE.InstancedBufferAttribute(data, 3));
  }
  outline.instanceCount = retained.length;
  return {geometry: outline, vertexIndices};
}

function updateDeformedEdges(source, edges) {
  const position = source.geometry.attributes.position;
  if (!edges.vertices) edges.vertices = new Float32Array(position.count * 3);
  const point = new THREE.Vector3();
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const normal = new THREE.Vector3();
  for (let i = 0; i < position.count; i++) source.getVertexPosition(i, point).toArray(edges.vertices, i * 3);
  const attributes = edges.geometry.attributes;
  for (let i = 0; i < edges.geometry.instanceCount; i++) {
    const offset = i * 4;
    const [first, second, opposite, other] = edges.vertexIndices.subarray(offset, offset + 4);
    a.fromArray(edges.vertices, first * 3);
    b.fromArray(edges.vertices, second * 3);
    attributes.edgeStart.setXYZ(i, a.x, a.y, a.z);
    attributes.edgeEnd.setXYZ(i, b.x, b.y, b.z);
    c.fromArray(edges.vertices, opposite * 3);
    normal.subVectors(b, a).cross(c.sub(a)).normalize();
    attributes.faceNormalA.setXYZ(i, normal.x, normal.y, normal.z);
    if (other >= 0) {
      c.fromArray(edges.vertices, other * 3);
      normal.subVectors(c, a).cross(b.clone().sub(a)).normalize();
      attributes.faceNormalB.setXYZ(i, normal.x, normal.y, normal.z);
    }
  }
  for (const name of ['edgeStart', 'edgeEnd', 'faceNormalA', 'faceNormalB']) attributes[name].needsUpdate = true;
}

// WebGPU uses standard materials and projects the same edges on the CPU.
function createProjectedGeometry(edgeCount) {
  const geometry = new THREE.BufferGeometry();
  const positions = new THREE.BufferAttribute(new Float32Array(edgeCount * 12), 3);
  positions.setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute('position', positions);
  const indices = new Uint32Array(edgeCount * 6);
  for (let i = 0; i < edgeCount; i++) {
    const vertex = i * 4;
    indices.set([vertex, vertex + 2, vertex + 1, vertex + 2, vertex + 3, vertex + 1], i * 6);
  }
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.setDrawRange(0, 0);
  return geometry;
}

function updateProjectedGeometry(edges, output, visual, camera, viewport, width, bias) {
  const view = new THREE.Matrix4().multiplyMatrices(camera.matrixWorldInverse, visual.matrixWorld);
  const projection = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, view);
  const inverse = projection.clone().invert();
  const normalMatrix = new THREE.Matrix3().getNormalMatrix(view);
  const viewportWidth = viewport.z || viewport.x;
  const viewportHeight = viewport.w || viewport.y;
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const direction = new THREE.Vector3();
  const normal = new THREE.Vector3();
  const start = new THREE.Vector4();
  const end = new THREE.Vector4();
  const corner = new THREE.Vector4();
  const attributes = edges.attributes;
  const positions = output.attributes.position;
  let count = 0;
  for (let i = 0; i < edges.instanceCount; i++) {
    a.fromBufferAttribute(attributes.edgeStart, i).applyMatrix4(view);
    b.fromBufferAttribute(attributes.edgeEnd, i);
    if (camera.isOrthographicCamera) direction.set(0, 0, 1);
    else direction.copy(a).negate();
    const facingA = normal.fromBufferAttribute(attributes.faceNormalA, i).applyMatrix3(normalMatrix).dot(direction) >= 0;
    normal.fromBufferAttribute(attributes.faceNormalB, i);
    const boundary = normal.lengthSq() < 0.000001;
    const facingB = normal.applyMatrix3(normalMatrix).dot(direction) >= 0;
    if (!boundary && facingA === facingB) continue;
    start.set(a.x, a.y, a.z, 1).applyMatrix4(camera.projectionMatrix);
    b.applyMatrix4(view);
    end.set(b.x, b.y, b.z, 1).applyMatrix4(camera.projectionMatrix);
    if (start.w <= 0 || end.w <= 0) continue;
    const dx = (end.x / end.w - start.x / start.w) * viewportWidth;
    const dy = (end.y / end.w - start.y / start.w) * viewportHeight;
    const length = Math.hypot(dx, dy);
    if (length < 0.0001) continue;
    for (let vertex = 0; vertex < 4; vertex++) {
      const side = vertex % 2 ? 1 : -1;
      corner.copy(vertex < 2 ? start : end);
      corner.x += -dy / length * side * width / viewportWidth * corner.w;
      corner.y += dx / length * side * width / viewportHeight * corner.w;
      corner.z -= bias * corner.w;
      corner.applyMatrix4(inverse);
      positions.setXYZ(count * 4 + vertex, corner.x / corner.w, corner.y / corner.w, corner.z / corner.w);
    }
    count++;
  }
  positions.needsUpdate = true;
  output.setDrawRange(0, count * 6);
}
