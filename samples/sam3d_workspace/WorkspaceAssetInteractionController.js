import * as THREE from 'three';
import {getTree, hasHelperAncestor, isEffectivelyVisible, visitTriangles} from './WorkspaceTriangleRanges.js';
import {WorkspaceAssetOutline} from './WorkspaceAssetOutline.js';
import {findNearFieldAsset} from './WorkspaceNearField.js';
import {findConeAssets} from './WorkspaceConeSelection.js';

export const DEFAULT_SELECTION_CLICK_MS = 300;
export const DEFAULT_CONE_HALF_ANGLE_DEGREES = 3;
const CONE_CANDIDATE_BAND_DEGREES = 0.35;
const CONE_CANDIDATE_DIRECTION_DEGREES = 0.7;
const CONE_HOVER_EXIT_DEGREES = 0.3;
const DOUBLE_SIDED = {isMaterial: true, side: THREE.DoubleSide};

/**
 * Picks workspace assets without adding them to XR Blocks' pointer hit list.
 * UI therefore remains ray-accessible through models; the scene can still
 * select a model when the resolved XR Blocks target is empty.
 */
export class WorkspaceAssetInteractionController {
  constructor({sceneRoot, onSelect = () => {}, clickDurationMs = DEFAULT_SELECTION_CLICK_MS,
    outlinesEnabled = true, outlineOptions, selectionMode = 'nearest', onChoose = () => {},
    nearFieldEnabled = false, nearFieldTolerance = 0.035, nearFieldExitPadding = 0.01,
    coneHalfAngleDegrees = DEFAULT_CONE_HALF_ANGLE_DEGREES} = {}) {
    this.sceneRoot = sceneRoot;
    this.onSelect = onSelect;
    this.onChoose = onChoose;
    this.selectionMode = selectionMode;
    this.nearFieldEnabled = nearFieldEnabled || selectionMode === 'near';
    this.nearFieldTolerance = nearFieldTolerance;
    this.nearFieldExitPadding = nearFieldExitPadding;
    this.coneHalfAngleDegrees = coneHalfAngleDegrees;
    this.outline = outlinesEnabled ? new WorkspaceAssetOutline(sceneRoot, outlineOptions) : null;
    this.clickDurationMs = Number.isFinite(clickDurationMs) && clickDurationMs > 0
      ? clickDurationMs : DEFAULT_SELECTION_CLICK_MS;
    this.raycaster = new THREE.Raycaster();
    this.assets = new Map();
    this.selectionCandidates = new Map();
    this.hoveredByController = new Map();
    this.hoverHitsByController = new Map();
    this.selectedAssetId = null;
    this.paintingAssetId = null;
    this._origin = new THREE.Vector3();
    this._direction = new THREE.Vector3();
    this._orientation = new THREE.Quaternion();
  }

  registerAsset(assetId, root, content, {prepareOutline = true} = {}) {
    if (!assetId || !root || !content) return;
    this.unregisterAsset(assetId);
    this.assets.set(assetId, {assetId, root, content});
    if (prepareOutline) this.prepareOutline(assetId);
    this.refreshVisuals();
  }

  unregisterAsset(assetId) {
    const entry = this.assets.get(assetId);
    if (!entry) return;
    this.outline?.removeAsset(assetId);
    this.assets.delete(assetId);
    if (this.selectedAssetId === assetId) this.selectedAssetId = null;
    if (this.paintingAssetId === assetId) this.paintingAssetId = null;
    for (const [controller, hoveredAssetId] of this.hoveredByController) {
      if (hoveredAssetId === assetId) {
        this.hoveredByController.delete(controller);
        this.hoverHitsByController.delete(controller);
      }
    }
    for (const [controller, pending] of this.selectionCandidates) {
      if (pending.assetId === assetId) this.selectionCandidates.delete(controller);
    }
    for (const hit of this.hoverHitsByController.values()) {
      if (hit.choices) hit.choices = hit.choices.filter((choice) => choice.assetId !== assetId);
    }
    this.refreshVisuals();
  }

  pick(ray) {
    return this.pickHit(ray)?.assetId || null;
  }

  rayFromController(controller) {
    if (!controller) return null;
    controller.getWorldPosition(this._origin);
    controller.getWorldQuaternion(this._orientation);
    this._direction.set(0, 0, -1).applyQuaternion(this._orientation).normalize();
    return new THREE.Ray(this._origin.clone(), this._direction.clone());
  }

  beginSelection(controller, {blocked = false, nearPoint = null, allowConic = true} = {}) {
    if (!controller) return null;
    this.cancelSelection(controller);
    if (blocked) return null;
    // Pinch acts on the object the user was already hovering. Sampling the
    // ray again at pinch start/end is unstable on tracked hands because the
    // pinch pose can move the aim ray slightly off a small model.
    const cachedHit = this.hoverHitsByController.get(controller);
    const cachedAssetId = allowConic || !cachedHit?.conic ? this.hoveredByController.get(controller) : null;
    const hit = cachedAssetId ? cachedHit :
      this.getSelectionHit(this.rayFromController(controller), {nearPoint, allowConic});
    const candidate = cachedAssetId || hit?.assetId;
    if (candidate) {
      this.selectionCandidates.set(controller, {
        assetId: candidate,
        choices: hit?.choices,
        nearField: !!hit?.nearField,
        startedAt: performance.now(),
        inputSource: controller.inputSource,
      });
    }
    return candidate || null;
  }

  endSelection(controller, {released = false, blocked = false} = {}) {
    if (!controller || !this.selectionCandidates.has(controller)) return null;
    const pending = this.selectionCandidates.get(controller);
    this.selectionCandidates.delete(controller);
    if (blocked || !released || !this.isPendingSelectionValid(controller, pending)) return null;
    if (pending.choices?.length > 1) {
      const ids = pending.choices.map(({assetId}) => assetId).filter((id) => this.assets.has(id));
      if (ids.length > 1) {
        this.onChoose(ids, controller);
        return null;
      }
    }
    if (this.selectionMode === 'cycle' && pending.assetId === this.selectedAssetId) return null;
    return this.select(pending.assetId) ? pending.assetId : null;
  }

  isPendingSelectionValid(controller, pending) {
    return controller.visible !== false && controller.userData?.connected !== false &&
      controller.inputSource === pending.inputSource && this.assets.has(pending.assetId) &&
      performance.now() - pending.startedAt <= this.clickDurationMs;
  }

  updatePendingSelections(isSourceAvailable = () => true) {
    for (const [controller, pending] of this.selectionCandidates) {
      if (!isSourceAvailable(controller, pending) || !this.isPendingSelectionValid(controller, pending)) {
        this.selectionCandidates.delete(controller);
      }
    }
  }

  cancelSelection(controller) {
    if (controller) this.selectionCandidates.delete(controller);
  }

  cancelPendingSelections() {
    this.selectionCandidates.clear();
  }

  updateHover(controller, {blocked = false, nearPoint = null, allowConic = true} = {}) {
    if (!controller) return null;
    const previous = this.hoveredByController.get(controller) || null;
    const previousChoices = this.hoverHitsByController.get(controller)?.choices || [];
    if (!blocked && previous && this.selectionCandidates.get(controller)?.assetId === previous) {
      return previous;
    }
    const previousNear = this.hoverHitsByController.get(controller)?.nearField ? previous : null;
    const hit = blocked ? null : this.getSelectionHit(this.rayFromController(controller), {
      nearPoint, previousNear, previousId: previous, allowConic,
    });
    const assetId = hit?.assetId || null;
    if (assetId) this.hoveredByController.set(controller, assetId);
    else this.hoveredByController.delete(controller);
    if (hit) this.hoverHitsByController.set(controller, hit);
    else this.hoverHitsByController.delete(controller);
    const choicesChanged = previousChoices.length !== (hit?.choices?.length || 0) ||
      previousChoices.some((choice, index) => choice.assetId !== hit?.choices?.[index]?.assetId);
    if (previous !== assetId || choicesChanged) this.refreshVisuals();
    return assetId;
  }

  getHoveredAssetId(controller) {
    return this.hoveredByController.get(controller) || null;
  }

  removeController(controller) {
    this.selectionCandidates.delete(controller);
    this.hoveredByController.delete(controller);
    this.hoverHitsByController.delete(controller);
    this.refreshVisuals();
  }

  select(assetId) {
    if (!this.assets.has(assetId)) return false;
    this.selectedAssetId = assetId;
    this.paintingAssetId = null;
    this.onSelect(assetId);
    this.refreshVisuals();
    return true;
  }

  setSelectedAsset(assetId) {
    const next = this.assets.has(assetId) ? assetId : null;
    if (this.selectedAssetId === next) return;
    this.selectedAssetId = next;
    this.refreshVisuals();
  }

  setPaintingAsset(assetId) {
    const next = this.assets.has(assetId) ? assetId : null;
    if (this.paintingAssetId === next) return;
    this.paintingAssetId = next;
    this.refreshVisuals();
  }

  refreshVisuals() {
    if (!this.outline) return;
    const hoveredIds = new Set(this.hoveredByController.values());
    for (const hit of this.hoverHitsByController.values()) {
      for (const choice of hit.choices || []) hoveredIds.add(choice.assetId);
    }
    if (this.sceneRoot.assetChooser?.group) {
      for (const target of this.sceneRoot.assetChooser.targets) {
        if (target.userData.choice) hoveredIds.add(target.userData.choice);
      }
    }
    for (const entry of this.assets.values()) {
      const style = entry.assetId === this.paintingAssetId ? 'painting'
        : entry.assetId === this.selectedAssetId ? 'selected'
        : hoveredIds.has(entry.assetId) ? 'hover' : null;
      this.outline.syncAsset(entry.assetId, entry.content, style);
    }
  }

  invalidateOutline(assetId) {
    this.outline?.removeAsset(assetId);
  }

  prepareOutline(assetId) {
    const entry = this.assets.get(assetId);
    if (!entry) return;
    // View setup runs on load and after segmentation, before first hover.
    entry.content.updateWorldMatrix(true, true);
    entry.content.traverseVisible((mesh) => {
      if (mesh.isMesh && mesh.geometry?.attributes.position && !hasHelperAncestor(mesh, entry.content)) {
        const tree = getTree(mesh);
        const owner = mesh.isSkinnedMesh ? mesh : mesh.geometry;
        if (tree && !owner.boundingSphere) owner.computeBoundingSphere();
      }
    });
    this.outline?.prepareAsset(assetId, entry.content);
  }

  dispose() {
    for (const assetId of this.assets.keys()) this.unregisterAsset(assetId);
    this.selectionCandidates.clear();
    this.hoveredByController.clear();
    this.hoverHitsByController.clear();
    this.outline?.dispose();
  }

  pickHit(ray) {
    if (!ray || !this.assets.size) return null;
    this.raycaster.ray.copy(ray);
    let nearest = null;
    const hits = [];
    for (const {assetId, content} of this.assets.values()) {
      if (!isEffectivelyVisible(content)) continue;
      content.updateWorldMatrix(true, true);
      hits.length = 0;
      intersectVisibleAsset(content, this.raycaster, hits);
      for (const hit of hits) {
        const material = hit.object.material;
        const surface = Array.isArray(material) ? material[hit.face?.materialIndex] : material;
        if (surface?.visible === false) continue;
        if (nearest && hit.distance >= nearest.distance) continue;
        nearest = {assetId, distance: hit.distance, point: hit.point};
      }
    }
    return nearest;
  }

  getSelectionHit(ray, {nearPoint = null, previousNear = null, previousId = null, allowConic = true} = {}) {
    const resolvesStacks = this.selectionMode === 'cycle' || this.selectionMode === 'chooser';
    const candidates = resolvesStacks ? this.collectSelectionHits(ray) : null;
    // Exact depth stacks retain their existing priority during near contact.
    const exactStack = candidates?.length > 1;
    if (!exactStack) {
      const nearHit = this.nearFieldEnabled && findNearFieldAsset(
        this.assets, nearPoint, this.nearFieldTolerance, previousNear, this.nearFieldExitPadding,
        resolvesStacks && !!ray);
      if (nearHit) return nearHit;
    }
    if (candidates) {
      const stack = !candidates.length && allowConic ? this.conicSelectionHits(ray, previousId) : candidates;
      if (stack.length > 1) {
        if (this.selectionMode === 'chooser') return {...stack[0], choices: stack};
        const selectedIndex = stack.findIndex(({assetId}) => assetId === this.selectedAssetId);
        return stack[(selectedIndex + 1) % stack.length];
      }
      return stack[0] || null;
    }
    const exact = this.pickHit(ray);
    if (exact || !allowConic) return exact;
    const cone = this.coneHits(ray, previousId);
    return preferredConeHit(cone, previousId);
  }

  collectSelectionHits(ray) {
    if (!ray) return [];
    this.raycaster.ray.copy(ray);
    const candidates = [];
    const hits = [];
    for (const {assetId, content} of this.assets.values()) {
      content.updateWorldMatrix(true, true);
      let nearest = null;
      content.traverseVisible((object) => {
        if (!object.isMesh || !object.material || !object.layers.test(this.raycaster.layers) ||
            !isEffectivelyVisible(object) || hasHelperAncestor(object, content)) return;

        // Raycast against the displayed geometry with a query-only material.
        // Back faces are needed when the ray starts inside a closed mesh.
        const material = object.material;
        hits.length = 0;
        if (!raycastTree(object, DOUBLE_SIDED, this.raycaster, hits)) {
          const queryMesh = Object.create(object);
          queryMesh.material = Array.isArray(material) ? material.map(() => DOUBLE_SIDED) : DOUBLE_SIDED;
          queryMesh.raycast(this.raycaster, hits);
        }
        for (const hit of hits) {
          const surface = Array.isArray(material) ? material[hit.face?.materialIndex] : material;
          if (!surface || surface.visible === false) continue;
          if (!nearest || hit.distance < nearest.distance) {
            nearest = {assetId, distance: hit.distance, point: hit.point};
          }
        }
      });
      if (nearest) candidates.push(nearest);
    }
    return candidates.sort(compareDepth);
  }

  conicSelectionHits(ray, previousId = null) {
    const cone = this.coneHits(ray, previousId);
    if (!cone.length) return [];
    // Only angular peers of the best surface participate in depth cycling
    // and the chooser. Unrelated objects elsewhere in the cone stay out.
    const band = THREE.MathUtils.degToRad(CONE_CANDIDATE_BAND_DEGREES);
    const minDot = Math.cos(THREE.MathUtils.degToRad(CONE_CANDIDATE_DIRECTION_DEGREES));
    const bestDirection = preferredConeHit(cone, previousId).point.clone().sub(ray.origin).normalize();
    const direction = new THREE.Vector3();
    return cone.filter((hit) => {
      direction.copy(hit.point).sub(ray.origin).normalize();
      return hit.angle <= cone[0].angle + band && direction.dot(bestDirection) >= minDot;
    }).sort(compareDepth);
  }

  coneHits(ray, previousId = null) {
    // Both exact queries update the asset matrices before this fallback.
    return findConeAssets(this.assets, ray, this.coneHalfAngleDegrees, {
      previousId, exitDegrees: CONE_HOVER_EXIT_DEGREES, matricesCurrent: true,
    });
  }
}

function preferredConeHit(hits, previousId) {
  const best = hits[0];
  if (!best) return null;
  const exitAngle = best.angle + THREE.MathUtils.degToRad(CONE_HOVER_EXIT_DEGREES);
  return hits.find((hit) => hit.assetId === previousId && hit.angle <= exitAngle) || best;
}

function compareDepth(a, b) {
  return a.distance - b.distance || (a.assetId < b.assetId ? -1 : a.assetId > b.assetId ? 1 : 0);
}

function intersectVisibleAsset(object, raycaster, hits) {
  // Three.js intersects invisible descendants unless the caller prunes them.
  // Kept-only assets can still contain a hidden, full-resolution mesh.
  if (!object.visible || object.userData?.isModelViewerHelper ||
      object.userData?.isWorkspaceAssetSelectionVisual) return;
  if (object.layers.test(raycaster.layers) &&
      !raycastTree(object, object.material, raycaster, hits) &&
      object.raycast(raycaster, hits) === false) return;
  for (const child of object.children) intersectVisibleAsset(child, raycaster, hits);
}

// Limit Three's own raycast to contiguous candidate runs. The query mesh owns
// its draw range so the rendered geometry and painting indices never change.
const queryMeshes = new WeakMap();
const localRay = new THREE.Ray();
const inverse = new THREE.Matrix4();
const sphere = new THREE.Sphere();

function raycastTree(mesh, material, raycaster, hits) {
  const geometry = mesh.geometry;
  if (!mesh.isMesh || mesh.isInstancedMesh || mesh.isBatchedMesh ||
      geometry.boundsTree || Array.isArray(mesh.material) || !material) return false;
  const prototype = mesh.isSkinnedMesh ? THREE.SkinnedMesh.prototype : THREE.Mesh.prototype;
  if (mesh.raycast !== prototype.raycast || mesh.getVertexPosition !== prototype.getVertexPosition) return false;
  const position = geometry.attributes.position;
  const count = geometry.index?.count ?? position?.count;
  const {start, count: length} = geometry.drawRange;
  const end = Math.min(start + length, count);
  if (!position || start % 3 || end % 3) return false;
  const owner = mesh.isSkinnedMesh ? mesh : geometry;
  if (!owner.boundingSphere) owner.computeBoundingSphere();
  sphere.copy(owner.boundingSphere).applyMatrix4(mesh.matrixWorld);
  if (!raycaster.ray.intersectsSphere(sphere)) return true;
  const tree = getTree(mesh);
  if (!tree) return false;
  localRay.copy(raycaster.ray).applyMatrix4(inverse.copy(mesh.matrixWorld).invert());

  let query = queryMeshes.get(mesh);
  if (!query) {
    query = Object.create(mesh);
    query.geometry = new THREE.BufferGeometry();
    queryMeshes.set(mesh, query);
  }
  query.material = material;
  query.geometry.attributes = geometry.attributes;
  query.geometry.morphAttributes = geometry.morphAttributes;
  query.geometry.morphTargetsRelative = geometry.morphTargetsRelative;
  query.geometry.index = geometry.index;
  query.geometry.boundingSphere = geometry.boundingSphere;
  query.geometry.boundingBox = geometry.boundingBox;
  visitTriangles(tree, [{start, end}], (box) => localRay.intersectsBox(box), (first, last) => {
    query.geometry.setDrawRange(first, last - first);
    query.raycast(raycaster, hits);
  });
  return true;
}
