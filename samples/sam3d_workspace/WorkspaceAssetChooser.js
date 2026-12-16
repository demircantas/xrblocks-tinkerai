import * as THREE from 'three';

/** A stationary, ray-selectable panel of miniature asset snapshots. */
export class WorkspaceAssetChooser {
  constructor(sceneRoot, clickDurationMs) {
    this.sceneRoot = sceneRoot;
    this.clickDurationMs = clickDurationMs;
    this.group = null;
    this.targets = [];
    this.owned = new Set();
    this.pending = new Map();
    this.hovered = new Set();
    this.suspendedPointers = new Map();
    this.raycaster = new THREE.Raycaster();
  }

  open(ids, assets, ray) {
    this.close();
    if (!ray) return false;
    const group = new THREE.Group();
    group.name = 'WorkspaceAssetChooser';
    group.xb = {pointerEvents: 'auto'};
    group.userData.xrblocksOverlay = true;
    group.userData.isWorkspaceUiRoot = true;
    const position = ray.at(1, new THREE.Vector3());
    const orientation = new THREE.Matrix4().lookAt(ray.origin, position, new THREE.Vector3(0, 1, 0));
    this.sceneRoot.add(group);
    // Suspend workspace pointer hits while the chooser owns input.
    for (const child of this.sceneRoot.children) {
      if (child === group) continue;
      this.suspendedPointers.set(child, child.xb);
      child.xb = {...child.xb, pointerEvents: 'none'};
    }
    this.sceneRoot.worldToLocal(position);
    group.position.copy(position);
    group.quaternion.setFromRotationMatrix(orientation);
    this.group = group;

    // The invisible surface keeps rays on the chooser even between its controls.
    const blockerGeometry = new THREE.PlaneGeometry(200, 200);
    const blockerMaterial = new THREE.MeshBasicMaterial({
      side: THREE.DoubleSide, visible: false, colorWrite: false, depthWrite: false,
    });
    this.owned.add(blockerGeometry);
    this.owned.add(blockerMaterial);
    const blocker = new THREE.Mesh(blockerGeometry, blockerMaterial);
    blocker.position.z = -0.04;
    group.add(blocker);

    const columns = Math.min(4, ids.length);
    const rows = Math.ceil(ids.length / columns);
    const spacing = Math.min(0.25, 0.9 / columns, 0.7 / rows);
    const width = columns * spacing + spacing * 0.2;
    const height = rows * spacing + spacing * 0.55;
    const panel = this.box(width, height, 0.012, 0x182334);
    panel.raycast = () => {};
    panel.position.z = -0.015;
    group.add(panel);

    ids.forEach((id, index) => {
      const x = (index % columns - (columns - 1) / 2) * spacing;
      const y = ((rows - 1) / 2 - Math.floor(index / columns)) * spacing - spacing * 0.12;
      const tile = this.box(spacing * 0.92, spacing * 0.92, 0.008, 0x344256);
      tile.position.set(x, y, 0);
      tile.userData.choice = id;
      group.add(tile);
      this.targets.push(tile);
      const content = assets.get(id)?.content;
      if (content) this.addMiniature(group, content, x, y, spacing * 0.72);
    });
    const cancel = this.box(spacing * 0.3, spacing * 0.25, 0.008, 0x9b3434);
    cancel.position.set(width / 2 - spacing * 0.2, height / 2 - spacing * 0.16, 0);
    cancel.userData.choice = null;
    group.add(cancel);
    this.targets.push(cancel);
    for (const angle of [-Math.PI / 4, Math.PI / 4]) {
      const stroke = this.box(spacing * 0.2, spacing * 0.025, 0.002, 0xffffff);
      stroke.raycast = () => {};
      stroke.position.z = 0.006;
      stroke.rotation.z = angle;
      cancel.add(stroke);
    }
    return true;
  }

  box(width, height, depth, color) {
    const geometry = new THREE.BoxGeometry(width, height, depth);
    const material = new THREE.MeshBasicMaterial({color});
    this.owned.add(geometry);
    this.owned.add(material);
    return new THREE.Mesh(geometry, material);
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
      const copy = source.isInstancedMesh
        ? new THREE.InstancedMesh(geometry, source.material, source.count)
        : new THREE.Mesh(geometry, source.material);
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
      for (let instance = 0; instance < (source.isInstancedMesh ? source.count : 1); instance++) {
        matrix.copy(source.matrixWorld);
        if (source.isInstancedMesh) {
          const local = new THREE.Matrix4();
          source.getMatrixAt(instance, local);
          matrix.multiply(local);
        }
        for (let i = start; i < end; i++) {
          point.fromBufferAttribute(positions, indices ? indices.getX(i) : i).applyMatrix4(matrix);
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

  updateHover(rays) {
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

  close() {
    this.group?.removeFromParent();
    for (const [object, options] of this.suspendedPointers) object.xb = options;
    this.suspendedPointers.clear();
    for (const resource of this.owned) resource.dispose();
    this.owned.clear();
    this.targets = [];
    this.pending.clear();
    this.hovered.clear();
    this.group = null;
  }
}
