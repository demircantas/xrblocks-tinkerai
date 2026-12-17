import * as THREE from 'three';
import * as xb from 'xrblocks';
import {isTransformSourceHeld} from './WorkspaceTwoHandScaleController.js';

const DEFAULT_GIZMO_RADIUS = 0.14;
const MIN_GIZMO_RADIUS = 0.09;
const MAX_GIZMO_RADIUS = 0.42;
const MOVE_HANDLE_RADIUS = 0.03;
const HANDLE_OPACITY = 0.5;
const HOVER_OPACITY = 1.0;
const ACTIVE_OPACITY = 1.0;
const DIRECT_GRAB_SPHERE_THRESHOLD = MOVE_HANDLE_RADIUS;

function isFinitePosition(position) {
  return Number.isFinite(position.x) && Number.isFinite(position.y) &&
    Number.isFinite(position.z);
}

export class TransformGizmoController {
  constructor({
    sceneRoot,
    onTransformChanged = () => {},
    onStatus = () => {},
  } = {}) {
    this.sceneRoot = sceneRoot;
    this.onTransformChanged = onTransformChanged;
    this.onStatus = onStatus;

    this.root = new THREE.Group();
    this.root.name = 'TransformGizmoRoot';
    this.root.visible = false;
    this.root.xb = {pointerEvents: 'none'};
    this.root.renderOrder = 20;
    this.root.userData.isTransformGizmoRoot = true;
    this.sceneRoot.add(this.root);

    this.handles = [];
    this.controllerPositions = [];
    this.handleLocalPoint = new THREE.Vector3();
    this.target = null;
    this.enabled = false;
    this.activeInteraction = null;

    this.raycaster = new THREE.Raycaster();
    this.bounds = new THREE.Box3();
    this.boundsSize = new THREE.Vector3();
    this.boundsCenter = new THREE.Vector3();
    this.targetWorldPosition = new THREE.Vector3();
    this.targetWorldQuaternion = new THREE.Quaternion();
    this.controllerOrigin = new THREE.Vector3();
    this.controllerDirection = new THREE.Vector3();
    this.cameraDirection = new THREE.Vector3();
    this.plane = new THREE.Plane();
    this.currentPoint = new THREE.Vector3();
    this.delta = new THREE.Vector3();
    this.tmpVector = new THREE.Vector3();
    this.tmpMatrix = new THREE.Matrix4();
    this.tmpScale = new THREE.Vector3();
    this.pointerWorldPosition = new THREE.Vector3();

    this.buildHandles();
    this.occlusionBounds = new THREE.Box3().makeEmpty();
    for (const handle of this.handles) {
      if (!handle.visible || !handle.geometry) continue;
      if (!handle.geometry.boundingBox) handle.geometry.computeBoundingBox();
      if (!handle.geometry.boundingBox) continue;
      handle.updateMatrix();
      this.occlusionBounds.union(
        handle.geometry.boundingBox.clone().applyMatrix4(handle.matrix)
      );
    }
  }

  dispose() {
    this.stopInteraction();
    for (const handle of this.handles) {
      handle.geometry?.dispose?.();
      handle.material?.dispose?.();
    }
    this.root.removeFromParent();
  }

  setTarget(target, {enabled = true} = {}) {
    if (this.target !== target) {
      this.stopInteraction();
    }
    this.target = target || null;
    this.setEnabled(enabled);
    this.update();
  }

  setEnabled(enabled) {
    this.enabled = !!this.target && enabled;
    if (!this.enabled) {
      this.stopInteraction();
    }
    this.root.visible = this.enabled;
    this.root.xb.pointerEvents = this.enabled ? 'auto' : 'none';
  }


  isInteracting() {
    return !!this.activeInteraction;
  }

  onSelectStart(event, {competingAsset = false} = {}) {
    if (!this.enabled || !this.target || this.activeInteraction) return false;
    const controller = event.source.controller;
    if (!isTransformSourceHeld(controller)) return false;
    const hit = this.findHandleHit(event, controller, competingAsset);
    if (!hit) return false;

    const interaction = this.beginInteraction(hit, controller);
    if (!interaction) return false;

    this.activeInteraction = interaction;
    interaction.inputSource = controller.inputSource;
    this.setHandleActive(interaction.handle, true);
    this.onStatus(interaction.statusStart || 'Transform interaction started.');
    return true;
  }

  onSelecting(event) {
    if (!this.activeInteraction) return false;
    const controller = event.source.controller;
    if (controller !== this.activeInteraction.controller) return true;
    this.updateInteraction(this.activeInteraction, controller);
    return true;
  }

  onSelectEnd(event) {
    if (!this.activeInteraction) return false;
    if (event.source.controller !== this.activeInteraction.controller) return false;
    const handle = this.activeInteraction.handle;
    this.stopInteraction();
    this.setHandleActive(handle, false);
    this.onStatus('Transform interaction finished.');
    return true;
  }

  update() {
    if (!this.enabled || !this.target) {
      this.root.visible = false;
      return;
    }

    this.root.visible = true;
    for (const mesh of this.handles) {
      mesh.ignoreReticleRaycast = !!xb.core.renderer?.xr?.isPresenting;
    }
    this.updateTargetWorldPose();
    this.updateGizmoPose();

    if (this.activeInteraction) {
      this.updateInteraction(this.activeInteraction, this.activeInteraction.controller);
    }

    this.updateHandleVisualState();
  }

  buildHandles() {
    const moveGeometry = new THREE.SphereGeometry(MOVE_HANDLE_RADIUS, 20, 20);
    this.createHandle({
      name: 'move',
      color: '#f8fafc',
      geometry: moveGeometry,
    });
  }

  createHandle({name, color, geometry}) {
    const material = new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      opacity: HANDLE_OPACITY,
      depthTest: false,
      toneMapped: false,
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = name;
    mesh.renderOrder = 20;
    mesh.userData.isTransformGizmo = true;
    mesh.userData.transformHandle = {name};
    this.root.add(mesh);
    this.handles.push(mesh);
    return mesh;
  }



  updateTargetWorldPose() {
    // Refresh the target chain without traversing unrelated assets and panels.
    this.target.updateWorldMatrix(true, true, true);
    this.target.matrixWorld.decompose(
      this.targetWorldPosition, this.targetWorldQuaternion, this.tmpScale
    );
  }

  updateGizmoPose() {
    const contentRoot = this.findContentRoot(this.target);
    this.bounds.makeEmpty();
    if (contentRoot) {
      this.bounds.setFromObject(contentRoot);
    }
    if (this.bounds.isEmpty()) {
      this.boundsCenter.copy(this.targetWorldPosition);
      this.boundsSize.setScalar(DEFAULT_GIZMO_RADIUS * 2);
    } else {
      this.bounds.getCenter(this.boundsCenter);
      this.bounds.getSize(this.boundsSize);
    }

    const maxDimension = Math.max(this.boundsSize.x, this.boundsSize.y, this.boundsSize.z);
    const gizmoRadius = THREE.MathUtils.clamp(maxDimension * 0.6, MIN_GIZMO_RADIUS, MAX_GIZMO_RADIUS);
    this.root.position.copy(this.targetWorldPosition);
    this.root.quaternion.copy(this.targetWorldQuaternion);
    this.root.scale.setScalar(gizmoRadius);
    const moveHandle = this.handles.find(
      (mesh) => mesh.userData?.transformHandle?.name === 'move'
    );
    if (moveHandle) this.setHandleVisualScale(moveHandle, 1);
  }

  findContentRoot(target) {
    if (!target) return null;
    const previewModel = target.children?.find(
      (child) => child.userData?.isAssetPreviewModel
    );
    if (previewModel) {
      return previewModel.gltfMesh?.scene ||
        previewModel.children.find(
          (child) => child.type === 'Group' || child.type === 'Scene'
        ) ||
        previewModel;
    }
    return target.gltfMesh?.scene ||
      target.children.find((child) => child.type === 'Group' || child.type === 'Scene') ||
      target;
  }

  findHandleHit(event, controller, competingAsset) {
    const controllerId = xb.user.controllers.indexOf(controller);
    const intersection = event.intersection || (controllerId >= 0
      ? xb.user.getRayIntersection(controllerId)
      : null);
    const intersections = intersection ? [intersection] : [];
    for (const intersection of intersections) {
      let current = intersection.object;
      while (current) {
        if (current.parent === this.root && current.visible && current.userData?.transformHandle) {
          return {
            intersection,
            object: current,
            handle: current.userData.transformHandle,
          };
        }
        current = current.parent;
      }
    }

    if (xb.core.renderer?.xr?.isPresenting) {
      return this.findHandleByProximity(controller, competingAsset);
    }

    return null;
  }

  findHandleByProximity(controller, competingAsset = false) {
    controller.updateMatrixWorld(true);
    const controllerWorld = controller.getWorldPosition(this.pointerWorldPosition).clone();
    let bestHit = null;
    let bestDistance = Infinity;

    for (const mesh of this.handles) {
      const handle = mesh.userData?.transformHandle;
      if (!handle || !mesh.visible) continue;
      const localPoint = mesh.worldToLocal(controllerWorld.clone());
      let score = Infinity;
      let hitPointLocal = null;

      if (handle.name === 'move') {
        score = localPoint.length();
        const radius = competingAsset ? MOVE_HANDLE_RADIUS : DIRECT_GRAB_SPHERE_THRESHOLD;
        if (score <= radius) {
          hitPointLocal = new THREE.Vector3(0, 0, 0);
        }
      }

      if (!hitPointLocal || score >= bestDistance) continue;
      bestDistance = score;
      bestHit = {
        intersection: {
          point: mesh.localToWorld(hitPointLocal.clone()),
          object: mesh,
        },
        object: mesh,
        handle,
      };
    }

    return bestHit;
  }

  containsMoveHandlePoint(point, tolerance = 0) {
    if (!point || !this.enabled || !this.root.visible) return false;
    const handle = this.handles.find((mesh) => mesh.visible && mesh.userData?.transformHandle?.name === 'move');
    if (!handle) return false;
    const local = handle.worldToLocal(this.handleLocalPoint.copy(point));
    const scale = handle.getWorldScale(this.tmpScale);
    const minScale = Math.min(Math.abs(scale.x), Math.abs(scale.y), Math.abs(scale.z));
    return minScale > 0 && local.length() <= MOVE_HANDLE_RADIUS + tolerance / minScale;
  }

  beginInteraction(hit, controller) {
    this.updateTargetWorldPose();
    this.updateGizmoPose();

    const handle = hit.handle;
    const originalPosition = this.targetWorldPosition.clone();
    if (handle.name === 'move') {
      if (xb.core.renderer?.xr?.isPresenting) {
        const controllerWorldPosition = this.getControllerWorldPosition(controller);
        if (!controllerWorldPosition) return null;
        return {
          mode: 'move',
          controller,
          handle,
          originalPosition,
          controllerStartPosition: controllerWorldPosition,
          statusStart: 'Moving active asset freely in XR.',
        };
      }

      xb.core.camera.getWorldDirection(this.cameraDirection).normalize();
      this.plane.setFromNormalAndCoplanarPoint(this.cameraDirection, originalPosition);
      const startPoint = this.intersectControllerPlane(controller, this.plane);
      if (!startPoint) {
        return null;
      }
      return {
        mode: 'move',
        controller,
        handle,
        plane: this.plane.clone(),
        originalPosition,
        startPoint,
        statusStart: 'Moving active asset.',
      };
    }

    return null;
  }

  updateInteraction(interaction, controller) {
    if (!this.target) return;
    if (
      !isTransformSourceHeld(controller) ||
      controller.inputSource !== interaction.inputSource ||
      xb.core.input?.controllersEnabled === false ||
      (controller.inputSource && xb.core.input?.controllers &&
        !xb.core.input.controllers.includes(controller))
    ) {
      this.stopInteraction();
      return;
    }

    if (interaction.mode === 'move') {
      if (xb.core.renderer?.xr?.isPresenting && interaction.controllerStartPosition) {
        const controllerPosition = this.getControllerWorldPosition(controller);
        if (!controllerPosition) {
          this.stopInteraction();
          return;
        }
        const delta = this.delta.copy(controllerPosition).sub(interaction.controllerStartPosition);
        const nextWorldPosition = this.tmpVector.copy(interaction.originalPosition).add(delta);
        this.setTargetWorldPosition(nextWorldPosition);
      } else {
        const point = this.intersectControllerPlane(controller, interaction.plane);
        if (!point) return;
        const delta = this.delta.copy(point).sub(interaction.startPoint);
        const nextWorldPosition = this.tmpVector.copy(interaction.originalPosition).add(delta);
        this.setTargetWorldPosition(nextWorldPosition);
      }
    }

    this.onTransformChanged(this.target);
    this.updateTargetWorldPose();
    this.updateGizmoPose();
    this.updateHandleVisualState();
  }

  stopInteraction() {
    if (this.activeInteraction?.handle) {
      this.setHandleActive(this.activeInteraction.handle, false);
    }
    this.activeInteraction = null;
  }

  updateHandleVisualState() {
    const controllerPositions = this.controllerPositions;
    let count = 0;
    if (xb.core.renderer?.xr?.isPresenting) {
      for (const controller of xb.core.input?.controllers || []) {
        controller.getWorldPosition(controllerPositions[count] ??= new THREE.Vector3());
        count++;
      }
    }

    for (const mesh of this.handles) {
      const meshHandle = mesh.userData?.transformHandle;
      if (!meshHandle) continue;
      const isActive = this.activeInteraction?.handle?.name === meshHandle.name;
      let isNear = false;
      for (let i = 0; !isActive && !isNear && i < count; i++) {
        isNear = this.getHandleProximityScore(mesh, controllerPositions[i]) < Infinity;
      }
      mesh.material.opacity = isActive ? ACTIVE_OPACITY : isNear ? HOVER_OPACITY : HANDLE_OPACITY;
      this.setHandleVisualScale(mesh, isActive ? 1.1 : isNear ? 1.04 : 1.0);
    }
  }

  setHandleVisualScale(mesh, multiplier) {
    const isMoveHandle = mesh.userData?.transformHandle?.name === 'move';
    const gizmoScale = Math.max(Math.abs(this.root.scale.x), 1e-6);
    mesh.scale.setScalar(isMoveHandle ? multiplier / gizmoScale : multiplier);
  }

  getHandleProximityScore(mesh, controllerWorld) {
    const handle = mesh.userData?.transformHandle;
    if (!handle) return Infinity;
    const localPoint = mesh.worldToLocal(this.handleLocalPoint.copy(controllerWorld));

    if (handle.name === 'move') {
      const score = localPoint.length();
      return score <= DIRECT_GRAB_SPHERE_THRESHOLD ? score : Infinity;
    }

    return Infinity;
  }

  setHandleActive(handle, isActive) {
    for (const mesh of this.handles) {
      const meshHandle = mesh.userData?.transformHandle;
      if (!meshHandle) continue;
      const matches = meshHandle.name === handle?.name;
      mesh.material.opacity = matches && isActive ? ACTIVE_OPACITY : HANDLE_OPACITY;
      this.setHandleVisualScale(mesh, matches && isActive ? 1.1 : 1.0);
    }
  }

  getControllerWorldPosition(controller) {
    controller.updateMatrixWorld(true);
    const position = controller.getWorldPosition(this.pointerWorldPosition);
    return isFinitePosition(position) ? position.clone() : null;
  }

  intersectControllerPlane(controller, plane) {
    controller.updateMatrixWorld(true);
    controller.getWorldPosition(this.controllerOrigin);
    this.tmpMatrix.identity().extractRotation(controller.matrixWorld);
    this.controllerDirection.set(0, 0, -1).applyMatrix4(this.tmpMatrix).normalize();
    this.raycaster.ray.origin.copy(this.controllerOrigin);
    this.raycaster.ray.direction.copy(this.controllerDirection);
    const result = this.raycaster.ray.intersectPlane(plane, this.currentPoint);
    return result && isFinitePosition(result) ? this.currentPoint.clone() : null;
  }

  setTargetWorldPosition(worldPosition) {
    if (!this.target) return;
    if (this.target.parent) {
      const localPosition = this.tmpVector.copy(worldPosition);
      this.target.parent.worldToLocal(localPosition);
      this.target.position.copy(localPosition);
    } else {
      this.target.position.copy(worldPosition);
    }
    this.target.updateMatrix();
    this.target.updateMatrixWorld(true);
  }

}
