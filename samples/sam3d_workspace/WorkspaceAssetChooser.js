import * as THREE from 'three';
import * as xb from 'xrblocks';

// Draw above world geometry and below the XR Blocks reticle.
const CHOOSER_RENDER_ORDER = 1_500_000_000;

/** A stationary, ray-selectable panel of miniature asset snapshots. */
export class WorkspaceAssetChooser {
  constructor(sceneRoot, clickDurationMs, {onChoose = () => {}, onVisibilityChange = () => {}} = {}) {
    this.sceneRoot = sceneRoot;
    this.clickDurationMs = clickDurationMs;
    this.onChoose = onChoose;
    this.onVisibilityChange = onVisibilityChange;
    this.group = null;
    this.panel = null;
    this.targets = [];
    this.owned = new Set();
    this.pending = new Map();
    this.hovered = new Set();
    this.suspendedPointers = new Map();
    this.previewMaterials = new Map();
    this.raycaster = new THREE.Raycaster();
    this.controllerOrigin = new THREE.Vector3();
    this.controllerRotation = new THREE.Quaternion();
    this.onChildAdded = ({child}) => this.suspendPointer(child);
    this.onChildRemoved = ({child}) => this.restorePointer(child);
  }

  open(ids, assets, ray) {
    this.close();
    if (!ray || !ids?.length) return false;
    const group = new THREE.Group();
    group.name = 'WorkspaceAssetChooser';
    group.xb = {pointerEvents: 'auto'};
    group.userData.xrblocksOverlay = true;
    group.userData.isWorkspaceUiRoot = true;
    const position = ray.at(1, new THREE.Vector3());
    const orientation = new THREE.Matrix4().lookAt(ray.origin, position, new THREE.Vector3(0, 1, 0));
    this.sceneRoot.add(group);
    this.sceneRoot.worldToLocal(position);
    group.position.copy(position);
    group.quaternion.setFromRotationMatrix(orientation);
    group.quaternion.premultiply(this.sceneRoot.getWorldQuaternion(new THREE.Quaternion()).invert());
    this.group = group;
    // Suspend workspace pointer hits, including objects added while the chooser is open.
    this.suspendWorkspacePointers();
    this.sceneRoot.addEventListener('childadded', this.onChildAdded);
    this.sceneRoot.addEventListener('childremoved', this.onChildRemoved);

    // Capture chooser presses before global workspace handlers or other tools.
    const interaction = new xb.Script();
    interaction.onObjectSelectStart = (event) => {
      event.stopPropagation();
      event.stopGlobalPropagation();
      this.begin(event.source.controller, this.rayFromController(event.source.controller));
    };
    interaction.onObjectSelectEnd = (event) => {
      event.stopPropagation();
      event.stopGlobalPropagation();
      this.finish(event.source.controller, this.rayFromController(event.source.controller),
        event.reason === 'released' || event.reason === 'released-outside');
    };
    group.add(interaction);

    const columns = Math.min(4, ids.length);
    const rows = Math.ceil(ids.length / columns);
    const spacing = Math.min(0.25, 0.9 / columns, 0.7 / rows);
    const width = columns * spacing + spacing * 0.2;
    const height = rows * spacing + spacing * 0.55;
    const panel = this.box(width, height, 0.012, 0x182334, 0);
    // Replace scene depth under the panel so the miniature models can still
    // depth-test against one another while remaining visible over world assets.
    panel.material.depthFunc = THREE.AlwaysDepth;
    panel.position.z = -0.015;
    interaction.add(panel);
    this.panel = panel;

    ids.forEach((id, index) => {
      const x = (index % columns - (columns - 1) / 2) * spacing;
      const y = ((rows - 1) / 2 - Math.floor(index / columns)) * spacing - spacing * 0.12;
      const tile = this.box(spacing * 0.92, spacing * 0.92, 0.008, 0x344256, 1);
      tile.position.set(x, y, 0);
      tile.userData.choice = id;
      interaction.add(tile);
      this.targets.push(tile);
      const content = assets.get(id)?.content;
      if (content) this.addMiniature(interaction, content, x, y, spacing * 0.72);
    });
    const cancel = this.box(spacing * 0.3, spacing * 0.25, 0.008, 0x9b3434, 3);
    cancel.position.set(width / 2 - spacing * 0.2, height / 2 - spacing * 0.16, 0);
    cancel.userData.choice = null;
    interaction.add(cancel);
    this.targets.push(cancel);
    for (const angle of [-Math.PI / 4, Math.PI / 4]) {
      const stroke = this.box(spacing * 0.2, spacing * 0.025, 0.002, 0xffffff, 4);
      stroke.raycast = () => {};
      stroke.position.z = 0.006;
      stroke.rotation.z = angle;
      cancel.add(stroke);
    }
    this.onVisibilityChange(true);
    return true;
  }

  box(width, height, depth, color, layer) {
    const geometry = new THREE.BoxGeometry(width, height, depth);
    const material = new THREE.MeshBasicMaterial({color, transparent: true});
    this.owned.add(geometry);
    this.owned.add(material);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.renderOrder = CHOOSER_RENDER_ORDER + layer;
    return mesh;
  }

  previewMaterial(source) {
    if (!source) return source;
    let material = this.previewMaterials.get(source);
    if (!material) {
      material = source.clone();
      material.transparent = true;
      material.depthTest = true;
      material.depthFunc = THREE.LessEqualDepth;
      material.depthWrite = !source.transparent && source.depthWrite;
      if (material.transmission > 0) material.transmission = 0;
      this.previewMaterials.set(source, material);
      this.owned.add(material);
    }
    return material;
  }

  addMiniature(parent, content, x, y, size) {
    content.updateWorldMatrix(true, true);
    const miniature = new THREE.Group();
    const bounds = new THREE.Box3();
    const point = new THREE.Vector3();
    const matrix = new THREE.Matrix4();
    content.traverseVisible((source) => {
      if (!source.isMesh || !source.geometry || source.userData?.isModelViewerHelper ||
          source.userData?.isWorkspaceAssetSelectionVisual) return;
      // Bake the displayed pose into a private geometry when necessary.
      const geometry = source.isSkinnedMesh || source.morphTargetInfluences?.length
        ? source.geometry.clone() : source.geometry;
      if (geometry !== source.geometry) {
        if (source.isSkinnedMesh) source.updateMatrixWorld(true);
        const position = geometry.attributes.position;
        for (let i = 0; i < position.count; i++) {
          source.getVertexPosition(i, point);
          position.setXYZ(i, point.x, point.y, point.z);
        }
        geometry.morphAttributes = {};
        geometry.computeVertexNormals();
        this.owned.add(geometry);
      }
      const material = Array.isArray(source.material)
        ? source.material.map((entry) => this.previewMaterial(entry)) : this.previewMaterial(source.material);
      const copy = source.isInstancedMesh
        ? new THREE.InstancedMesh(geometry, material, source.count)
        : new THREE.Mesh(geometry, material);
      copy.renderOrder = CHOOSER_RENDER_ORDER + 2;
      copy.raycast = () => {};
      if (source.isInstancedMesh) {
        this.owned.add(copy);
        for (let i = 0; i < source.count; i++) {
          source.getMatrixAt(i, matrix);
          copy.setMatrixAt(i, matrix);
        }
      }
      copy.matrixAutoUpdate = false;
      copy.matrix.copy(source.matrixWorld);
      miniature.add(copy);
      const positions = geometry.attributes.position;
      if (!positions) return;
      const indices = geometry.index;
      const start = Math.max(0, geometry.drawRange.start);
      const end = Math.min(indices?.count ?? positions.count, start + geometry.drawRange.count);
      // Shared vertices contribute the same point for every incident triangle.
      // Only visit indices in the draw range, once per instance.
      const visited = indices && end - start > positions.count
        ? new Uint8Array(positions.count) : null;
      for (let instance = 0; instance < (source.isInstancedMesh ? source.count : 1); instance++) {
        if (instance > 0) visited?.fill(0);
        matrix.copy(source.matrixWorld);
        if (source.isInstancedMesh) {
          const local = new THREE.Matrix4();
          source.getMatrixAt(instance, local);
          matrix.multiply(local);
        }
        for (let i = start; i < end; i++) {
          const index = indices ? indices.getX(i) : i;
          if (visited) {
            if (visited[index]) continue;
            visited[index] = 1;
          }
          point.fromBufferAttribute(positions, index).applyMatrix4(matrix);
          bounds.expandByPoint(point);
        }
      }
    });
    if (bounds.isEmpty()) return;
    const center = bounds.getCenter(new THREE.Vector3());
    const extent = bounds.getSize(new THREE.Vector3());
    const scale = size / Math.max(extent.x, extent.y, extent.z, 1e-6);
    const holder = new THREE.Group();
    holder.position.set(x, y, size / 2 + 0.01);
    holder.scale.setScalar(scale);
    miniature.position.copy(center).multiplyScalar(-1);
    holder.add(miniature);
    parent.add(holder);
  }

  hit(ray) {
    if (!this.group || !ray) return null;
    this.group.updateWorldMatrix(true, false);
    for (const target of this.targets) target.updateWorldMatrix(false, false);
    this.raycaster.ray.copy(ray);
    return this.raycaster.intersectObjects(this.targets, false)[0]?.object || null;
  }

  /** Returns the visible chooser surface under the pointer, including tile gaps. */
  aimHit(ray) {
    if (!this.group || !this.panel || !ray) return null;
    this.panel.updateWorldMatrix(true, false);
    for (const target of this.targets) target.updateWorldMatrix(false, false);
    this.raycaster.ray.copy(ray);
    return this.raycaster.intersectObjects([...this.targets, this.panel], false)[0] || null;
  }

  rayFromController(controller) {
    if (!controller) return null;
    controller.getWorldPosition(this.controllerOrigin);
    controller.getWorldQuaternion(this.controllerRotation);
    return new THREE.Ray(this.controllerOrigin.clone(),
      new THREE.Vector3(0, 0, -1).applyQuaternion(this.controllerRotation).normalize());
  }

  suspendPointer(child) {
    if (!this.group || child === this.group) return;
    if (!this.suspendedPointers.has(child) || child.xb?.pointerEvents !== 'none') {
      this.suspendedPointers.set(child, child.xb);
      child.xb = {...child.xb, pointerEvents: 'none'};
    }
  }

  suspendWorkspacePointers() {
    for (const child of this.sceneRoot.children) this.suspendPointer(child);
  }

  restorePointer(child) {
    if (!this.suspendedPointers.has(child)) return;
    child.xb = this.suspendedPointers.get(child);
    this.suspendedPointers.delete(child);
  }

  updateHover(rays) {
    // Other workspace tools may have changed their pointer settings this frame.
    this.suspendWorkspacePointers();
    const hovered = new Set(rays.map((ray) => this.hit(ray)).filter(Boolean));
    for (const target of this.hovered) {
      if (!hovered.has(target)) target.material.color.setHex(target.userData.choice === null ? 0x9b3434 : 0x344256);
    }
    for (const target of hovered) target.material.color.setHex(0x5481ac);
    this.hovered = hovered;
  }

  begin(controller, ray) {
    this.pending.delete(controller);
    const target = this.hit(ray);
    if (target) this.pending.set(controller, {target, started: performance.now(), source: controller.inputSource});
  }

  cancelUnavailableSources(isAvailable) {
    for (const [controller, pending] of this.pending) {
      if (!isAvailable(controller) || controller.inputSource !== pending.source) this.pending.delete(controller);
    }
  }

  end(controller, ray, released) {
    const pending = this.pending.get(controller);
    this.pending.delete(controller);
    if (!pending || !released || controller.visible === false || controller.userData?.connected === false ||
        pending.source !== controller.inputSource || performance.now() - pending.started > this.clickDurationMs ||
        this.hit(ray) !== pending.target) return null;
    return {assetId: pending.target.userData.choice};
  }

  finish(controller, ray, released) {
    const choice = this.end(controller, ray, released);
    if (!choice) return;
    this.close();
    if (choice.assetId) this.onChoose(choice.assetId);
  }

  close() {
    const wasOpen = !!this.group;
    if (wasOpen) this.suspendWorkspacePointers();
    this.sceneRoot.removeEventListener('childadded', this.onChildAdded);
    this.sceneRoot.removeEventListener('childremoved', this.onChildRemoved);
    this.group?.removeFromParent();
    for (const object of this.suspendedPointers.keys()) this.restorePointer(object);
    for (const resource of this.owned) resource.dispose();
    this.owned.clear();
    this.previewMaterials.clear();
    this.targets = [];
    this.pending.clear();
    this.hovered.clear();
    this.group = null;
    this.panel = null;
    if (wasOpen) this.onVisibilityChange(false);
  }
}
