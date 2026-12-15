import {afterEach, describe, expect, it, vi} from 'vitest';
import * as THREE from 'three';
import {core} from 'xrblocks';

const inputControllers = vi.hoisted(() => [] as THREE.Group[]);

vi.mock('xrblocks', () => ({
  core: {
    camera: new THREE.PerspectiveCamera(),
    input: {controllers: inputControllers},
    renderer: {
      xr: {
        get isPresenting() {
          return false;
        },
        getReferenceSpace: () => ({}),
      },
    },
  },
  user: {controllers: []},
  Script: THREE.Group,
  UIText: THREE.Group,
  UIButton: THREE.Group,
  UIImage: THREE.Group,
  UIPanel: THREE.Group,
  UICard: THREE.Group,
  ModelViewer: class extends THREE.Group {
    async load(url: string) {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.4, 0.4));
      mesh.position.z = url === 'mug.glb' ? -2 : -3;
      this.add(mesh);
    }
  },
  getUrlParamBool: (_name: string, fallback: boolean) => fallback,
  getUrlParamFloat: (_name: string, fallback: number) => fallback,
}));
vi.mock('xrblocks/addons/virtualkeyboard/Keyboard.js', () => ({Keyboard: THREE.Group}));

import {HitRegistry} from '../../interaction/HitRegistry.js';
import {Sam3dWorkspaceScene} from '../../../samples/sam3d_workspace/Sam3dWorkspaceScene.js';
import {WorkspaceAssetInteractionController} from '../../../samples/sam3d_workspace/WorkspaceAssetInteractionController.js';
import {TransformGizmoController} from '../../../samples/sam3d_workspace/TransformGizmoController.js';
import {
  canClaimWorkspaceScale,
  WorkspaceTwoHandScaleController,
} from '../../../samples/sam3d_workspace/WorkspaceTwoHandScaleController.js';
import {
  applyAuthoredAssetTransform,
  readAuthoredAssetTransform,
} from '../../../samples/sam3d_workspace/AssetTransformState.js';

function makeAsset(z: number) {
  const root = new THREE.Group();
  const content = new THREE.Group();
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(0.4, 0.4, 0.4),
    new THREE.MeshBasicMaterial()
  );
  mesh.position.z = z;
  content.add(mesh);
  root.add(content);
  return {root, content, mesh};
}

function makeController(z = 0) {
  const controller = new THREE.Group();
  controller.position.z = z;
  controller.updateMatrixWorld(true);
  return controller;
}

function makeScaleSource(x: number, y = 0, z = 0) {
  const source = new THREE.Group();
  source.position.set(x, y, z);
  source.userData.connected = true;
  source.updateMatrixWorld(true);
  return source;
}

function makeScaleAsset() {
  const parent = new THREE.Group();
  parent.position.set(0.7, -0.2, 0.5);
  parent.rotation.set(0.1, 0.35, -0.15);
  parent.scale.set(1.2, 0.8, 1.1);
  const root = new THREE.Group();
  root.position.set(-0.4, 0.3, -2);
  root.rotation.set(0.2, -0.45, 0.1);
  root.scale.set(0.6, 0.8, 1.1);
  const content = new THREE.Group();
  content.position.set(0.35, 0.1, -0.2);
  content.add(new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.3, 0.2)));
  root.add(content);
  parent.add(root);
  parent.updateMatrixWorld(true);
  return {parent, root, content};
}

function makeInteractionScene() {
  const scene = new Sam3dWorkspaceScene();
  // Keep the real scene event routing and controllers without building the UI.
  for (const method of [
    'refreshPromptText', 'updateTransformUi', 'updateSelectionUi',
    'setDebugPanelVisibility', 'refreshCatalogUi',
    'refreshWorkspaceCatalogUi', 'refreshWorkspaceStatusText', 'updateMicDiagnostics',
    'updateUserFlowUi',
  ] as const) {
    vi.spyOn(scene, method).mockImplementation(() => {});
  }
  const asset = makeAsset(-2);
  const other = makeAsset(-3);
  for (const [id, {root, content}] of [['mug', asset], ['other', other]] as const) {
    scene.add(root);
    root.userData.assetId = id;
    scene.assetInstances.set(id, root);
    scene.assetPreviewModels.set(id, content);
    scene.workspaceState.assets.push({assetId: id});
  }
  scene.createAssetInteractionController();
  scene.createTwoHandScaleController();
  scene.createTransformGizmoController();
  scene.setActiveAsset('mug');
  const left = makeScaleSource(-0.2, 0, -2);
  const right = makeScaleSource(0.2, 0, -2);
  const third = makeScaleSource(0, 0, -2);
  inputControllers.push(left, right, third);
  const start = (controller: THREE.Group, target?: THREE.Object3D) => {
    controller.userData.selected = true;
    scene.onSelectStart({source: {controller, type: 'hand-ray'}, target});
  };
  const end = (controller: THREE.Group) => {
    controller.userData.selected = false;
    scene.onSelectEnd({source: {controller}, reason: 'released'});
  };
  return {scene, asset, left, right, third, start, end};
}

describe('SAM3D workspace gesture routing', () => {
  afterEach(() => {
    inputControllers.length = 0;
    vi.restoreAllMocks();
  });

  it('places the interface from the first valid headset pose and anchors it there', () => {
    const {scene} = makeInteractionScene();
    const panel = scene.userFlowPanel = new THREE.Group();
    scene.add(panel);
    panel.position.set(0, 1.6, -0.82);
    scene.captureInitialUiTransform('userFlowPanel', panel);
    vi.spyOn(core.renderer.xr, 'isPresenting', 'get').mockReturnValue(true);
    const pose = new THREE.Matrix4().makeRotationY(-Math.PI / 2).setPosition(2, 1.8, 3);
    const getViewerPose = vi.fn().mockReturnValue(null);
    const frame = {getViewerPose};

    scene.onXRSessionStarted();
    expect(getViewerPose).not.toHaveBeenCalled();
    scene.update(0, frame);
    expect(panel.position.toArray()).toEqual([0, 1.6, -0.82]);

    getViewerPose.mockReturnValue({transform: {matrix: pose.elements}});
    scene.update(0, frame);
    expect(panel.position.distanceTo(new THREE.Vector3(2.82, 1.8, 3))).toBeCloseTo(0, 8);
    expect(new THREE.Vector3(0, 0, 1).applyQuaternion(panel.quaternion).x).toBeCloseTo(-1);

    pose.identity().setPosition(-2, 1.5, 1);
    scene.update(0, frame);
    expect(panel.position.distanceTo(new THREE.Vector3(2.82, 1.8, 3))).toBeCloseTo(0, 8);

    scene.onXRSessionEnded();
    expect(panel.position.toArray()).toEqual([0, 1.6, -0.82]);
    scene.update(0, frame);
    expect(panel.position.toArray()).toEqual([0, 1.6, -0.82]);
    scene.onXRSessionStarted();
    scene.update(0, frame);
    expect(panel.position.distanceTo(new THREE.Vector3(-2, 1.5, 0.18))).toBeCloseTo(0, 8);
  });

  it('restores panel dragging when XR ends during UI suppression', () => {
    const {scene} = makeInteractionScene();
    const panel = scene.userFlowPanel = Object.assign(new THREE.Group(), {draggable: true});
    scene.setWorkspaceUiSuppressed(true);
    expect(panel.draggable).toBe(false);
    scene.onXRSessionEnded();
    expect(panel.draggable).toBe(true);
    expect(panel.userData.workspaceDraggableBeforeSuppress).toBeUndefined();
  });

  it('ignores UI starts and drops an untracked first claim before another pinch', () => {
    const {scene, left, right, third, start, end} = makeInteractionScene();
    const ui = new THREE.Group();
    ui.userData.isWorkspaceUiRoot = true;
    start(third, ui);
    start(left);
    expect(scene.twoHandScaleController.isActive()).toBe(false);

    left.visible = false;
    start(right);
    expect(scene.twoHandScaleController.isActive()).toBe(false);
    left.visible = true;
    scene.update();
    expect(scene.twoHandScaleController.isActive()).toBe(false);
    end(left);
    start(left);
    expect(scene.twoHandScaleController.isActive()).toBe(true);
  });

  it.each([
    'release', 'disappearance', 'mode', 'switch', 'removal', 'XR exit',
    'explicit edit', 'kept-only view switch',
  ])(
    'keeps the last authored pose after %s and prevents delayed writes',
    (reason) => {
      const {scene, asset, left, right, start, end} = makeInteractionScene();
      start(left);
      start(right);
      expect(scene.twoHandScaleController.isActive()).toBe(true);
      right.position.y = 0.12;
      scene.update();
      const stored = scene.getAssetRecord('mug').transformMatrix;
      expect(stored).toEqual(asset.root.matrix.toArray());

      if (reason === 'release') right.userData.selected = false;
      if (reason === 'disappearance') {
        inputControllers.splice(inputControllers.indexOf(right), 1);
      }
      if (reason === 'mode') {
        scene.isSelectionMode = true;
        scene.applyWorkspaceInteractionPolicy();
      }
      if (reason === 'switch') scene.setActiveAsset('other');
      if (reason === 'removal') scene.removeAssetInstance('mug');
      if (reason === 'XR exit') scene.onXRSessionEnded();
      if (reason === 'explicit edit') scene.translateActiveAsset(0.1, 0, 0);
      if (reason === 'kept-only view switch') scene.setAssetViewMode('mug', 'kept-only');

      const pose = asset.root.matrix.clone();
      right.position.y = 0.25;
      scene.update();
      expect(scene.twoHandScaleController.isActive()).toBe(false);
      expect(asset.root.matrix.elements).toEqual(pose.elements);
      end(right);
      if (reason === 'release') {
        start(right);
        expect(scene.twoHandScaleController.isActive()).toBe(false);
        end(left);
        start(left);
        expect(scene.twoHandScaleController.isActive()).toBe(true);
        scene.update();
        pose.elements.forEach((value, i) => expect(asset.root.matrix.elements[i]).toBeCloseTo(value, 10));
      }
    }
  );

  it('discards pending asset selections when a transform takes ownership', () => {
    const {scene, left, right, third, start, end} = makeInteractionScene();
    scene.assetInteractionController.hoveredByController.set(third, 'other');
    expect(scene.assetInteractionController.beginSelection(third)).toBe('other');
    start(left);
    start(right);
    expect(scene.twoHandScaleController.isActive()).toBe(true);
    end(third);
    expect(scene.activeAssetId).toBe('mug');
    expect(scene.twoHandScaleController.isActive()).toBe(true);
  });

  it('bounds an indexed kept-only view by its visible triangles', () => {
    const {scene} = makeInteractionScene();
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute([
      0, 0, 0, 1, 0, 0, 0, 1, 0,
      10, 0, 0, 11, 0, 0, 10, 1, 0,
    ], 3));
    geometry.setIndex([0, 1, 2, 3, 4, 5]);
    const kept = scene.createKeptOnlyGeometry(geometry, new Set([0, 1, 2]))!;
    expect(kept.index?.array).toEqual(new Uint16Array([0, 1, 2]));
    expect(kept.boundingBox?.min.toArray()).toEqual([0, 0, 0]);
    expect(kept.boundingBox?.max.toArray()).toEqual([1, 1, 0]);
    geometry.dispose();
    kept.dispose();
  });

  it('preserves selection on entering Compose and reloads pose and masks from frontend storage', async () => {
    const {scene, asset, left, right, start, end} = makeInteractionScene();
    const storage = 'xrblocks.sam3d_workspace.phase1';
    const previousSnapshot = localStorage.getItem(storage);
    try {
      for (const [id, vertexIndices] of [['mug', [0, 1, 2]], ['other', [4, 5, 6]]] as const) {
        const record = scene.getAssetRecord(id);
        record.glbUrl = id + '.glb';
        record.selections = [{nodePath: '/Mesh_0', vertexIndices: [...vertexIndices]}];
      }
      start(left);
      start(right);
      right.position.y = 0.2;
      scene.update();
      end(right);
      end(left);
      const pose = asset.root.matrix.toArray();

      scene.userFlowMode = 'segment';
      scene.setActiveAsset('other');
      await scene.enterComposeMode();
      expect(scene.activeAssetId).toBe('other');
      expect(scene.userFlowMode).toBe('compose');

      await scene.loadWorkspace();
      const restored = scene.getAssetRoot('mug');
      expect(restored).not.toBe(asset.root);
      expect(restored).toBeTruthy();
      restored.matrix.elements.forEach((value, index) => expect(value).toBeCloseTo(pose[index], 10));
      expect(scene.getAssetRecord('mug').selections[0].vertexIndices).toEqual([0, 1, 2]);
      expect(scene.getAssetRecord('other').selections[0].vertexIndices).toEqual([4, 5, 6]);
      expect(scene.getAssetPreviewModel('mug').manipulation).toBe(false);
      expect(restored.xb.pointerEvents).toBe('none');
    } finally {
      if (previousSnapshot === null) localStorage.removeItem(storage);
      else localStorage.setItem(storage, previousSnapshot);
    }
  });
});

describe('SAM3D workspace object interaction foundation', () => {
  let picker: WorkspaceAssetInteractionController | undefined;
  let scene: THREE.Group | undefined;

  afterEach(() => {
    picker?.dispose();
    scene?.clear();
    picker = undefined;
    scene = undefined;
  });

  it('picks the nearest visible asset without enabling its XR pointer hits', () => {
    scene = new THREE.Group();
    picker = new WorkspaceAssetInteractionController({sceneRoot: scene});
    const far = makeAsset(-3);
    const near = makeAsset(-2);
    far.root.xb = {pointerEvents: 'none'};
    near.root.xb = {pointerEvents: 'none'};
    picker.registerAsset('far', far.root, far.content);
    picker.registerAsset('near', near.root, near.content);

    expect(picker.pick(new THREE.Ray(new THREE.Vector3(), new THREE.Vector3(0, 0, -1))))
      .toBe('near');
    expect(far.root.xb?.pointerEvents).toBe('none');
    expect(near.root.xb?.pointerEvents).toBe('none');
  });

  it('selects the hovered asset on pinch release even if the aim ray shifts', () => {
    scene = new THREE.Group();
    const onSelect = vi.fn();
    picker = new WorkspaceAssetInteractionController({sceneRoot: scene, onSelect});
    const asset = makeAsset(-2);
    picker.registerAsset('mug', asset.root, asset.content);
    const controller = makeController();
    const transformBefore = asset.root.matrix.clone();

    expect(picker.beginSelection(controller)).toBe('mug');
    expect(picker.endSelection(controller, {released: true})).toBe('mug');
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('mug');
    expect(asset.root.matrix.elements).toEqual(transformBefore.elements);

    picker.updateHover(controller);
    picker.beginSelection(controller);
    controller.position.x = 4;
    controller.updateMatrixWorld(true);
    expect(picker.endSelection(controller, {released: true})).toBe('mug');
    expect(onSelect).toHaveBeenCalledTimes(2);

    picker.beginSelection(controller);
    expect(picker.endSelection(controller, {released: false})).toBeNull();
    expect(onSelect).toHaveBeenCalledTimes(2);
  });

  it('leaves the authored transform unchanged when clicking the selected asset again', () => {
    scene = new THREE.Group();
    picker = new WorkspaceAssetInteractionController({sceneRoot: scene});
    const asset = makeAsset(-2);
    asset.root.position.set(0, 0, -1.5);
    asset.root.rotation.set(0.2, -0.4, 0.1);
    asset.root.scale.setScalar(0.7);
    asset.root.updateMatrixWorld(true);
    picker.registerAsset('mug', asset.root, asset.content);
    picker.setSelectedAsset('mug');
    const controller = makeController();
    picker.hoveredByController.set(controller, 'mug');
    const transformBefore = asset.root.matrix.clone();

    expect(picker.beginSelection(controller)).toBe('mug');
    expect(picker.endSelection(controller, {released: true})).toBe('mug');
    expect(asset.root.matrix.elements).toEqual(transformBefore.elements);
  });

  it('keeps UI-blocked selections out of object picking and clears lost sources', () => {
    scene = new THREE.Group();
    picker = new WorkspaceAssetInteractionController({sceneRoot: scene});
    const asset = makeAsset(-2);
    picker.registerAsset('mug', asset.root, asset.content);
    const controller = makeController();

    expect(picker.beginSelection(controller, {blocked: true})).toBeNull();
    expect(picker.endSelection(controller, {released: true})).toBeNull();
    picker.beginSelection(controller);
    picker.removeController(controller);
    expect(picker.endSelection(controller, {released: true})).toBeNull();
  });

  it('distinguishes hovered, selected, and painting visuals', () => {
    scene = new THREE.Group();
    picker = new WorkspaceAssetInteractionController({sceneRoot: scene});
    const asset = makeAsset(-2);
    picker.registerAsset('mug', asset.root, asset.content);
    const visual = scene.children.find(
      (child) => child.userData.isWorkspaceAssetSelectionVisual
    ) as THREE.BoxHelper;
    const controller = makeController();

    picker.updateHover(controller);
    expect(visual.visible).toBe(true);
    expect((visual.material as THREE.LineBasicMaterial).color.getHex()).toBe(0xfbbf24);
    picker.setSelectedAsset('mug');
    expect((visual.material as THREE.LineBasicMaterial).color.getHex()).toBe(0x22d3ee);
    picker.setPaintingAsset('mug');
    expect((visual.material as THREE.LineBasicMaterial).color.getHex()).toBe(0xf97316);
    picker.updateHover(controller, {blocked: true});
    picker.setPaintingAsset(null);
    expect(visual.visible).toBe(true); // Selection remains visible after hover leaves.
  });

  it('round-trips the authored root transform through the persisted matrix', () => {
    const root = new THREE.Group();
    root.position.set(0.25, 1.1, -2.4);
    root.quaternion.setFromEuler(new THREE.Euler(0.2, -0.7, 0.1));
    root.scale.setScalar(0.65);
    root.updateMatrixWorld(true);
    const saved = JSON.parse(JSON.stringify(readAuthoredAssetTransform(root)));

    const restored = new THREE.Group();
    expect(applyAuthoredAssetTransform(restored, saved)).toBe(true);
    const roundTrip = readAuthoredAssetTransform(restored);
    expect(roundTrip).toHaveLength(16);
    roundTrip.forEach((value, index) => expect(value).toBeCloseTo(saved![index], 5));
    expect(applyAuthoredAssetTransform(restored, [1, 2, 3])).toBe(false);
  });
});

describe('SAM3D workspace two-hand scaling', () => {
  it('claims only an eligible second source on the selected asset', () => {
    const eligible = {
      assetId: 'mug',
      activeAssetId: 'mug',
      sourceType: 'hand-ray',
    };
    expect(canClaimWorkspaceScale(eligible)).toBe(true);
    expect(canClaimWorkspaceScale({...eligible, activeAssetId: 'other'})).toBe(false);
    expect(canClaimWorkspaceScale({...eligible, blocked: true})).toBe(false);
    expect(canClaimWorkspaceScale({...eligible, painting: true})).toBe(false);
    expect(canClaimWorkspaceScale({...eligible, gizmoInteracting: true})).toBe(false);
    expect(canClaimWorkspaceScale({...eligible, scaleActive: true})).toBe(false);
    expect(canClaimWorkspaceScale({...eligible, toolsEnabled: false})).toBe(false);
    expect(canClaimWorkspaceScale({...eligible, sourceType: 'mouse'})).toBe(false);
  });

  it('does not transform from one source or start below two centimeters', () => {
    const {root, content} = makeScaleAsset();
    const sourceA = makeScaleSource(-0.009);
    const sourceB = makeScaleSource(0.009);
    const scaling = new WorkspaceTwoHandScaleController();
    const before = root.matrix.clone();

    expect(scaling.start('mug', root, content, sourceA, null)).toBe(false);
    expect(scaling.start('mug', root, content, sourceA, sourceB)).toBe(false);
    expect(scaling.isActive()).toBe(false);
    expect(root.matrix.elements).toEqual(before.elements);
  });

  it('recognizes a source near the selected asset bounds without requiring a ray hit', () => {
    const {root, content} = makeAsset(-2);
    root.position.x = 1;
    root.updateMatrixWorld(true);
    const scaling = new WorkspaceTwoHandScaleController();
    const nearSource = makeScaleSource(1.25, 0, -2);
    const outsideSource = makeScaleSource(1.43, 0, -2);
    const distantSource = makeScaleSource(3, 0, -2);

    expect(scaling.isSourceNearAsset(root, content, nearSource)).toBe(true);
    expect(scaling.isSourceNearAsset(root, content, outsideSource)).toBe(false);
    expect(scaling.isSourceNearAsset(root, content, distantSource)).toBe(false);
  });

  it('scales uniformly from the baseline and keeps the visual center and rotation stable', () => {
    const {root, content} = makeScaleAsset();
    const sourceA = makeScaleSource(-0.25);
    const sourceB = makeScaleSource(0.25);
    const initialScale = root.scale.clone();
    const initialRotation = root.quaternion.clone();
    const visibleMesh = content.children[0];
    const hiddenMesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    hiddenMesh.position.x = 3;
    hiddenMesh.visible = false;
    content.add(hiddenMesh);
    const boundsBefore = new THREE.Box3().setFromObject(visibleMesh);
    const pivotBefore = boundsBefore.getCenter(new THREE.Vector3());
    const scaling = new WorkspaceTwoHandScaleController();

    expect(scaling.start('mug', root, content, sourceA, sourceB)).toBe(true);
    sourceA.position.x = -0.375;
    sourceB.position.x = 0.375;
    expect(scaling.update()).toBe(true);
    expect(root.scale.x).toBeCloseTo(initialScale.x * 1.5);
    expect(root.scale.y).toBeCloseTo(initialScale.y * 1.5);
    expect(root.scale.z).toBeCloseTo(initialScale.z * 1.5);
    expect(root.quaternion.angleTo(initialRotation)).toBeCloseTo(0);
    let pivotAfter = new THREE.Box3().setFromObject(visibleMesh).getCenter(new THREE.Vector3());
    expect(pivotAfter.distanceTo(pivotBefore)).toBeCloseTo(0, 5);

    const scaleAtMidpointMove = root.scale.clone();
    sourceA.position.x += 0.1;
    sourceB.position.x += 0.1;
    expect(scaling.update()).toBe(true);
    expect(root.scale.toArray()).toEqual(scaleAtMidpointMove.toArray());
    pivotAfter = new THREE.Box3().setFromObject(visibleMesh).getCenter(new THREE.Vector3());
    expect(pivotAfter.distanceTo(pivotBefore)).toBeCloseTo(0, 5);

    sourceA.position.x = -0.025;
    sourceB.position.x = 0.225;
    expect(scaling.update()).toBe(true);
    expect(root.scale.x).toBeCloseTo(initialScale.x * 0.5);
    expect(root.scale.y).toBeCloseTo(initialScale.y * 0.5);
    expect(root.scale.z).toBeCloseTo(initialScale.z * 0.5);
    expect(root.quaternion.angleTo(initialRotation)).toBeCloseTo(0);
    expect(scaling.end(sourceA)).toBe(true);
    expect(scaling.isActive()).toBe(false);
    const finalPose = root.matrix.clone();
    sourceB.position.x += 0.2;
    expect(scaling.update()).toBe(false);
    expect(root.matrix.elements).toEqual(finalPose.elements);

  });

  it('preserves the gizmo scale factor limits and reverses immediately from either limit', () => {
    const {root, content} = makeScaleAsset();
    const sourceA = makeScaleSource(-0.25);
    const sourceB = makeScaleSource(0.25);
    const initialScale = root.scale.clone();
    const scaling = new WorkspaceTwoHandScaleController();
    expect(scaling.start('mug', root, content, sourceA, sourceB)).toBe(true);

    for (let step = 1; step <= 63; step += 1) {
      const distance = 0.5 + step * 0.4;
      sourceA.position.x = -distance / 2;
      sourceB.position.x = distance / 2;
      expect(scaling.update()).toBe(true);
    }
    expect(root.scale.x).toBeCloseTo(initialScale.x * 50);
    expect(root.scale.y).toBeCloseTo(initialScale.y * 50);
    expect(root.scale.z).toBeCloseTo(initialScale.z * 50);

    for (let step = 1; step <= 3; step += 1) {
      const distance = 25.7 - step * 0.4;
      sourceA.position.x = -distance / 2;
      sourceB.position.x = distance / 2;
      expect(scaling.update()).toBe(true);
    }
    expect(root.scale.x).toBeCloseTo(initialScale.x * 49);

    expect(scaling.end(sourceA)).toBe(true);
    sourceA.position.x = -0.25;
    sourceB.position.x = 0.25;
    expect(scaling.start('mug', root, content, sourceA, sourceB)).toBe(true);
    const scaleAtNewBaseline = root.scale.clone();
    sourceA.position.set(-0.0025, 0, 0);
    sourceB.position.set(0.0025, 0, 0);
    expect(scaling.update()).toBe(true);
    expect(root.scale.x).toBeCloseTo(scaleAtNewBaseline.x * 0.01);
    sourceA.position.x = -0.02;
    sourceB.position.x = 0.02;
    expect(scaling.update()).toBe(true);
    expect(root.scale.x).toBeCloseTo(scaleAtNewBaseline.x * 0.08);
  });

  it('rotates at constant scale and supports re-grabbing from another axis', () => {
    const {parent, root, content} = makeScaleAsset();
    parent.rotation.set(0, 0, 0);
    parent.scale.setScalar(1);
    const initialScale = root.scale.clone();
    const initialRotation = root.quaternion.clone();
    const sourceA = makeScaleSource(0);
    const sourceB = makeScaleSource(0.25);
    const transform = new WorkspaceTwoHandScaleController();

    expect(transform.start('mug', root, content, sourceA, sourceB)).toBe(true);
    sourceB.position.set(0, 0.25, 0);
    expect(transform.update()).toBe(true);
    const firstRotation = new THREE.Quaternion()
      .setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2)
      .multiply(initialRotation);
    expect(root.quaternion.angleTo(firstRotation)).toBeCloseTo(0);
    expect(root.scale.toArray()).toEqual(initialScale.toArray());
    expect(transform.end(sourceA)).toBe(true);

    // Re-grab along the Y axis with reversed claim order.
    expect(transform.start('mug', root, content, sourceB, sourceA)).toBe(true);
    expect(transform.update()).toBe(true);
    expect(root.quaternion.angleTo(firstRotation)).toBeCloseTo(0);
    sourceB.position.set(0, 0, 0.25);
    expect(transform.update()).toBe(true);
    const secondRotation = new THREE.Quaternion()
      .setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2)
      .multiply(firstRotation);
    expect(root.quaternion.angleTo(secondRotation)).toBeCloseTo(0);
    expect(root.scale.toArray()).toEqual(initialScale.toArray());
  });

  it('scales and rotates around the captured visual center under a transformed parent', () => {
    const {parent, root, content} = makeScaleAsset();
    const pivot = new THREE.Box3().setFromObject(content).getCenter(new THREE.Vector3());
    const pivotLocal = root.worldToLocal(pivot.clone());
    const initialRotation = root.quaternion.clone();
    const initialScale = root.scale.clone();
    const sourceA = makeScaleSource(0);
    const sourceB = makeScaleSource(0.2);
    const transform = new WorkspaceTwoHandScaleController();
    expect(transform.start('mug', root, content, sourceA, sourceB)).toBe(true);

    sourceB.position.set(0, 0.4, 0);
    expect(transform.update()).toBe(true);
    const inverse = parent.matrixWorld.clone().invert();
    const baselineDirection = new THREE.Vector3(1, 0, 0).transformDirection(inverse);
    const currentDirection = new THREE.Vector3(0, 1, 0).transformDirection(inverse);
    const rotatedDirection = baselineDirection
      .applyQuaternion(initialRotation.invert())
      .applyQuaternion(root.quaternion);
    expect(rotatedDirection.distanceTo(currentDirection)).toBeCloseTo(0, 5);
    expect(root.scale.distanceTo(initialScale.multiplyScalar(2))).toBeCloseTo(0);
    expect(root.localToWorld(pivotLocal.clone()).distanceTo(pivot)).toBeCloseTo(0, 5);

    const pose = root.matrix.clone();
    sourceA.position.z += 0.1;
    sourceB.position.z += 0.1;
    expect(transform.update()).toBe(true);
    expect(root.matrix.elements).toEqual(pose.elements);
  });

  it('suppresses small span angle changes and ignores input orientation during scaling', () => {
    const {root, content} = makeScaleAsset();
    const initialRotation = root.quaternion.clone();
    const initialScale = root.scale.clone();
    const sourceA = makeScaleSource(0);
    const sourceB = makeScaleSource(0.2);
    const transform = new WorkspaceTwoHandScaleController();
    expect(transform.start('mug', root, content, sourceA, sourceB)).toBe(true);

    const jitter = THREE.MathUtils.degToRad(0.25);
    sourceA.rotation.x = 1.5;
    sourceB.rotation.z = -2;
    sourceB.position.set(0.4 * Math.cos(jitter), 0.4 * Math.sin(jitter), 0);
    expect(transform.update()).toBe(true);
    expect(root.quaternion.angleTo(initialRotation)).toBeCloseTo(0);
    expect(root.scale.distanceTo(initialScale.multiplyScalar(2))).toBeCloseTo(0);
  });

  it('holds rotation at tiny spans and cancels ambiguous direction changes', () => {
    const {root, content} = makeScaleAsset();
    const sourceA = makeScaleSource(0);
    const sourceB = makeScaleSource(0.2);
    const transform = new WorkspaceTwoHandScaleController();
    expect(transform.start('mug', root, content, sourceA, sourceB)).toBe(true);
    sourceB.position.set(0, 0.2, 0);
    expect(transform.update()).toBe(true);
    const lastRotation = root.quaternion.clone();

    sourceB.position.set(0, 0, 0.002);
    expect(transform.update()).toBe(true);
    expect(root.quaternion.angleTo(lastRotation)).toBeCloseTo(0);
    const lastPose = root.matrix.clone();
    sourceB.position.set(0, 0, 0);
    expect(transform.update()).toBe(false);
    expect(root.matrix.elements).toEqual(lastPose.elements);
    sourceB.position.set(0, -0.2, 0);
    expect(transform.update()).toBe(false);
    expect(transform.isActive()).toBe(false);
    expect(root.matrix.elements).toEqual(lastPose.elements);

    sourceB.position.set(0.2, 0, 0);
    expect(transform.start('mug', root, content, sourceA, sourceB)).toBe(true);
    sourceB.position.set(-0.2, 0.001, 0);
    expect(transform.update()).toBe(false);
    expect(transform.isActive()).toBe(false);
    expect(root.matrix.elements).toEqual(lastPose.elements);
    sourceB.position.set(0.2, 0, 0);
    expect(transform.update()).toBe(false);
  });

  it('cancels invalid, disconnected, or discontinuous sources without resuming', () => {
    const {root, content} = makeScaleAsset();
    const sourceA = makeScaleSource(-0.2);
    const sourceB = makeScaleSource(0.2);
    const scaling = new WorkspaceTwoHandScaleController();
    expect(scaling.start('mug', root, content, sourceA, sourceB)).toBe(true);

    sourceA.position.set(0, -0.1, 0);
    sourceB.position.set(0, 0.1, 0);
    expect(scaling.update()).toBe(true);
    const lastValidPose = root.matrix.clone();
    sourceA.position.x = Number.NaN;
    expect(scaling.update()).toBe(false);
    expect(scaling.isActive()).toBe(false);
    expect(root.matrix.elements).toEqual(lastValidPose.elements);

    sourceA.position.set(-0.05, 0, 0);
    sourceB.position.set(0.05, 0, 0);
    expect(scaling.update()).toBe(false);
    expect(root.matrix.elements).toEqual(lastValidPose.elements);

    expect(scaling.start('mug', root, content, sourceA, sourceB)).toBe(true);
    sourceB.position.y = 0.05;
    expect(scaling.update()).toBe(true);
    const beforeJump = root.matrix.clone();
    sourceB.position.x += 0.6;
    expect(scaling.update()).toBe(false);
    expect(scaling.isActive()).toBe(false);
    expect(root.matrix.elements).toEqual(beforeJump.elements);
    sourceB.position.x -= 0.6;
    expect(scaling.update()).toBe(false);
    expect(root.matrix.elements).toEqual(beforeJump.elements);

    expect(scaling.start('mug', root, content, sourceA, sourceB)).toBe(true);
    sourceB.userData.connected = false;
    expect(scaling.update()).toBe(false);
    expect(scaling.isActive()).toBe(false);
  });

  it('ends when either source releases and safely cancels on target removal', () => {
    const {parent, root, content} = makeScaleAsset();
    const sourceA = makeScaleSource(-0.2);
    const sourceB = makeScaleSource(0.2);
    const gestureStates = vi.fn();
    const scaling = new WorkspaceTwoHandScaleController({
      onGestureChanged: gestureStates,
    });
    expect(scaling.start('mug', root, content, sourceA, sourceB)).toBe(true);
    sourceA.position.x = -0.3;
    sourceB.position.x = 0.3;
    expect(scaling.update()).toBe(true);
    const releasedPose = root.matrix.clone();
    expect(scaling.end(sourceB)).toBe(true);
    expect(scaling.isActive()).toBe(false);
    expect(root.matrix.elements).toEqual(releasedPose.elements);
    expect(gestureStates.mock.calls).toEqual([[true, 'mug'], [false, 'mug']]);

    sourceA.position.x = -0.2;
    sourceB.position.x = 0.2;
    expect(scaling.start('mug', root, content, sourceA, sourceB)).toBe(true);
    parent.remove(root);
    expect(scaling.update()).toBe(false);
    expect(scaling.isActive()).toBe(false);
    expect(scaling.cancel('mug')).toBe(false);
  });

  it('round-trips a scaled and rotated authored root through workspace transform serialization', () => {
    const root = new THREE.Group();
    root.position.set(0.3, 0.7, -1.8);
    root.rotation.set(0.2, -0.6, 0.1);
    root.scale.set(0.5, 0.8, 1.1);
    const content = new THREE.Group();
    content.position.set(0.25, 0.1, 0);
    content.add(new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.2, 0.4)));
    root.add(content);
    const scene = new THREE.Group();
    scene.add(root);
    scene.updateMatrixWorld(true);
    const sourceA = makeScaleSource(-0.2);
    const sourceB = makeScaleSource(0.2);
    const scaling = new WorkspaceTwoHandScaleController();
    expect(scaling.start('mug', root, content, sourceA, sourceB)).toBe(true);
    sourceA.position.x = -0.4;
    sourceB.position.x = 0.4;
    expect(scaling.update()).toBe(true);
    const scaledRotation = root.quaternion.clone();
    sourceA.position.set(-0.2, -0.3, 0);
    sourceB.position.set(0.2, 0.3, 0);
    expect(scaling.update()).toBe(true);
    expect(root.quaternion.angleTo(scaledRotation)).toBeGreaterThan(0.5);

    const serialized = readAuthoredAssetTransform(root);
    const restored = new THREE.Group();
    expect(applyAuthoredAssetTransform(restored, serialized)).toBe(true);
    serialized.forEach((value, index) => {
      expect(restored.matrixWorld.elements[index]).toBeCloseTo(value, 5);
    });
  });

  it('hides only the scale gizmo handle in its reversible testing configuration', () => {
    const scene = new THREE.Group();
    const gizmo = new TransformGizmoController({
      sceneRoot: scene,
      visibleHandleNames: ['move', 'rotateX', 'rotateY', 'rotateZ'],
    });
    const handle = (name: string) => gizmo.handles.find(
      (mesh) => mesh.userData.transformHandle.name === name
    );

    expect(handle('scale')?.visible).toBe(false);
    expect(handle('move')?.visible).toBe(true);
    expect(handle('rotateX')?.visible).toBe(true);
    gizmo.setVisibleHandleNames();
    expect(handle('scale')?.visible).toBe(true);
    gizmo.setTarget(new THREE.Group(), {enabled: false});
    expect(gizmo.root.visible).toBe(false);
    expect(gizmo.onSelectStart({source: {controller: makeController()}})).toBe(false);
    gizmo.dispose();
    scene.clear();
  });

  it('grabs and drags the white translation ball in XR without a ray hit', () => {
    const scene = new THREE.Group();
    const onTransformChanged = vi.fn();
    const gizmo = new TransformGizmoController({
      sceneRoot: scene,
      visibleHandleNames: ['move'],
      onTransformChanged,
    });
    const target = new THREE.Group();
    scene.add(target);
    gizmo.setTarget(target);
    const handle = (name: string) => gizmo.handles.find(
      (mesh) => mesh.userData.transformHandle.name === name
    );

    expect(gizmo.root.visible).toBe(true);
    expect(handle('move')?.visible).toBe(true);
    expect(handle('move')?.material.color.getHex()).toBe(0xf8fafc);
    expect(handle('scale')?.visible).toBe(false);
    expect(handle('rotateX')?.visible).toBe(false);
    expect(handle('rotateY')?.visible).toBe(false);
    expect(handle('rotateZ')?.visible).toBe(false);

    const xr = vi.spyOn(core.renderer.xr, 'isPresenting', 'get');
    try {
      xr.mockReturnValue(true);
      const controller = makeController();
      const event = {source: {controller}};
      const otherSource = {source: {controller: makeController()}};
      const awayFromSphere = {source: {controller: makeController(gizmo.root.scale.x)}};

      expect(gizmo.onSelectStart(awayFromSphere)).toBe(false);
      expect(gizmo.onSelectStart(event)).toBe(true);
      expect(gizmo.onSelectStart(otherSource)).toBe(false);
      controller.position.x = 0.25;
      gizmo.onSelecting(event);
      expect(target.position.x).toBeCloseTo(0.25);
      expect(onTransformChanged).toHaveBeenCalledWith(target);
      expect(gizmo.onSelectEnd(event)).toBe(true);
      controller.position.x = 0.5;
      expect(gizmo.onSelecting(event)).toBe(false);
      expect(target.position.x).toBeCloseTo(0.25);
      gizmo.setVisibleHandleNames();
      expect(gizmo.handles.every((mesh) => mesh.visible)).toBe(true);
    } finally {
      xr.mockRestore();
      gizmo.dispose();
      scene.clear();
    }
  });

  it('excludes hidden handles from raw rays and ignores cached hits on them', () => {
    const scene = new THREE.Scene();
    const gizmo = new TransformGizmoController({sceneRoot: scene, visibleHandleNames: ['move']});
    const target = new THREE.Group();
    scene.add(target);
    gizmo.setTarget(target);
    scene.updateMatrixWorld(true);
    const scale = gizmo.handles.find((mesh) => mesh.name === 'scale')!;
    const scaleRaycast = vi.spyOn(scale, 'raycast');
    const registry = new HitRegistry();
    const origin = scale.getWorldPosition(new THREE.Vector3());
    origin.z += 1;
    const ray = new THREE.Ray(origin, new THREE.Vector3(0, 0, -1));
    const controller = makeController();
    const staleHit = {source: {controller}, intersection: {object: scale}};

    expect(registry.raycast(scene, ray, [])).toHaveLength(0);
    expect(scaleRaycast).not.toHaveBeenCalled();
    expect(gizmo.onSelectStart(staleHit)).toBe(false);

    gizmo.setVisibleHandleNames();
    expect(registry.raycast(scene, ray, []).some((hit) => hit.object === scale)).toBe(true);
    gizmo.setEnabled(false);
    expect(registry.raycast(scene, ray, [])).toHaveLength(0);
    gizmo.dispose();
  });

  it('stops a translation drag when tracking is lost before the release event', () => {
    const scene = new THREE.Scene();
    const changed = vi.fn();
    const gizmo = new TransformGizmoController({
      sceneRoot: scene, visibleHandleNames: ['move'], onTransformChanged: changed,
    });
    const target = new THREE.Group();
    scene.add(target);
    gizmo.setTarget(target);
    const controller = makeController();
    const event = {source: {controller}};
    const xr = vi.spyOn(core.renderer.xr, 'isPresenting', 'get').mockReturnValue(true);
    try {
      expect(gizmo.onSelectStart(event)).toBe(true);
      controller.position.x = 0.25;
      gizmo.update();
      expect(target.position.x).toBeCloseTo(0.25);
      controller.visible = false;
      controller.position.x = 1;
      gizmo.update();
      controller.visible = true;
      gizmo.update();
      expect(gizmo.isInteracting()).toBe(false);
      expect(target.position.x).toBeCloseTo(0.25);
      expect(changed).toHaveBeenCalledTimes(1);
    } finally {
      xr.mockRestore();
      gizmo.dispose();
    }
  });
});
