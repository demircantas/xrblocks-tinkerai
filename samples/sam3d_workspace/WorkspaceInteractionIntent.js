import * as THREE from 'three';
import * as xb from 'xrblocks';
import {findNearFieldAsset} from './WorkspaceNearField.js';

// A narrow contact band is used only to disambiguate a ray over UI.
const SELECTED_SURFACE_CONTACT = 0.012;

/** Source-local intent shared by targeting and workspace gesture acquisition. */
export class WorkspaceInteractionIntent {
  constructor(scene) {
    this.scene = scene;
    this.decisions = new WeakMap();
    this.point = new THREE.Vector3();
  }

  contactPoint(controller, target, directPoint) {
    if (directPoint) return target.copy(directPoint);
    if (controller?.inputSource?.hand) return this.scene.getNearFieldPoint(controller, target);
    return controller?.getWorldPosition(target) || null;
  }

  decide(query) {
    if (this.decisions.has(query)) return this.decisions.get(query);
    const scene = this.scene;
    const owner = scene.workspaceGestureOwners.get(query.controller);
    let intent = owner ? 'owned' : null;
    if (!intent && xb.core?.renderer?.xr?.isPresenting && !scene.assetChooser?.group && !scene.workspaceModeTransition &&
        !scene.isSelectionMode && scene.shouldEnableTransformTools() &&
        (query.sourceType === 'hand-ray' || query.sourceType === 'controller-ray' ||
         query.sourceType === 'direct-touch')) {
      const point = this.contactPoint(query.controller, this.point, query.point);
      if (point && scene.transformGizmoController?.findHandleByContact(point)) {
        intent = 'move';
      } else if (point && query.sourceType !== 'direct-touch' && scene.activeAssetId && query.ray) {
        const picker = scene.assetInteractionController;
        const asset = picker?.assets.get(scene.activeAssetId);
        // The near-field query already rejects mesh bounds and uses the posed BVH.
        if (asset) {
          const selected = new Map([[scene.activeAssetId, asset]]);
          const contact = findNearFieldAsset(selected, point, SELECTED_SURFACE_CONTACT);
          if (contact && picker.collectSelectionHits(query.ray, scene.activeAssetId).length) {
            intent = 'scale';
          }
        }
      }
    }
    this.decisions.set(query, intent);
    return intent;
  }

  acceptHit(query, surface) {
    if (!this.scene.isUiTargetObject(surface)) return true;
    // Direct UI touch never counts as selected-surface intent. Sphere contact
    // and existing workspace owners still retain the source.
    return !this.decide(query);
  }

  allowNativeScale(query) {
    return !this.decide(query);
  }
}
