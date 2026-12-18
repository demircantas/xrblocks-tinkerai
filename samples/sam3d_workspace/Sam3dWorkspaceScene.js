import * as THREE from 'three';
import {RoomEnvironment} from 'three/addons/environments/RoomEnvironment.js';
import * as xb from 'xrblocks';
import {Keyboard} from 'xrblocks/addons/virtualkeyboard/Keyboard.js';
import {WorkspaceCard} from './WorkspaceUI.js';

import {Sam3dApiClient} from './Sam3dApiClient.js';
import {MeshSelectionController} from './MeshSelectionController.js';
import {WorkspaceSegmentationHistory} from './WorkspaceSegmentationHistory.js';
import {WorkspaceGenerationRequestState} from './WorkspaceGenerationRequestState.js';
import {WorkspaceCaptureState} from './WorkspaceCaptureState.js';
import {WorkspaceSpeechInput} from './WorkspaceSpeechInput.js';
import {TransformGizmoController} from './TransformGizmoController.js';
import {
  DEFAULT_CONE_HALF_ANGLE_DEGREES,
  DEFAULT_SELECTION_CLICK_MS,
  WorkspaceAssetInteractionController,
} from './WorkspaceAssetInteractionController.js';
import {findWorkspaceCardAimHit, updateWorkspaceRayVisual} from './WorkspaceRayVisuals.js';
import {DEFAULT_OUTLINE_OPTIONS} from './WorkspaceAssetOutline.js';
import {WorkspaceAssetChooser} from './WorkspaceAssetChooser.js';
import {WorkspaceAssetToolbox} from './WorkspaceAssetToolbox.js';
import {WorkspaceToolboxPlacement} from './WorkspaceToolboxPlacement.js';
import {WorkspaceInteractionIntent} from './WorkspaceInteractionIntent.js';
import {
  canClaimWorkspaceScale,
  isTransformSourceHeld,
  WorkspaceTwoHandScaleController,
} from './WorkspaceTwoHandScaleController.js';
import {
  applyAuthoredAssetTransform,
  readAuthoredAssetTransform,
} from './AssetTransformState.js';

const POLL_INTERVAL_MS = 1000;
const GENERATION_POLL_TIMEOUT_MS = 15000;
const EXAMPLE_PROMPT = 'Generate this coffee mug';
const OVERLAY_ON_CAMERA = xb.getUrlParamBool('overlayOnCamera', false);
const DEBUG_UI = xb.getUrlParamBool('debugUi', false);
// Workspace interaction defaults for the final chooser and near-field design.
const WORKSPACE_INTERACTION_SETTINGS = {
  nearFieldTolerance: 0.035, // Meters from the index fingertip to the surface.
  nearFieldExitPadding: 0.01, // Extra meters before releasing an existing near hover.
  coneHalfAngleDegrees: DEFAULT_CONE_HALF_ANGLE_DEGREES, // Angular tolerance for asset selection.
  rayDefaultLength: 3.5, // Meters when the ray is off the UI.
  clickDurationMs: DEFAULT_SELECTION_CLICK_MS,
  outline: {
    hoverColor: DEFAULT_OUTLINE_OPTIONS.hoverColor,
    selectedColor: DEFAULT_OUTLINE_OPTIONS.selectedColor,
    paintingColor: DEFAULT_OUTLINE_OPTIONS.paintingColor,
    widthPx: DEFAULT_OUTLINE_OPTIONS.widthPx,
    visibleOpacity: DEFAULT_OUTLINE_OPTIONS.visibleOpacity,
    occludedOpacity: DEFAULT_OUTLINE_OPTIONS.occludedOpacity,
  },
};
const USE_DESKTOP_GEMINI_CAPTURE = xb.getUrlParamBool(
  'useDesktopGeminiCapture',
  false
);
const BASELINE_UI = getUrlParamString('baselineUi', '') === 'nanobanana';
const DESKTOP_GEMINI_CAPTURE_URL = '../../assets/desktop_gemini.png';
const SAMPLE_VERSION = 'workspace-selection-v1';
const USER_CAPTURE_PREVIEW_MS = 4000;
const DEVICE_CAMERA_SNAPSHOT_WAIT_MS = 2000;
const DEVICE_CAMERA_SNAPSHOT_POLL_MS = 100;
const SCENE_CAPTURE_TIMEOUT_MS = 5000;
const NANOBANANA_REFERENCE_PROMPT_SUFFIX = `Use the provided screenshot only as visual reference. Identify only the object requested by the prompt and isolate that object from the busy scene. Remove all other objects, desk clutter, background context, room context, text, labels, and extra props. Show a single centered object only against a flat neutral gray background with soft even studio lighting, realistic materials, full visibility, and a clean silhouette that is easy to separate from the background.`;
const NANOBANANA_COMPOSITE_PROMPT_SUFFIX = `Create one clean composite image that combines the referenced objects into a single coherent arrangement. Keep all objects fully visible and unobstructed. Use a flat neutral gray background with no environment, no room context, no floor plane, no extra props, no text, and no labels. Use soft even studio lighting and realistic materials that preserve clear object boundaries and surface shape. The result should be easy to segment from the background for later 3D generation.`;

function buildConditionedNanobananaPrompt(userPrompt, stage = 'reference') {
  const trimmedPrompt = (userPrompt || '').trim();
  if (!trimmedPrompt) return '';
  const suffix = stage === 'compose'
    ? NANOBANANA_COMPOSITE_PROMPT_SUFFIX
    : NANOBANANA_REFERENCE_PROMPT_SUFFIX;
  return `${trimmedPrompt}

${suffix}`;
}
const MODE_GENERATE_COLOR = '#2563eb';
const MODE_SEGMENT_COLOR = '#0f766e';
const MODE_COMPOSE_COLOR = '#7c3aed';
const WORKSPACE_MODES = ['generate', 'segment', 'compose'];
const ENABLE_DEV_UI_SWITCH = xb.getUrlParamBool('enableDevUiSwitch', false) || DEBUG_UI;
const ENABLE_ROCK_GESTURE_RECALL = xb.getUrlParamBool('enableRockGestureRecall', false);
const KEYBOARD_PROMPT_INPUT = xb.getUrlParamBool('keyboardPromptInput', false);
const DEV_UI_SWITCH_HOLD_MS = 1800;
const UI_BUTTON_SCALE_FACTOR = 1.5;
const TRANSFORM_TRANSLATE_STEP = 0.05;
const TRANSFORM_ROTATE_STEP = THREE.MathUtils.degToRad(15);
const TRANSFORM_SCALE_MULTIPLIER = 1.1;
const DEFAULT_IMPORTED_ASSET_SCALE = 0.3;
const WORKSPACE_PANEL_KEYS = [
  'mainPanel', 'selectionPanel', 'transformPanel', 'libraryPanel', 'userFlowPanel',
  'assetToolboxCard',
];
const WORLD_UP = new THREE.Vector3(0, 1, 0);
const IDENTITY_MATRIX_ARRAY = new THREE.Matrix4().toArray();

function getUrlParamString(name, defaultValue = '') {
  const value = new URL(window.location.href).searchParams.get(name);
  return value ?? defaultValue;
}

function matrixToArray(object3D) {
  object3D.updateMatrix();
  return object3D.matrix.toArray();
}

function getColorVector4(colorValue) {
  if (typeof colorValue === 'number') {
    const color = new THREE.Color(colorValue);
    return new THREE.Vector4(color.r, color.g, color.b, 1);
  }

  if (typeof colorValue === 'string') {
    let hex = colorValue.startsWith('#') ? colorValue.slice(1) : colorValue;
    let alpha = 1;
    if (hex.length === 3 || hex.length === 4) {
      hex = hex.split('').map((char) => char + char).join('');
    }
    if (hex.length === 8) {
      alpha = parseInt(hex.slice(6, 8), 16) / 255;
      hex = hex.slice(0, 6);
    }
    if (hex.length === 6) {
      const color = new THREE.Color('#' + hex);
      return new THREE.Vector4(color.r, color.g, color.b, alpha);
    }
  }

  return new THREE.Vector4(0, 0, 0, 1);
}

function applyTextButtonBackgroundColor(button, colorValue) {
  if (!button) return;
  button.backgroundColor = colorValue;
  const uniforms = button.mesh?.material?.uniforms;
  if (uniforms?.uBackgroundColor?.value) {
    const colorVec4 = getColorVector4(colorValue);
    if (typeof uniforms.uBackgroundColor.value.copy === 'function') {
      uniforms.uBackgroundColor.value.copy(colorVec4);
    } else {
      uniforms.uBackgroundColor.value = colorVec4;
    }
  }
}

function loadImageIfChanged(imageView, src = '') {
  if (!imageView) return;
  const nextSrc = src || '';
  // Compare with the view itself so clearing or restoring it directly cannot
  // leave a cached source pointing at an older capture.
  if (imageView.source === nextSrc) return;
  imageView.load(nextSrc);
}

function truncatePromptPreview(prompt, maxLength = 32) {
  const normalized = (prompt || '').replace(/\s+/g, ' ').trim();
  if (!normalized) return '(empty)';
  if (normalized.length <= maxLength) return normalized;
  const truncated = normalized.slice(0, maxLength).trim();
  const lastSpace = truncated.lastIndexOf(' ');
  const preview = lastSpace > maxLength * 0.5 ? truncated.slice(0, lastSpace) : truncated;
  return preview.replace(/[.,;:!?-]+$/, '').trim() + '...';
}

function normalizeTransformMatrix(assetRecord) {
  return assetRecord?.transformMatrix || assetRecord?.transform || null;
}

function matricesDiffer(a, b, epsilon = 1e-4) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== 16 || b.length !== 16) {
    return a !== b;
  }
  for (let i = 0; i < 16; i += 1) {
    if (Math.abs(a[i] - b[i]) > epsilon) {
      return true;
    }
  }
  return false;
}

async function loadImageAsDataUrl(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch test capture: ${response.status}`);
  }

  const blob = await response.blob();
  return await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Failed to read test capture blob.'));
    reader.readAsDataURL(blob);
  });
}

export class Sam3dWorkspaceScene extends xb.Script {
  constructor() {
    super();
    this.apiClient = new Sam3dApiClient();
    this.sessionId = `session-${crypto.randomUUID()}`;
    this.debugUiEnabled = DEBUG_UI;
    this.baselineUiEnabled = BASELINE_UI;
    this.nanobananaFlowMode = 'reference-generate';
    this.nanobananaResults = [];
    this.activeNanobananaResultIndex = 0;
    this.nanobananaCompositeResults = [];
    this.activeNanobananaCompositeResultIndex = 0;
    this.devUiSwitchEnabled = ENABLE_DEV_UI_SWITCH;
    this.userFlowMode = 'generate';
    this.workspaceModeTransition = null;
    this.workspaceModeCaptureDepth = 0;
    this.toolboxPlacement = new WorkspaceToolboxPlacement();
    this.toolboxViewerWorld = new THREE.Matrix4();
    this.toolboxLocalPosition = new THREE.Vector3();
    this.toolboxParentRotation = new THREE.Quaternion();
    this.segmentPreviewInitialized = new WeakSet();
    this.userFlowWorkspaceId = null;
    this.userFlowAwaitingPromptConfirmation = false;
    this.recordingPurpose = 'prompt';
    this.promptCapturePrefix = '';
    this.confirmationTranscript = '';
    this.userCapturePreviewTimer = null;
    this.userFlowPromptCaptureTimer = null;
    this.userFlowPromptCapturePromise = null;
    this.userFlowPromptCaptureResolve = null;
    this.generationRequests = new WorkspaceGenerationRequestState({
      prompt: getUrlParamString('prompt', ''),
    });
    this.pendingGeneratedSelection = null;
    this.generationNoticeUnread = false;
    this.captureState = new WorkspaceCaptureState();
    this.currentJobId = null;
    this.pollHandle = null;
    this.isPollingJobs = false;
    this.handledCompletedJobIds = new Set();
    this.activeJobs = new Map();
    this.jobGroupState = new Map();
    this.isRecordingPrompt = false;
    this.keyboardPromptInputEnabled = KEYBOARD_PROMPT_INPUT;
    this.isKeyboardPromptCaptureActive = false;
    this.isPromptEditorOpen = false;
    this.promptKeyboard = null;
    this.promptEditorText = null;
    this.promptEditDraft = '';
    this.promptEditCursor = 0;
    this.promptEditSelectAll = false;
    this.promptEditorKeyHandler = (event) => this.handlePromptEditorKeyDown(event);
    this.speechInput = null;
    this.assetInstances = new Map();
    this.assetPreviewModels = new Map();
    this.modelResources = new Map();
    this.assetDerivedViews = new Map();
    this.catalogItems = [];
    this.catalogIndex = 0;
    this.workspaceCatalogItems = [];
    this.workspaceCatalogIndex = 0;
    this.activeAssetId = null;
    this.selectionController = null;
    this.segmentationHistory = new WorkspaceSegmentationHistory();
    this.debugResetConfirmationAssetId = null;
    this.legacyRemovalConfirmation = null;
    this.confirmationRevision = 0;
    this.assetInteractionController = null;
    this.twoHandScaleController = null;
    this.transformGizmoController = null;
    this.uiInteractionControllers = new Set();
    this.workspaceGestureOwners = new Map();
    this.workspaceInteractionIntent = new WorkspaceInteractionIntent(this);
    this.twoHandScaleClaims = new Map();
    this.rockGestureRecallController = null;
    this.isSelectionMode = false;
    this.environmentTarget = null;
    this.environmentTexture = null;
    this.previousEnvironment = null;
    this.workspaceState = this.createEmptyWorkspaceState();
    this.devUiSwitchHoldButton = null;
    this.devUiSwitchHoldStartMs = 0;
    this.devUiSwitchHoldTriggered = false;
    this.devUiToggleKeyHandler = (event) => this.handleGlobalKeyDown(event);
    this.initialUiTransforms = new Map();
    this.needsXrPanelPlacement = false;
  }

  get currentPrompt() { return this.generationRequests.draft.prompt; }
  set currentPrompt(prompt) { this.generationRequests.updateDraft({prompt}); }
  get lastScreenshotDataUrl() { return this.generationRequests.draft.image; }
  set lastScreenshotDataUrl(image) {
    if (this.generationRequests.updateDraft({image})) {
      this.captureState.invalidate(image ? 'saved' : null);
    }
  }

  createEmptyWorkspaceState() {
    return {
      sessionId: this.sessionId,
      prompt: this.currentPrompt,
      lastScreenshotDataUrl: this.lastScreenshotDataUrl,
      assets: [],
    };
  }

  init() {
    this.setupEnvironmentLighting();
    this.addLights();
    this.createWorkspaceUI();
    this.createPromptKeyboard();
    this.toolboxPlacement.setUiCards([
      this.mainPanel,
      this.selectionPanel,
      this.transformPanel,
      this.libraryPanel,
      this.userFlowPanel,
      this.promptKeyboardCard,
    ]);
    this.createSelectionController();
    this.createAssetInteractionController();
    this.stopRayPresentation = xb.core.onInteractionFrame(() => {
      this.updateXrUiRayVisibility();
    });
    this.createTwoHandScaleController();
    this.createTransformGizmoController();
    this.removeInteractionHitPolicy = xb.core.addInteractionHitPolicy(this.workspaceInteractionIntent);
    if (ENABLE_ROCK_GESTURE_RECALL) {
      this.createRockGestureRecallController().catch((error) => {
        console.error('Failed to initialize rock gesture recall.', error);
        this.setStatus('Rock gesture recall is unavailable.');
      });
    }
    this.bindSpeechRecognizer();
    this.updateMicDiagnostics();
    this.refreshPromptText();
    this.updateSelectionUi();
    this.refreshCatalogUi();
    this.refreshWorkspaceCatalogUi();
    this.setDebugPanelVisibility(this.debugUiEnabled);
    if (this.devUiSwitchEnabled || this.keyboardPromptInputEnabled) {
      window.addEventListener('keydown', this.devUiToggleKeyHandler);
    }
    if (this.devUiSwitchEnabled) {
      console.info(
        'Developer UI switch enabled. Hold the footer Debug UI / Flow UI button in XR or press Shift+D on desktop to toggle debug UI.'
      );
    }
    if (this.keyboardPromptInputEnabled) {
      console.info(
        'Keyboard prompt input enabled. Guided prompt capture will use the hardware keyboard and Enter to confirm typed input.'
      );
    }
    this.updateUserFlowUi();
    this.setStatus(
      this.debugUiEnabled
        ? USE_DESKTOP_GEMINI_CAPTURE
          ? 'Ready. Capture will use assets/desktop_gemini.png for testing.'
          : 'Ready. Capture a screenshot, record a prompt, or edit it manually.'
        : this.baselineUiEnabled
          ? 'Nano Banana reference mode. Capture a screenshot and record a prompt to generate an image.'
          : 'Ready.'
    );
  }

  setupEnvironmentLighting() {
    if (!xb.core?.renderer || !xb.core?.scene || this.environmentTexture) return;

    this.previousEnvironment = xb.core.scene.environment || null;
    const pmrem = new THREE.PMREMGenerator(xb.core.renderer);
    pmrem.compileEquirectangularShader();
    this.environmentTarget = pmrem.fromScene(new RoomEnvironment(), 0.04);
    this.environmentTexture = this.environmentTarget.texture;
    xb.core.scene.environment = this.environmentTexture;
    pmrem.dispose();
  }

  addLights() {
    this.add(new THREE.AmbientLight(0xffffff, 0.35));
    this.add(new THREE.HemisphereLight(0xbbbbbb, 0x777788, 0.8));
  }

  captureInitialUiTransform(key, object3D) {
    if (!key || !object3D) return;
    this.initialUiTransforms.set(key, {
      position: object3D.position.clone(),
      quaternion: object3D.quaternion.clone(),
      scale: object3D.scale.clone(),
    });
  }

  restoreInitialUiTransform(key, object3D) {
    if (!key || !object3D) return false;
    const transform = this.initialUiTransforms.get(key);
    if (!transform) return false;
    object3D.position.copy(transform.position);
    object3D.quaternion.copy(transform.quaternion);
    object3D.scale.copy(transform.scale);
    object3D.updateMatrix();
    object3D.updateMatrixWorld(true);
    return true;
  }

  createWorkspaceUI() {
    this.mainPanel = new WorkspaceCard({
      width: 0.62,
      height: 0.92,
      backgroundColor: '#1f2937EE',
      draggable: true,
      useBorderlessShader: false,
      useDefaultPosition: false,
    });
    this.mainPanel.isRoot = true;
    this.mainPanel.position.set(-0.36, xb.user.height + 0.03, -0.9);
    this.add(this.mainPanel);
    this.mainPanel.userData.isWorkspaceUiRoot = true;
    this.mainPanel.dragHoldDelayMs = 500;

    this.captureInitialUiTransform('mainPanel', this.mainPanel);
    const mainGrid = this.mainPanel.addGrid();

    mainGrid.addRow({weight: 0.08}).addText({
      text: 'SAM3D Workspace',
      fontSizeDp: 26,
      fontColor: '#d1fae5',
    });

    this.statusText = mainGrid.addRow({weight: 0.1}).addText({
      text: 'Initializing...',
      fontSizeDp: 17,
      fontColor: '#fde68a',
      anchorX: 'left',
      textAlign: 'left',
      maxWidth: 0.9,
      paddingX: 0.03,
    });

    this.promptText = mainGrid.addRow({weight: 0.13}).addText({
      text: '',
      fontSizeDp: 17,
      fontColor: '#bfdbfe',
      anchorX: 'left',
      anchorY: 'top',
      textAlign: 'left',
      maxWidth: 0.9,
      paddingX: 0.03,
      paddingY: 0.01,
    });

    const promptActionsRow = mainGrid.addRow({weight: 0.1});
    const editPromptButton = promptActionsRow.addCol({weight: 1 / 3}).addTextButton({
      text: 'Edit Prompt',
      backgroundColor: '#1d4ed8',
      fontColor: '#ffffff',
      fontSizeDp: 15,
      opacity: 0.98,
      width: 0.86,
      height: 0.56,
    });
    editPromptButton.onTriggered = () => this.togglePromptEditor();

    const backspacePromptButton = promptActionsRow.addCol({weight: 1 / 3}).addTextButton({
      text: 'Backspace',
      backgroundColor: '#7c2d12',
      fontColor: '#ffffff',
      fontSizeDp: 15,
      opacity: 0.98,
      width: 0.86,
      height: 0.56,
    });
    backspacePromptButton.onTriggered = () => this.removeLastPromptCharacter();

    const defaultPromptButton = promptActionsRow.addCol({weight: 1 / 3}).addTextButton({
      text: 'Use example',
      backgroundColor: '#475569',
      fontColor: '#ffffff',
      fontSizeDp: 15,
      opacity: 0.98,
      width: 0.86,
      height: 0.56,
    });
    defaultPromptButton.onTriggered = () => this.restoreDefaultPrompt();

    mainGrid.addRow({weight: 0.05}).addText({
      text: 'Core Actions',
      fontSizeDp: 15,
      fontColor: '#9ca3af',
      anchorX: 'left',
      textAlign: 'left',
      paddingX: 0.03,
    });

    const actionsRowTop = mainGrid.addRow({weight: 0.11});
    const captureButton = actionsRowTop.addCol({weight: 1 / 3}).addTextButton({
      text: 'Capture',
      backgroundColor: '#0f766e',
      fontColor: '#ffffff',
      fontSizeDp: 17,
      opacity: 0.98,
      width: 0.82,
      height: 0.62,
    });
    captureButton.onTriggered = () => this.captureScreenshot();

    this.recordButton = actionsRowTop.addCol({weight: 1 / 3}).addTextButton({
      text: 'Record',
      backgroundColor: '#9a3412',
      fontColor: '#ffffff',
      fontSizeDp: 17,
      opacity: 0.98,
      width: 0.82,
      height: 0.62,
    });
    this.recordButton.onTriggered = () => this.togglePromptRecording();

    const generateButton = actionsRowTop.addCol({weight: 1 / 3}).addTextButton({
      text: 'Generate',
      backgroundColor: '#2563eb',
      fontColor: '#ffffff',
      fontSizeDp: 17,
      opacity: 0.98,
      width: 0.82,
      height: 0.62,
    });
    generateButton.onTriggered = () => this.generateAsset();

    const actionsRowBottom = mainGrid.addRow({weight: 0.11});
    const resetButton = actionsRowBottom.addCol({weight: 1 / 3}).addTextButton({
      text: 'Reset',
      backgroundColor: '#6b7280',
      fontColor: '#ffffff',
      fontSizeDp: 17,
      opacity: 0.98,
      width: 0.82,
      height: 0.62,
    });
    resetButton.onTriggered = () => this.resetWorkspace();

    this.testMicButton = actionsRowBottom.addCol({weight: 1 / 3}).addTextButton({
      text: 'Test Mic',
      backgroundColor: '#b45309',
      fontColor: '#ffffff',
      fontSizeDp: 16,
      opacity: 0.98,
      width: 0.82,
      height: 0.62,
    });
    this.testMicButton.onTriggered = () => this.runMicCapabilityTest();

    const clearButton = actionsRowBottom.addCol({weight: 1 / 3}).addTextButton({
      text: 'Clear Preview',
      backgroundColor: '#374151',
      fontColor: '#ffffff',
      fontSizeDp: 16,
      opacity: 0.98,
      width: 0.82,
      height: 0.62,
    });
    clearButton.onTriggered = () => {
      this.lastScreenshotDataUrl = '';
      this.workspaceState.lastScreenshotDataUrl = '';
      this.previewImage.load('');
      this.setStatus('Screenshot preview cleared.');
    };

    mainGrid.addRow({weight: 0.05}).addText({
      text: 'Latest Capture',
      fontSizeDp: 15,
      fontColor: '#9ca3af',
      anchorX: 'left',
      textAlign: 'left',
      paddingX: 0.03,
    });

    const previewFrameRow = mainGrid.addRow({weight: 0.26});
    const previewFrame = previewFrameRow.addPanel({
      backgroundColor: '#0f172acc',
      height: 0.94,
      width: 0.94,
      showEdge: true,
    });
    const previewGrid = previewFrame.addGrid();
    previewGrid.addRow({weight: 1.0});
    this.previewImage = previewGrid.addImage({
      src: '',
      paddingX: 0.04,
      paddingY: 0.04,
    });
    previewFrame.updateLayouts();

    this.micDiagnosticsText = mainGrid.addRow({weight: 0.11}).addText({
      text: 'Mic diagnostics: checking...',
      fontSizeDp: 14,
      fontColor: '#fbcfe8',
      anchorX: 'left',
      anchorY: 'top',
      textAlign: 'left',
      maxWidth: 0.92,
      paddingX: 0.03,
    });

    const mainFooterRow = mainGrid.addRow({weight: 0.08});
    mainFooterRow.addCol({weight: 0.68}).addText({
      text: 'Version: ' + SAMPLE_VERSION,
      fontColor: '#94a3b8',
      fontSizeDp: 12,
      anchorX: 'left',
      anchorY: 'center',
      textAlign: 'left',
      paddingX: 0.03,
      maxWidth: 0.92,
    });
    this.mainVersionButton = mainFooterRow.addCol({weight: 0.32}).addTextButton({
      text: this.debugUiEnabled ? 'Flow UI' : 'Debug UI',
      backgroundColor: this.debugUiEnabled ? MODE_GENERATE_COLOR : '#b45309',
      fontColor: '#ffffff',
      fontSizeDp: 12,
      opacity: 0.98,
      width: 0.44,
      height: 0.32,
    });
    this.configureDevUiSwitchButton(this.mainVersionButton);

    this.mainPanel.updateLayouts();

    this.selectionPanel = new WorkspaceCard({
      width: 0.48,
      height: 0.54,
      backgroundColor: '#111827EE',
      draggable: true,
      useBorderlessShader: false,
      useDefaultPosition: false,
    });
    this.selectionPanel.isRoot = true;
    this.selectionPanel.position.set(0.34, xb.user.height + 0.22, -0.82);
    this.add(this.selectionPanel);
    this.selectionPanel.userData.isWorkspaceUiRoot = true;
    this.selectionPanel.dragHoldDelayMs = 500;

    this.captureInitialUiTransform('selectionPanel', this.selectionPanel);
    const selectionGrid = this.selectionPanel.addGrid();
    selectionGrid.addRow({weight: 0.12}).addText({
      text: 'Selection Tools',
      fontSizeDp: 22,
      fontColor: '#d1fae5',
    });

    const selectionRow = selectionGrid.addRow({weight: 0.22});
    this.sculptModeButton = selectionRow.addCol({weight: 0.5}).addTextButton({
      text: 'Sculpt: OFF',
      backgroundColor: '#374151',
      fontColor: '#ffffff',
      fontSizeDp: 16,
      opacity: 0.98,
      width: 0.84,
      height: 0.62,
    });
    this.sculptModeButton.onTriggered = () => this.toggleSculptMode();

    this.paintModeButton = selectionRow.addCol({weight: 0.5}).addTextButton({
      text: 'Mode: Drop',
      backgroundColor: '#991b1b',
      fontColor: '#ffffff',
      fontSizeDp: 16,
      opacity: 0.98,
      width: 0.84,
      height: 0.62,
    });
    this.paintModeButton.onTriggered = () => this.togglePaintMode();

    const selectionActionsRow = selectionGrid.addRow({weight: 0.18});
    this.clearSelectionButton = selectionActionsRow.addCol({weight: 0.5}).addTextButton({
      text: 'Reset Keep',
      backgroundColor: '#4b5563',
      fontColor: '#ffffff',
      fontSizeDp: 15,
      opacity: 0.98,
      width: 0.88,
      height: 0.58,
    });
    this.clearSelectionButton.onTriggered = () => this.debugResetConfirmationAssetId
      ? this.cancelDebugSegmentationReset() : this.requestDebugSegmentationReset();

    this.toggleKeptOnlyButton = selectionActionsRow.addCol({weight: 0.5}).addTextButton({
      text: 'View: Full',
      backgroundColor: '#1d4ed8',
      fontColor: '#ffffff',
      fontSizeDp: 15,
      opacity: 0.98,
      width: 0.88,
      height: 0.58,
    });
    this.toggleKeptOnlyButton.onTriggered = () => this.debugResetConfirmationAssetId
      ? this.confirmDebugSegmentationReset(this.toggleKeptOnlyButton) : this.toggleActiveAssetViewMode();
    this.trackConfirmationPress(this.toggleKeptOnlyButton);

    selectionGrid.addRow({weight: 0.1}).addText({
      text: 'Selection edits apply to the active asset only.',
      fontSizeDp: 13,
      fontColor: '#94a3b8',
      anchorX: 'left',
      anchorY: 'top',
      textAlign: 'left',
      maxWidth: 0.9,
      paddingX: 0.03,
    });

    this.selectionPanel.updateLayouts();

    this.transformPanel = new WorkspaceCard({
      width: 0.44,
      height: 0.62,
      backgroundColor: '#0f172aEE',
      draggable: true,
      useBorderlessShader: false,
      useDefaultPosition: false,
    });
    this.transformPanel.isRoot = true;
    this.transformPanel.position.set(-0.01, xb.user.height - 0.22, -0.82);
    this.add(this.transformPanel);
    this.transformPanel.userData.isWorkspaceUiRoot = true;
    this.transformPanel.dragHoldDelayMs = 500;

    this.captureInitialUiTransform('transformPanel', this.transformPanel);
    const transformGrid = this.transformPanel.addGrid();
    transformGrid.addRow({weight: 0.12}).addText({
      text: 'Transform',
      fontSizeDp: 22,
      fontColor: '#e2e8f0',
    });

    this.transformAssetText = transformGrid.addRow({weight: 0.16}).addText({
      text: 'No active asset selected.',
      fontSizeDp: 14,
      fontColor: '#cbd5e1',
      anchorX: 'left',
      anchorY: 'top',
      textAlign: 'left',
      maxWidth: 0.92,
      paddingX: 0.03,
      paddingY: 0.01,
    });

    const activeAssetRow = transformGrid.addRow({weight: 0.16});
    this.transformPrevAssetButton = activeAssetRow.addCol({weight: 0.5}).addTextButton({
      text: 'Prev Asset',
      backgroundColor: '#334155',
      fontColor: '#ffffff',
      fontSizeDp: 15,
      opacity: 0.98,
      width: 0.88,
      height: 0.58,
    });
    this.transformPrevAssetButton.onTriggered = () => this.stepActiveAsset(-1);

    this.transformNextAssetButton = activeAssetRow.addCol({weight: 0.5}).addTextButton({
      text: 'Next Asset',
      backgroundColor: '#334155',
      fontColor: '#ffffff',
      fontSizeDp: 15,
      opacity: 0.98,
      width: 0.88,
      height: 0.58,
    });
    this.transformNextAssetButton.onTriggered = () => this.stepActiveAsset(1);

    const translateRow = transformGrid.addRow({weight: 0.16});
    this.moveXNegativeButton = translateRow.addCol({weight: 0.25}).addTextButton({
      text: 'X-',
      backgroundColor: '#1d4ed8',
      fontColor: '#ffffff',
      fontSizeDp: 15,
      opacity: 0.98,
      width: 0.76,
      height: 0.56,
    });
    this.moveXNegativeButton.onTriggered = () => this.translateActiveAsset(-TRANSFORM_TRANSLATE_STEP, 0, 0);

    this.moveXPositiveButton = translateRow.addCol({weight: 0.25}).addTextButton({
      text: 'X+',
      backgroundColor: '#1d4ed8',
      fontColor: '#ffffff',
      fontSizeDp: 15,
      opacity: 0.98,
      width: 0.76,
      height: 0.56,
    });
    this.moveXPositiveButton.onTriggered = () => this.translateActiveAsset(TRANSFORM_TRANSLATE_STEP, 0, 0);

    this.moveZNegativeButton = translateRow.addCol({weight: 0.25}).addTextButton({
      text: 'Z-',
      backgroundColor: '#0f766e',
      fontColor: '#ffffff',
      fontSizeDp: 15,
      opacity: 0.98,
      width: 0.76,
      height: 0.56,
    });
    this.moveZNegativeButton.onTriggered = () => this.translateActiveAsset(0, 0, -TRANSFORM_TRANSLATE_STEP);

    this.moveZPositiveButton = translateRow.addCol({weight: 0.25}).addTextButton({
      text: 'Z+',
      backgroundColor: '#0f766e',
      fontColor: '#ffffff',
      fontSizeDp: 15,
      opacity: 0.98,
      width: 0.76,
      height: 0.56,
    });
    this.moveZPositiveButton.onTriggered = () => this.translateActiveAsset(0, 0, TRANSFORM_TRANSLATE_STEP);

    const transformRow = transformGrid.addRow({weight: 0.16});
    this.moveYPositiveButton = transformRow.addCol({weight: 0.25}).addTextButton({
      text: 'Y+',
      backgroundColor: '#7c3aed',
      fontColor: '#ffffff',
      fontSizeDp: 15,
      opacity: 0.98,
      width: 0.76,
      height: 0.56,
    });
    this.moveYPositiveButton.onTriggered = () => this.translateActiveAsset(0, TRANSFORM_TRANSLATE_STEP, 0);

    this.moveYNegativeButton = transformRow.addCol({weight: 0.25}).addTextButton({
      text: 'Y-',
      backgroundColor: '#7c3aed',
      fontColor: '#ffffff',
      fontSizeDp: 15,
      opacity: 0.98,
      width: 0.76,
      height: 0.56,
    });
    this.moveYNegativeButton.onTriggered = () => this.translateActiveAsset(0, -TRANSFORM_TRANSLATE_STEP, 0);

    this.rotateNegativeButton = transformRow.addCol({weight: 0.25}).addTextButton({
      text: 'Yaw -',
      backgroundColor: '#b45309',
      fontColor: '#ffffff',
      fontSizeDp: 14,
      opacity: 0.98,
      width: 0.76,
      height: 0.56,
    });
    this.rotateNegativeButton.onTriggered = () => this.rotateActiveAsset(-TRANSFORM_ROTATE_STEP);

    this.rotatePositiveButton = transformRow.addCol({weight: 0.25}).addTextButton({
      text: 'Yaw +',
      backgroundColor: '#b45309',
      fontColor: '#ffffff',
      fontSizeDp: 14,
      opacity: 0.98,
      width: 0.76,
      height: 0.56,
    });
    this.rotatePositiveButton.onTriggered = () => this.rotateActiveAsset(TRANSFORM_ROTATE_STEP);

    const scaleRow = transformGrid.addRow({weight: 0.16});
    this.scaleDownButton = scaleRow.addCol({weight: 0.5}).addTextButton({
      text: 'Scale -',
      backgroundColor: '#475569',
      fontColor: '#ffffff',
      fontSizeDp: 15,
      opacity: 0.98,
      width: 0.88,
      height: 0.58,
    });
    this.scaleDownButton.onTriggered = () => this.scaleActiveAsset(1 / TRANSFORM_SCALE_MULTIPLIER);

    this.scaleUpButton = scaleRow.addCol({weight: 0.5}).addTextButton({
      text: 'Scale +',
      backgroundColor: '#475569',
      fontColor: '#ffffff',
      fontSizeDp: 15,
      opacity: 0.98,
      width: 0.88,
      height: 0.58,
    });
    this.scaleUpButton.onTriggered = () => this.scaleActiveAsset(TRANSFORM_SCALE_MULTIPLIER);

    transformGrid.addRow({weight: 0.14}).addText({
      text: 'Wrapper-only debug transforms: world-space X/Y/Z, world-yaw, uniform scale.',
      fontSizeDp: 12,
      fontColor: '#94a3b8',
      anchorX: 'left',
      anchorY: 'top',
      textAlign: 'left',
      maxWidth: 0.9,
      paddingX: 0.03,
      paddingY: 0.01,
    });

    this.transformPanel.updateLayouts();

    this.libraryPanel = new WorkspaceCard({
      width: 0.48,
      height: 0.98,
      backgroundColor: '#172554EE',
      draggable: true,
      useBorderlessShader: false,
      useDefaultPosition: false,
    });
    this.libraryPanel.isRoot = true;
    this.libraryPanel.position.set(0.34, xb.user.height - 0.26, -0.82);
    this.add(this.libraryPanel);
    this.libraryPanel.userData.isWorkspaceUiRoot = true;
    this.libraryPanel.dragHoldDelayMs = 500;

    this.captureInitialUiTransform('libraryPanel', this.libraryPanel);
    const libraryGrid = this.libraryPanel.addGrid();
    libraryGrid.addRow({weight: 0.12}).addText({
      text: 'Asset Catalog',
      fontSizeDp: 22,
      fontColor: '#dbeafe',
    });

    this.catalogText = libraryGrid.addRow({weight: 0.28}).addText({
      text: 'Catalog: loading...',
      fontSizeDp: 14,
      fontColor: '#cbd5e1',
      anchorX: 'left',
      anchorY: 'top',
      textAlign: 'left',
      maxWidth: 0.92,
      paddingX: 0.03,
      paddingY: 0.01,
    });

    const catalogButtonsTop = libraryGrid.addRow({weight: 0.18});
    this.catalogPrevButton = catalogButtonsTop.addCol({weight: 0.33}).addTextButton({
      text: 'Prev',
      backgroundColor: '#334155',
      fontColor: '#ffffff',
      fontSizeDp: 15,
      opacity: 0.98,
      width: 0.82,
      height: 0.58,
    });
    this.catalogPrevButton.onTriggered = () => this.stepCatalog(-1);

    this.catalogNextButton = catalogButtonsTop.addCol({weight: 0.33}).addTextButton({
      text: 'Next',
      backgroundColor: '#334155',
      fontColor: '#ffffff',
      fontSizeDp: 15,
      opacity: 0.98,
      width: 0.82,
      height: 0.58,
    });
    this.catalogNextButton.onTriggered = () => this.stepCatalog(1);

    this.catalogRefreshButton = catalogButtonsTop.addCol({weight: 0.34}).addTextButton({
      text: 'Refresh',
      backgroundColor: '#1d4ed8',
      fontColor: '#ffffff',
      fontSizeDp: 15,
      opacity: 0.98,
      width: 0.82,
      height: 0.58,
    });
    this.catalogRefreshButton.onTriggered = () => this.refreshAssetCatalog();

    const catalogButtonsBottom = libraryGrid.addRow({weight: 0.18});
    this.catalogLoadButton = catalogButtonsBottom.addCol({weight: 0.5}).addTextButton({
      text: 'Load Asset',
      backgroundColor: '#7c3aed',
      fontColor: '#ffffff',
      fontSizeDp: 15,
      opacity: 0.98,
      width: 0.88,
      height: 0.58,
    });
    this.catalogLoadButton.onTriggered = () => this.isConfirmingLegacyRemoval('asset')
      ? this.confirmLegacyRemoval('asset', this.catalogLoadButton) : this.loadCatalogAsset();
    this.trackConfirmationPress(this.catalogLoadButton);

    this.catalogDeleteButton = catalogButtonsBottom.addCol({weight: 0.5}).addTextButton({
      text: 'Delete Asset',
      backgroundColor: '#991b1b',
      fontColor: '#ffffff',
      fontSizeDp: 15,
      opacity: 0.98,
      width: 0.88,
      height: 0.58,
    });
    this.catalogDeleteButton.onTriggered = () => this.isConfirmingLegacyRemoval('asset')
      ? this.cancelLegacyRemoval() : this.requestLegacyRemoval('asset');

    libraryGrid.addRow({weight: 0.12}).addText({
      text: 'Catalog buttons operate on backend assets. Save/Load WS operate on workspaces.',
      fontSizeDp: 13,
      fontColor: '#bfdbfe',
      anchorX: 'left',
      anchorY: 'top',
      textAlign: 'left',
      maxWidth: 0.9,
      paddingX: 0.03,
      paddingY: 0.01,
    });

    libraryGrid.addRow({weight: 0.1}).addText({
      text: 'Workspace Catalog',
      fontSizeDp: 18,
      fontColor: '#dbeafe',
      anchorX: 'left',
      textAlign: 'left',
      paddingX: 0.03,
    });

    this.workspaceStatusText = libraryGrid.addRow({weight: 0.08}).addText({
      text: 'Current WS: ' + this.apiClient.workspaceId,
      fontSizeDp: 13,
      fontColor: '#bfdbfe',
      anchorX: 'left',
      textAlign: 'left',
      paddingX: 0.03,
    });

    this.workspaceCatalogText = libraryGrid.addRow({weight: 0.18}).addText({
      text: 'Workspace catalog: press Refresh WS.',
      fontSizeDp: 14,
      fontColor: '#cbd5e1',
      anchorX: 'left',
      anchorY: 'top',
      textAlign: 'left',
      maxWidth: 0.92,
      paddingX: 0.03,
      paddingY: 0.01,
    });

    const workspaceButtonsTop = libraryGrid.addRow({weight: 0.15});
    this.workspaceCatalogPrevButton = workspaceButtonsTop.addCol({weight: 0.33}).addTextButton({
      text: 'Prev WS',
      backgroundColor: '#334155',
      fontColor: '#ffffff',
      fontSizeDp: 15,
      opacity: 0.98,
      width: 0.82,
      height: 0.58,
    });
    this.workspaceCatalogPrevButton.onTriggered = () => this.stepWorkspaceCatalog(-1);

    this.workspaceCatalogNextButton = workspaceButtonsTop.addCol({weight: 0.33}).addTextButton({
      text: 'Next WS',
      backgroundColor: '#334155',
      fontColor: '#ffffff',
      fontSizeDp: 15,
      opacity: 0.98,
      width: 0.82,
      height: 0.58,
    });
    this.workspaceCatalogNextButton.onTriggered = () => this.stepWorkspaceCatalog(1);

    this.workspaceCatalogRefreshButton = workspaceButtonsTop.addCol({weight: 0.34}).addTextButton({
      text: 'Refresh WS',
      backgroundColor: '#1d4ed8',
      fontColor: '#ffffff',
      fontSizeDp: 15,
      opacity: 0.98,
      width: 0.82,
      height: 0.58,
    });
    this.workspaceCatalogRefreshButton.onTriggered = () => this.refreshWorkspaceCatalog();

    const workspaceButtonsBottom = libraryGrid.addRow({weight: 0.14});
    this.workspaceSnapshotButton = workspaceButtonsBottom.addCol({weight: 1 / 3}).addTextButton({
      text: 'Snapshot WS',
      backgroundColor: '#065f46',
      fontColor: '#ffffff',
      fontSizeDp: 14,
      opacity: 0.98,
      width: 0.82,
      height: 0.58,
    });
    this.workspaceSnapshotButton.onTriggered = () => this.saveWorkspace();

    this.workspaceCatalogLoadButton = workspaceButtonsBottom.addCol({weight: 1 / 3}).addTextButton({
      text: 'Load WS',
      backgroundColor: '#0f766e',
      fontColor: '#ffffff',
      fontSizeDp: 14,
      opacity: 0.98,
      width: 0.82,
      height: 0.58,
    });
    this.workspaceCatalogLoadButton.onTriggered = () => this.isConfirmingLegacyRemoval('workspace')
      ? this.confirmLegacyRemoval('workspace', this.workspaceCatalogLoadButton) : this.loadSelectedWorkspaceCatalogItem();
    this.trackConfirmationPress(this.workspaceCatalogLoadButton);

    this.workspaceCatalogDeleteButton = workspaceButtonsBottom.addCol({weight: 1 / 3}).addTextButton({
      text: 'Delete WS',
      backgroundColor: '#991b1b',
      fontColor: '#ffffff',
      fontSizeDp: 14,
      opacity: 0.98,
      width: 0.82,
      height: 0.58,
    });
    this.workspaceCatalogDeleteButton.onTriggered = () => this.isConfirmingLegacyRemoval('workspace')
      ? this.cancelLegacyRemoval() : this.requestLegacyRemoval('workspace');

    const workspaceButtonsCompose = libraryGrid.addRow({weight: 0.14});
    this.workspaceComposeButton = workspaceButtonsCompose.addCol({weight: 1}).addTextButton({
      text: 'Compose WS',
      backgroundColor: '#7c3aed',
      fontColor: '#ffffff',
      fontSizeDp: 15,
      opacity: 0.98,
      width: 0.9,
      height: 0.58,
    });
    this.workspaceComposeButton.onTriggered = () => this.composeSelectedWorkspaceCatalogItem();
    this.libraryPanel.updateLayouts();

    this.previewExtraHeight = 0;
    this.userFlowPanel = new WorkspaceCard({
      width: 0.54,
      height: this.baselineUiEnabled ? 0.94 : 0.72,
      backgroundColor: '#0b1220F2',
      draggable: true,
      useBorderlessShader: false,
      useDefaultPosition: false,
    });
    this.userFlowPanel.isRoot = true;
    this.userFlowPanel.position.set(0, xb.user.height, -0.82);
    this.add(this.userFlowPanel);
    this.userFlowPanel.userData.isWorkspaceUiRoot = true;
    this.userFlowPanel.dragHoldDelayMs = 500;

    this.captureInitialUiTransform('userFlowPanel', this.userFlowPanel);
    const userGrid = this.userFlowPanel.addGrid();
    this.userFlowModeText = userGrid.addRow({weight: 0.07}).addText({
      text: this.baselineUiEnabled ? 'Generate' : 'SAM3D WORKSPACE',
      fontSizeDp: this.baselineUiEnabled ? 24 : 20,
      fontColor: this.baselineUiEnabled ? '#dbeafe' : '#cbd5e1',
    });
    if (!this.baselineUiEnabled) {
      this.workspaceModeNavigationRow = userGrid.addRow({weight: 0.12}).element;
      // Reserve the full button height even when the preview and retry row are visible.
      Object.assign(this.workspaceModeNavigationRow.style, {height: 70, flexShrink: 0, flexGrow: 0});
      this.createWorkspaceModeNavigation(this.workspaceModeNavigationRow);
    }

    this.userFlowDetailRow = userGrid.addRow({weight: 0.16});
    if (!this.baselineUiEnabled) {
      Object.assign(this.userFlowDetailRow.element.style, {
        height: 84, flexGrow: 0, flexShrink: 0, overflow: 'hidden',
      });
    }
    this.userFlowDetailText = this.userFlowDetailRow.addText({
      text: '',
      fontSizeDp: 18,
      fontColor: '#cbd5e1',
      anchorX: 'left',
      anchorY: 'top',
      textAlign: 'left',
      maxWidth: 0.92,
      paddingX: 0.03,
      paddingY: 0.01,
    });

    this.userFlowStatusRow = userGrid.addRow({weight: 0.11});
    this.userFlowStatusText = this.userFlowStatusRow.addText({
      text: '',
      fontSizeDp: 15,
      fontColor: '#93c5fd',
      anchorX: 'left',
      anchorY: 'top',
      textAlign: 'left',
      maxWidth: 0.92,
      paddingX: 0.03,
      paddingY: 0.01,
    });

    if (!this.baselineUiEnabled) {
      this.userFlowGenerationStatusRow = userGrid.addRow({weight: 0.09});
      this.userFlowGenerationStatusText = this.userFlowGenerationStatusRow.addText({
        text: '', fontSizeDp: 17, fontColor: '#bfdbfe', textAlign: 'left',
      });
      this.userFlowGenerationStatusRow.element.style.display = 'none';
    }

    const userPreviewRow = this.userFlowPreviewRow = userGrid.addRow({weight: 0.18});
    this.userFlowPreviewPanel = userPreviewRow.addPanel({
      backgroundColor: '#0f172acc',
      height: 0.94,
      width: 0.94,
      showEdge: true,
    });
    const userPreviewGrid = this.userFlowPreviewPanel.addGrid();
    this.userFlowCaptureCaptionRow = userPreviewGrid.addRow({weight: 0.22});
    this.userFlowCaptureCaption = this.userFlowCaptureCaptionRow.addText({
      text: '', fontSizeDp: 17, fontColor: '#bfdbfe',
    });
    this.userFlowCaptureCaptionRow.element.style.display = 'none';
    this.userFlowPreviewImageRow = userPreviewGrid.addRow({weight: 0.78});
    this.userFlowPreviewImage = userPreviewGrid.addImage({
      src: '',
      paddingX: 0.04,
      paddingY: 0.04,
    });
    this.userFlowPreviewPanel.visible = false;
    this.userFlowPreviewPanel.updateLayouts();

    const userReferenceGalleryRow = this.userFlowReferenceGalleryRow = userGrid.addRow({weight: 0.12});
    this.userFlowReferenceGalleryPanel = userReferenceGalleryRow.addPanel({
      backgroundColor: '#0f172acc',
      height: 0.94,
      width: 0.94,
      showEdge: true,
    });
    const userReferenceGalleryGrid = this.userFlowReferenceGalleryPanel.addGrid();
    this.userFlowReferenceGallerySlots = [];
    for (let galleryRowIndex = 0; galleryRowIndex < 2; galleryRowIndex++) {
      const galleryRow = userReferenceGalleryGrid.addRow({weight: 0.5});
      for (let galleryColIndex = 0; galleryColIndex < 4; galleryColIndex++) {
        const slotPanel = galleryRow.addCol({weight: 0.25}).addPanel({
          backgroundColor: '#111827cc',
          height: 0.9,
          width: 0.9,
          showEdge: true,
        });
        const slotGrid = slotPanel.addGrid();
        slotGrid.addRow({weight: 1.0});
        const slotImage = slotGrid.addImage({
          src: '',
          paddingX: 0.02,
          paddingY: 0.02,
        });
        slotPanel.visible = false;
        this.userFlowReferenceGallerySlots.push({panel: slotPanel, image: slotImage});
      }
    }
    this.userFlowReferenceGalleryPanel.visible = false;
    this.userFlowReferenceGalleryPanel.updateLayouts();

    this.userFlowButtons = [];
    this.userFlowButtonRows = [];
    for (let rowIndex = 0; rowIndex < 5; rowIndex++) {
      const row = userGrid.addRow({weight: 0.1});
      this.userFlowButtonRows.push(row.element);
      for (let colIndex = 0; colIndex < 2; colIndex++) {
        const button = row.addCol({weight: 0.5}).addTextButton({
          text: '',
          backgroundColor: '#1f2937',
          fontColor: '#ffffff',
          fontSizeDp: 17,
          opacity: 0.98,
          width: 0.88,
          height: 0.58,
        });
        button.visible = false;
        button.onTriggered = () => {};
        this.userFlowButtons.push(button);
      }
    }

    this.trackConfirmationPress(this.userFlowButtons[5]);
    const generateRow = userGrid.addRow({weight: 0.12});
    this.userFlowGenerateRow = generateRow.element;
    if (!this.baselineUiEnabled) {
      // Keep capture, prompt, retry and Generate targets at their pre-capture size.
      for (const row of [...this.userFlowButtonRows, this.userFlowGenerateRow]) {
        Object.assign(row.style, {height: 76, flexGrow: 0, flexShrink: 0});
      }
    }
    this.userFlowGenerateButton = generateRow.addTextButton({
      text: 'Generate', backgroundColor: MODE_GENERATE_COLOR,
      fontColor: '#ffffff', fontSizeDp: 19, width: 0.92, height: 0.68,
    });
    this.userFlowGenerateButton.onTriggered = () => this.generateAsset();
    this.userFlowGenerateButton.visible = false;
    this.userFlowGenerateRow.style.display = 'none';
    const composeRow = userGrid.addRow({weight: 0.12});
    this.userFlowComposeRow = composeRow.element;
    this.userFlowComposeButton = composeRow.addTextButton({
      text: 'Compose Workspace',
      backgroundColor: MODE_COMPOSE_COLOR,
      fontColor: '#ffffff',
      fontSizeDp: 19,
      opacity: 0.98,
      width: 0.92,
      height: 0.68,
    });
    this.userFlowComposeButton.visible = false;
    this.userFlowComposeButton.onTriggered = () => {
      if (!this.workspaceModeTransition) this.composeUserFlowWorkspace();
    };
    this.userFlowComposeRow.style.display = 'none';

    const userFooterRow = userGrid.addRow({weight: 0.1});
    userFooterRow.addCol({weight: 0.68}).addText({
      text: 'v ' + SAMPLE_VERSION,
      fontColor: '#94a3b8',
      fontSizeDp: 12,
      anchorX: 'left',
      anchorY: 'top',
      textAlign: 'left',
      maxWidth: 0.92,
      paddingX: 0.03,
      paddingY: 0.01,
    });
    this.userFlowVersionButton = userFooterRow.addCol({weight: 0.32}).addTextButton({
      text: this.debugUiEnabled ? 'Flow UI' : 'Debug UI',
      backgroundColor: this.debugUiEnabled ? MODE_GENERATE_COLOR : '#b45309',
      fontColor: '#ffffff',
      fontSizeDp: 12,
      opacity: 0.98,
      width: 0.44,
      height: 0.32,
    });
    this.configureDevUiSwitchButton(this.userFlowVersionButton);
    this.updateDevUiSwitchButtons();

    this.userFlowPanel.updateLayouts();

    if (!this.baselineUiEnabled) {
      this.assetToolbox = new WorkspaceAssetToolbox(
        (action, assetId) => this.handleAssetToolboxAction(action, assetId),
        (radius) => this.selectionController?.isPinching
          ? this.selectionController.getBrushRadius() : this.selectionController?.setBrushRadius(radius)
      );
      this.assetToolboxCard = this.assetToolbox.card;
      this.add(this.assetToolboxCard);
      this.updateAssetToolbox();
    }
    this.scaleWorkspaceButtons(UI_BUTTON_SCALE_FACTOR);
  }

  updateAssetToolbox() {
    if (!this.assetToolbox) return;
    const asset = this.activeAssetId && this.getAssetRoot(this.activeAssetId)
      ? this.getAssetRecord(this.activeAssetId) : null;
    const index = asset ? this.workspaceState.assets.indexOf(asset) : -1;
    this.assetToolbox.update({
      assetId: asset?.assetId || null,
      assetLabel: index >= 0 ? `Asset ${index + 1} / ${this.workspaceState.assets.length}` : 'Asset',
      mode: this.userFlowMode,
      paintEnabled: this.isSelectionMode,
      canChooseAsset: this.workspaceState.assets.length > 1,
      paintMode: this.selectionController?.getPaintMode?.() || 'discard',
      viewMode: asset?.viewMode || 'full',
      brushRadius: this.selectionController?.getBrushRadius?.(),
      history: this.segmentationHistory.getStatus(asset?.assetId),
      canResetSegmentation: !!asset && this.selectionController?.activeAssetId === asset.assetId &&
        this.selectionController.getSelectionCount() < this.selectionController.totalVertexCount,
      visible: !this.debugUiEnabled && this.workspaceModeCaptureDepth === 0 &&
        this.toolboxPlacementAvailable !== false,
      interactive: !this.workspaceModeTransition,
      chooserOpen: !!this.assetChooser?.group,
    });
  }

  updateToolboxPlacement(frame, time) {
    if (!this.assetToolbox) return;
    if (!this.activeAssetId) {
      this.toolboxPlacement.update(null, null);
      return;
    }
    if (this.debugUiEnabled || this.workspaceModeCaptureDepth > 0) return;
    const camera = xb.core?.camera;
    if (!camera) return;
    const xr = xb.core?.renderer?.xr;
    if (xr?.isPresenting) {
      const referenceSpace = xr.getReferenceSpace?.();
      const pose = referenceSpace && frame?.getViewerPose?.(referenceSpace);
      if (!pose) {
        this.toolboxPlacement.update(this.activeAssetId, null);
        if (this.toolboxPlacementAvailable !== false) {
          this.toolboxPlacementAvailable = false;
          this.updateAssetToolbox();
        }
        return;
      }
      this.toolboxViewerWorld.fromArray(pose.transform.matrix);
      if (camera.parent) {
        camera.parent.updateWorldMatrix(true, false);
        this.toolboxViewerWorld.premultiply(camera.parent.matrixWorld);
      }
    } else {
      camera.updateWorldMatrix(true, false);
      this.toolboxViewerWorld.copy(camera.matrixWorld);
    }
    const placement = this.toolboxPlacement.update(
      this.activeAssetId, this.toolboxViewerWorld, this.assetToolbox.interactingSources.size > 0, time
    );
    const available = !!placement;
    if (available !== this.toolboxPlacementAvailable) {
      this.toolboxPlacementAvailable = available;
      this.updateAssetToolbox();
    }
    if (!placement) return;
    const card = this.assetToolboxCard;
    this.toolboxLocalPosition.copy(placement.position);
    card.parent?.worldToLocal(this.toolboxLocalPosition);
    card.position.copy(this.toolboxLocalPosition);
    card.quaternion.copy(placement.rotation);
    if (card.parent) {
      card.parent.getWorldQuaternion(this.toolboxParentRotation).invert();
      card.quaternion.premultiply(this.toolboxParentRotation);
    }
  }

  handleAssetToolboxAction(action, assetId) {
    if (!assetId || assetId !== this.activeAssetId || !this.getAssetRoot(assetId) ||
        this.debugUiEnabled || this.assetChooser?.group || this.workspaceModeTransition ||
        this.hasActiveWorkspaceGesture()) return false;
    switch (action) {
      case 'select':
      case 'paint':
        if (this.userFlowMode === 'segment' && this.isSelectionMode !== (action === 'paint')) {
          this.toggleSculptMode();
        }
        break;
      case 'keep':
      case 'drop':
        if (this.userFlowMode === 'segment' && this.isSelectionMode) {
          this.setPaintOperation(action === 'keep' ? 'keep' : 'discard');
        }
        break;
      case 'chooseAsset': {
        if (this.userFlowMode !== 'segment' || this.isSelectionMode) break;
        const root = this.getAssetRoot(assetId);
        const camera = xb.core?.camera;
        if (!root || !camera) break;
        const origin = xb.core?.renderer?.xr?.isPresenting && this.toolboxPlacementAvailable
          ? new THREE.Vector3().setFromMatrixPosition(this.toolboxViewerWorld)
          : camera.getWorldPosition(new THREE.Vector3());
        const direction = root.getWorldPosition(new THREE.Vector3()).sub(origin);
        if (direction.lengthSq() < 1e-8) camera.getWorldDirection(direction);
        this.openWorkspaceAssetChooser(
          [...this.assetInteractionController.assets.keys()],
          new THREE.Ray(origin, direction.normalize())
        );
        break;
      }
      case 'preview':
        if (this.userFlowMode === 'segment') this.toggleActiveAssetViewMode();
        break;
      case 'undo':
      case 'redo':
        if (this.userFlowMode === 'segment' && this.isSelectionMode &&
            this.selectionController?.activeAssetId === assetId) {
          this.selectionController.moveSegmentationHistory(action);
        }
        break;
      case 'delete':
      case 'resetSegmentation':
        // Opening a confirmation must respect the same gesture guard as committing it.
        return true;
      case 'confirmResetSegmentation':
        if (this.selectionController?.activeAssetId !== assetId ||
            this.selectionController.getSelectionCount() >= this.selectionController.totalVertexCount) {
          return false;
        }
        this.clearSelection();
        break;
      case 'duplicate':
        if (this.userFlowMode === 'compose') {
          this.duplicateActiveAsset().catch((error) => {
            console.error('Asset duplication failed.', error);
            this.setStatus('Could not duplicate the asset.');
          });
        }
        break;
      case 'hand':
        if (!this.isSelectionMode) this.resetActiveAssetToHand();
        break;
      case 'confirmDelete':
        this.deleteActiveAssetFromWorkspace();
        break;
    }
    this.updateAssetToolbox();
    return true;
  }

  createWorkspaceModeNavigation(parent = this.userFlowPanel) {
    const card = new xb.UIPanel({
      style: {
        width: '100%', height: 64, flexShrink: 0,
        flexDirection: 'row', padding: 6, gap: 8,
        backgroundColor: '#111827', borderRadius: 10,
      },
    });
    this.workspaceModeButtons = new Map();
    for (const mode of WORKSPACE_MODES) {
      const label = mode[0].toUpperCase() + mode.slice(1);
      const button = new xb.UIButton({
        label,
        onClick: () => void this.switchWorkspaceMode(mode),
        style: {
          flexBasis: 0, flexGrow: 1, fontSize: 24, borderRadius: 6,
          color: '#ffffff',
          borderColor: '#bfdbfe',
          ':disabled': {opacity: 0.55},
        },
      });
      this.workspaceModeButtons.set(mode, button);
      card.add(button);
    }
    this.workspaceModeCard = card;
    parent.add(card);
    this.updateWorkspaceModeNavigation();
  }

  updateWorkspaceModeNavigation() {
    this.updateAssetToolbox();
    const card = this.workspaceModeCard;
    if (!card) return;
    card.visible = !this.debugUiEnabled && this.workspaceModeCaptureDepth === 0;
    const acceptsInput = card.visible && !this.workspaceModeTransition;
    if (!this.assetChooser?.group) card.xb.pointerEvents = acceptsInput ? 'auto' : 'none';
    card.xb.interactionEnabled = acceptsInput;
    const hasAssets = this.workspaceState.assets.length > 0;
    for (const [mode, button] of this.workspaceModeButtons) {
      const active = mode === this.userFlowMode;
      const label = mode[0].toUpperCase() + mode.slice(1);
      const unread = mode === 'generate' && this.generationNoticeUnread && !active;
      const buttonLabel = unread ? `${label} *` : label;
      if (button.label !== buttonLabel) button.label = buttonLabel;
      const ariaLabel = active ? label + ', current mode' : unread ? `${label}, generation update` : label;
      const backgroundColor = active
        ? mode === 'generate'
          ? MODE_GENERATE_COLOR
          : mode === 'segment'
            ? MODE_SEGMENT_COLOR
            : MODE_COMPOSE_COLOR
        : '#334155';
      const borderWidth = active ? 2 : 0;
      if (button.ariaLabel !== ariaLabel) button.ariaLabel = ariaLabel;
      if (button.style.backgroundColor !== backgroundColor) button.style.backgroundColor = backgroundColor;
      if (button.style.borderWidth !== borderWidth) button.style.borderWidth = borderWidth;
      button.disabled = !!this.workspaceModeTransition || (!hasAssets && mode !== 'generate');
    }
  }

  scaleWorkspaceButtons(factor = 1) {
    if (!Number.isFinite(factor) || factor <= 0) {
      return;
    }

    const panels = [
      this.mainPanel,
      this.selectionPanel,
      this.transformPanel,
      this.libraryPanel,
      this.userFlowPanel,
    ];

    for (const panel of panels) {
      if (!panel) continue;
      panel.traverse((node) => {
        if (node?.constructor?.name !== 'TextButton') {
          return;
        }
        if (!node.userData?.workspaceButtonScaled) {
          node.width *= factor;
          node.height *= factor;
          node.userData.workspaceButtonScaled = true;
        }
      });
      panel.updateLayouts();
    }
  }

  setPanelInteractionEnabled(panel, enabled) {
    if (!panel) return;
    panel.traverse((node) => {
      const saved = node.userData.workspaceInteractionBeforeHide;
      if (enabled) {
        if (!saved) return;
        if (saved.hasIgnoreFlag) node.ignoreReticleRaycast = saved.ignoreReticleRaycast;
        else delete node.ignoreReticleRaycast;
        if (typeof saved.selectable === 'boolean') node.selectable = saved.selectable;
        delete node.userData.workspaceInteractionBeforeHide;
        return;
      }

      // Workspace controls expose both flags through the same pointerEvents
      // property. Capture both before either setter changes that property.
      node.userData.workspaceInteractionBeforeHide ??= {
        hasIgnoreFlag: 'ignoreReticleRaycast' in node,
        ignoreReticleRaycast: node.ignoreReticleRaycast,
        selectable: node.selectable,
      };
      node.ignoreReticleRaycast = true;
      if (typeof node.selectable === 'boolean') node.selectable = false;
    });
  }

  setDebugPanelVisibility(visible) {
    this.mainPanel.visible = visible;
    this.selectionPanel.visible = visible;
    this.transformPanel.visible = visible;
    this.libraryPanel.visible = visible;
    this.userFlowPanel.visible = !visible;

    this.setPanelInteractionEnabled(this.mainPanel, visible);
    this.setPanelInteractionEnabled(this.selectionPanel, visible);
    this.setPanelInteractionEnabled(this.transformPanel, visible);
    this.setPanelInteractionEnabled(this.libraryPanel, visible);
    this.setPanelInteractionEnabled(this.userFlowPanel, !visible);
    this.updateWorkspaceModeNavigation();
  }

  claimWorkspaceSource(controller, kind) {
    this.workspaceGestureOwners.set(controller, {kind, inputSource: controller.inputSource});
    if (this.debugResetConfirmationAssetId) this.cancelDebugSegmentationReset();
    if (this.legacyRemovalConfirmation) this.cancelLegacyRemoval();
    if (this.assetToolbox?.confirmation) {
      this.assetToolbox.invalidatePendingPresses();
      this.updateAssetToolbox();
    }
  }

  releaseWorkspaceSource(controller) {
    if (!this.workspaceGestureOwners.delete(controller)) return;
    xb.core?.ignoreDirectTouchUntilExit?.(controller);
  }

  finishWorkspaceScaleOwners() {
    for (const owner of this.workspaceGestureOwners.values()) {
      if (owner.kind === 'scale') owner.kind = 'spent';
    }
  }

  hasActiveWorkspaceGesture() {
    return !!(this.selectionController?.isPinching || this.transformGizmoController?.isInteracting() ||
      this.twoHandScaleController?.isActive());
  }

  getUserFlowModeLabel() {
    const mode = this.userFlowMode || 'generate';
    return mode.charAt(0).toUpperCase() + mode.slice(1);
  }

  clearDevUiSwitchHold() {
    this.devUiSwitchHoldButton = null;
    this.devUiSwitchHoldStartMs = 0;
    this.devUiSwitchHoldTriggered = false;
  }

  configureDevUiSwitchButton(button) {
    if (!button) return;
    button.onTriggered = () => {};

    if (!this.devUiSwitchEnabled) {
      button.selectable = false;
      button.ignoreReticleRaycast = true;
      button.onObjectSelectStart = () => false;
      button.onObjectSelectEnd = () => false;
      return;
    }

    button.selectable = true;
    button.ignoreReticleRaycast = false;
    button.onObjectSelectStart = () => {
      this.devUiSwitchHoldButton = button;
      this.devUiSwitchHoldStartMs = performance.now();
      this.devUiSwitchHoldTriggered = false;
      return true;
    };
    button.onObjectSelectEnd = () => {
      if (this.devUiSwitchHoldButton === button) {
        this.clearDevUiSwitchHold();
      }
      return true;
    };
  }

  updateDevUiSwitchButtons() {
    const label = this.debugUiEnabled ? 'Flow UI' : 'Debug UI';
    const backgroundColor = this.debugUiEnabled ? MODE_GENERATE_COLOR : '#b45309';
    for (const button of [this.mainVersionButton, this.userFlowVersionButton]) {
      if (!button) continue;
      button.text = label;
      button.fontColor = '#ffffff';
      button.opacity = this.devUiSwitchEnabled ? 0.98 : 0.0;
      button.visible = this.devUiSwitchEnabled;
      applyTextButtonBackgroundColor(button, this.devUiSwitchEnabled ? backgroundColor : '#00000000');
    }
  }

  handleGlobalKeyDown(event) {
    if (this.isPromptEditorOpen) return;
    if (this.baselineUiEnabled) this.handleKeyboardPromptKeyDown(event);
    if (event.defaultPrevented) {
      return;
    }
    this.handleDevUiKeyDown(event);
  }

  isKeyboardPromptFlowActive() {
    if (!this.keyboardPromptInputEnabled || this.debugUiEnabled) {
      return false;
    }
    if (this.baselineUiEnabled) {
      return this.isNanobananaReferenceMode() || this.isNanobananaCompositeMode();
    }
    return this.userFlowMode === 'generate';
  }

  getUserFlowPromptActionLabel(waitingForConfirm = false) {
    if (this.isKeyboardPromptCaptureActive) {
      return 'Finish';
    }
    if (this.isKeyboardPromptFlowActive()) {
      return waitingForConfirm ? 'Re-type' : 'Type Prompt';
    }
    return this.isRecordingPrompt ? 'Stop' : waitingForConfirm ? 'Re-record' : 'Push To Talk';
  }

  syncCurrentPromptToUi() {
    this.workspaceState.prompt = this.currentPrompt;
    if (this.promptKeyboard && !this.isPromptEditorOpen) {
      this.promptKeyboard.setValue(this.currentPrompt);
    }
    this.refreshPromptText();
  }

  startKeyboardPromptEntry() {
    if (!this.isKeyboardPromptFlowActive()) {
      return;
    }
    this.isKeyboardPromptCaptureActive = true;
    this.userFlowAwaitingPromptConfirmation = false;
    this.confirmationTranscript = '';
    this.currentPrompt = '';
    this.syncCurrentPromptToUi();
    this.setStatus('Type a prompt on the bluetooth keyboard, then press Enter.');
    this.updateUserFlowUi();
  }

  async finishKeyboardPromptEntry() {
    if (!this.isKeyboardPromptCaptureActive) {
      return;
    }
    this.isKeyboardPromptCaptureActive = false;
    if (!this.currentPrompt.trim()) {
      this.updateUserFlowUi();
      this.setStatus('No prompt was typed. Type a prompt and press Enter.');
      return;
    }
    await this.waitForUserFlowPromptCapture();
    if (!this.baselineUiEnabled) {
      this.userFlowAwaitingPromptConfirmation = false;
      this.updateUserFlowUi();
      this.setStatus('Prompt ready. Review the image and prompt, then Generate.');
      return;
    }
    this.userFlowAwaitingPromptConfirmation = true;
    this.showUserFlowCapturePreview();
    this.updateUserFlowUi();
    this.setStatus('I read "' + truncatePromptPreview(this.currentPrompt) + '". Review it, then Confirm or Cancel.');
  }

  cancelKeyboardPromptEntry(statusText = 'Typed prompt cancelled.') {
    this.isKeyboardPromptCaptureActive = false;
    this.clearUserFlowPromptCaptureSchedule();
    this.updateUserFlowUi();
    this.setStatus(statusText);
  }

  handleKeyboardPromptKeyDown(event) {
    if (!this.isKeyboardPromptFlowActive() || this.isPromptEditorOpen) {
      return;
    }
    if (this.userFlowAwaitingPromptConfirmation) {
      if (event.key === 'Enter') {
        event.preventDefault();
        if (this.baselineUiEnabled) void this.confirmUserFlowGeneratePrompt();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        this.cancelUserFlowGeneratePrompt();
      }
      return;
    }
    if (!this.isKeyboardPromptCaptureActive) {
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      void this.finishKeyboardPromptEntry();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      this.cancelKeyboardPromptEntry();
      return;
    }
    if (event.key === 'Backspace') {
      event.preventDefault();
      this.currentPrompt = this.currentPrompt.slice(0, -1);
      this.syncCurrentPromptToUi();
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }
    if (event.key?.length === 1) {
      event.preventDefault();
      this.currentPrompt += event.key;
      this.syncCurrentPromptToUi();
    }
  }
  handleDevUiKeyDown(event) {
    if (!this.devUiSwitchEnabled || event.repeat) {
      return;
    }

    if (event.shiftKey && event.key?.toLowerCase() === 'd') {
      event.preventDefault();
      this.toggleDeveloperUiShell();
    }
  }

  toggleDeveloperUiShell() {
    if (!this.devUiSwitchEnabled) {
      return;
    }

    this.clearDevUiSwitchHold();
    this.setDebugUiEnabled(!this.debugUiEnabled);
  }

  setDebugUiEnabled(enabled) {
    if (this.debugUiEnabled === enabled) {
      return;
    }
    this.speechInput?.cancel();
    if (this.isPromptEditorOpen) this.hidePromptEditor('Prompt edit cancelled.');

    if (!enabled && !this.workspaceState.assets.length && this.userFlowMode !== 'generate') {
      this.userFlowMode = 'generate';
    }

    this.debugUiEnabled = enabled;
    this.setDebugPanelVisibility(enabled);
    this.updateDevUiSwitchButtons();
    this.syncSelectionController();
    this.syncTransformGizmo();
    this.updateTransformUi();
    this.updateUserFlowUi();
    this.refreshPromptText();
    this.setStatus(enabled ? 'Debug UI enabled.' : this.getUserFlowModeLabel() + ' flow restored.');
  }

  isNanobananaReferenceMode() {
    return this.baselineUiEnabled && this.nanobananaFlowMode === 'reference-generate';
  }

  isNanobananaCompositeMode() {
    return this.baselineUiEnabled && this.nanobananaFlowMode === 'composite';
  }

  isNanobanana3dMode() {
    return this.baselineUiEnabled && this.nanobananaFlowMode === '3d';
  }

  getActiveNanobananaResult() {
    if (!this.nanobananaResults.length) return null;
    const safeIndex = THREE.MathUtils.clamp(
      this.activeNanobananaResultIndex,
      0,
      this.nanobananaResults.length - 1
    );
    this.activeNanobananaResultIndex = safeIndex;
    return this.nanobananaResults[safeIndex] || null;
  }

  stepNanobananaResult(direction) {
    if (!this.nanobananaResults.length) return;
    const length = this.nanobananaResults.length;
    this.activeNanobananaResultIndex = (this.activeNanobananaResultIndex + direction + length) % length;
    const activeResult = this.getActiveNanobananaResult();
    this.updateUserFlowUi();
    this.setStatus(
      activeResult
        ? 'Browsing baseline image ' + (this.activeNanobananaResultIndex + 1) + '/' + length + '.'
        : 'No baseline image selected.'
    );
  }

  deleteActiveNanobananaResult() {
    if (!this.nanobananaResults.length) return;
    const removed = this.nanobananaResults.splice(this.activeNanobananaResultIndex, 1)[0];
    if (this.activeNanobananaResultIndex >= this.nanobananaResults.length) {
      this.activeNanobananaResultIndex = Math.max(0, this.nanobananaResults.length - 1);
    }
    this.updateUserFlowUi();
    this.setStatus(removed ? 'Deleted baseline image.' : 'No baseline image to delete.');
  }

  getActiveNanobananaCompositeResult() {
    if (!this.nanobananaCompositeResults.length) return null;
    const safeIndex = THREE.MathUtils.clamp(
      this.activeNanobananaCompositeResultIndex,
      0,
      this.nanobananaCompositeResults.length - 1
    );
    this.activeNanobananaCompositeResultIndex = safeIndex;
    return this.nanobananaCompositeResults[safeIndex] || null;
  }

  stepNanobananaCompositeResult(direction) {
    if (!this.nanobananaCompositeResults.length) return;
    const length = this.nanobananaCompositeResults.length;
    this.activeNanobananaCompositeResultIndex = (
      this.activeNanobananaCompositeResultIndex + direction + length
    ) % length;
    const activeResult = this.getActiveNanobananaCompositeResult();
    this.updateUserFlowUi();
    this.setStatus(
      activeResult
        ? 'Browsing composite image ' + (this.activeNanobananaCompositeResultIndex + 1) + '/' + length + '.'
        : 'No composite image selected.'
    );
  }

  deleteActiveNanobananaCompositeResult() {
    if (!this.nanobananaCompositeResults.length) return;
    const removed = this.nanobananaCompositeResults.splice(this.activeNanobananaCompositeResultIndex, 1)[0];
    if (this.activeNanobananaCompositeResultIndex >= this.nanobananaCompositeResults.length) {
      this.activeNanobananaCompositeResultIndex = Math.max(0, this.nanobananaCompositeResults.length - 1);
    }
    this.updateUserFlowUi();
    this.setStatus(removed ? 'Deleted composite image.' : 'No composite image to delete.');
  }

  findNanobananaResultIndex(results, candidate) {
    if (!Array.isArray(results) || !candidate) return -1;
    const baselineId = candidate.baselineId || '';
    const imageUrl = candidate.imageUrl || '';
    return results.findIndex((result) => {
      if (baselineId && result?.baselineId === baselineId) {
        return true;
      }
      if (!baselineId && imageUrl && result?.imageUrl === imageUrl) {
        return true;
      }
      return false;
    });
  }

  upsertNanobananaResult(results, candidate) {
    const existingIndex = this.findNanobananaResultIndex(results, candidate);
    if (existingIndex >= 0) {
      results[existingIndex] = {
        ...results[existingIndex],
        ...candidate,
      };
      return {index: existingIndex, inserted: false};
    }
    results.push(candidate);
    return {index: results.length - 1, inserted: true};
  }

  async getNanobananaResultDataUrl(result) {
    if (!result) return '';
    if (result.imageDataUrl?.startsWith('data:')) {
      return result.imageDataUrl;
    }
    if (result.imageUrl?.startsWith('data:')) {
      result.imageDataUrl = result.imageUrl;
      return result.imageDataUrl;
    }
    if (!result.imageUrl) return '';
    result.imageDataUrl = await loadImageAsDataUrl(result.imageUrl);
    return result.imageDataUrl;
  }

  async generateNanobananaReference() {
    if (!this.lastScreenshotDataUrl) {
      this.setStatus('Capture a screenshot before generating a baseline image.');
      return;
    }

    if (!this.currentPrompt) {
      this.setStatus('Provide a prompt before generating a baseline image.');
      return;
    }

    const conditionedPrompt = buildConditionedNanobananaPrompt(this.currentPrompt, 'reference');

    const job = await this.apiClient.createNanobananaGenerationJob({
      sessionId: this.sessionId,
      workspaceId: this.userFlowWorkspaceId || this.apiClient.workspaceId,
      prompt: conditionedPrompt,
      images: [this.lastScreenshotDataUrl],
    });
    this.setStatus('Nano Banana job queued: ' + job.jobId);
    this.startPollingJob(job.jobId, {
      jobLabel: 'Nano Banana',
      queueGroup: 'nanobanana',
      itemLabel: 'Image',
      runningVerb: 'generating',
      onCompleted: async (update) => {
        const baseline = update?.baseline;
        if (!baseline?.imageUrl) {
          this.setStatus('Nano Banana completed but returned no image.');
          return;
        }
        const storedResult = {
          baselineId: baseline.baselineId,
          imageUrl: baseline.imageUrl,
          prompt: this.currentPrompt,
          sourceCaptureDataUrl: this.lastScreenshotDataUrl,
          savedAt: baseline.savedAt || Date.now(),
          metadata: baseline.metadata || {},
        };
        const {index, inserted} = this.upsertNanobananaResult(this.nanobananaResults, storedResult);
        this.activeNanobananaResultIndex = index;
        this.updateUserFlowUi();
        this.setStatus(inserted ? 'Nano Banana image generated.' : 'Nano Banana image refreshed.');
      },
      failedMessage: 'Nano Banana generation failed.',
    });
  }

  async generateNanobananaComposite() {
    if (!this.nanobananaResults.length) {
      this.setStatus('Generate at least one reference image before creating a composite.');
      return;
    }

    if (!this.currentPrompt) {
      this.setStatus('Provide a prompt before generating a composite image.');
      return;
    }

    const images = (await Promise.all(
      this.nanobananaResults.map((result) => this.getNanobananaResultDataUrl(result))
    )).filter(Boolean);

    if (!images.length) {
      this.setStatus('No valid reference images were available for the composite request.');
      return;
    }

    const conditionedPrompt = buildConditionedNanobananaPrompt(this.currentPrompt, 'compose');

    const job = await this.apiClient.createNanobananaGenerationJob({
      sessionId: this.sessionId,
      workspaceId: this.userFlowWorkspaceId || this.apiClient.workspaceId,
      prompt: conditionedPrompt,
      images,
    });
    this.setStatus('Nano Banana composite job queued: ' + job.jobId);
    this.startPollingJob(job.jobId, {
      jobLabel: 'Nano Banana Composite',
      queueGroup: 'nanobanana-composite',
      itemLabel: 'Composite',
      runningVerb: 'generating',
      onCompleted: async (update) => {
        const baseline = update?.baseline;
        if (!baseline?.imageUrl) {
          this.setStatus('Nano Banana composite completed but returned no image.');
          return;
        }
        const storedResult = {
          baselineId: baseline.baselineId,
          imageUrl: baseline.imageUrl,
          prompt: this.currentPrompt,
          savedAt: baseline.savedAt || Date.now(),
          metadata: baseline.metadata || {},
        };
        const {index, inserted} = this.upsertNanobananaResult(this.nanobananaCompositeResults, storedResult);
        this.activeNanobananaCompositeResultIndex = index;
        this.updateUserFlowUi();
        this.setStatus(inserted ? 'Nano Banana composite image generated.' : 'Nano Banana composite image refreshed.');
      },
      failedMessage: 'Nano Banana composite generation failed.',
    });
  }

  async generateNanobananaTo3d() {
    const activeComposite = this.getActiveNanobananaCompositeResult();
    if (!activeComposite) {
      this.setStatus('Generate or select a composite image before sending it to 3D.');
      return;
    }

    const imageDataUrl = await this.getNanobananaResultDataUrl(activeComposite);
    if (!imageDataUrl) {
      this.setStatus('The selected composite image could not be loaded for 3D generation.');
      return;
    }

    const prompt = (activeComposite.prompt || this.currentPrompt || 'Create a 3D model of this image.').trim();
    const job = await this.apiClient.createGenerationJob({
      sessionId: this.sessionId,
      prompt,
      image: imageDataUrl,
      artifactHint: 'nanobanana',
    });
    this.setStatus(`3D generation job queued: ${job.jobId}`);
    this.startPollingJob(job.jobId, {
      jobLabel: '3D Generation',
      queueGroup: 'nanobanana-3d',
      itemLabel: '3D Object',
      runningVerb: 'generating',
      onCompleted: async (update) => {
        await this.loadGeneratedAsset(update.asset, 'Generated');
        this.enterNanobanana3dMode();
      },
      failedMessage: '3D generation failed.',
    });
  }

  enterNanobananaCompositeMode() {
    if (!this.nanobananaResults.length) {
      this.setStatus('Generate at least one reference image before moving to Composite.');
      return;
    }

    this.nanobananaFlowMode = 'composite';
    this.userFlowAwaitingPromptConfirmation = false;
    this.isKeyboardPromptCaptureActive = false;
    this.confirmationTranscript = '';
    this.recordingPurpose = 'prompt';
    this.hideUserFlowCapturePreview();
    this.syncTransformGizmo();
    this.applyWorkspaceInteractionPolicy();
    this.updateUserFlowUi();
    this.setStatus('Nano Banana composite mode. Record a prompt to combine all remaining reference images.');
  }

  enterNanobanana3dMode() {
    this.nanobananaFlowMode = '3d';
    this.userFlowAwaitingPromptConfirmation = false;
    this.confirmationTranscript = '';
    this.recordingPurpose = 'prompt';
    this.hideUserFlowCapturePreview();
    this.isSelectionMode = false;
    this.selectionController?.setDrawMode(false);
    this.syncSelectionController();
    this.syncTransformGizmo();
    this.applyWorkspaceInteractionPolicy();
    this.updateSelectionUi();
    this.updateUserFlowUi();
    this.setStatus('Nano Banana 3D mode. Use the gizmo to move the active mesh.');
  }

  updateNanobananaFlowUi() {
    const waitingForConfirm = this.userFlowAwaitingPromptConfirmation;
    const isCompositeMode = this.isNanobananaCompositeMode();
    const is3dMode = this.isNanobanana3dMode();
    const confirmingMeshRemoval = is3dMode && this.isConfirmingLegacyRemoval('mesh');
    if (this.legacyRemovalConfirmation?.kind === 'mesh' && !confirmingMeshRemoval) {
      this.legacyRemovalConfirmation = null;
      this.confirmationRevision += 1;
    }
    const referenceCount = this.nanobananaResults.length;
    const compositeCount = this.nanobananaCompositeResults.length;
    const meshCount = this.workspaceState.assets.length;
    const hasResults = is3dMode ? meshCount > 0 : (isCompositeMode ? compositeCount > 0 : referenceCount > 0);
    const activeReference = this.getActiveNanobananaResult();
    const activeComposite = this.getActiveNanobananaCompositeResult();
    const activeResult = is3dMode ? activeComposite : (isCompositeMode ? (activeComposite || activeReference) : activeReference);
    const referenceGallerySources = isCompositeMode
      ? this.nanobananaResults.map((result) => result?.imageUrl).filter(Boolean)
      : [];

    const SLOT_PRIMARY_LEFT = 0;
    const SLOT_PRIMARY_RIGHT = 1;
    const showAddPromptButton = waitingForConfirm && !is3dMode && !this.isKeyboardPromptFlowActive();
    const SLOT_PREVIOUS = 2;
    const SLOT_NEXT = 3;
    const SLOT_SECONDARY_LEFT = 4;
    const SLOT_SECONDARY_RIGHT = 5;
    const SLOT_MODE_BACK = 6;
    const SLOT_MODE_FORWARD = 7;
    const SLOT_DELETE = 8;
    const SLOT_RESET = 9;

    for (let i = 0; i < this.userFlowButtons.length; i++) {
      this.configureUserFlowButton(i, {visible: false});
    }

    this.userFlowModeText.text = is3dMode
      ? 'Nano Banana 3D'
      : isCompositeMode
        ? 'Nano Banana Composite'
        : 'Nano Banana Generate';
    const promptPreview = truncatePromptPreview(this.currentPrompt);
    this.userFlowDetailText.text = waitingForConfirm
      ? (isCompositeMode
          ? 'Composite prompt: ' + promptPreview + '\nReview the prompt, then confirm or cancel.'
          : 'Prompt: ' + promptPreview + '\nReview the prompt, then confirm or cancel.')
      : is3dMode
        ? (meshCount
            ? this.getActiveAssetOrdinalText() + '\nUse the gizmo to move, rotate, or scale the active mesh.'
            : '3D meshes: 0\nUse To 3D from Composite to create a mesh.')
        : isCompositeMode
          ? ('Reference images: ' + referenceCount + '\nComposite images: ' + compositeCount + (compositeCount
              ? '\nActive composite ' + (this.activeNanobananaCompositeResultIndex + 1) + '/' + compositeCount + '.'
              : referenceCount
                ? '\nAll remaining reference images will be used.'
                : '\nGenerate reference images first.'))
          : referenceCount
            ? 'Reference images: ' + referenceCount + '\nActive image ' + (this.activeNanobananaResultIndex + 1) + '/' + referenceCount + '.'
            : this.isKeyboardPromptFlowActive()
              ? 'Reference images: 0\nCapture screen, type a prompt, then press Enter to review it.'
              : 'Reference images: 0\nCapture screen, push to talk, then confirm to generate a baseline image.';

    this.configureUserFlowButton(SLOT_PRIMARY_LEFT, {
      text: is3dMode
        ? 'Previous Mesh'
        : this.getUserFlowPromptActionLabel(waitingForConfirm),
      backgroundColor: is3dMode ? (meshCount > 1 ? '#334155' : '#1f2937') : '#9a3412',
      onTriggered: () => is3dMode ? this.stepActiveAsset(-1) : this.handleUserFlowRecordAction(),
      visible: !confirmingMeshRemoval,
    });

    this.configureUserFlowButton(SLOT_PRIMARY_RIGHT, {
      text: waitingForConfirm ? 'Add Prompt' : 'Capture Screen',
      backgroundColor: waitingForConfirm ? (showAddPromptButton ? '#2563eb' : '#1f2937') : '#0f766e',
      onTriggered: () => waitingForConfirm ? this.addUserFlowPromptDetails() : this.handleUserFlowCaptureAction(),
      visible: waitingForConfirm ? showAddPromptButton : !is3dMode && !isCompositeMode,
    });

    if (confirmingMeshRemoval) {
      this.userFlowDetailText.text = `Remove ${this.activeAssetId} from this workspace?`;
    }
    this.configureUserFlowButton(SLOT_SECONDARY_LEFT, {
      text: is3dMode ? (confirmingMeshRemoval ? 'Cancel' : 'Remove Mesh') : 'Confirm',
      backgroundColor: is3dMode
        ? (meshCount ? '#b91c1c' : '#1f2937')
        : waitingForConfirm
          ? (isCompositeMode ? MODE_COMPOSE_COLOR : MODE_GENERATE_COLOR)
          : '#1f2937',
      onTriggered: () => is3dMode
        ? (confirmingMeshRemoval ? this.cancelLegacyRemoval() : this.requestLegacyRemoval('mesh'))
        : this.confirmUserFlowGeneratePrompt(),
      visible: is3dMode || waitingForConfirm,
    });

    this.configureUserFlowButton(SLOT_SECONDARY_RIGHT, {
      text: is3dMode ? (confirmingMeshRemoval ? 'Confirm remove' : 'Next Mesh') : 'Cancel',
      backgroundColor: is3dMode ? (meshCount > 1 ? '#334155' : '#1f2937') : '#6b7280',
      onTriggered: () => is3dMode
        ? (confirmingMeshRemoval ? this.confirmLegacyRemoval('mesh', this.userFlowButtons[SLOT_SECONDARY_RIGHT]) : this.stepActiveAsset(1))
        : this.cancelUserFlowGeneratePrompt(),
      visible: is3dMode || waitingForConfirm,
    });

    this.configureUserFlowButton(SLOT_PREVIOUS, {
      text: 'Previous',
      backgroundColor: hasResults ? '#334155' : '#1f2937',
      onTriggered: () => isCompositeMode ? this.stepNanobananaCompositeResult(-1) : this.stepNanobananaResult(-1),
      visible: hasResults && !is3dMode,
    });

    this.configureUserFlowButton(SLOT_NEXT, {
      text: 'Next',
      backgroundColor: hasResults ? '#334155' : '#1f2937',
      onTriggered: () => isCompositeMode ? this.stepNanobananaCompositeResult(1) : this.stepNanobananaResult(1),
      visible: hasResults && !is3dMode,
    });

    if (is3dMode) {
      this.configureUserFlowButton(SLOT_MODE_BACK, {
        text: 'To Composite',
        backgroundColor: MODE_COMPOSE_COLOR,
        onTriggered: () => this.enterNanobananaCompositeMode(),
      });
      this.configureUserFlowButton(SLOT_RESET, {
        text: 'Reset',
        backgroundColor: meshCount ? '#0f766e' : '#1f2937',
        onTriggered: (controllerId) => this.resetActiveAssetToHand(controllerId),
      });
    } else if (isCompositeMode) {
      this.configureUserFlowButton(SLOT_MODE_BACK, {
        text: 'To Generate',
        backgroundColor: MODE_GENERATE_COLOR,
        onTriggered: () => this.enterGenerateMode(),
      });
      this.configureUserFlowButton(SLOT_MODE_FORWARD, {
        text: 'To 3D',
        backgroundColor: activeComposite ? MODE_COMPOSE_COLOR : '#1f2937',
        onTriggered: () => this.generateNanobananaTo3d(),
      });
      this.configureUserFlowButton(SLOT_DELETE, {
        text: 'Delete Image',
        backgroundColor: compositeCount ? '#b91c1c' : '#1f2937',
        onTriggered: () => this.deleteActiveNanobananaCompositeResult(),
        visible: compositeCount > 0,
      });
    } else {
      this.configureUserFlowButton(SLOT_MODE_FORWARD, {
        text: 'To Composite',
        backgroundColor: referenceCount ? MODE_COMPOSE_COLOR : '#1f2937',
        onTriggered: () => this.enterNanobananaCompositeMode(),
      });
      this.configureUserFlowButton(SLOT_DELETE, {
        text: 'Delete Image',
        backgroundColor: referenceCount ? '#b91c1c' : '#1f2937',
        onTriggered: () => this.deleteActiveNanobananaResult(),
        visible: referenceCount > 0,
      });
      this.configureUserFlowButton(SLOT_RESET, {
        text: 'Capture',
        backgroundColor: '#0f766e',
        onTriggered: () => this.captureScreenshot(),
      });
    }

    this.updateUserFlowReferenceGallery(referenceGallerySources);

    if (waitingForConfirm && !isCompositeMode && !is3dMode && this.lastScreenshotDataUrl) {
      this.userFlowPreviewPanel.visible = true;
      loadImageIfChanged(this.userFlowPreviewImage, this.lastScreenshotDataUrl);
    } else if (activeResult?.imageUrl) {
      this.userFlowPreviewPanel.visible = true;
      loadImageIfChanged(this.userFlowPreviewImage, activeResult.imageUrl);
    } else if (this.userFlowPreviewPanel) {
      this.userFlowPreviewPanel.visible = false;
    }
    this.updateUserFlowPanelRows();
  }

  updateUserFlowReferenceGallery(imageSources = []) {
    if (!this.userFlowReferenceGalleryPanel || !this.userFlowReferenceGallerySlots) {
      return;
    }

    const safeSources = Array.isArray(imageSources) ? imageSources.filter(Boolean) : [];
    const hasSources = safeSources.length > 0;
    this.userFlowReferenceGalleryPanel.visible = hasSources;

    this.userFlowReferenceGallerySlots.forEach((slot, index) => {
      const src = safeSources[index] || '';
      slot.panel.visible = Boolean(src);
      if (src) {
        loadImageIfChanged(slot.image, src);
      }
    });

    this.userFlowReferenceGalleryPanel.updateLayouts?.();
    this.updateUserFlowPanelRows();
  }

  configureUserFlowButton(index, {
    text = '',
    backgroundColor = '#1f2937',
    onTriggered = () => {},
    visible = true,
    disabled = false,
  } = {}) {
    const button = this.userFlowButtons?.[index];
    if (!button) return;
    if (button.text !== text) button.text = text;
    if (button.backgroundColor !== backgroundColor) applyTextButtonBackgroundColor(button, backgroundColor);
    button.onTriggered = (controllerId) => onTriggered(controllerId);
    if (button.visible !== visible) button.visible = visible;
    if (button.disabled !== disabled) button.disabled = disabled;
  }

  getActiveAssetOrdinalText({includeId = true} = {}) {
    if (!this.workspaceState.assets.length || !this.activeAssetId) {
      return 'No active asset.';
    }
    const index = this.workspaceState.assets.findIndex(
      (asset) => asset.assetId === this.activeAssetId
    );
    const suffix = includeId ? `: ${this.activeAssetId}` : '';
    return index >= 0
      ? `Asset ${index + 1}/${this.workspaceState.assets.length}${suffix}`
      : `Active asset: ${this.activeAssetId}`;
  }

  updateUserFlowUi() {
    this.updateWorkspaceModeNavigation();
    if (this.debugUiEnabled || !this.userFlowPanel) {
      return;
    }

    if (this.baselineUiEnabled) {
      this.updateNanobananaFlowUi();
      return;
    }

    const assetCount = this.workspaceState.assets.length;
    const hasAssets = assetCount > 0;
    const activeAssetInfo = this.getActiveAssetOrdinalText({includeId: false});
    const SLOT_PRIMARY_LEFT = 0;
    const SLOT_PRIMARY_RIGHT = 1;
    const SLOT_SECONDARY_LEFT = 4;
    const SLOT_SECONDARY_RIGHT = 5;

    const generating = this.userFlowMode === 'generate';
    for (let i = 0; i < this.userFlowButtons.length; i++) {
      if (!generating || ![SLOT_PRIMARY_LEFT, SLOT_PRIMARY_RIGHT,
        SLOT_SECONDARY_LEFT, SLOT_SECONDARY_RIGHT, 6].includes(i)) {
        if (this.userFlowButtons[i].visible) this.userFlowButtons[i].visible = false;
      }
    }
    this.userFlowComposeButton.visible = false;
    this.userFlowComposeRow.style.display = 'none';
    this.userFlowPreviewPanel.visible = generating;
    this.userFlowCaptureCaptionRow.element.style.display = generating ? 'flex' : 'none';
    // Reserve a readable area for the actual reference image in XR.
    const previewStyle = this.userFlowPreviewRow.element.style;
    const compactHeight = 44;
    const previewHeight = this.lastScreenshotDataUrl ? 220 : compactHeight;
    // Add only the preview's extra height, preserving any manual card resize.
    const extraHeight = generating ? previewHeight - compactHeight : 0;
    const delta = extraHeight - this.previewExtraHeight;
    if (delta && this.userFlowPanel.size) {
      const size = this.userFlowPanel.size;
      const height = size.height + delta * this.userFlowPanel.pixelSize;
      if (height > 0) size.height = height;
      this.previewExtraHeight = extraHeight;
    }
    previewStyle.height = previewHeight;
    previewStyle.flexGrow = 0;
    previewStyle.flexShrink = 0;
    const captionStyle = this.userFlowCaptureCaptionRow.element.style;
    captionStyle.height = 30;
    captionStyle.flexGrow = 0;
    captionStyle.flexShrink = 0;
    const imageStyle = this.userFlowPreviewImageRow.element.style;
    imageStyle.height = 0;
    imageStyle.flexGrow = 1;
    this.userFlowGenerateButton.visible = generating;
    this.userFlowGenerateRow.style.display = generating ? 'flex' : 'none';

    if (generating) {
      this.userFlowModeText.text = 'Generate';
      const feedback = this.getGenerationFeedback();
      if (this.userFlowGenerationStatusText) {
        if (this.userFlowGenerationStatusText.text !== feedback.text) {
          this.userFlowGenerationStatusText.text = feedback.text;
        }
        this.userFlowGenerationStatusText.fontColor = feedback.error ? '#fca5a5' : '#bfdbfe';
      }
      this.configureUserFlowButton(6, {
        text: feedback.action || '', backgroundColor: '#334155', visible: !!feedback.action,
        onTriggered: () => this.handleGenerationAction(),
        disabled: feedback.action === 'Retry request' && (this.captureState.isCapturing ||
          this.isRecordingPrompt || this.isKeyboardPromptCaptureActive || this.isPromptEditorOpen),
      });
      const speechPhase = this.speechInput?.phase;
      const keyboardFirst = this.isKeyboardPromptFlowActive();
      const speechLabel = speechPhase === 'starting' ? 'Starting…'
        : speechPhase === 'stopping' || speechPhase === 'cancelling' ? 'Finishing…'
          : this.isRecordingPrompt ? 'Stop listening' : 'Speak';
      const listening = speechPhase && speechPhase !== 'idle';
      const heading = !listening ? 'Prompt' : speechPhase === 'starting' ? 'Starting microphone…'
        : speechPhase === 'listening' ? 'Listening…' : 'Finishing transcription…';
      const preview = (listening && this.speechInput.interim) || this.currentPrompt;
      this.userFlowDetailText.text = `${heading}\n${preview.trim()
        ? truncatePromptPreview(preview, 86) : '(Describe the object in the reference image.)'}`;
      const sourceLabels = {
        'device-camera': 'Camera', scene: 'Rendered scene',
        'camera-overlay': 'Camera overlay', desktop: 'Test image', saved: 'Saved image',
      };
      const caption = this.lastScreenshotDataUrl
        ? `Reference image · ${sourceLabels[this.captureState.source] || 'Saved image'}`
        : 'Reference image · Capture a view';
      if (this.userFlowCaptureCaption.text !== caption) this.userFlowCaptureCaption.text = caption;
      this.userFlowPreviewImage.visible = !!this.lastScreenshotDataUrl;
      this.userFlowPreviewImageRow.element.style.display = this.lastScreenshotDataUrl ? 'flex' : 'none';
      captionStyle.height = this.lastScreenshotDataUrl ? 30 : compactHeight;
      loadImageIfChanged(this.userFlowPreviewImage, this.lastScreenshotDataUrl);
      this.userFlowGenerateButton.disabled = !this.generationRequests.canSubmit ||
        this.captureState.isCapturing || this.isRecordingPrompt ||
        this.isKeyboardPromptCaptureActive || this.isPromptEditorOpen;

      this.configureUserFlowButton(SLOT_PRIMARY_LEFT, {
        text: USE_DESKTOP_GEMINI_CAPTURE ? 'Load test image'
          : this.lastScreenshotDataUrl ? 'Retake image' : 'Capture camera',
        backgroundColor: '#0f766e',
        onTriggered: () => this.captureScreenshot(USE_DESKTOP_GEMINI_CAPTURE ? 'auto'
          : this.captureState.source === 'scene' ? 'scene' : 'camera'),
        disabled: this.captureState.isCapturing,
      });
      this.configureUserFlowButton(SLOT_PRIMARY_RIGHT, {
        text: this.captureState.source === 'scene' ? 'Try camera' : 'Capture scene',
        backgroundColor: '#0f766e',
        onTriggered: () => this.captureScreenshot(this.captureState.source === 'scene' ? 'camera' : 'scene'),
        visible: this.captureState.cameraUnavailable,
        disabled: this.captureState.isCapturing,
      });
      this.configureUserFlowButton(SLOT_SECONDARY_LEFT, {
        text: keyboardFirst ? 'Type prompt' : speechLabel,
        backgroundColor: '#9a3412',
        onTriggered: () => keyboardFirst
          ? this.togglePromptEditor() : this.handleUserFlowRecordAction(),
        disabled: this.isPromptEditorOpen || (keyboardFirst && this.isRecordingPrompt) ||
          speechPhase === 'stopping' || speechPhase === 'cancelling',
      });
      this.configureUserFlowButton(SLOT_SECONDARY_RIGHT, {
        text: keyboardFirst ? speechLabel
          : this.isPromptEditorOpen ? 'Close editor' : 'Edit prompt',
        backgroundColor: '#334155',
        onTriggered: () => keyboardFirst
          ? this.togglePromptRecording('prompt') : this.togglePromptEditor(),
        disabled: keyboardFirst ? this.isPromptEditorOpen || speechPhase === 'stopping' || speechPhase === 'cancelling'
          : this.isRecordingPrompt || this.isKeyboardPromptCaptureActive,
      });
    } else if (this.userFlowMode === 'segment') {
      this.userFlowModeText.text = 'SAM3D WORKSPACE';
      this.userFlowDetailText.text =
        `${activeAssetInfo}\nPaint the selected object with its toolbox.`;
    } else if (this.userFlowMode === 'compose') {
      this.userFlowModeText.text = 'SAM3D WORKSPACE';
      this.userFlowDetailText.text =
        `${activeAssetInfo}\nArrange the assets, then submit a workspace composition.`;
      this.userFlowComposeButton.visible = hasAssets;
      this.userFlowComposeRow.style.display = hasAssets ? 'flex' : 'none';
    }

    // Asset navigation in the primary headset flow is spatial: point at the
    // object to select it. Sequential navigation remains available in Debug UI.
    this.updateUserFlowPanelRows();
  }

  updateUserFlowPanelRows() {
    const setDisplay = (row, visible) => {
      if (!row?.style) return;
      const display = visible ? 'flex' : 'none';
      if (row.style.display !== display) row.style.display = display;
    };
    setDisplay(this.userFlowDetailRow?.element, !!this.userFlowDetailText?.text);
    setDisplay(this.userFlowStatusRow?.element, !!this.userFlowStatusText?.text);
    setDisplay(this.userFlowGenerationStatusRow?.element,
      this.userFlowMode === 'generate' && !!this.userFlowGenerationStatusText?.text);
    setDisplay(this.userFlowPreviewRow?.element, !!this.userFlowPreviewPanel?.visible);
    setDisplay(this.userFlowReferenceGalleryRow?.element, !!this.userFlowReferenceGalleryPanel?.visible);
    for (let rowIndex = 0; rowIndex < (this.userFlowButtonRows?.length || 0); rowIndex++) {
      const hasVisibleButton = this.userFlowButtons
        .slice(rowIndex * 2, rowIndex * 2 + 2)
        .some((button) => button.visible);
      setDisplay(this.userFlowButtonRows[rowIndex], hasVisibleButton);
    }
  }

  createPromptKeyboard() {
    // A display-only field keeps headset browsers from opening their native
    // software keyboard. The XR keyboard owns the editing buffer.
    this.promptEditorText = new xb.UIText({
      text: '', pointerEvents: 'none',
      style: {height: 120, flexShrink: 0, backgroundColor: '#182335', color: '#ffffff',
        fontSize: 20, textAlign: 'left', verticalAlign: 'top', whiteSpace: 'pre-line'},
    });
    this.promptKeyboard = new Keyboard({
      open: true,
      onValueChange: (prefix) => this.applyPromptKeyboardPrefix(prefix),
      onSubmit: () => this.replacePromptEditorSelection('\n'),
    });
    this.promptKeyboardCard = new xb.UICard({
      size: {width: 0.72, height: 0.64},
      pixelSize: 0.001,
      appearance: 'surface',
      manipulation: true,
      style: {flexDirection: 'column', padding: 12, gap: 8},
    });
    const actions = new xb.UIPanel({style: {
      height: 52, flexShrink: 0, flexDirection: 'row', gap: 6,
    }});
    const addAction = (label, onClick) => actions.add(new xb.UIButton({
      label, onClick, style: {flexGrow: 1, fontSize: 18},
    }));
    addAction('←', () => this.movePromptEditorCursor(-1));
    addAction('→', () => this.movePromptEditorCursor(1));
    addAction('Clear', () => {
      this.promptEditSelectAll = true;
      this.replacePromptEditorSelection('');
    });
    addAction('Cancel', () => this.hidePromptEditor('Prompt edit cancelled.'));
    addAction('Done', () => this.finishPromptEditing());
    this.promptKeyboardCard.add(this.promptEditorText, this.promptKeyboard, actions);
    this.add(this.promptKeyboardCard);
    this.promptKeyboard.userData.isWorkspaceUiRoot = true;
    this.promptKeyboard.open = false;
    this.promptKeyboardCard.visible = false;
    this.promptKeyboardCard.position.set(0, -0.42, 0.1);
    this.promptKeyboardCard.userData.isWorkspaceUiRoot = true;
    this.captureInitialUiTransform('promptKeyboard', this.promptKeyboardCard);
    this.promptKeyboard.setValue('');
    this.setPromptKeyboardInteractionEnabled(false);

  }

  setPromptKeyboardInteractionEnabled(enabled) {
    if (!this.promptKeyboard) return;
    this.promptKeyboard.traverse((node) => {
      if ('pointerEvents' in node) node.pointerEvents = enabled ? 'auto' : 'none';
    });
  }

  isUiTargetObject(target) {
    let current = target;
    while (current) {
      if (current.userData?.isWorkspaceUiRoot) {
        return true;
      }
      current = current.parent;
    }
    return false;
  }

  isValidReticleTargetObject(target) {
    let current = target;
    while (current) {
      if (current.ignoreReticleRaycast === true) {
        return false;
      }
      current = current.parent;
    }
    return true;
  }

  findFirstValidUiIntersection(controller) {
    const controllerId = xb.user.controllers.indexOf(controller);
    const intersection = controllerId >= 0 ? xb.user.getRayIntersection(controllerId) : null;
    return this.isUiTargetObject(intersection?.object) && this.isValidReticleTargetObject(intersection.object)
      ? intersection : null;
  }

  updateAssetHover() {
    if (!this.assetInteractionController) return;
    if (this.isSelectionMode) {
      this.assetInteractionController.clearHover();
      return;
    }
    if (!xb.core?.input) return;
    const activeControllers = new Set();
    const controllers = xb.core.input.controllers || [];
    for (const controller of controllers) {
      if (!controller?.userData?.connected || controller.visible === false) continue;
      activeControllers.add(controller);
    }
    const mouseController = xb.core.input.mouseController;
    if (mouseController?.userData?.connected && mouseController.visible !== false) activeControllers.add(mouseController);

    for (const controller of activeControllers) {
      const uiTargeted = !!this.findFirstValidUiIntersection(controller);
      const nearPoint = this.getNearFieldPoint(controller);
      const point = this.workspaceInteractionIntent.contactPoint(controller, new THREE.Vector3());
      const nearGizmo = !!xb.core?.renderer?.xr?.isPresenting &&
        !!this.transformGizmoController?.findHandleByContact(point);
      this.assetInteractionController.updateHover(controller, {
        blocked: uiTargeted || nearGizmo,
        nearPoint,
        allowConic: true,
      });
    }
    for (const controller of this.assetInteractionController.hoveredByController.keys()) {
      if (!activeControllers.has(controller)) {
        this.assetInteractionController.removeController(controller);
      }
    }
  }

  getNearFieldPoint(controller, target = new THREE.Vector3()) {
    if (!controller?.inputSource?.hand) return null;
    const handedness = controller.inputSource.handedness;
    if (handedness !== 'left' && handedness !== 'right') return null;
    const hand = xb.user?.hands?.hands?.[handedness === 'left' ? 0 : 1];
    const tip = hand?.visible && hand.joints?.['index-finger-tip'];
    return tip?.visible ? tip.getWorldPosition(target) : null;
  }

  updateXrUiRayVisibility() {
    const controllers = xb.core?.input?.controllers;
    if (!controllers) return;
    if (!xb.core?.renderer?.xr?.isPresenting) {
      for (const controller of controllers) updateWorkspaceRayVisual(controller, {suppressed: true});
      return;
    }

    const cards = WORKSPACE_PANEL_KEYS.map((key) => this[key]);
    cards.push(this.promptKeyboardCard);
    for (const controller of controllers) {
      const tracked = controller?.userData?.connected === true && controller.visible !== false;
      let uiIntersection = null;
      if (tracked) {
        if (this.assetChooser?.group) {
          uiIntersection = this.assetChooser.aimHit(this.assetChooser.rayFromController(controller));
        } else {
          const controllerId = xb.user.controllers.indexOf(controller);
          const resolvedHit = controllerId >= 0 ? xb.user.getRayIntersection(controllerId) : null;
          uiIntersection = this.findFirstValidUiIntersection(controller);
          if (!uiIntersection && !resolvedHit) {
            const fallback = findWorkspaceCardAimHit(controller, cards);
            if (fallback && !this.workspaceInteractionIntent.decide({
              controller, sourceType: controller.inputSource?.hand ? 'hand-ray' : 'controller-ray',
              selected: controller.userData?.selected === true,
              ray: this.assetInteractionController?.rayFromController(controller),
            })) uiIntersection = fallback;
          }
        }
      }
      const reticle = controller?.reticle;
      if (reticle) {
        const hit = uiIntersection;
        reticle.visible = !!hit?.point;
        reticle.targetObject = hit?.object;
        reticle.intersection = hit || undefined;
        if (hit?.point) {
          reticle.position.copy(hit.point);
          // Face the source so the dot remains readable at shallow angles.
          controller.getWorldQuaternion(reticle.quaternion);
          reticle.updateWorldMatrix(true, false);
        }
      }

      updateWorkspaceRayVisual(controller, {
        suppressed: false,
        uiDistance: uiIntersection?.distance,
        defaultLength: WORKSPACE_INTERACTION_SETTINGS.rayDefaultLength,
      });
    }
  }

  createSelectionController() {
    this.selectionController = new MeshSelectionController({
      sceneRoot: this,
      segmentationHistory: this.segmentationHistory,
      getHandBrushPoint: (source, target) => this.getNearFieldPoint(source, target),
      onSelectionChanged: ({assetId, selections}) => {
        this.handleSelectionChanged(assetId, selections);
      },
      onStatus: (text) => this.setStatus(text),
    });
  }

  createAssetInteractionController() {
    this.assetChooser?.close();
    this.assetChooser = new WorkspaceAssetChooser(this, WORKSPACE_INTERACTION_SETTINGS.clickDurationMs, {
      onChoose: (assetId) => {
        if (!this.isSelectionMode) this.assetInteractionController?.select(assetId);
      },
      onVisibilityChange: () => this.updateAssetToolbox(),
    });
    this.assetInteractionController = new WorkspaceAssetInteractionController({
      sceneRoot: this,
      clickDurationMs: WORKSPACE_INTERACTION_SETTINGS.clickDurationMs,
      nearFieldTolerance: WORKSPACE_INTERACTION_SETTINGS.nearFieldTolerance,
      nearFieldExitPadding: WORKSPACE_INTERACTION_SETTINGS.nearFieldExitPadding,
      coneHalfAngleDegrees: WORKSPACE_INTERACTION_SETTINGS.coneHalfAngleDegrees,
      outlinesEnabled: true,
      outlineOptions: {
        ...WORKSPACE_INTERACTION_SETTINGS.outline,
        geometry: 'mesh',
        useWebGPU: !!xb.core?.renderer?.isWebGPURenderer,
      },
      onSelect: (assetId) => {
        if (this.isSelectionMode) return;
        this.setActiveAsset(assetId);
        this.setStatus(`Selected object ${assetId}.`);
      },
      onChoose: (ids, controller) => {
        this.openWorkspaceAssetChooser(ids,
          this.assetInteractionController.rayFromController(controller));
      },
    });
    for (const [assetId, root] of this.assetInstances) {
      this.assetInteractionController.registerAsset(
        assetId,
        root,
        this.assetPreviewModels.get(assetId)
      );
    }
  }

  openWorkspaceAssetChooser(ids, ray) {
    const picker = this.assetInteractionController;
    if (this.isSelectionMode || !ray || !ids?.length || !picker || !this.assetChooser) return false;
    this.selectionController?.cancelStroke();
    this.cancelTwoHandScale();
    this.transformGizmoController?.stopInteraction();
    picker.cancelPendingSelections();
    return this.assetChooser.open(ids, picker.assets, ray);
  }

  createTransformGizmoController() {
    this.transformGizmoController = new TransformGizmoController({
      sceneRoot: this,
      getContactPoint: (source, target) => this.workspaceInteractionIntent.contactPoint(source, target),
      onTransformChanged: (model) => {
        const assetId = model?.userData?.assetId;
        if (!assetId) return;
        const assetRecord = this.getAssetRecord(assetId);
        if (!assetRecord || this.getAssetRoot(assetId) !== model) return;
        // The gizmo already updated the authored root. Neither the prompt
        // nor the asset controls display pose values.
        assetRecord.transformMatrix = model.matrixWorld.toArray();
      },
      onStatus: (text) => this.setStatus(text),
    });
    this.toolboxPlacement.setGizmo(
      this.transformGizmoController.root,
      this.transformGizmoController.occlusionBounds
    );
  }

  createTwoHandScaleController() {
    this.twoHandScaleController = new WorkspaceTwoHandScaleController({
      onTransformChanged: (root, assetId) => {
        const assetRecord = this.getAssetRecord(assetId);
        if (!assetRecord || this.getAssetRoot(assetId) !== root) return;
        assetRecord.transformMatrix = root.matrixWorld.toArray();
      },
      onGestureChanged: (active) => {
        if (active) {
          this.assetInteractionController?.cancelPendingSelections();
          this.transformGizmoController?.setEnabled(false);
        } else {
          this.finishWorkspaceScaleOwners();
          this.twoHandScaleClaims.clear();
          this.syncTransformGizmo();
          this.updateTransformUi();
          this.refreshPromptText();
        }
      },
    });
  }

  cancelTwoHandScale() {
    this.twoHandScaleClaims.clear();
    this.twoHandScaleController?.cancel();
  }

  pruneTwoHandScaleClaims() {
    const input = xb.core.input;
    const controllers = input?.controllers;
    for (const [source, claim] of this.twoHandScaleClaims) {
      const sourceLost = source.visible === false || source.userData?.connected === false ||
        source.inputSource !== claim.inputSource ||
        input?.controllersEnabled === false ||
        (controllers && !controllers.includes(source));
      if (sourceLost || !isTransformSourceHeld(source)) {
        // The SDK can clear the held flag before delivering the release event.
        // Drop the scale claim now, but let a normal release finish the click.
        if (sourceLost) this.assetInteractionController?.cancelSelection(source);
        if (this.twoHandScaleController?.end(source)) return;
        this.twoHandScaleClaims.delete(source);
      }
    }
  }

  tryClaimTwoHandScale(controller, sourceType) {
    this.pruneTwoHandScaleClaims();
    const assetId = this.activeAssetId;
    if (
      !isTransformSourceHeld(controller) ||
      !canClaimWorkspaceScale({
        assetId,
        activeAssetId: this.activeAssetId,
        sourceType,
        painting: this.isSelectionMode,
        gizmoInteracting: this.transformGizmoController?.isInteracting(),
        scaleActive: this.twoHandScaleController?.isActive(),
        toolsEnabled: this.shouldEnableTransformTools(),
      }) ||
      this.twoHandScaleClaims.has(controller) ||
      this.twoHandScaleClaims.size >= 2
    ) {
      return false;
    }

    const root = this.getAssetRoot(assetId);
    const content = this.getAssetPreviewModel(assetId);
    const contactPoint = this.workspaceInteractionIntent.contactPoint(controller, new THREE.Vector3());
    if (!contactPoint || !this.twoHandScaleController?.isSourceNearAsset(root, content, controller, 0.2, contactPoint)) {
      return false;
    }

    // The first nearby pinch remains a click until a valid pair starts.
    const otherClaim = [...this.twoHandScaleClaims].find(
      ([source, claim]) => source !== controller && claim.assetId === assetId
    );
    this.twoHandScaleClaims.set(controller, {assetId, inputSource: controller.inputSource});
    this.claimWorkspaceSource(controller, 'pending');
    if (!otherClaim) return false;

    const started = this.twoHandScaleController.start(
      assetId,
      root,
      content,
      otherClaim[0],
      controller
    );
    if (!started) {
      this.twoHandScaleClaims.delete(otherClaim[0]);
      this.twoHandScaleClaims.delete(controller);
      this.releaseWorkspaceSource(otherClaim[0]);
      this.releaseWorkspaceSource(controller);
    } else {
      this.claimWorkspaceSource(otherClaim[0], 'scale');
      this.claimWorkspaceSource(controller, 'scale');
    }
    return started;
  }

  async createRockGestureRecallController() {
    const {RockGestureRecallController} = await import('./RockGestureRecallController.js');
    this.rockGestureRecallController = new RockGestureRecallController({
      onRecall: (payload) => this.handleRockGestureRecall(payload),
      onStatus: (text) => this.setStatus(text),
    });
    this.rockGestureRecallController.init();
  }

  bindSpeechRecognizer() {
    const recognizer = xb.core.sound.speechRecognizer;
    if (!this.baselineUiEnabled) {
      let previousPhase = 'idle';
      this.speechInput = new WorkspaceSpeechInput(recognizer, {
        onChange: () => {
          const phase = this.speechInput.phase;
          this.isRecordingPrompt = this.speechInput.busy;
          this.updateRecordButton();
          if (phase !== previousPhase) {
            const status = {
              starting: 'Starting microphone…', listening: 'Listening for your prompt…',
              stopping: 'Finishing transcription…', cancelling: 'Stopping speech input…',
            }[phase];
            if (status) this.setStatus(status);
            previousPhase = phase;
          }
        },
        onCommit: (text) => {
          this.currentPrompt = text;
          this.workspaceState.prompt = text;
          this.promptKeyboard?.setValue(text);
          this.refreshPromptText();
        },
        onNoSpeech: () => {
          if (!this.currentPrompt.trim()) {
            this.currentPrompt = EXAMPLE_PROMPT;
            this.workspaceState.prompt = this.currentPrompt;
            this.refreshPromptText();
            this.updateUserFlowUi();
          }
        },
        onStatus: (message) => this.setStatus(message),
      });
      return;
    }
    if (!recognizer) {
      this.setStatus(
        'Speech recognition unavailable. Use Edit Prompt or the default prompt.'
      );
      return;
    }

    recognizer.addEventListener('result', (event) => {
      const {transcript, isFinal} = event;
      if (this.recordingPurpose === 'confirmation') {
        this.confirmationTranscript = transcript || this.confirmationTranscript;
        if (isFinal) {
          this.isRecordingPrompt = false;
          this.updateRecordButton();
        }
        return;
      }

      const transcriptText = transcript || '';
      const combinedPrompt = this.promptCapturePrefix
        ? (this.promptCapturePrefix + transcriptText).trim()
        : transcriptText;
      this.currentPrompt = combinedPrompt || this.currentPrompt;
      this.workspaceState.prompt = this.currentPrompt;
      if (this.promptKeyboard) {
        this.promptKeyboard.setValue(this.currentPrompt);
      }
      this.refreshPromptText();
      if (isFinal) {
        this.isRecordingPrompt = false;
        this.updateRecordButton();
        if (this.debugUiEnabled || this.userFlowMode !== 'generate') {
          this.setStatus('Prompt captured. You can generate now.');
        }
      }
    });

    recognizer.addEventListener('error', (event) => {
      this.isRecordingPrompt = false;
      this.recordingPurpose = 'prompt';
      this.promptCapturePrefix = '';
      this.clearUserFlowPromptCaptureSchedule();
      this.updateRecordButton();
      this.updateMicDiagnostics('Speech error: ' + event.error);
      this.setStatus('Speech error: ' + event.error);
    });

    recognizer.addEventListener('end', async () => {
      const finishedPurpose = this.recordingPurpose;
      const confirmationTranscript = this.confirmationTranscript;
      this.isRecordingPrompt = false;
      this.recordingPurpose = 'prompt';
      this.promptCapturePrefix = '';
      this.updateRecordButton();

      if (this.debugUiEnabled || this.userFlowMode !== 'generate') {
        return;
      }

      if (finishedPurpose === 'prompt') {
        await this.handleUserFlowPromptRecordingEnded();
      } else if (finishedPurpose === 'confirmation') {
        this.handleUserFlowConfirmationTranscript(confirmationTranscript);
      }
    });
  }

  refreshPromptText() {
    if (!this.promptText) {
      return;
    }

    this.updatePromptSummary();
    this.updateUserFlowUi();
  }

  updatePromptSummary() {
    const prompt = this.currentPrompt || '(empty)';
    const assetCount = this.workspaceState.assets.length;
    const activeAsset = this.activeAssetId ? this.getAssetRecord(this.activeAssetId) : null;
    const activeSuffix = this.activeAssetId
      ? ` | Active asset: ${this.activeAssetId}`
      : '';
    const selectionSuffix = activeAsset?.selections?.length
      ? ` | Selection groups: ${activeAsset.selections.length}`
      : '';
    this.promptText.text =
      `Prompt: ${prompt}\nAssets: ${assetCount}${activeSuffix}${selectionSuffix}`;
  }

  updateMicDiagnostics(extraMessage = '') {
    if (!this.micDiagnosticsText) return;
    const hasMediaDevices = !!navigator.mediaDevices?.getUserMedia;
    const hasSpeechRecognition =
      'SpeechRecognition' in window || 'webkitSpeechRecognition' in window;
    const recognizerReady = !!xb.core.sound.speechRecognizer;

    const summary =
      `Mic API: ${hasMediaDevices ? 'yes' : 'no'} | ` +
      `Speech API: ${hasSpeechRecognition ? 'yes' : 'no'} | ` +
      `Recognizer: ${recognizerReady ? 'yes' : 'no'}`;

    this.micDiagnosticsText.text = extraMessage
      ? `${summary}\n${extraMessage}`
      : summary;
  }

  updateRecordButton() {
    if (this.recordButton) {
      this.recordButton.text = this.isRecordingPrompt ? 'Stop' : 'Record';
    }
    this.updateUserFlowUi();
  }

  updateSelectionUi() {
    if (!this.sculptModeButton || !this.paintModeButton || !this.clearSelectionButton) {
      this.updateAssetToolbox();
      return;
    }

    const hasTarget = !!this.activeAssetId && !!this.assetInstances.get(this.activeAssetId);
    const paintMode = this.selectionController?.getPaintMode?.() || 'discard';
    const activeAssetRecord = this.activeAssetId
      ? this.getAssetRecord(this.activeAssetId)
      : null;
    const viewMode = activeAssetRecord?.viewMode || 'full';
    if (this.debugResetConfirmationAssetId !== this.activeAssetId) this.debugResetConfirmationAssetId = null;
    const confirmingReset = !!this.debugResetConfirmationAssetId;

    this.sculptModeButton.text = hasTarget
      ? this.isSelectionMode
        ? 'Sculpt: ON'
        : 'Sculpt: OFF'
      : 'Sculpt: N/A';
    applyTextButtonBackgroundColor(this.sculptModeButton, hasTarget
      ? this.isSelectionMode
        ? '#0f766e'
        : '#374151'
      : '#1f2937');

    this.paintModeButton.text = paintMode === 'keep' ? 'Mode: Keep' : 'Mode: Drop';
    applyTextButtonBackgroundColor(this.paintModeButton, paintMode === 'keep' ? '#166534' : '#991b1b');

    this.clearSelectionButton.text = confirmingReset ? 'Cancel' : 'Reset segmentation';
    applyTextButtonBackgroundColor(this.clearSelectionButton, confirmingReset ? '#9f1239' : hasTarget ? '#4b5563' : '#1f2937');
    if (this.toggleKeptOnlyButton) {
      this.toggleKeptOnlyButton.text = confirmingReset ? 'Confirm reset' : viewMode === 'kept-only'
        ? 'View: Kept'
        : 'View: Full';
      applyTextButtonBackgroundColor(this.toggleKeptOnlyButton, hasTarget
        ? viewMode === 'kept-only'
          ? '#0369a1'
          : '#1d4ed8'
        : '#1f2937');
    }
    this.updateUserFlowUi();
  }

  updateTransformUi() {
    if (!this.transformAssetText) {
      return;
    }

    const assetCount = this.workspaceState.assets.length;
    const activeIndex = this.workspaceState.assets.findIndex(
      (asset) => asset.assetId === this.activeAssetId
    );
    const hasTarget = !!this.activeAssetId && !!this.assetInstances.get(this.activeAssetId);

    if (hasTarget && activeIndex >= 0) {
      this.transformAssetText.text = 'Active Asset ' + (activeIndex + 1) + '/' + assetCount + ': ' + this.activeAssetId;
    } else if (assetCount > 0) {
      this.transformAssetText.text = 'Loaded assets: ' + assetCount + '. Choose Prev/Next Asset to target one.';
    } else {
      this.transformAssetText.text = 'No active asset selected.';
    }

    const cycleEnabled = assetCount > 1;
    if (this.transformPrevAssetButton) {
      applyTextButtonBackgroundColor(this.transformPrevAssetButton, cycleEnabled ? '#334155' : '#1f2937');
    }
    if (this.transformNextAssetButton) {
      applyTextButtonBackgroundColor(this.transformNextAssetButton, cycleEnabled ? '#334155' : '#1f2937');
    }
    if (this.moveXNegativeButton) applyTextButtonBackgroundColor(this.moveXNegativeButton, hasTarget ? "#1d4ed8" : "#1f2937");
    if (this.moveXPositiveButton) applyTextButtonBackgroundColor(this.moveXPositiveButton, hasTarget ? "#1d4ed8" : "#1f2937");
    if (this.moveZNegativeButton) applyTextButtonBackgroundColor(this.moveZNegativeButton, hasTarget ? "#0f766e" : "#1f2937");
    if (this.moveZPositiveButton) applyTextButtonBackgroundColor(this.moveZPositiveButton, hasTarget ? "#0f766e" : "#1f2937");
    if (this.moveYPositiveButton) applyTextButtonBackgroundColor(this.moveYPositiveButton, hasTarget ? "#7c3aed" : "#1f2937");
    if (this.moveYNegativeButton) applyTextButtonBackgroundColor(this.moveYNegativeButton, hasTarget ? "#7c3aed" : "#1f2937");
    if (this.rotateNegativeButton) applyTextButtonBackgroundColor(this.rotateNegativeButton, hasTarget ? "#b45309" : "#1f2937");
    if (this.rotatePositiveButton) applyTextButtonBackgroundColor(this.rotatePositiveButton, hasTarget ? "#b45309" : "#1f2937");
    if (this.scaleDownButton) applyTextButtonBackgroundColor(this.scaleDownButton, hasTarget ? "#475569" : "#1f2937");
    if (this.scaleUpButton) applyTextButtonBackgroundColor(this.scaleUpButton, hasTarget ? "#475569" : "#1f2937");
    this.updateUserFlowUi();
  }

  getActiveTransformTarget() {
    if (!this.activeAssetId) {
      return null;
    }
    return this.getAssetRoot(this.activeAssetId);
  }

  stepActiveAsset(delta) {
    const assetCount = this.workspaceState.assets.length;
    if (!assetCount) {
      this.setStatus('Load or generate an asset before switching the active target.');
      return;
    }

    const currentIndex = Math.max(
      0,
      this.workspaceState.assets.findIndex((asset) => asset.assetId === this.activeAssetId)
    );
    const nextIndex = (currentIndex + delta + assetCount) % assetCount;
    const nextAsset = this.workspaceState.assets[nextIndex];
    if (!nextAsset) {
      return;
    }

    this.setActiveAsset(nextAsset.assetId);
    this.setStatus('Active asset set to ' + nextAsset.assetId + '.');
  }

  createDuplicateAssetId(assetId) {
    return `${assetId}-copy-${crypto.randomUUID().slice(0, 8)}`;
  }

  getDuplicatedTransformMatrix(transformMatrix) {
    if (!transformMatrix) {
      return null;
    }

    const matrix = new THREE.Matrix4().fromArray(transformMatrix);
    const position = new THREE.Vector3();
    const quaternion = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    matrix.decompose(position, quaternion, scale);
    position.x += 0.08;
    position.z += 0.08;

    return new THREE.Matrix4().compose(position, quaternion, scale).toArray();
  }

  async duplicateActiveAsset() {
    const sourceRecord = this.activeAssetId ? this.getAssetRecord(this.activeAssetId) : null;
    if (!sourceRecord) {
      this.setStatus('No active asset is selected to duplicate.');
      return;
    }

    const duplicatedAssetId = this.createDuplicateAssetId(sourceRecord.assetId);
    const duplicatedRecord = {
      ...sourceRecord,
      assetId: duplicatedAssetId,
      transformMatrix: this.getDuplicatedTransformMatrix(
        normalizeTransformMatrix(sourceRecord)
      ),
      selections: (sourceRecord.selections || []).map((selection) => ({
        ...selection,
        vertexIndices: [...(selection.vertexIndices || [])],
      })),
    };

    const workspace = this.workspaceState;
    const copy = await this.instantiateAssetRecord(duplicatedRecord, {
      isCurrent: () => this.workspaceState === workspace && !this.captureState.isDisposed,
    });
    if (!copy) return;
    this.setStatus('Asset duplicated. The copy is selected.');
  }
  deleteActiveAssetFromWorkspace() {
    const assetCount = this.workspaceState.assets.length;
    if (!assetCount || !this.activeAssetId) {
      this.setStatus('No active asset is selected to remove.');
      return;
    }

    const deletedAssetId = this.activeAssetId;
    const deletedIndex = Math.max(
      0,
      this.workspaceState.assets.findIndex((asset) => asset.assetId === deletedAssetId)
    );

    if (this.generationRequests.request?.assetId === deletedAssetId) this.invalidateGenerationRequest();
    this.removeAssetInstance(deletedAssetId);
    this.workspaceState.assets = this.workspaceState.assets.filter(
      (asset) => asset.assetId !== deletedAssetId
    );

    if (!this.workspaceState.assets.length) {
      this.activeAssetId = null;
      this.syncSelectionController();
      this.syncTransformGizmo();
      this.refreshPromptText();
      this.updateSelectionUi();
      this.updateTransformUi();
      this.updateUserFlowUi();
      if (!this.debugUiEnabled) {
        this.enterGenerateMode();
        this.setStatus('Last asset removed. Generate mode is active.');
      } else {
        this.setStatus('Removed ' + deletedAssetId + ' from the workspace.');
      }
      return;
    }

    const nextIndex = Math.min(deletedIndex, this.workspaceState.assets.length - 1);
    const nextAsset = this.workspaceState.assets[nextIndex] || this.workspaceState.assets[this.workspaceState.assets.length - 1];
    this.setActiveAsset(nextAsset.assetId);
    this.setStatus('Asset removed. ' + this.getActiveAssetOrdinalText({includeId: false}) + ' selected.');
  }

  updateActiveAssetTransformRecord() {
    const model = this.getActiveTransformTarget();
    const assetRecord = this.activeAssetId ? this.getAssetRecord(this.activeAssetId) : null;
    if (!model || !assetRecord) {
      return;
    }

    this.upsertAssetRecord({
      ...assetRecord,
      transformMatrix: this.getPersistedTransformMatrix(
        model,
        normalizeTransformMatrix(assetRecord)
      ),
    });
  }

  applyActiveAssetTransform(mutator, statusText) {
    const model = this.getActiveTransformTarget();
    if (!model || !this.activeAssetId) {
      this.setStatus('Select an active asset before applying transforms.');
      return;
    }

    this.transformGizmoController?.stopInteraction();
    this.cancelTwoHandScale();
    this.selectionController?.cancelStroke();
    mutator(model);
    model.updateMatrix();
    model.updateMatrixWorld(true);
    this.updateActiveAssetTransformRecord();
    this.setStatus(statusText.replace('{assetId}', this.activeAssetId));
  }

  translateActiveAsset(dx, dy, dz) {
    this.applyActiveAssetTransform((model) => {
      model.position.add(new THREE.Vector3(dx, dy, dz));
    }, 'Moved {assetId} by (' + dx.toFixed(2) + ', ' + dy.toFixed(2) + ', ' + dz.toFixed(2) + ').');
  }

  rotateActiveAsset(deltaRadians) {
    this.applyActiveAssetTransform((model) => {
      model.rotateOnWorldAxis(WORLD_UP, deltaRadians);
    }, 'Rotated {assetId} by ' + THREE.MathUtils.radToDeg(deltaRadians).toFixed(0) + ' degrees around world Y.');
  }

  scaleActiveAsset(multiplier) {
    this.applyActiveAssetTransform((model) => {
      const nextScale = Math.max(0.01, model.scale.x * multiplier);
      model.scale.setScalar(nextScale);
    }, 'Scaled {assetId} by ' + multiplier.toFixed(2) + 'x.');
  }

  getRockRecallWorldPosition(handIndex, joints) {
    const wristPosition = joints?.wrist?.position?.clone?.() || null;
    const pivotPosition = xb.user.getPivotPosition?.(handIndex) || null;
    const controllerPosition = xb.user.getControllerPosition?.(handIndex, new THREE.Vector3()) || null;
    const worldPosition = wristPosition || pivotPosition || controllerPosition || new THREE.Vector3();

    const forward = xb.user.getReticleDirection?.(handIndex)?.clone?.() || new THREE.Vector3();
    if (forward.lengthSq() < 1e-6) {
      xb.core.camera.getWorldDirection(forward);
    }
    forward.normalize();
    worldPosition.addScaledVector(forward, 0.12);
    worldPosition.y += 0.04;
    return worldPosition;
  }

  handleRockGestureRecall({handIndex, hand, joints}) {
    const targetWorldPosition = this.getRockRecallWorldPosition(handIndex, joints);
    this.applyActiveAssetTransform((model) => {
      if (model.parent) {
        const localPosition = targetWorldPosition.clone();
        model.parent.worldToLocal(localPosition);
        model.position.copy(localPosition);
      } else {
        model.position.copy(targetWorldPosition);
      }
    }, 'Recalled {assetId} to the ' + hand + ' hand.');
  }

  resetActiveAssetToHand(handIndex = 0) {
    const safeHandIndex = handIndex === 1 ? 1 : 0;
    this.handleRockGestureRecall({
      handIndex: safeHandIndex,
      hand: safeHandIndex === 1 ? 'right' : 'left',
      joints: null,
    });
  }

  setStatus(text) {
    if (this.statusText) {
      this.statusText.text = text;
    }
    if (this.userFlowStatusText) {
      this.userFlowStatusText.text = text;
    }
    this.updateUserFlowPanelRows();
  }

  togglePromptEditor() {
    if (!this.promptKeyboard) return;
    if (this.speechInput?.busy) {
      this.setStatus('Finish listening before editing the prompt.');
      return;
    }
    if (this.isPromptEditorOpen) {
      this.hidePromptEditor('Prompt editor closed.');
      return;
    }

    this.isPromptEditorOpen = true;
    this.promptEditDraft = this.currentPrompt || '';
    this.promptEditCursor = this.promptEditDraft.length;
    this.promptEditSelectAll = false;
    this.syncPromptEditor();
    this.promptKeyboard.open = true;
    this.promptKeyboardCard.size.height = 0.64;
    this.placePromptKeyboardNearPanel();
    this.promptKeyboardCard.visible = true;
    this.setPromptKeyboardInteractionEnabled(true);
    window.addEventListener('keydown', this.promptEditorKeyHandler);
    this.setStatus('Edit with the XR keys or hardware keyboard, then choose Done.');
    this.updateUserFlowUi();
  }

  syncPromptEditor() {
    const {promptEditDraft: draft, promptEditCursor: cursor} = this;
    this.promptKeyboard?.setValue(draft.slice(0, cursor));
    if (this.promptEditorText) {
      this.promptEditorText.text = this.promptEditSelectAll ? `Selected: ${draft}`
        : `${draft.slice(0, cursor)}│${draft.slice(cursor)}`;
    }
  }

  applyPromptKeyboardPrefix(prefix) {
    if (!this.isPromptEditorOpen) return;
    const draft = this.promptEditDraft;
    if (this.promptEditSelectAll) {
      const oldPrefix = draft.slice(0, this.promptEditCursor);
      // A key either appended to the prefix or removed its last character.
      prefix = prefix.startsWith(oldPrefix) ? prefix.slice(oldPrefix.length) : '';
      this.promptEditDraft = prefix;
    } else {
      this.promptEditDraft = prefix + draft.slice(this.promptEditCursor);
    }
    this.promptEditCursor = prefix.length;
    this.promptEditSelectAll = false;
    this.syncPromptEditor();
  }

  replacePromptEditorSelection(text, backward = false) {
    let start = this.promptEditSelectAll ? 0 : this.promptEditCursor;
    const end = this.promptEditSelectAll ? this.promptEditDraft.length : this.promptEditCursor;
    if (backward && !this.promptEditSelectAll && start > 0) {
      start -= Array.from(this.promptEditDraft.slice(0, start)).at(-1).length;
    }
    this.promptEditDraft = this.promptEditDraft.slice(0, start) + text + this.promptEditDraft.slice(end);
    this.promptEditCursor = start + text.length;
    this.promptEditSelectAll = false;
    this.syncPromptEditor();
  }

  movePromptEditorCursor(direction) {
    if (this.promptEditSelectAll) this.promptEditCursor = direction < 0 ? 0 : this.promptEditDraft.length;
    else if (direction < 0) {
      this.promptEditCursor -= Array.from(this.promptEditDraft.slice(0, this.promptEditCursor)).at(-1)?.length || 0;
    } else {
      this.promptEditCursor += Array.from(this.promptEditDraft.slice(this.promptEditCursor))[0]?.length || 0;
    }
    this.promptEditSelectAll = false;
    this.syncPromptEditor();
  }

  handlePromptEditorKeyDown(event) {
    if (!this.isPromptEditorOpen || event.defaultPrevented || event.isComposing) return;
    const modifier = event.ctrlKey || event.metaKey;
    if (modifier && event.key.toLowerCase() === 'a') {
      this.promptEditCursor = this.promptEditDraft.length;
      this.promptEditSelectAll = true;
      this.syncPromptEditor();
    } else if (modifier || event.altKey) return;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      this.movePromptEditorCursor(event.key === 'ArrowLeft' ? -1 : 1);
    } else if (event.key === 'Home' || event.key === 'End') {
      this.promptEditCursor = event.key === 'Home' ? 0 : this.promptEditDraft.length;
      this.promptEditSelectAll = false;
      this.syncPromptEditor();
    } else if (event.key === 'Backspace') this.replacePromptEditorSelection('', true);
    else if (event.key === 'Delete') {
      if (this.promptEditSelectAll) this.replacePromptEditorSelection('');
      else {
        const next = Array.from(this.promptEditDraft.slice(this.promptEditCursor))[0]?.length || 0;
        this.promptEditDraft = this.promptEditDraft.slice(0, this.promptEditCursor) +
          this.promptEditDraft.slice(this.promptEditCursor + next);
        this.syncPromptEditor();
      }
    } else if (event.key === 'Enter') this.replacePromptEditorSelection('\n');
    else if (Array.from(event.key).length === 1) this.replacePromptEditorSelection(event.key);
    else return;
    event.preventDefault();
    event.stopPropagation();
  }

  finishPromptEditing() {
    if (!this.isPromptEditorOpen) return;
    this.currentPrompt = this.promptEditDraft;
    this.workspaceState.prompt = this.currentPrompt;
    this.hidePromptEditor('Prompt updated. Review it before generating.');
    this.refreshPromptText();
  }

  placePromptKeyboardNearPanel() {
    const panel = this.debugUiEnabled ? this.mainPanel : this.userFlowPanel;
    const keyboardCard = this.promptKeyboardCard;
    if (!panel || !keyboardCard) return;
    const panelHeight = panel.size?.height || (this.debugUiEnabled ? 0.92 : 0.72);
    const keyboardHeight = keyboardCard.size?.height || 0.42;
    panel.updateMatrix();
    keyboardCard.position.set(0, -(panelHeight / 2 + keyboardHeight / 2 + 0.04), 0.01)
      .applyMatrix4(panel.matrix);
    keyboardCard.quaternion.copy(panel.quaternion);
    keyboardCard.scale.copy(panel.scale);
    keyboardCard.updateMatrixWorld(true);
  }

  hidePromptEditor(statusText = 'Prompt editor closed.') {
    if (!this.promptKeyboard) return;
    window.removeEventListener('keydown', this.promptEditorKeyHandler);
    this.isPromptEditorOpen = false;
    this.promptKeyboard.open = false;
    this.promptEditDraft = '';
    this.promptEditCursor = 0;
    this.promptEditSelectAll = false;
    this.promptKeyboardCard.visible = false;
    this.setPromptKeyboardInteractionEnabled(false);
    this.setStatus(statusText);
    this.updateUserFlowUi();
  }

  restoreDefaultPrompt() {
    this.currentPrompt = EXAMPLE_PROMPT;
    this.workspaceState.prompt = this.currentPrompt;
    if (this.promptKeyboard) {
      this.promptKeyboard.setValue(this.currentPrompt);
    }
    this.refreshPromptText();
    this.setStatus('Example prompt selected.');
  }

  removeLastPromptCharacter() {
    if (!this.currentPrompt) {
      this.setStatus('Prompt is already empty.');
      return;
    }

    this.currentPrompt = this.currentPrompt.slice(0, -1);
    this.workspaceState.prompt = this.currentPrompt;
    if (this.promptKeyboard) {
      this.promptKeyboard.setValue(this.currentPrompt);
    }
    this.refreshPromptText();
    this.setStatus('Removed the last prompt character.');
  }

  withNanobananaCapturePanelsHidden(callback) {
    const shouldSuspendGuidedPreviewImages = !this.debugUiEnabled;
    if (!shouldSuspendGuidedPreviewImages) {
      return callback();
    }

    const mainPreviewImage = this.previewImage || null;
    const mainPreviewSrc = mainPreviewImage?.source || '';
    const previewPanel = this.userFlowPreviewPanel || null;
    const referencePanel = this.userFlowReferenceGalleryPanel || null;
    const previewImage = this.userFlowPreviewImage || null;
    const referenceSlots = this.userFlowReferenceGallerySlots || [];
    const previewVisible = previewPanel?.visible ?? false;
    const referenceVisible = referencePanel?.visible ?? false;
    const previewSrc = previewImage?.source || '';
    const slotStates = referenceSlots.map((slot) => ({
      panel: slot?.panel || null,
      image: slot?.image || null,
      panelVisible: slot?.panel?.visible ?? false,
      src: slot?.image?.source || '',
    }));

    if (previewPanel) previewPanel.visible = false;
    if (referencePanel) referencePanel.visible = false;
    this.workspaceModeCaptureDepth += 1;
    this.updateWorkspaceModeNavigation();
    if (mainPreviewImage) loadImageIfChanged(mainPreviewImage, '');
    if (previewImage) loadImageIfChanged(previewImage, '');
    slotStates.forEach((slot) => {
      if (slot.panel) slot.panel.visible = false;
      if (slot.image) loadImageIfChanged(slot.image, '');
    });

    const restore = () => {
      if (mainPreviewImage) loadImageIfChanged(mainPreviewImage, mainPreviewSrc);
      if (previewImage) loadImageIfChanged(previewImage, previewSrc);
      slotStates.forEach((slot) => {
        if (slot.image) loadImageIfChanged(slot.image, slot.src);
        if (slot.panel) slot.panel.visible = slot.panelVisible;
      });
      if (previewPanel) previewPanel.visible = previewVisible;
      if (referencePanel) referencePanel.visible = referenceVisible;
      this.workspaceModeCaptureDepth -= 1;
      this.updateUserFlowUi();
    };

    try {
      const result = callback();
      if (result?.then) {
        return result.finally(restore);
      }
      restore();
      return result;
    } catch (error) {
      restore();
      throw error;
    }
  }

  async getDeviceCameraSnapshotWithRetry() {
    const camera = xb.core.deviceCamera;
    if (!camera) {
      return null;
    }

    const startedAt = performance.now();
    while (performance.now() - startedAt < DEVICE_CAMERA_SNAPSHOT_WAIT_MS) {
      if (camera.loaded) {
        const snapshot = await camera.captureSnapshot({outputFormat: 'base64'});
        if (snapshot) {
          return snapshot;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, DEVICE_CAMERA_SNAPSHOT_POLL_MS));
    }

    return null;
  }

  async withWorkspaceCaptureUiHidden(callback) {
    const panels = [this.mainPanel, this.selectionPanel, this.transformPanel,
      this.libraryPanel, this.userFlowPanel, this.promptKeyboardCard].filter(Boolean);
    const visibility = panels.map((panel) => panel.visible);
    const debugUi = this.debugUiEnabled;
    this.workspaceModeCaptureDepth += 1;
    this.updateWorkspaceModeNavigation();
    panels.forEach((panel) => { panel.visible = false; });
    try {
      return await callback();
    } finally {
      this.workspaceModeCaptureDepth -= 1;
      if (!this.captureState.isDisposed) {
        if (debugUi === this.debugUiEnabled) {
          panels.forEach((panel, index) => { panel.visible = visibility[index]; });
        } else {
          this.setDebugPanelVisibility(this.debugUiEnabled);
        }
        if (this.promptKeyboardCard) this.promptKeyboardCard.visible = this.isPromptEditorOpen;
        this.updateWorkspaceModeNavigation();
      }
    }
  }

  async captureRenderedScene() {
    let timeout;
    try {
      return await Promise.race([
        xb.core.screenshotSynthesizer.getScreenshot(false),
        new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Scene capture timed out. Try again.')), SCENE_CAPTURE_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  }

  async captureScreenshot(source = 'auto') {
    const id = this.captureState.begin();
    if (id === null) return;
    this.setStatus('Capturing screenshot...');
    this.updateUserFlowUi();
    try {
      let image = '';
      let captureSource = 'scene';
      if (source === 'auto' && USE_DESKTOP_GEMINI_CAPTURE) {
        image = await loadImageAsDataUrl(DESKTOP_GEMINI_CAPTURE_URL);
        captureSource = 'desktop';
      } else if (source === 'camera') {
        image = await this.getDeviceCameraSnapshotWithRetry();
        if (!image) throw new Error('Camera unavailable. Capture scene records virtual content only.');
        captureSource = 'device-camera';
      } else if (source === 'scene') {
        image = await this.withWorkspaceCaptureUiHidden(() => this.captureRenderedScene());
      } else {
        await this.withNanobananaCapturePanelsHidden(async () => {
          const snapshot = await this.getDeviceCameraSnapshotWithRetry();
          if (snapshot) {
            image = snapshot;
            captureSource = 'device-camera';
            return;
          }
          const useCameraOverlay = OVERLAY_ON_CAMERA && !!xb.core.deviceCamera;
          image = await xb.core.screenshotSynthesizer.getScreenshot(useCameraOverlay);
          captureSource = useCameraOverlay ? 'camera-overlay' : 'scene';
        });
      }

      if (!image) throw new Error('No image was captured. Try again.');
      if (!this.captureState.succeed(id, captureSource)) return;
      this.generationRequests.updateDraft({image});
      this.workspaceState.lastScreenshotDataUrl = image;
      loadImageIfChanged(this.previewImage, image);
      if (this.userFlowPreviewImage) {
        loadImageIfChanged(this.userFlowPreviewImage, image);
      }
      this.showUserFlowCapturePreview();
      this.setStatus(
        captureSource === 'desktop'
          ? 'Loaded test capture from assets/desktop_gemini.png.'
          : captureSource === 'device-camera'
            ? 'Device camera snapshot captured.'
            : captureSource === 'camera-overlay'
              ? 'Camera-overlay screenshot captured.'
              : 'Scene screenshot captured.'
      );
    } catch (error) {
      let message = error instanceof Error ? error.message : String(error);
      if (source === 'camera' && !message.includes('Capture scene')) {
        message = `Check camera permission. Capture scene records virtual content only. ${message}`;
      }
      if (!this.captureState.fail(id, message, source)) return;
      console.error('Failed to capture screenshot.', error);
      this.setStatus(`Capture failed. ${message}`);
      this.updateUserFlowUi();
    }
  }

  clearUserFlowPromptCaptureSchedule(resolvePending = true) {
    if (this.userFlowPromptCaptureTimer) {
      clearTimeout(this.userFlowPromptCaptureTimer);
      this.userFlowPromptCaptureTimer = null;
    }
    if (resolvePending && this.userFlowPromptCaptureResolve) {
      this.userFlowPromptCaptureResolve();
    }
    this.userFlowPromptCaptureResolve = null;
    this.userFlowPromptCapturePromise = null;
  }

  scheduleUserFlowPromptCapture() {
    if (this.userFlowPromptCaptureTimer) {
      this.setStatus('Capture is already scheduled.');
      return;
    }
    this.clearUserFlowPromptCaptureSchedule();
    this.userFlowPromptCapturePromise = new Promise((resolve) => {
      this.userFlowPromptCaptureResolve = resolve;
    });
    this.setStatus('Capturing screen in 1 second...');
    this.userFlowPromptCaptureTimer = setTimeout(async () => {
      this.userFlowPromptCaptureTimer = null;
      try {
        await this.captureScreenshot();
      } finally {
        const resolve = this.userFlowPromptCaptureResolve;
        this.userFlowPromptCaptureResolve = null;
        resolve?.();
      }
    }, 1000);
  }

  async waitForUserFlowPromptCapture() {
    if (this.userFlowPromptCapturePromise) {
      await this.userFlowPromptCapturePromise;
      this.userFlowPromptCapturePromise = null;
      this.userFlowPromptCaptureResolve = null;
    }
  }

  togglePromptRecording(purpose = 'prompt', {appendToExisting = false, scheduleCapture = null} = {}) {
    if (!this.baselineUiEnabled && purpose === 'prompt' && this.speechInput) {
      if (this.isPromptEditorOpen) return;
      if (this.speechInput.busy) this.speechInput.stop();
      else this.speechInput.start(appendToExisting ? this.currentPrompt : '');
      return;
    }
    const recognizer = xb.core.sound.speechRecognizer;
    if (!recognizer) {
      this.setStatus('Speech recognition is unavailable in this browser.');
      this.updateMicDiagnostics('No recognizer instance is available.');
      return;
    }

    if (this.isRecordingPrompt) {
      recognizer.stop();
      this.isRecordingPrompt = false;
      this.setStatus('Stopped listening for prompt.');
    } else {
      this.recordingPurpose = purpose;
      this.confirmationTranscript = '';
      this.promptCapturePrefix = purpose === 'prompt' && appendToExisting
        ? ((this.currentPrompt || '').trim() ? (this.currentPrompt.trim() + ' ') : '')
        : '';
      if (purpose === 'prompt') {
        this.userFlowAwaitingPromptConfirmation = false;
        this.updateUserFlowUi();
        const shouldScheduleCapture = scheduleCapture === true;
        if (shouldScheduleCapture) {
          this.scheduleUserFlowPromptCapture();
        } else {
          this.clearUserFlowPromptCaptureSchedule();
        }
      } else {
        this.clearUserFlowPromptCaptureSchedule();
      }
      this.isRecordingPrompt = true;
      this.updateMicDiagnostics('Speech recognizer start requested.');
      this.setStatus(
        purpose === 'confirmation'
          ? 'Listening for yes or no...'
          : appendToExisting
            ? 'Listening for additional prompt details...'
            : 'Listening for prompt...'
      );
      recognizer.start();
    }
    this.updateRecordButton();
  }

  handleUserFlowRecordAction() {
    if (this.isKeyboardPromptFlowActive()) {
      if (this.isKeyboardPromptCaptureActive) {
        void this.finishKeyboardPromptEntry();
      } else {
        this.startKeyboardPromptEntry();
      }
      return;
    }
    this.togglePromptRecording('prompt');
  }

  handleUserFlowCaptureAction() {
    this.scheduleUserFlowPromptCapture();
  }

  addUserFlowPromptDetails() {
    if (this.isKeyboardPromptFlowActive()) {
      this.startKeyboardPromptEntry();
      return;
    }
    this.togglePromptRecording('prompt', {appendToExisting: true, scheduleCapture: false});
  }

  showUserFlowCapturePreview() {
    if (this.debugUiEnabled || !this.userFlowPreviewPanel || !this.lastScreenshotDataUrl) {
      return;
    }

    if (!this.baselineUiEnabled) {
      this.updateUserFlowUi();
      return;
    }

    this.userFlowPreviewPanel.visible = true;
    this.updateUserFlowPanelRows();
    if (this.userCapturePreviewTimer) {
      clearTimeout(this.userCapturePreviewTimer);
      this.userCapturePreviewTimer = null;
    }
    if (this.userFlowAwaitingPromptConfirmation) {
      return;
    }
    this.userCapturePreviewTimer = setTimeout(() => {
      this.hideUserFlowCapturePreview();
    }, USER_CAPTURE_PREVIEW_MS);
  }

  hideUserFlowCapturePreview() {
    if (!this.baselineUiEnabled) {
      if (this.userFlowPreviewPanel) {
        this.userFlowPreviewPanel.visible = this.userFlowMode === 'generate' && !this.captureState.isDisposed;
      }
      this.updateUserFlowPanelRows();
      return;
    }
    if (this.userCapturePreviewTimer) {
      clearTimeout(this.userCapturePreviewTimer);
      this.userCapturePreviewTimer = null;
    }
    if (this.userFlowPreviewPanel) {
      this.userFlowPreviewPanel.visible = false;
    }
    this.updateUserFlowPanelRows();
  }

  async handleUserFlowPromptRecordingEnded() {
    if (this.debugUiEnabled || (!this.baselineUiEnabled && this.userFlowMode !== 'generate') || (this.baselineUiEnabled && !this.isNanobananaReferenceMode() && !this.isNanobananaCompositeMode())) {
      return;
    }
    if (!this.currentPrompt) {
      this.setStatus(this.isKeyboardPromptFlowActive() ? 'No prompt was typed. Type a prompt and press Enter.' : 'No prompt was captured. Push to talk and try again.');
      return;
    }

    await this.waitForUserFlowPromptCapture();
    if (!this.baselineUiEnabled) {
      this.userFlowAwaitingPromptConfirmation = false;
      this.updateUserFlowUi();
      this.setStatus('Prompt ready. Review the image and prompt, then Generate.');
      return;
    }
    this.userFlowAwaitingPromptConfirmation = true;
    this.showUserFlowCapturePreview();
    this.updateUserFlowUi();
    this.setStatus('I heard "' + truncatePromptPreview(this.currentPrompt) + '". Review it, then Confirm or Cancel.');
  }

  handleUserFlowConfirmationTranscript(transcript = '') {
    const normalized = (transcript || '').trim().toLowerCase();
    if (!normalized) {
      this.setStatus('Confirmation was not understood. Use Confirm / Cancel or say yes / no.');
      return;
    }

    if (/\b(yes|yeah|yep|sure|confirm|go ahead|do it)\b/.test(normalized)) {
      this.confirmUserFlowGeneratePrompt();
      return;
    }

    if (/\b(no|nope|cancel|not sure|retry|again)\b/.test(normalized)) {
      this.cancelUserFlowGeneratePrompt();
      return;
    }

    this.setStatus('Confirmation was unclear. Use Confirm / Cancel or say yes / no.');
  }

  async confirmUserFlowGeneratePrompt() {
    if (!this.userFlowAwaitingPromptConfirmation) {
      this.setStatus(this.isKeyboardPromptFlowActive() ? 'Type a prompt first, then press Enter to review it.' : 'Push to talk first to capture a prompt.');
      return;
    }

    this.userFlowAwaitingPromptConfirmation = false;
    this.isKeyboardPromptCaptureActive = false;
    this.hideUserFlowCapturePreview();
    this.updateUserFlowUi();
    if (this.baselineUiEnabled) {
      await (this.isNanobananaCompositeMode() ? this.generateNanobananaComposite() : this.generateNanobananaReference());
      return;
    }
    await this.generateAsset();
  }

  cancelUserFlowGeneratePrompt() {
    this.userFlowAwaitingPromptConfirmation = false;
    this.isKeyboardPromptCaptureActive = false;
    this.confirmationTranscript = '';
    this.hideUserFlowCapturePreview();
    this.updateUserFlowUi();
    this.setStatus(this.isKeyboardPromptFlowActive() ? 'Prompt cancelled. Type a new prompt and press Enter when ready.' : 'Prompt cancelled. Push to talk for a new try.');
  }

  enterGenerateMode() {
    if (this.baselineUiEnabled) {
      this.nanobananaFlowMode = 'reference-generate';
      this.userFlowAwaitingPromptConfirmation = false;
      this.isKeyboardPromptCaptureActive = false;
      this.confirmationTranscript = '';
      this.recordingPurpose = 'prompt';
      this.hideUserFlowCapturePreview();
      this.syncTransformGizmo();
      this.applyWorkspaceInteractionPolicy();
      this.updateUserFlowUi();
      this.setStatus('Nano Banana reference mode resumed.');
      return;
    }

    if (this.hasBlockingWorkspaceJob()) {
      this.setStatus('Wait for the current backend job to finish before changing phases.');
      return;
    }

    this.userFlowAwaitingPromptConfirmation = false;
    this.confirmationTranscript = '';
    this.recordingPurpose = 'prompt';
    this.userFlowMode = 'generate';
    this.generationNoticeUnread = false;
    this.isSelectionMode = false;
    this.selectionController?.setDrawMode(false);
    this.hideUserFlowCapturePreview();
    this.applyWorkspaceInteractionPolicy();
    this.updateSelectionUi();
    this.updateUserFlowUi();
    this.setStatus('');
  }

  shouldEnableTransformTools() {
    if (this.baselineUiEnabled && !this.debugUiEnabled) {
      return this.isNanobanana3dMode();
    }
    return this.debugUiEnabled || ['generate', 'segment', 'compose'].includes(this.userFlowMode);
  }

  restorePersistentAssetTransforms() {
    const restoredAssetIds = [];
    for (const assetRecord of this.workspaceState.assets) {
      const previewModel = this.getAssetPreviewModel(assetRecord.assetId);
      if (!this.hasTransientPreviewTransform(previewModel)) {
        continue;
      }
      this.resetTransientPreviewTransform(previewModel);
      restoredAssetIds.push(assetRecord.assetId);
    }
    this.syncSelectionController();
    this.syncTransformGizmo();
    return restoredAssetIds;
  }

  async runMicCapabilityTest() {
    this.setStatus('Requesting microphone access...');
    this.updateMicDiagnostics('Testing microphone access...');

    if (!navigator.mediaDevices?.getUserMedia) {
      this.updateMicDiagnostics('getUserMedia is not available in this browser.');
      this.setStatus('Microphone API is unavailable.');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({audio: true});
      const trackLabels = stream
        .getAudioTracks()
        .map((track) => track.label || 'unlabeled-track');
      stream.getTracks().forEach((track) => track.stop());

      const labelSummary =
        trackLabels.length > 0 ? trackLabels.join(', ') : 'audio track opened';
      this.updateMicDiagnostics(`Mic test passed: ${labelSummary}`);
      this.setStatus(
        'Microphone access succeeded. Speech API may still be unsupported.'
      );
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Unknown mic test failure';
      this.updateMicDiagnostics(`Mic test failed: ${message}`);
      this.setStatus(`Microphone test failed: ${message}`);
    }
  }

  setActiveAsset(assetId) {
    // Next/Previous wraps when there is one asset. Reattaching the same model
    // tears down the active brush and its preview without changing targets.
    if (assetId === this.activeAssetId && this.selectionController?.hasTarget()) {
      this.syncTransformGizmo();
      this.refreshPromptText();
      this.updateTransformUi();
      return;
    }
    if (this.debugResetConfirmationAssetId) this.cancelDebugSegmentationReset();
    if (this.legacyRemovalConfirmation?.kind === 'mesh') this.cancelLegacyRemoval();
    this.selectionController?.cancelStroke();
    this.assetInteractionController?.cancelPendingSelections();
    this.cancelTwoHandScale();
    this.activeAssetId = assetId;
    this.assetInteractionController?.setSelectedAsset(assetId);
    this.syncSelectionController();
    this.syncTransformGizmo();
    this.refreshPromptText();
    this.updateTransformUi();
  }

  getAssetRecord(assetId) {
    return this.workspaceState.assets.find((asset) => asset.assetId === assetId) || null;
  }

  getAssetRoot(assetId) {
    return this.assetInstances.get(assetId) || null;
  }

  getAssetPreviewModel(assetId) {
    return this.assetPreviewModels.get(assetId) || null;
  }

  hasTransientPreviewTransform(model) {
    if (!model) return false;
    return matricesDiffer(matrixToArray(model), IDENTITY_MATRIX_ARRAY);
  }

  resetTransientPreviewTransform(model) {
    if (!model) return;
    model.position.set(0, 0, 0);
    model.quaternion.identity();
    model.scale.set(1, 1, 1);
    model.updateMatrix();
    model.updateMatrixWorld(true);
  }

  upsertAssetRecord(assetRecord) {
    const index = this.workspaceState.assets.findIndex(
      (asset) => asset.assetId === assetRecord.assetId
    );
    if (index >= 0) {
      this.workspaceState.assets[index] = assetRecord;
    } else {
      this.workspaceState.assets.push(assetRecord);
    }
    this.refreshPromptText();
    this.updateSelectionUi();
    this.updateTransformUi();
    this.syncTransformGizmo();
  }

  trackModelResources(model) {
    // Capture imported maps before any workspace previews or helpers are added.
    // ModelViewer disposes the glTF materials and geometry, but not their maps.
    const resources = new Set();
    const materials = new Set();
    this.findModelContentRoot(model)?.traverse((node) => {
      // Skeletons allocate their bone texture lazily on first render.
      if (node.isSkinnedMesh && node.skeleton) resources.add(node.skeleton);
      if (!node.material) return;
      for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
        if (!material || materials.has(material)) continue;
        materials.add(material);
        for (const [name, value] of Object.entries(material)) {
          if (value?.isTexture && name !== 'envMap' && !value.isRenderTargetTexture) resources.add(value);
        }
      }
    });
    this.modelResources.set(model, resources);
  }

  disposePreviewModel(model) {
    const resources = this.modelResources.get(model);
    this.modelResources.delete(model);
    model.dispose?.();
    if (!resources?.size) return;
    for (const shared of this.modelResources.values()) {
      for (const resource of shared) resources.delete(resource);
    }
    for (const resource of resources) resource.dispose();
  }

  removeAssetInstance(assetId) {
    if (this.debugResetConfirmationAssetId === assetId) this.cancelDebugSegmentationReset();
    if (this.legacyRemovalConfirmation?.kind === 'mesh' &&
        this.legacyRemovalConfirmation.id === assetId) this.cancelLegacyRemoval();
    this.segmentationHistory.removeAsset(assetId);
    this.toolboxPlacement.removeAsset(assetId);
    this.assetChooser?.close();
    if (this.selectionController?.activeAssetId === assetId) this.selectionController.detach();
    this.twoHandScaleController?.cancel(assetId);
    for (const [source, claim] of this.twoHandScaleClaims) {
      if (claim.assetId === assetId) this.twoHandScaleClaims.delete(source);
    }
    this.assetInteractionController?.unregisterAsset(assetId);
    this.disposeDerivedAssetView(assetId);

    const previewModel = this.assetPreviewModels.get(assetId);
    if (previewModel) {
      previewModel.parent?.remove(previewModel);
      this.disposePreviewModel(previewModel);
      this.assetPreviewModels.delete(assetId);
    }

    const trackedRoot = this.assetInstances.get(assetId);
    if (trackedRoot) {
      trackedRoot.parent?.remove(trackedRoot);
      trackedRoot.dispose?.();
      this.assetInstances.delete(assetId);
    }

    const orphanedRoots = this.children.filter(
      (child) => child?.userData?.assetId === assetId
    );
    for (const root of orphanedRoots) {
      root.parent?.remove(root);
      root.dispose?.();
    }

    if (this.activeAssetId === assetId) {
      this.activeAssetId = null;
    }

    this.updateAssetToolbox();
    this.updateTransformUi();
    this.syncTransformGizmo();
  }

  clearAssetInstances() {
    for (const assetId of [...this.assetInstances.keys()]) {
      this.removeAssetInstance(assetId);
    }
    this.segmentationHistory.clear();
    this.syncSelectionController();
    this.syncTransformGizmo();
  }

  getDefaultPlacementForIndex(index) {
    const camera = xb.core?.camera;
    const position = new THREE.Vector3();
    const forward = new THREE.Vector3(0, 0, -1);
    if (camera) {
      camera.updateWorldMatrix(true, false);
      position.setFromMatrixPosition(camera.matrixWorld);
      camera.getWorldDirection(forward);
      forward.y = 0;
      if (forward.lengthSq() > 1e-6) forward.normalize();
      else forward.set(0, 0, -1);
    }
    const right = new THREE.Vector3().crossVectors(forward, WORLD_UP).normalize();
    const columnOffsets = [0, 0.32, -0.32];
    const column = Math.max(0, index) % 3;
    const row = Math.floor(Math.max(0, index) / 3);
    position.addScaledVector(forward, 1.1 + row * 0.16)
      .addScaledVector(right, columnOffsets[column]);
    position.y = 0.78;
    this.updateWorldMatrix(true, false);
    this.worldToLocal(position);
    return {x: position.x, y: position.y, z: position.z};
  }

  createAssetRecordFromResponse(asset, existingRecord = null) {
    return {
      assetId: asset.assetId,
      latentHandle: asset.latentHandle,
      glbUrl: asset.glbUrl,
      prompt: asset.metadata?.prompt || this.currentPrompt,
      thumbnailUrl: asset.thumbnailUrl || this.lastScreenshotDataUrl,
      transformMatrix: normalizeTransformMatrix(existingRecord) || null,
      selections: existingRecord?.selections || [],
      viewMode: existingRecord?.viewMode || 'full',
    };
  }

  markModelViewerHelperNodes(model) {
    if (!model) return;
    for (const helper of [model.rotationRaycastMesh, model.platform, model.controlBar]) {
      if (!helper) continue;
      helper.traverse((node) => {
        node.userData.isModelViewerHelper = true;
      });
    }
    if (model.rotationRaycastMesh) {
      model.rotationRaycastMesh.visible = false;
    }
  }

  findModelContentRoot(model) {
    if (!model) return null;
    return model.gltfMesh?.scene ||
      model.getObjectByName?.('ModelViewerVisual') ||
      model.children.find((child) => child.type === 'Group' || child.type === 'Scene') ||
      model;
  }

  assignSelectionNodePaths(model) {
    const contentRoot = this.findModelContentRoot(model);
    if (!contentRoot) return;

    const counters = new Map();
    contentRoot.traverse((node) => {
      if (!node.isMesh || node.userData?.isDerivedKeptOnly || !node.geometry?.attributes?.position) return;
      node.userData.selectionNodePath = this.createSelectionNodePath(node, counters, contentRoot);
    });
  }

  createSelectionNodePath(node, counters, contentRoot) {
    const pathParts = [];
    let current = node;
    while (current && current !== contentRoot) {
      const baseName = current.name?.trim() || current.type || 'node';
      const key = `${current.parent?.uuid || 'root'}:${baseName}`;
      const seen = counters.get(key) || 0;
      counters.set(key, seen + 1);
      pathParts.push(`${baseName}_${seen}`);
      current = current.parent;
    }
    return `/${pathParts.reverse().join('/')}`;
  }

  toggleActiveAssetViewMode() {
    if (!this.activeAssetId) {
      this.setStatus('Load or generate an asset before changing the view mode.');
      return;
    }

    const assetRecord = this.getAssetRecord(this.activeAssetId);
    if (!assetRecord) {
      this.setStatus('Active asset record is missing.');
      return;
    }

    const nextMode = assetRecord.viewMode === 'kept-only' ? 'full' : 'kept-only';
    this.setAssetViewMode(this.activeAssetId, nextMode);
    if (this.getAssetRecord(this.activeAssetId)?.viewMode !== nextMode) return;
    this.setStatus(
      nextMode === 'kept-only'
        ? `Kept-only preview enabled for ${this.activeAssetId}.`
        : `Full mesh view restored for ${this.activeAssetId}.`
    );
  }

  setAssetViewMode(assetId, viewMode) {
    const assetRecord = this.getAssetRecord(assetId);
    if (!assetRecord) return;

    const normalizedMode = viewMode === 'kept-only' ? 'kept-only' : 'full';
    if (normalizedMode !== (assetRecord.viewMode || 'full')) {
      const activeViewChanged = assetId === this.activeAssetId;
      this.assetChooser?.close();
      const picker = this.assetInteractionController;
      if (activeViewChanged) {
        picker?.cancelPendingSelections();
        this.transformGizmoController?.stopInteraction();
        this.cancelTwoHandScale();
        this.selectionController?.cancelStroke();
      } else if (picker) {
        for (const [source, pending] of picker.selectionCandidates) {
          if (pending.assetId === assetId) picker.cancelSelection(source);
        }
      }
    }
    this.upsertAssetRecord({
      ...assetRecord,
      viewMode: normalizedMode,
    });

    this.rebuildSegmentationView(assetId);
    this.applyAssetViewMode(assetId);
  }

  applyAssetViewMode(assetId, {refreshUi = true} = {}) {
    const model = this.getAssetPreviewModel(assetId);
    const assetRecord = this.getAssetRecord(assetId);
    if (!model || !assetRecord) return;

    const derivedGroup = this.assetDerivedViews.get(assetId);
    const showDerived = !!derivedGroup && (assetRecord.selections?.length || 0) > 0;
    model.traverse((node) => {
      if (!node.isMesh) return;
      if (node.userData?.isDerivedKeptOnly) return;
      if (node.userData?.isModelViewerHelper) return;
      node.visible = !showDerived;
    });

    if (derivedGroup) {
      derivedGroup.visible = showDerived;
    }

    this.toolboxPlacement.refreshAsset(assetId, this.getAssetRoot(assetId), model);
    this.assetInteractionController?.prepareOutline(assetId);

    if (refreshUi) this.updateSelectionUi();
  }

  disposeDerivedAssetView(assetId) {
    const derivedGroup = this.assetDerivedViews.get(assetId);
    if (!derivedGroup) return;
    if (!derivedGroup.userData.isFullSegmentationView) this.assetInteractionController?.invalidateOutline(assetId);

    derivedGroup.traverse((node) => {
      if (node.userData?.ownsDerivedGeometry) {
        // Full-view previews share source attributes. Leave their GPU buffers
        // owned by the source geometry when disposing the preview index.
        if (node.userData.sharesSourceAttributes) {
          for (const name of Object.keys(node.geometry.attributes)) node.geometry.deleteAttribute(name);
          node.geometry.morphAttributes = {};
        }
        node.geometry?.dispose?.();
      }
      if (node.userData?.ownsDerivedMaterial) {
        if (Array.isArray(node.material)) {
          node.material.forEach((material) => material?.dispose?.());
        } else {
          node.material?.dispose?.();
        }
      }
    });
    derivedGroup.parent?.remove(derivedGroup);
    this.assetDerivedViews.delete(assetId);
  }

  rebuildSegmentationView(assetId) {
    const record = this.getAssetRecord(assetId);
    if (!record) return;
    if (record.viewMode === 'kept-only') {
      this.rebuildKeptOnlyView(assetId);
      if (record.viewMode === 'kept-only') return;
    }
    this.rebuildFullSegmentationView(assetId);
  }

  rebuildFullSegmentationView(assetId) {
    const model = this.getAssetPreviewModel(assetId);
    const record = this.getAssetRecord(assetId);
    this.disposeDerivedAssetView(assetId);
    if (!model || !record?.selections?.length) return;

    const selections = new Map(record.selections.map(({nodePath, vertexIndices}) =>
      [nodePath, vertexIndices || []]));
    const group = new THREE.Group();
    group.name = `${assetId}-full-segmentation-view`;
    group.userData.isDerivedKeptOnly = true;
    group.userData.isFullSegmentationView = true;
    group.xb = {pointerEvents: 'none'};
    model.updateWorldMatrix(true, true);
    const inverse = new THREE.Matrix4().copy(model.matrixWorld).invert();
    model.traverse((node) => {
      if (!node.isMesh || node.userData?.isDerivedKeptOnly ||
          node.userData?.isModelViewerHelper || !node.geometry?.attributes?.position) return;
      const keep = selections.get(node.userData.selectionNodePath) || [];
      const preview = this.createFullSegmentationMesh(node, keep);
      if (!preview) return;
      preview.userData.isDerivedKeptOnly = true;
      preview.userData.ownsDerivedGeometry = true;
      preview.userData.ownsDerivedMaterial = true;
      preview.userData.sharesSourceAttributes = true;
      preview.xb = {pointerEvents: 'none'};
      preview.matrixAutoUpdate = false;
      preview.matrix.copy(inverse).multiply(node.matrixWorld);
      preview.matrix.decompose(preview.position, preview.quaternion, preview.scale);
      group.add(preview);
    });
    if (!group.children.length) return;
    model.add(group);
    this.assetDerivedViews.set(assetId, group);
  }

  createFullSegmentationMesh(source, vertexIndices) {
    const geometry = source.geometry;
    // Build a transient membership table per mesh, without hashing every retained vertex.
    const keep = new Uint8Array(geometry.attributes.position.count);
    for (const index of vertexIndices) keep[index] = 1;
    const index = geometry.index;
    const count = index?.count ?? geometry.attributes.position.count;
    const materials = Array.isArray(source.material) ? source.material : [source.material];
    const ranges = Array.isArray(source.material) ? geometry.groups : [{start: 0, count, materialIndex: 0}];
    // Count first so repeated or overlapping material ranges can write straight
    // into one exact-size index buffer, in first-encounter order.
    const buckets = new Map();
    let length = 0;
    let maxIndex = 0;
    const collect = (output) => {
      for (const range of ranges) {
        const materialIndex = range.materialIndex ?? 0;
        if (!materials[materialIndex] || materials[materialIndex].visible === false) continue;
        const start = Math.max(range.start, geometry.drawRange.start);
        const end = Math.min(count, range.start + range.count, geometry.drawRange.start + geometry.drawRange.count);
        const key = materialIndex * 2;
        let retained = buckets.get(key);
        let discarded = buckets.get(key + 1);
        for (let i = start; i + 2 < end; i += 3) {
          const a = index ? index.getX(i) : i;
          const b = index ? index.getX(i + 1) : i + 1;
          const c = index ? index.getX(i + 2) : i + 2;
          const kept = keep[a] && keep[b] && keep[c];
          let bucket = kept ? retained : discarded;
          if (!bucket) {
            bucket = {count: 0, offset: 0};
            if (kept) retained = bucket;
            else discarded = bucket;
            buckets.set(kept ? key : key + 1, bucket);
          }
          if (output) {
            output[bucket.offset++] = a;
            output[bucket.offset++] = b;
            output[bucket.offset++] = c;
          } else {
            maxIndex = Math.max(maxIndex, a, b, c);
            bucket.count += 3;
          }
        }
      }
    };
    collect(null);
    if (!buckets.size) return null;

    const view = new THREE.BufferGeometry();
    for (const [name, attribute] of Object.entries(geometry.attributes)) view.setAttribute(name, attribute);
    view.morphAttributes = geometry.morphAttributes;
    view.morphTargetsRelative = geometry.morphTargetsRelative;
    const previewMaterials = [];
    for (const [key, bucket] of buckets) {
      const material = materials[Math.floor(key / 2)].clone();
      if (key % 2) {
        material.transparent = true;
        material.opacity *= 0.25;
        material.depthWrite = false;
      } else {
        // Through a discarded surface, the retained wall of a closed mesh
        // faces away from the viewer. Show its inside as in Kept-only.
        material.side = THREE.DoubleSide;
      }
      bucket.offset = length;
      view.addGroup(length, bucket.count, previewMaterials.length);
      length += bucket.count;
      previewMaterials.push(material);
    }
    const indices = maxIndex >= 65535 ? new Uint32Array(length) : new Uint16Array(length);
    collect(indices);
    view.setIndex(new THREE.BufferAttribute(indices, 1));
    view.boundingBox = geometry.boundingBox?.clone() || null;
    view.boundingSphere = geometry.boundingSphere?.clone() || null;
    const preview = source.clone(false);
    preview.geometry = view;
    preview.material = previewMaterials;
    preview.visible = true;
    preview.segmentationSource = source;
    return preview;
  }

  rebuildKeptOnlyView(assetId) {
    const model = this.getAssetPreviewModel(assetId);
    const assetRecord = this.getAssetRecord(assetId);
    if (!model || !assetRecord) return;

    this.disposeDerivedAssetView(assetId);
    if (!assetRecord.selections?.length) {
      return;
    }

    const selectionsByNodePath = new Map();
    for (const selection of assetRecord.selections || []) {
      selectionsByNodePath.set(selection.nodePath, selection.vertexIndices || []);
    }

    const derivedGroup = new THREE.Group();
    derivedGroup.userData.isDerivedKeptOnly = true;
    derivedGroup.xb = {pointerEvents: 'none'};
    derivedGroup.name = `${assetId}-kept-only-view`;
    model.updateWorldMatrix(true, true);
    const modelInverseWorld = new THREE.Matrix4().copy(model.matrixWorld).invert();

    model.traverse((node) => {
      if (!node.isMesh || !node.geometry?.attributes?.position) return;
      const vertexIndices = selectionsByNodePath.get(node.userData?.selectionNodePath);
      if (!vertexIndices?.length) return;

      const derivedGeometry = this.createKeptOnlyGeometry(node.geometry, vertexIndices);
      if (!derivedGeometry) return;

      const derivedMaterial = this.cloneDerivedMaterial(node.material);
      const derivedMesh = new THREE.Mesh(derivedGeometry, derivedMaterial);
      derivedMesh.xb = {pointerEvents: 'none'};
      derivedMesh.userData.isDerivedKeptOnly = true;
      derivedMesh.userData.ownsDerivedGeometry = true;
      derivedMesh.userData.ownsDerivedMaterial = true;
      derivedMesh.matrixAutoUpdate = false;
      derivedMesh.matrix.copy(modelInverseWorld).multiply(node.matrixWorld);
      derivedMesh.matrix.decompose(derivedMesh.position, derivedMesh.quaternion, derivedMesh.scale);
      derivedMesh.updateMatrix();
      derivedGroup.add(derivedMesh);
    });

    if (derivedGroup.children.length === 0) {
      // An invisible asset cannot be targeted again after switching assets.
      // Keep the mask intact and expose the source for further Keep strokes.
      assetRecord.viewMode = 'full';
      this.setStatus('No complete triangles retained. Showing the full mesh.');
      return;
    }

    model.add(derivedGroup);
    this.assetDerivedViews.set(assetId, derivedGroup);
  }

  cloneDerivedMaterial(material) {
    if (Array.isArray(material)) {
      return material.map((entry) => this.cloneDerivedMaterial(entry));
    }

    const clone = material?.clone?.() || new THREE.MeshStandardMaterial();
    clone.side = THREE.DoubleSide;
    return clone;
  }

  createKeptOnlyGeometry(geometry, vertexIndices) {
    const positionAttr = geometry.getAttribute('position');
    if (!positionAttr) return null;

    const keep = new Uint8Array(positionAttr.count);
    for (const index of vertexIndices) keep[index] = 1;
    if (geometry.index) {
      const sourceIndex = geometry.index.array;
      let length = 0;
      let maxIndex = 0;
      for (let i = 0; i < sourceIndex.length; i += 3) {
        const a = sourceIndex[i];
        const b = sourceIndex[i + 1];
        const c = sourceIndex[i + 2];
        if (keep[a] && keep[b] && keep[c]) {
          length += 3;
          maxIndex = Math.max(maxIndex, a, b, c);
        }
      }
      if (!length) return null;

      // Match Three.js setIndex's restart-index threshold, even when only
      // a small low-index region of a large source mesh survives.
      const indices = maxIndex >= 65535 ? new Uint32Array(length) : new Uint16Array(length);
      let offset = 0;
      for (let i = 0; i < sourceIndex.length; i += 3) {
        const a = sourceIndex[i];
        const b = sourceIndex[i + 1];
        const c = sourceIndex[i + 2];
        if (keep[a] && keep[b] && keep[c]) {
          indices[offset++] = a;
          indices[offset++] = b;
          indices[offset++] = c;
        }
      }
      const derivedGeometry = geometry.clone();
      derivedGeometry.setIndex(new THREE.BufferAttribute(indices, 1));
      derivedGeometry.computeVertexNormals();
      // Indexed geometry retains the original position buffer. Bound only
      // vertices still referenced by visible triangles.
      const bounds = new THREE.Box3();
      const point = new THREE.Vector3();
      for (const index of indices) {
        bounds.expandByPoint(point.fromBufferAttribute(positionAttr, index));
      }
      derivedGeometry.boundingBox = bounds;
      derivedGeometry.boundingSphere = bounds.getBoundingSphere(new THREE.Sphere());
      return derivedGeometry;
    }

    const keptVertexTriples = [];
    const stride = positionAttr.itemSize || 3;
    const source = positionAttr.array;
    for (let i = 0; i < positionAttr.count; i += 3) {
      const a = i;
      const b = i + 1;
      const c = i + 2;
      if (!keep[a] || !keep[b] || !keep[c]) {
        continue;
      }

      for (const vertexIndex of [a, b, c]) {
        const base = vertexIndex * stride;
        keptVertexTriples.push(source[base], source[base + 1], source[base + 2]);
      }
    }

    if (!keptVertexTriples.length) {
      return null;
    }

    const derivedGeometry = new THREE.BufferGeometry();
    derivedGeometry.setAttribute('position', new THREE.Float32BufferAttribute(keptVertexTriples, 3));
    derivedGeometry.computeVertexNormals();
    derivedGeometry.computeBoundingBox();
    derivedGeometry.computeBoundingSphere();
    return derivedGeometry;
  }

  buildWorkspaceSnapshot({useLiveTransforms = true} = {}) {
    const assets = this.workspaceState.assets.map((assetRecord) => {
      const model = this.getAssetRoot(assetRecord.assetId);
      return {
        assetId: assetRecord.assetId,
        latentHandle: assetRecord.latentHandle,
        glbUrl: assetRecord.glbUrl,
        prompt: assetRecord.prompt,
        thumbnailUrl: assetRecord.thumbnailUrl,
        transformMatrix: useLiveTransforms && model
          ? this.getPersistedTransformMatrix(model, normalizeTransformMatrix(assetRecord))
          : normalizeTransformMatrix(assetRecord),
        selections: assetRecord.selections || [],
        viewMode: assetRecord.viewMode || 'full',
      };
    });

    return {
      sessionId: this.workspaceState.sessionId,
      prompt: this.currentPrompt,
      lastScreenshotDataUrl: this.lastScreenshotDataUrl,
      assets,
    };
  }

  handleSelectionChanged(assetId, selections) {
    if (!assetId) {
      return;
    }
    const assets = this.workspaceState.assets;
    const index = assets.findIndex((asset) => asset.assetId === assetId);
    if (index < 0) return;

    // Only the debug prompt shows the selection group count. A stroke does
    // not change the active asset, navigation, brush settings or transform.
    const assetRecord = {...assets[index], selections};
    const previousViewMode = assetRecord.viewMode;
    assets[index] = assetRecord;
    if (this.debugResetConfirmationAssetId) this.confirmationRevision += 1;
    this.debugResetConfirmationAssetId = null;
    this.assetToolbox?.invalidatePendingPresses();
    if (this.promptText) this.updatePromptSummary();
    this.syncTransformGizmo();

    this.rebuildSegmentationView(assetId);
    this.applyAssetViewMode(assetId, {refreshUi: previousViewMode !== assetRecord.viewMode});
    this.updateAssetToolbox();
  }

  syncSelectionController() {
    if (!this.selectionController) {
      return;
    }

    const activeAssetId = this.activeAssetId;
    const activeModel = activeAssetId ? this.getAssetPreviewModel(activeAssetId) : null;
    const activeAssetRecord = activeAssetId ? this.getAssetRecord(activeAssetId) : null;

    if (activeAssetId && activeModel && activeAssetRecord) {
      this.selectionController.attach({
        assetId: activeAssetId,
        model: activeModel,
        selections: activeAssetRecord.selections || [],
      });
      // Restore the preview if it has not been built yet. Attaching the brush
      // does not change the saved mask.
      if (activeAssetRecord.selections?.length && !this.assetDerivedViews.has(activeAssetId)) {
        this.rebuildSegmentationView(activeAssetId);
        this.applyAssetViewMode(activeAssetId);
      }
      this.selectionController.setDrawMode(this.isSelectionMode);
    } else {
      this.selectionController.detach();
    }

    this.applyWorkspaceInteractionPolicy();
    this.updateSelectionUi();
  }

  syncTransformGizmo() {
    if (!this.transformGizmoController) {
      return;
    }

    const activeModel = this.activeAssetId ? this.getAssetRoot(this.activeAssetId) : null;
    this.transformGizmoController.setTarget(activeModel || null, {
      enabled: !!activeModel && !this.isSelectionMode &&
        !this.twoHandScaleController?.isActive() && this.shouldEnableTransformTools(),
    });
  }

  applyWorkspaceInteractionPolicy() {
    this.assetChooser?.close();
    this.selectionController?.cancelStroke();
    this.assetInteractionController?.cancelPendingSelections();
    if (this.isSelectionMode) this.assetInteractionController?.clearHover();
    this.transformGizmoController?.stopInteraction();
    this.cancelTwoHandScale();
    this.transformGizmoController?.setEnabled(
      !!this.activeAssetId && !this.isSelectionMode &&
        !this.twoHandScaleController?.isActive() && this.shouldEnableTransformTools()
    );
  }

  togglePaintMode() {
    this.setPaintOperation(this.selectionController?.getPaintMode() === 'keep' ? 'discard' : 'keep');
  }

  setPaintOperation(nextMode) {
    if (!this.selectionController || this.selectionController.getPaintMode() === nextMode) return;
    if (this.selectionController.isPinching) return;
    this.selectionController.setPaintMode(nextMode);
    this.updateSelectionUi();
    this.setStatus(
      nextMode === 'keep'
        ? 'Paint mode set to keep. Green sculpt strokes will preserve geometry.'
        : 'Paint mode set to discard. Red sculpt strokes will remove geometry from the keep set.'
    );
  }
  toggleSculptMode() {
    if (!this.activeAssetId || !this.assetInstances.get(this.activeAssetId)) {
      this.setStatus('Load or generate an asset before enabling sculpt painting.');
      return;
    }

    const activeAssetRecord = this.getAssetRecord(this.activeAssetId);
    if (
      !this.isSelectionMode &&
      activeAssetRecord?.viewMode === 'kept-only' &&
      this.userFlowMode !== 'segment'
    ) {
      this.setAssetViewMode(this.activeAssetId, 'full');
    }

    this.isSelectionMode = !this.isSelectionMode;
    this.selectionController.setDrawMode(this.isSelectionMode);
    this.applyWorkspaceInteractionPolicy();
    this.updateSelectionUi();
    this.setStatus(
      this.isSelectionMode
        ? `Paint mode enabled for ${this.activeAssetId}. Pinch-drag to ${this.selectionController.getPaintMode() === 'keep' ? 'keep' : 'discard'} geometry with the sculpt brush.`
        : 'Paint mode disabled. Object selection and manipulation restored.'
    );
  }

  clearSelection() {
    if (!this.selectionController?.hasTarget()) {
      this.setStatus('No active asset is ready for selection editing.');
      return;
    }
    if (this.hasActiveWorkspaceGesture()) {
      this.setStatus('Finish the current interaction before resetting segmentation.');
      return;
    }

    this.selectionController.clearSelection();
    this.updateSelectionUi();
    this.setStatus(`Selection reset for ${this.activeAssetId}. Whole asset is implicitly kept again.`);
  }

  requestDebugSegmentationReset() {
    const brush = this.selectionController;
    if (!brush?.hasTarget() || this.hasActiveWorkspaceGesture() ||
        brush.getSelectionCount() >= brush.totalVertexCount) return;
    if (this.legacyRemovalConfirmation) this.cancelLegacyRemoval();
    this.debugResetConfirmationAssetId = this.activeAssetId;
    this.confirmationRevision += 1;
    this.updateSelectionUi();
    this.setStatus('Reset segmentation? All vertices will be restored. The pose stays unchanged.');
  }

  confirmDebugSegmentationReset(button = null) {
    if (this.debugResetConfirmationAssetId !== this.activeAssetId ||
        !this.activeAssetId || this.hasActiveWorkspaceGesture() ||
        (button && button.userData.confirmationRevision !== this.confirmationRevision)) return;
    this.debugResetConfirmationAssetId = null;
    this.confirmationRevision += 1;
    this.clearSelection();
  }

  cancelDebugSegmentationReset() {
    this.debugResetConfirmationAssetId = null;
    this.confirmationRevision += 1;
    this.updateSelectionUi();
    this.setStatus('Segmentation reset cancelled.');
  }

  async saveWorkspaceSnapshot(workspace) {
    // Mock generation uses the full capture as its thumbnail. Store that data
    // URL once in localStorage, even when several assets share the capture.
    if (!this.apiClient.useBackend && workspace.lastScreenshotDataUrl) {
      for (const asset of workspace.assets) {
        if (asset.thumbnailUrl === workspace.lastScreenshotDataUrl) {
          delete asset.thumbnailUrl;
          asset.thumbnailFromCapture = true;
        }
      }
    }
    return this.apiClient.saveWorkspace(workspace);
  }

  async saveUserFlowWorkspaceOverwrite() {
    if (!this.userFlowWorkspaceId) {
      this.userFlowWorkspaceId = this.generateWorkspaceSnapshotId();
    }

    const workspace = this.buildWorkspaceSnapshot({useLiveTransforms: false});
    this.apiClient.workspaceId = this.userFlowWorkspaceId;
    this.refreshWorkspaceStatusText();
    return await this.saveWorkspaceSnapshot(workspace);
  }

  applySegmentModeDefaults({preserveActive = false} = {}) {
    if (!this.workspaceState.assets.length) {
      this.isSelectionMode = false;
      this.selectionController?.setDrawMode(false);
      this.updateSelectionUi();
      return;
    }

    for (const asset of this.workspaceState.assets) {
      const root = this.getAssetRoot(asset.assetId);
      if (!root || this.segmentPreviewInitialized.has(root)) continue;
      this.segmentPreviewInitialized.add(root);
      // New, unedited assets need the retained preview when they first get a mask.
      if (!asset.selections?.length && asset.viewMode !== 'kept-only') {
        this.setAssetViewMode(asset.assetId, 'kept-only');
      }
    }
    const nextActiveAssetId = preserveActive && this.activeAssetId
      ? this.activeAssetId
      : this.workspaceState.assets[0].assetId;
    this.setActiveAsset(nextActiveAssetId);
    this.isSelectionMode = false;
    this.selectionController?.setDrawMode(false);
    this.applyWorkspaceInteractionPolicy();
    this.updateSelectionUi();
  }

  applyComposeModeDefaults({preserveActive = false} = {}) {
    this.isSelectionMode = false;
    this.selectionController?.setDrawMode(false);
    if (this.workspaceState.assets.length) {
      const nextActiveAssetId = preserveActive && this.activeAssetId
        ? this.activeAssetId
        : this.workspaceState.assets[0].assetId;
      this.setActiveAsset(nextActiveAssetId);
    }
    this.applyWorkspaceInteractionPolicy();
    this.updateSelectionUi();
  }

  hasBlockingWorkspaceJob() {
    return [...this.activeJobs.values()].some((job) => job.queueGroup !== 'generation') ||
      (!!this.currentJobId && !this.activeJobs.has(this.currentJobId) &&
        this.currentJobId !== this.generationRequests.request?.jobId);
  }

  async switchWorkspaceMode(mode) {
    if (!WORKSPACE_MODES.includes(mode) || mode === this.userFlowMode ||
        this.debugUiEnabled || this.baselineUiEnabled || this.workspaceModeTransition ||
        this.assetChooser?.group || this.hasActiveWorkspaceGesture()) return;
    if (this.hasBlockingWorkspaceJob()) {
      this.setStatus('Wait for the current job to finish before switching modes.');
      return;
    }
    if (this.isPromptEditorOpen) {
      this.setStatus('Choose Done or Cancel before switching modes.');
      return;
    }
    if (this.captureState.isCapturing) {
      this.setStatus('Wait for capture to finish before switching modes.');
      return;
    }
    if (this.isRecordingPrompt || this.isKeyboardPromptCaptureActive ||
        this.userFlowAwaitingPromptConfirmation || this.userFlowPromptCapturePromise) {
      this.setStatus('Finish or cancel the current prompt before switching modes.');
      return;
    }
    if (mode === 'generate') {
      this.enterGenerateMode();
      return;
    }
    const workspace = this.workspaceState;
    if (!workspace.assets.length) {
      this.setStatus('Generate an asset to start editing.');
      return;
    }

    const transition = {from: this.userFlowMode};
    this.workspaceModeTransition = transition;
    // Do not allow a stroke to commit while the workspace snapshot is saving.
    this.selectionController?.cancelStroke();
    this.assetInteractionController?.cancelPendingSelections();
    this.updateWorkspaceModeNavigation();
    this.setStatus('Saving workspace before switching modes…');
    const isCurrent = () => this.workspaceModeTransition === transition &&
      this.workspaceState === workspace && this.userFlowMode === transition.from &&
      !this.debugUiEnabled && workspace.assets.length > 0;
    try {
      const saved = await this.saveUserFlowWorkspaceOverwrite();
      if (!isCurrent()) return;
      if (!saved || saved.error) {
        this.setStatus('Could not save the workspace. Try switching modes again.');
        return;
      }
      if (this.hasBlockingWorkspaceJob() || this.captureState.isCapturing || this.isPromptEditorOpen ||
          this.isRecordingPrompt || this.isKeyboardPromptCaptureActive ||
          this.userFlowAwaitingPromptConfirmation || this.userFlowPromptCapturePromise) {
        this.setStatus('Finish the current prompt or job before switching modes.');
        return;
      }
      this.userFlowMode = mode;
      this.hideUserFlowCapturePreview();
      if (mode === 'segment') {
        this.applySegmentModeDefaults({preserveActive: true});
        this.setStatus('Segment mode. Choose what to keep on each asset.');
      } else {
        this.restorePersistentAssetTransforms();
        this.applyComposeModeDefaults({preserveActive: true});
        this.setStatus('Compose mode. Arrange your assets, then choose Compose Workspace.');
      }
      this.updateUserFlowUi();
    } catch (error) {
      if (isCurrent()) this.setStatus(error?.name === 'QuotaExceededError'
        ? 'Browser storage full. Workspace not saved. Free space and try again.'
        : 'Could not save the workspace. Try switching modes again.');
      console.error('Workspace mode switch failed.', error);
    } finally {
      if (this.workspaceModeTransition === transition) {
        this.workspaceModeTransition = null;
        this.updateWorkspaceModeNavigation();
      }
    }
  }

  async composeUserFlowWorkspace() {
    if (!this.workspaceState.assets.length) {
      this.setStatus('No assets are available to compose.');
      return;
    }

    const restoredAssetIds = this.restorePersistentAssetTransforms();
    const workspace = this.workspaceState;
    const isCurrent = () => workspace === this.workspaceState && !this.captureState.isDisposed;
    try {
      const saved = await this.saveUserFlowWorkspaceOverwrite();
      if (!isCurrent()) return;
      if (!saved || saved.error) throw new Error('Workspace save failed.');
    } catch (error) {
      if (isCurrent()) this.setStatus('Could not save. Composition was not submitted.');
      console.error('Workspace save before composition failed.', error);
      return;
    }
    const workspaceId = this.userFlowWorkspaceId;
    if (restoredAssetIds.length) {
      console.warn(
        'Compose request reset temporary preview transforms before save for assets:',
        restoredAssetIds
      );
    }

    try {
      const job = await this.apiClient.createComposeJob({
        sessionId: this.sessionId,
        workspaceId,
        compose: {
          normalizeToDecoderGrid: false,
        },
      });
      if (!isCurrent()) return;
      this.setStatus('Composition queued.');
      this.startPollingJob(job.jobId, {
        jobLabel: 'Compose',
        queueGroup: 'compose',
        itemLabel: 'Compose',
        runningVerb: 'composing',
        onCompleted: async (update) => {
          const root = await this.loadGeneratedAsset(update.asset, 'Composed', {preserveDraft: true, isCurrent});
          if (!root || !isCurrent()) return;
          this.userFlowMode = 'compose';
          this.applyComposeModeDefaults({preserveActive: true});
          this.setStatus('Composition added to the workspace.');
          void this.refreshAssetCatalog({quiet: true});
        },
        failedMessage: 'Compose failed.',
      });
    } catch (error) {
      console.error('Failed to start compose job.', error);
      this.setStatus('Compose request failed.');
    }
  }
  trackConfirmationPress(button) {
    if (!button) return;
    const start = button.onObjectSelectStart.bind(button);
    button.onObjectSelectStart = (event) => {
      button.userData.confirmationRevision = this.confirmationRevision;
      start(event);
    };
  }

  getLegacyRemovalId(kind) {
    if (kind === 'mesh') return this.isNanobanana3dMode() ? this.activeAssetId : null;
    if (kind === 'asset') return this.catalogItems[this.catalogIndex]?.assetId || null;
    if (kind === 'workspace') return this.workspaceCatalogItems[this.workspaceCatalogIndex]?.workspaceId || null;
    return null;
  }

  isConfirmingLegacyRemoval(kind) {
    const id = this.getLegacyRemovalId(kind);
    return !!id && this.legacyRemovalConfirmation?.kind === kind &&
      this.legacyRemovalConfirmation.id === id;
  }

  refreshLegacyRemovalUi(kind) {
    if (kind === 'asset') this.refreshCatalogUi();
    if (kind === 'workspace') this.refreshWorkspaceCatalogUi();
    if (kind === 'mesh' && this.userFlowButtons && this.isNanobanana3dMode()) {
      this.updateNanobananaFlowUi();
    }
  }

  requestLegacyRemoval(kind) {
    const id = this.getLegacyRemovalId(kind);
    if (!id || this.hasActiveWorkspaceGesture()) return false;
    if (kind === 'asset' && !this.apiClient.useBackend) {
      this.setStatus('Asset delete is only available when using the backend catalog.');
      return false;
    }
    if (this.debugResetConfirmationAssetId) this.cancelDebugSegmentationReset();
    if (this.legacyRemovalConfirmation) this.cancelLegacyRemoval();
    this.legacyRemovalConfirmation = {kind, id};
    this.confirmationRevision += 1;
    this.refreshLegacyRemovalUi(kind);
    return true;
  }

  cancelLegacyRemoval() {
    const kind = this.legacyRemovalConfirmation?.kind;
    this.legacyRemovalConfirmation = null;
    this.confirmationRevision += 1;
    if (kind) this.refreshLegacyRemovalUi(kind);
  }

  confirmLegacyRemoval(kind, button = null) {
    if (!this.isConfirmingLegacyRemoval(kind) || this.hasActiveWorkspaceGesture() ||
        (button && button.userData.confirmationRevision !== this.confirmationRevision)) return false;
    this.cancelLegacyRemoval();
    if (kind === 'mesh') this.deleteActiveAssetFromWorkspace();
    if (kind === 'asset') void this.deleteSelectedCatalogAsset();
    if (kind === 'workspace') void this.deleteSelectedWorkspaceCatalogItem();
    return true;
  }

  refreshCatalogUi() {
    if (!this.catalogText) {
      return;
    }

    const confirming = this.isConfirmingLegacyRemoval('asset');
    if (this.legacyRemovalConfirmation?.kind === 'asset' && !confirming) {
      this.legacyRemovalConfirmation = null;
      this.confirmationRevision += 1;
    }
    if (this.catalogLoadButton) this.catalogLoadButton.text = confirming ? 'Confirm delete' : 'Load Asset';
    if (this.catalogDeleteButton) this.catalogDeleteButton.text = confirming ? 'Cancel' : 'Delete Asset';

    if (!this.catalogItems.length) {
      this.catalogText.text = 'Catalog: no assets loaded yet. Press Refresh to fetch backend assets.';
      return;
    }

    const index = Math.max(0, Math.min(this.catalogIndex, this.catalogItems.length - 1));
    const item = this.catalogItems[index];
    const prompt = item?.metadata?.prompt || item?.assetId || 'Unnamed asset';
    const source = item?.sourceType || 'asset';
    this.catalogText.text = confirming ? `Permanently delete ${item.assetId} from the catalog?`
      : `Catalog ${index + 1}/${this.catalogItems.length}: ${item.assetId}\n${prompt}\nSource: ${source}`;
  }

  refreshWorkspaceStatusText() {
    if (!this.workspaceStatusText) {
      return;
    }
    this.workspaceStatusText.text = `Current WS: ${this.apiClient.workspaceId}`;
  }

  refreshWorkspaceCatalogUi() {
    if (!this.workspaceCatalogText) {
      return;
    }

    const confirming = this.isConfirmingLegacyRemoval('workspace');
    if (this.legacyRemovalConfirmation?.kind === 'workspace' && !confirming) {
      this.legacyRemovalConfirmation = null;
      this.confirmationRevision += 1;
    }
    if (this.workspaceCatalogLoadButton) this.workspaceCatalogLoadButton.text = confirming ? 'Confirm delete' : 'Load WS';
    if (this.workspaceCatalogDeleteButton) this.workspaceCatalogDeleteButton.text = confirming ? 'Cancel' : 'Delete WS';

    if (!this.workspaceCatalogItems.length) {
      this.workspaceCatalogText.text = 'Workspace catalog: no saved workspaces found. Press Refresh WS.';
      this.refreshWorkspaceStatusText();
      return;
    }

    const index = Math.max(
      0,
      Math.min(this.workspaceCatalogIndex, this.workspaceCatalogItems.length - 1)
    );
    const item = this.workspaceCatalogItems[index];
    const prompt = item?.prompt || item?.workspaceId || 'Unnamed workspace';
    const assetCount = item?.assetCount ?? item?.workspace?.assets?.length ?? 0;
    const savedAt = item?.savedAt
      ? new Date(item.savedAt).toLocaleString([], {
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        })
      : 'unknown time';
    this.workspaceCatalogText.text = confirming ? `Delete saved workspace ${item.workspaceId}?`
      : `WS ${index + 1}/${this.workspaceCatalogItems.length}: ${item.workspaceId}\n${prompt}\nAssets: ${assetCount} | Saved: ${savedAt}`;
    this.refreshWorkspaceStatusText();
  }

  async fetchAssetCatalogItems() {
    if (this.apiClient.useBackend) {
      const response = await fetch(`${this.apiClient.backendUrl}/assets`);
      if (!response.ok) {
        throw new Error(`Asset listing failed: ${response.status}`);
      }
      const payload = await response.json();
      return payload.items || [];
    }

    const raw = localStorage.getItem('xrblocks.sam3d_workspace.phase1');
    if (!raw) {
      return [];
    }

    const parsed = JSON.parse(raw);
    const assets = parsed?.workspace?.assets || [];
    return assets.map((asset, index) => ({
      assetId: asset.assetId,
      latentHandle: asset.latentHandle || asset.assetId,
      glbUrl: asset.glbUrl,
      thumbnailUrl: asset.thumbnailFromCapture ? parsed.workspace.lastScreenshotDataUrl : asset.thumbnailUrl || null,
      savedAt: parsed.savedAt || Date.now(),
      sourceType: 'workspace-local',
      hasLatents: true,
      metadata: {
        prompt: asset.prompt || parsed?.workspace?.prompt || `Local asset ${index + 1}`,
        workspaceId: parsed.workspaceId || this.apiClient.workspaceId,
        jobId: null,
      },
    }));
  }

  async refreshAssetCatalog({quiet = false} = {}) {
    if (!quiet) this.setStatus('Refreshing asset catalog...');
    try {
      this.catalogItems = await this.fetchAssetCatalogItems();
      this.catalogIndex = 0;
      this.refreshCatalogUi();
      if (!quiet) this.setStatus(
        this.catalogItems.length
          ? `Loaded ${this.catalogItems.length} asset(s) into the catalog.`
          : 'Asset catalog is empty.'
      );
    } catch (error) {
      console.error('Failed to refresh asset catalog.', error);
      this.catalogItems = [];
      this.catalogIndex = 0;
      this.refreshCatalogUi();
      if (!quiet) this.setStatus('Asset catalog refresh failed.');
    }
  }

  async fetchWorkspaceCatalogItems() {
    if (this.apiClient.useBackend) {
      const response = await fetch(`${this.apiClient.backendUrl}/workspaces`);
      if (!response.ok) {
        throw new Error(`Workspace listing failed: ${response.status}`);
      }
      const payload = await response.json();
      return payload.items || payload.workspaces || payload.workspaceIds || [];
    }

    const raw = localStorage.getItem('xrblocks.sam3d_workspace.phase1');
    if (!raw) {
      return [];
    }

    const parsed = JSON.parse(raw);
    return [{
      workspaceId: parsed.workspaceId || this.apiClient.workspaceId,
      savedAt: parsed.savedAt || Date.now(),
      prompt: parsed?.workspace?.prompt || this.currentPrompt,
      assetCount: parsed?.workspace?.assets?.length || 0,
    }];
  }

  async refreshWorkspaceCatalog() {
    this.setStatus('Refreshing workspace catalog...');
    try {
      this.workspaceCatalogItems = await this.fetchWorkspaceCatalogItems();
      this.workspaceCatalogIndex = 0;
      this.refreshWorkspaceCatalogUi();
      this.setStatus(
        this.workspaceCatalogItems.length
          ? `Loaded ${this.workspaceCatalogItems.length} workspace(s) into the catalog.`
          : 'Workspace catalog is empty.'
      );
    } catch (error) {
      console.error('Failed to refresh workspace catalog.', error);
      this.workspaceCatalogItems = [];
      this.workspaceCatalogIndex = 0;
      this.refreshWorkspaceCatalogUi();
      this.setStatus('Workspace catalog refresh failed.');
    }
  }

  stepCatalog(direction) {
    if (!this.catalogItems.length) {
      this.setStatus('No catalog items available yet.');
      return;
    }
    const count = this.catalogItems.length;
    this.catalogIndex = (this.catalogIndex + direction + count) % count;
    this.refreshCatalogUi();
  }

  async loadCatalogAsset() {
    if (!this.catalogItems.length) {
      this.setStatus('No catalog asset is available to load.');
      return;
    }

    const selected = this.catalogItems[this.catalogIndex];
    const existingRecord = this.getAssetRecord(selected.assetId);
    const assetRecord = {
      assetId: selected.assetId,
      latentHandle: selected.latentHandle || selected.assetId,
      glbUrl: selected.glbUrl,
      prompt: selected.metadata?.prompt || selected.assetId,
      thumbnailUrl: selected.thumbnailUrl || '',
      transformMatrix: normalizeTransformMatrix(existingRecord) || null,
      selections: existingRecord?.selections || [],
      viewMode: existingRecord?.viewMode || 'full',
    };

    await this.instantiateAssetRecord(assetRecord);
    this.currentPrompt = assetRecord.prompt || this.currentPrompt;
    this.workspaceState.prompt = this.currentPrompt;
    this.refreshPromptText();
    this.setStatus(`Loaded catalog asset ${assetRecord.assetId} into the workspace.`);
  }

  async deleteSelectedCatalogAsset() {
    if (!this.catalogItems.length) {
      this.setStatus('No catalog asset is available to delete.');
      return;
    }

    const selected = this.catalogItems[this.catalogIndex];
    if (!selected?.assetId) {
      this.setStatus('Selected asset entry is missing an assetId.');
      return;
    }

    if (!this.apiClient.useBackend) {
      this.setStatus('Asset delete is only available when using the backend catalog.');
      return;
    }

    try {
      const response = await fetch(`${this.apiClient.backendUrl}/assets/${selected.assetId}`, {method: 'DELETE'});
      if (response.status === 409) {
        this.setStatus(`Cannot delete asset ${selected.assetId} because it is still referenced by a saved workspace.`);
        return;
      }
      if (!response.ok) {
        throw new Error(`Asset delete failed: ${response.status}`);
      }

      if (this.getAssetRecord(selected.assetId)) {
        this.removeAssetInstance(selected.assetId);
        this.workspaceState.assets = this.workspaceState.assets.filter(
          (asset) => asset.assetId !== selected.assetId
        );
        this.syncSelectionController();
        this.refreshPromptText();
      }

      await this.refreshAssetCatalog();
      this.setStatus(`Deleted asset ${selected.assetId} from the backend catalog.`);
    } catch (error) {
      console.error('Failed to delete asset.', error);
      this.setStatus('Asset delete failed.');
    }
  }

  stepWorkspaceCatalog(direction) {
    if (!this.workspaceCatalogItems.length) {
      this.setStatus('No workspace catalog items available yet.');
      return;
    }
    const count = this.workspaceCatalogItems.length;
    this.workspaceCatalogIndex =
      (this.workspaceCatalogIndex + direction + count) % count;
    this.refreshWorkspaceCatalogUi();
  }

  async loadSelectedWorkspaceCatalogItem() {
    if (!this.workspaceCatalogItems.length) {
      this.setStatus('No workspace catalog item is available to load.');
      return;
    }

    const selected = this.workspaceCatalogItems[this.workspaceCatalogIndex];
    if (!selected?.workspaceId) {
      this.setStatus('Selected workspace entry is missing a workspaceId.');
      return;
    }

    this.apiClient.workspaceId = selected.workspaceId;
    this.refreshWorkspaceStatusText();
    await this.loadWorkspace();
    this.refreshWorkspaceCatalogUi();
  }

  async composeSelectedWorkspaceCatalogItem() {
    if (!this.workspaceCatalogItems.length) {
      this.setStatus('No workspace catalog item is available to compose.');
      return;
    }

    const selected = this.workspaceCatalogItems[this.workspaceCatalogIndex];
    if (!selected?.workspaceId) {
      this.setStatus('Selected workspace entry is missing a workspaceId.');
      return;
    }

    try {
      const workspaceId = selected.workspaceId;
      const job = await this.apiClient.createComposeJob({
        sessionId: this.sessionId,
        workspaceId,
        compose: {
          normalizeToDecoderGrid: false,
        },
      });
      this.setStatus(`Compose job queued for ${workspaceId}: ${job.jobId}`);
      this.startPollingJob(job.jobId, {
        jobLabel: 'Compose',
        queueGroup: 'compose',
        itemLabel: 'Compose',
        runningVerb: 'composing',
        onCompleted: async (update) => {
          await this.loadGeneratedAsset(update.asset, 'Composed', {preserveDraft: true});
          this.refreshAssetCatalog().catch((error) => {
            console.warn('Failed to refresh asset catalog after compose.', error);
          });
        },
        failedMessage: 'Compose failed.',
      });
    } catch (error) {
      console.error('Failed to start compose job.', error);
      this.setStatus('Compose request failed.');
    }
  }

  async deleteSelectedWorkspaceCatalogItem() {
    if (!this.workspaceCatalogItems.length) {
      this.setStatus('No workspace catalog item is available to delete.');
      return;
    }

    const selected = this.workspaceCatalogItems[this.workspaceCatalogIndex];
    if (!selected?.workspaceId) {
      this.setStatus('Selected workspace entry is missing a workspaceId.');
      return;
    }

    try {
      if (this.apiClient.useBackend) {
        const response = await fetch(`${this.apiClient.backendUrl}/workspaces/${selected.workspaceId}`, {method: 'DELETE'});
        if (!response.ok) {
          throw new Error(`Workspace delete failed: ${response.status}`);
        }
      } else {
        const raw = localStorage.getItem('xrblocks.sam3d_workspace.phase1');
        if (raw) {
          const parsed = JSON.parse(raw);
          if ((parsed.workspaceId || this.apiClient.workspaceId) === selected.workspaceId) {
            localStorage.removeItem('xrblocks.sam3d_workspace.phase1');
          }
        }
      }

      if (this.apiClient.workspaceId === selected.workspaceId) {
        this.apiClient.workspaceId = 'workspace-local';
        this.refreshWorkspaceStatusText();
      }

      await this.refreshWorkspaceCatalog();
      this.setStatus(`Deleted workspace ${selected.workspaceId}.`);
    } catch (error) {
      console.error('Failed to delete workspace.', error);
      this.setStatus('Workspace delete failed.');
    }
  }

  getGenerationFeedback() {
    const request = this.generationRequests.request;
    if (!request || (request.phase === 'complete' && !this.generationRequests.draftMatchesRequest)) {
      if (!this.lastScreenshotDataUrl.trim()) return {text: 'Capture a reference image.'};
      if (!this.currentPrompt.trim()) return {text: 'Speak or type a prompt.'};
      return {text: 'Ready to generate.'};
    }
    switch (request.phase) {
      case 'submitting': return {text: 'Submitting request…'};
      case 'waiting': return {
        text: request.jobStatus === 'running' ? 'Generating asset. You can keep working.' : 'Generation queued. You can keep working.',
        action: 'Stop waiting',
      };
      case 'loading': return {text: 'Loading the generated asset…'};
      case 'complete': return {text: 'Asset added. Choose Segment or Compose to edit.'};
      case 'stopped': return {text: 'Stopped waiting. The backend job may still run.', action: 'Resume waiting'};
      case 'failed': {
        if (request.failureStage === 'polling') {
          return {text: 'Could not check the job. Resume waiting for the existing job.', action: 'Resume waiting', error: true};
        }
        if (request.failureStage === 'loading' && request.resultAsset) {
          return {text: 'Asset loading failed. Retry loading the result.', action: 'Retry loading', error: true};
        }
        const message = truncatePromptPreview(String(request.message || 'Generation failed.'), 90);
        if (request.failureStage === 'submitting') {
          return {text: `Submission failed. The server may have received it. ${message}`, error: true,
            action: this.generationRequests.draftMatchesRequest ? 'Retry request' : ''};
        }
        return {text: `Generation failed. ${message}`, error: true,
          action: request.failureStage === 'waiting' && this.generationRequests.draftMatchesRequest ? 'Retry request' : ''};
      }
      default: return {text: 'Preparing request.'};
    }
  }

  refreshGenerationFeedback(notify = false) {
    if (notify && this.userFlowMode !== 'generate') this.generationNoticeUnread = true;
    if (this.debugUiEnabled && this.userFlowMode === 'generate') {
      this.setStatus(this.getGenerationFeedback().text);
    }
    if (this.userFlowMode === 'generate') this.updateUserFlowUi();
    else this.updateWorkspaceModeNavigation();
  }

  async handleGenerationAction() {
    const request = this.generationRequests.request;
    if (!request) return;
    const {id, jobId} = request;
    if (request.phase === 'waiting') {
      if (!this.generationRequests.stopWaiting(id)) return;
      this.activeJobs.delete(jobId);
      this.resetJobGroupStateIfIdle('generation');
      this.syncCurrentJobId();
      this.refreshGenerationFeedback();
    } else if (request.phase === 'stopped' || request.failureStage === 'polling') {
      if (!this.generationRequests.resumeWaiting(id)) return;
      this.trackGenerationRequest(id, jobId);
      this.refreshGenerationFeedback();
    } else if (request.failureStage === 'loading') {
      if (!this.generationRequests.retryLoading(id)) return;
      this.refreshGenerationFeedback();
      await this.loadGenerationResult(id, request.snapshot, request.resultAsset);
    } else if (request.phase === 'failed' && !this.captureState.isCapturing && !this.isRecordingPrompt &&
        !this.isKeyboardPromptCaptureActive && !this.isPromptEditorOpen) {
      const retry = this.generationRequests.retrySubmission();
      if (retry) await this.submitGenerationRequest(retry);
    }
  }

  async generateAsset() {
    if (this.captureState.isCapturing || this.isRecordingPrompt ||
        this.isKeyboardPromptCaptureActive || this.isPromptEditorOpen) {
      this.setStatus('Finish capture or prompt editing before generating.');
      return;
    }
    if (!this.lastScreenshotDataUrl.trim()) {
      this.setStatus('Capture a screenshot before generating.');
      return;
    }

    if (!this.currentPrompt.trim()) {
      this.setStatus('Provide a prompt before generating.');
      return;
    }

    const request = this.generationRequests.beginSubmission();
    if (!request) return;
    await this.submitGenerationRequest(request);
  }

  async submitGenerationRequest(request) {
    if (this.userFlowMode === 'generate') this.setStatus('');
    this.refreshGenerationFeedback();
    const {id, snapshot} = request;
    try {
      const job = await this.apiClient.createGenerationJob({
        sessionId: this.sessionId,
        prompt: snapshot.prompt,
        image: snapshot.image,
      });
      if (!this.generationRequests.isCurrent(id)) return;
      if (!this.generationRequests.markWaiting(id, job?.jobId)) {
        throw new Error('Generation did not return a job ID.');
      }
      this.trackGenerationRequest(id, job.jobId);
      this.refreshGenerationFeedback();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (this.generationRequests.fail(id, 'submitting', message)) {
        this.refreshGenerationFeedback(true);
      }
    }
  }

  trackGenerationRequest(id, jobId) {
    const tracked = this.startPollingJob(jobId, {
      jobLabel: 'Generation', queueGroup: 'generation', itemLabel: 'Object',
      runningVerb: 'generating', quiet: true,
      onUpdate: (update) => {
        if (this.generationRequests.markJobStatus(id, update.status)) this.refreshGenerationFeedback();
      },
      onCompleted: async (update) => {
        if (!this.generationRequests.isCurrent(id)) return;
        if (!update.asset?.assetId || !update.asset?.glbUrl) {
          if (this.generationRequests.fail(id, 'waiting', 'Generation returned an invalid asset.')) {
            this.refreshGenerationFeedback(true);
          }
          return;
        }
        if (!this.generationRequests.markLoading(id, update.asset)) return;
        this.refreshGenerationFeedback();
        await this.loadGenerationResult(id, this.generationRequests.request.snapshot, update.asset);
      },
      onFailed: (message, stage = 'waiting') => {
        if (this.generationRequests.fail(id, stage, message)) this.refreshGenerationFeedback(true);
      },
      failedMessage: 'Generation failed.',
    });
    if (tracked === false && this.generationRequests.fail(id, 'waiting', 'The job ID is already tracked.')) {
      this.refreshGenerationFeedback(true);
    }
  }

  async loadGenerationResult(id, snapshot, asset) {
    try {
      const root = await this.loadGeneratedAsset(asset, 'Generated', {
        isCurrent: () => this.generationRequests.isCurrent(id),
        preserveDraft: true, preserveSelection: true, quiet: true,
        requestPrompt: snapshot.prompt, requestImage: snapshot.image,
      });
      if (!this.generationRequests.isCurrent(id)) return;
      if (!root) throw new Error('The asset could not be loaded.');
      if (this.generationRequests.complete(id, asset.assetId)) {
        this.pendingGeneratedSelection = asset.assetId;
        this.selectGeneratedAssetWhenIdle();
        this.refreshGenerationFeedback(true);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (this.generationRequests.fail(id, 'loading', message)) this.refreshGenerationFeedback(true);
    }
  }

  selectGeneratedAssetWhenIdle() {
    const id = this.pendingGeneratedSelection;
    if (!id || this.hasActiveWorkspaceGesture() || this.assetChooser?.group ||
        this.assetInteractionController?.selectionCandidates.size ||
        this.assetToolbox?.interactingSources.size || this.workspaceModeTransition) return;
    this.pendingGeneratedSelection = null;
    if (this.getAssetRoot(id)) this.setActiveAsset(id);
  }

  getJobGroupState(groupKey) {
    if (!groupKey) {
      return null;
    }

    let state = this.jobGroupState.get(groupKey);
    if (!state) {
      state = {totalQueued: 0, completedCount: 0};
      this.jobGroupState.set(groupKey, state);
    }
    return state;
  }

  resetJobGroupStateIfIdle(groupKey) {
    if (!groupKey) {
      return;
    }

    for (const job of this.activeJobs.values()) {
      if (job.queueGroup === groupKey) {
        return;
      }
    }

    this.jobGroupState.delete(groupKey);
  }

  syncCurrentJobId() {
    const nextJob = [...this.activeJobs.values()]
      .sort((a, b) => a.submittedAt - b.submittedAt)[0];
    this.currentJobId = nextJob?.jobId || null;
  }

  formatTrackedJobStatus(trackedJob, update) {
    const groupState = trackedJob.queueGroup
      ? this.jobGroupState.get(trackedJob.queueGroup)
      : null;
    const totalQueued = groupState?.totalQueued || 0;
    const baseLabel = trackedJob.sequenceNumber != null && totalQueued > 1
      ? `${trackedJob.itemLabel || trackedJob.jobLabel} ${trackedJob.sequenceNumber}/${totalQueued}`
      : trackedJob.jobLabel;

    let statusText = '';
    if (update.status === 'queued') {
      const queueDetails = [];
      if (Number.isFinite(update.queuePosition)) {
        queueDetails.push(`position ${update.queuePosition}`);
      }
      if (Number.isFinite(update.queueAhead)) {
        queueDetails.push(`${update.queueAhead} ahead`);
      }
      statusText = queueDetails.length
        ? `${baseLabel} queued: ${queueDetails.join(', ')}`
        : `${baseLabel} queued`;
    } else {
      const progress = update.progress != null
        ? `${Math.round(update.progress * 100)}%`
        : 'starting';
      statusText = `${baseLabel} ${trackedJob.runningVerb || 'running'}: ${progress}`;
    }

    const extras = [];
    if (update.message) {
      extras.push(update.message);
    }
    if (update.status === 'queued' && update.runningJobId) {
      extras.push(`waiting for ${update.runningJobId}`);
    }
    if (extras.length) {
      statusText += ` - ${extras.join(' | ')}`;
    }

    return statusText;
  }

  scheduleJobPoll() {
    if (this.pollHandle || this.isPollingJobs || !this.activeJobs.size) {
      return;
    }

    this.pollHandle = setTimeout(async () => {
      this.pollHandle = null;
      this.isPollingJobs = true;
      try {
        await this.pollTrackedJobs();
      } finally {
        this.isPollingJobs = false;
        this.scheduleJobPoll();
      }
    }, POLL_INTERVAL_MS);
  }

  async waitForGenerationPoll(promise) {
    let timeout;
    try {
      return await Promise.race([promise, new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Job status request timed out.')), GENERATION_POLL_TIMEOUT_MS);
      })]);
    } finally {
      clearTimeout(timeout);
    }
  }

  async pollTrackedJobs() {
    const trackedJobs = [...this.activeJobs.values()]
      .sort((a, b) => a.submittedAt - b.submittedAt);

    if (!trackedJobs.length) {
      this.currentJobId = null;
      return;
    }

    let jobSummariesById = new Map();
    const hasGeneration = trackedJobs.some((job) => job.queueGroup === 'generation');
    try {
      const listing = this.apiClient.listJobs();
      const jobsPayload = await (hasGeneration ? this.waitForGenerationPoll(listing) : listing);
      const jobItems = Array.isArray(jobsPayload?.items) ? jobsPayload.items : [];
      jobSummariesById = new Map(jobItems.map((job) => [job.jobId, job]));
    } catch (error) {
      console.warn('Jobs list reconciliation failed.', error);
    }

    let primaryStatus = null;

    for (const trackedJob of trackedJobs) {
      if (this.activeJobs.get(trackedJob.jobId) !== trackedJob) continue;
      const jobSummary = jobSummariesById.get(trackedJob.jobId);
      let update;
      try {
        const lookup = this.apiClient.getJob(trackedJob.jobId);
        update = await (trackedJob.queueGroup === 'generation' ? this.waitForGenerationPoll(lookup) : lookup);
      } catch (error) {
        if (this.activeJobs.get(trackedJob.jobId) !== trackedJob) continue;
        console.error(`${trackedJob.jobLabel} polling failed.`, error);
        if (jobSummary?.status === 'queued' || jobSummary?.status === 'running') {
          trackedJob.onUpdate?.(jobSummary);
          if (!trackedJob.quiet && !primaryStatus) {
            primaryStatus = {trackedJob, update: jobSummary};
          }
          continue;
        }
        if (!trackedJob.quiet && (jobSummary?.status === 'completed' || jobSummary?.status === 'failed')) {
          continue;
        }
        this.activeJobs.delete(trackedJob.jobId);
        this.resetJobGroupStateIfIdle(trackedJob.queueGroup);
        trackedJob.onFailed?.('Could not check the job status.', 'polling');
        if (!trackedJob.quiet) this.setStatus(`${trackedJob.jobLabel} polling failed.`);
        continue;
      }

      if (this.activeJobs.get(trackedJob.jobId) !== trackedJob) continue;

      if (!update || !['queued', 'running', 'completed', 'failed'].includes(update.status)) {
        this.activeJobs.delete(trackedJob.jobId);
        this.resetJobGroupStateIfIdle(trackedJob.queueGroup);
        trackedJob.onFailed?.('The job returned an unknown status.', 'polling');
        if (!trackedJob.quiet) this.setStatus(`${trackedJob.jobLabel} returned an unknown status.`);
        continue;
      }

      if (update.status === 'queued' || update.status === 'running') {
        trackedJob.onUpdate?.(update);
        if (!trackedJob.quiet && !primaryStatus) {
          primaryStatus = {trackedJob, update};
        }
        continue;
      }

      this.activeJobs.delete(trackedJob.jobId);

      if (this.handledCompletedJobIds.has(trackedJob.jobId)) {
        this.resetJobGroupStateIfIdle(trackedJob.queueGroup);
        continue;
      }

      if (trackedJob.queueGroup) {
        const groupState = this.jobGroupState.get(trackedJob.queueGroup);
        if (groupState) {
          groupState.completedCount += 1;
        }
      }

      if (update.status === 'failed') {
        trackedJob.onFailed?.(update.error || trackedJob.failedMessage);
        if (!trackedJob.quiet) this.setStatus(update.error || trackedJob.failedMessage);
        this.resetJobGroupStateIfIdle(trackedJob.queueGroup);
        continue;
      }

      this.handledCompletedJobIds.add(trackedJob.jobId);
      if (trackedJob.quiet) {
        // Asset downloads must not hold up polling for other jobs.
        Promise.resolve(trackedJob.onCompleted?.(update)).catch((error) => {
          trackedJob.onFailed?.(error instanceof Error ? error.message : String(error), 'loading');
        });
      } else {
        await trackedJob.onCompleted?.(update);
      }
      this.resetJobGroupStateIfIdle(trackedJob.queueGroup);
    }

    this.syncCurrentJobId();

    if (primaryStatus && this.activeJobs.has(primaryStatus.trackedJob.jobId)) {
      this.setStatus(this.formatTrackedJobStatus(primaryStatus.trackedJob, primaryStatus.update));
    }

    this.scheduleJobPoll();
  }

  startPollingJob(jobId, {jobLabel = 'Job', onCompleted, onFailed, onUpdate, quiet = false, failedMessage = 'Job failed.', queueGroup = null, itemLabel = '', runningVerb = 'running'} = {}) {
    if (this.activeJobs.has(jobId) || this.handledCompletedJobIds.has(jobId)) {
      return false;
    }

    let sequenceNumber = null;
    if (queueGroup) {
      const groupState = this.getJobGroupState(queueGroup);
      groupState.totalQueued += 1;
      sequenceNumber = groupState.totalQueued;
    }

    const trackedJob = {
      jobId,
      jobLabel,
      onCompleted,
      onFailed,
      onUpdate,
      quiet,
      failedMessage,
      queueGroup,
      itemLabel,
      runningVerb,
      sequenceNumber,
      submittedAt: Date.now(),
    };

    this.activeJobs.set(jobId, trackedJob);
    this.syncCurrentJobId();
    if (!quiet) this.setStatus(this.formatTrackedJobStatus(trackedJob, {status: 'queued'}));
    this.scheduleJobPoll();
    return true;
  }
  async instantiateAssetRecord(assetRecord, {setActive = true, isCurrent = null, preserveInteraction = false, quiet = false} = {}) {
    if (isCurrent && !isCurrent()) return null;
    if (!quiet) this.setStatus(`Loading asset ${assetRecord.assetId}...`);

    if (!preserveInteraction || this.assetInstances.has(assetRecord.assetId)) {
      this.removeAssetInstance(assetRecord.assetId);
    }

    const authoredRoot = new THREE.Group();
    authoredRoot.name = `AssetRoot-${assetRecord.assetId}`;
    authoredRoot.userData.assetId = assetRecord.assetId;
    authoredRoot.userData.isAuthoredAssetRoot = true;
    authoredRoot.xb = {...authoredRoot.xb, pointerEvents: 'none'};
    this.add(authoredRoot);

    const previewModel = new xb.ModelViewer({manipulation: false, autoplay: false});
    previewModel.userData.assetId = assetRecord.assetId;
    previewModel.userData.isAssetPreviewModel = true;
    authoredRoot.add(previewModel);

    const discardPendingModel = () => {
      previewModel.removeFromParent();
      this.disposePreviewModel(previewModel);
      authoredRoot.removeFromParent();
    };
    try {
      await previewModel.load(assetRecord.glbUrl);
      this.trackModelResources(previewModel);
    } catch (error) {
      discardPendingModel();
      throw error;
    }
    if (isCurrent && !isCurrent()) {
      discardPendingModel();
      return null;
    }
    this.markModelViewerHelperNodes(previewModel);
    // ModelViewer rebuilds interaction surfaces on every manipulation write.
    // The workspace owns picking for the lifetime of this visual-only preview.
    if (previewModel.manipulation !== false) previewModel.manipulation = false;
    previewModel.traverse((node) => {
      node.xb = {...node.xb, pointerEvents: 'none'};
    });

    const transformMatrix = normalizeTransformMatrix(assetRecord);
    if (transformMatrix) {
      this.applyPersistedTransformToModel(authoredRoot, transformMatrix);
    } else {
      const placement = this.getDefaultPlacementForIndex(this.workspaceState.assets.length);
      authoredRoot.position.set(placement.x, placement.y, placement.z);
      authoredRoot.scale.setScalar(DEFAULT_IMPORTED_ASSET_SCALE);
      authoredRoot.updateMatrix();
      authoredRoot.updateMatrixWorld(true);
      assetRecord.transformMatrix = this.getPersistedTransformMatrix(
        authoredRoot,
        matrixToArray(authoredRoot)
      );
    }

    this.assignSelectionNodePaths(previewModel);

    // A background result can arrive after Segment applied its entry defaults.
    // Initialize it before registration so the current chooser/stroke stays intact.
    if (preserveInteraction && this.userFlowMode === 'segment' && !assetRecord.selections?.length) {
      assetRecord.viewMode = 'kept-only';
      this.segmentPreviewInitialized.add(authoredRoot);
    }
    this.assetInstances.set(assetRecord.assetId, authoredRoot);
    this.assetPreviewModels.set(assetRecord.assetId, previewModel);
    this.assetInteractionController?.registerAsset(
      assetRecord.assetId,
      authoredRoot,
      previewModel,
      {prepareOutline: false}
    );
    this.upsertAssetRecord({
      ...assetRecord,
      transformMatrix:
        normalizeTransformMatrix(assetRecord) ||
        this.getPersistedTransformMatrix(authoredRoot, matrixToArray(authoredRoot)),
      selections: assetRecord.selections || [],
      viewMode: assetRecord.viewMode || 'full',
    });

    this.rebuildSegmentationView(assetRecord.assetId);

    if (setActive) {
      this.setActiveAsset(assetRecord.assetId);
      this.applyAssetViewMode(assetRecord.assetId);
    } else {
      this.applyAssetViewMode(assetRecord.assetId, {refreshUi: !preserveInteraction});
      if (!preserveInteraction) this.applyWorkspaceInteractionPolicy();
      this.updateSelectionUi();
    }

    return authoredRoot;
  }
  async loadGeneratedAsset(asset, sourceLabel = 'Generated', {
    isCurrent = null, preserveDraft = false, preserveSelection = false, quiet = false,
    requestPrompt = null, requestImage = null,
  } = {}) {
    if (isCurrent && !isCurrent()) return null;
    const existingRecord = this.getAssetRecord(asset.assetId);
    const assetRecord = this.createAssetRecordFromResponse(asset, existingRecord);
    if (requestPrompt && !asset.metadata?.prompt) assetRecord.prompt = requestPrompt;
    if (requestImage && !asset.thumbnailUrl) assetRecord.thumbnailUrl = requestImage;
    if (preserveSelection && this.assetInstances.has(asset.assetId) &&
        existingRecord?.glbUrl !== assetRecord.glbUrl) {
      throw new Error('An asset with this ID already exists.');
    }

    if (
      existingRecord &&
      existingRecord.glbUrl === assetRecord.glbUrl &&
      this.assetInstances.has(assetRecord.assetId)
    ) {
      this.upsertAssetRecord(assetRecord);
      if (!preserveSelection) this.setActiveAsset(assetRecord.assetId);
      if (!preserveDraft) {
        this.currentPrompt = assetRecord.prompt || this.currentPrompt;
        this.workspaceState.prompt = this.currentPrompt;
        this.refreshPromptText();
      }
      if (!quiet) this.setStatus(
        `${sourceLabel} asset already loaded. Active asset: ${assetRecord.assetId}. Workspace assets: ${this.workspaceState.assets.length}.`
      );
      return this.assetInstances.get(assetRecord.assetId) || null;
    }

    const authoredRoot = await this.instantiateAssetRecord(assetRecord, {
      isCurrent, setActive: !preserveSelection, preserveInteraction: preserveSelection, quiet,
    });
    if (!authoredRoot || (isCurrent && !isCurrent())) return null;
    assetRecord.transformMatrix = this.getPersistedTransformMatrix(
      authoredRoot,
      matrixToArray(authoredRoot)
    );
    this.upsertAssetRecord(assetRecord);
    if (!preserveDraft) {
      this.currentPrompt = assetRecord.prompt || this.currentPrompt;
      this.workspaceState.prompt = this.currentPrompt;
      this.refreshPromptText();
    }
    if (!quiet) this.setStatus(
      `${sourceLabel} asset loaded. Active asset: ${assetRecord.assetId}. Workspace assets: ${this.workspaceState.assets.length}.`
    );
    return authoredRoot;
  }

  getPersistedTransformMatrix(model, fallbackMatrix = null) {
    return readAuthoredAssetTransform(model, fallbackMatrix);
  }

  applyPersistedTransformToModel(model, transformArray) {
    applyAuthoredAssetTransform(model, transformArray);
  }

  splitAssetUrl(url) {
    const lastSlash = url.lastIndexOf('/') + 1;
    return {
      path: url.slice(0, lastSlash),
      model: url.slice(lastSlash),
    };
  }

  generateWorkspaceSnapshotId() {
    const stamp = new Date()
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\..+/, '')
      .replace('T', '-');
    return `workspace-${stamp}-${crypto.randomUUID().slice(0, 8)}`;
  }

  async saveWorkspace() {
    const workspace = this.buildWorkspaceSnapshot();
    this.apiClient.workspaceId = this.generateWorkspaceSnapshotId();
    this.refreshWorkspaceStatusText();
    const saved = await this.saveWorkspaceSnapshot(workspace);
    this.refreshWorkspaceCatalog().catch((error) => {
      console.warn('Failed to refresh workspace catalog after save.', error);
    });
    const destination = this.apiClient.getStorageLabel();
    const savedWorkspaceId = this.apiClient.workspaceId;
    const savedAt = saved?.savedAt
      ? new Date(saved.savedAt).toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
        })
      : 'just now';

    if (workspace.assets.length === 0) {
      this.setStatus(`Workspace saved to ${destination} with no assets yet (${savedAt}).`);
      return;
    }
    this.setStatus(
      `Workspace snapshot ${savedWorkspaceId} saved to ${destination} at ${savedAt} with ${workspace.assets.length} asset(s).`
    );
  }

  async loadWorkspace() {
    const saved = await this.apiClient.loadWorkspace();
    if (!saved?.workspace) {
      this.setStatus(`No saved workspace found in ${this.apiClient.getStorageLabel()}.`);
      return;
    }

    this.speechInput?.cancel();
    if (this.isPromptEditorOpen) this.hidePromptEditor('Prompt edit cancelled.');
    this.invalidateGenerationRequest();
    this.captureState.invalidate(saved.workspace.lastScreenshotDataUrl ? 'saved' : null);
    this.clearAssetInstances();
    this.workspaceState = {
      sessionId: saved.workspace.sessionId || this.sessionId,
      prompt: saved.workspace.prompt ?? this.currentPrompt,
      lastScreenshotDataUrl: saved.workspace.lastScreenshotDataUrl || '',
      assets: [],
    };
    this.activeAssetId = null;

    this.currentPrompt = this.workspaceState.prompt;
    this.refreshWorkspaceStatusText();
    if (this.promptKeyboard) {
      this.promptKeyboard.setValue(this.currentPrompt);
    }

    this.lastScreenshotDataUrl = this.workspaceState.lastScreenshotDataUrl;
    this.refreshPromptText();
    loadImageIfChanged(this.previewImage, this.lastScreenshotDataUrl || '');
    if (this.userFlowPreviewImage) {
      loadImageIfChanged(this.userFlowPreviewImage, this.lastScreenshotDataUrl || '');
    }

    const savedAssets = saved.workspace.assets || [];
    for (const savedAsset of savedAssets) {
      const normalizedRecord = {
        assetId: savedAsset.assetId,
        latentHandle: savedAsset.latentHandle,
        glbUrl: savedAsset.glbUrl,
        prompt: savedAsset.prompt,
        thumbnailUrl: savedAsset.thumbnailFromCapture ? this.lastScreenshotDataUrl : savedAsset.thumbnailUrl,
        transformMatrix: normalizeTransformMatrix(savedAsset),
        selections: savedAsset.selections || [],
        viewMode: savedAsset.viewMode || 'full',
      };
      await this.instantiateAssetRecord(normalizedRecord, {setActive: false});
    }

    if (savedAssets.length > 0) {
      this.setActiveAsset(savedAssets[savedAssets.length - 1].assetId);
      this.setStatus(
        `Workspace restored from ${this.apiClient.getStorageLabel()} with ${savedAssets.length} asset(s).`
      );
      return;
    }

    this.syncSelectionController();
    this.setStatus(
      `Workspace restored from ${this.apiClient.getStorageLabel()} with no assets.`
    );
  }

  applyTransformToModel(model, transformArray) {
    applyAuthoredAssetTransform(model, transformArray);
  }

  invalidateGenerationRequest() {
    this.pendingGeneratedSelection = null;
    const jobId = this.generationRequests.request?.jobId;
    this.generationNoticeUnread = false;
    if (jobId && this.activeJobs.get(jobId)?.queueGroup === 'generation') {
      this.activeJobs.delete(jobId);
      this.resetJobGroupStateIfIdle('generation');
      this.syncCurrentJobId();
    }
    this.generationRequests.invalidate();
  }

  resetWorkspace() {
    this.speechInput?.cancel();
    this.invalidateGenerationRequest();
    this.captureState.invalidate();
    if (this.pollHandle) {
      clearTimeout(this.pollHandle);
      this.pollHandle = null;
    }
    this.currentJobId = null;
    this.activeJobs.clear();
    this.jobGroupState.clear();
    this.handledCompletedJobIds.clear();
    this.isPollingJobs = false;
    this.clearAssetInstances();
    this.activeAssetId = null;
    this.isSelectionMode = false;
    this.selectionController?.detach();
    this.lastScreenshotDataUrl = '';
    this.previewImage.load('');
    this.hideUserFlowCapturePreview();
    this.userFlowAwaitingPromptConfirmation = false;
    this.recordingPurpose = 'prompt';
    this.confirmationTranscript = '';
    this.userFlowWorkspaceId = null;
    if (!this.debugUiEnabled) {
      this.userFlowMode = 'generate';
    }
    this.workspaceState = this.createEmptyWorkspaceState();
    this.workspaceState.assets = [];
    if (this.promptKeyboard) {
      this.promptKeyboard.setValue(this.currentPrompt);
      this.hidePromptEditor('Workspace reset.');
    }
    this.updateMicDiagnostics();
    this.updateSelectionUi();
    this.refreshPromptText();
    this.setStatus('Workspace reset.');
  }

  resetWorkspaceUiPanelPositions(viewerPosition, viewerYaw) {
    const layoutEyeHeight = this.initialUiTransforms.get('userFlowPanel')?.position.y;
    for (const key of WORKSPACE_PANEL_KEYS) {
      const panel = this[key];
      if (!this.restoreInitialUiTransform(key, panel)) continue;
      if (viewerPosition && viewerYaw && layoutEyeHeight !== undefined) {
        panel.position.y -= layoutEyeHeight;
        panel.position.applyQuaternion(viewerYaw).add(viewerPosition);
        panel.quaternion.premultiply(viewerYaw);
        panel.updateMatrix();
        panel.updateMatrixWorld(true);
      }
    }
    this.restoreInitialUiTransform('promptKeyboard', this.promptKeyboardCard);
    if (this.isPromptEditorOpen) this.placePromptKeyboardNearPanel();
  }

  placeWorkspaceUiOnXrEntry(frame) {
    if (!this.needsXrPanelPlacement || !frame) return;
    const xr = xb.core.renderer?.xr;
    if (!xr?.isPresenting) return;
    const referenceSpace = xr.getReferenceSpace?.();
    if (!referenceSpace) return;
    const pose = frame.getViewerPose?.(referenceSpace);
    if (!pose) return;

    // Convert the viewer pose from XR reference space into workspace space.
    const viewer = new THREE.Matrix4().fromArray(pose.transform.matrix);
    const rig = xb.core.camera.parent;
    if (rig) {
      rig.updateWorldMatrix(true, false);
      viewer.premultiply(rig.matrixWorld);
    }
    this.updateWorldMatrix(true, false);
    viewer.premultiply(new THREE.Matrix4().copy(this.matrixWorld).invert());

    const position = new THREE.Vector3().setFromMatrixPosition(viewer);
    const forward = new THREE.Vector3(0, 0, -1).transformDirection(viewer);
    forward.y = 0;
    if (!Number.isFinite(position.lengthSq()) || !Number.isFinite(forward.lengthSq()) ||
      forward.lengthSq() < 1e-6) return;
    const yaw = new THREE.Quaternion().setFromAxisAngle(
      WORLD_UP, Math.atan2(-forward.x, -forward.z)
    );
    this.needsXrPanelPlacement = false;
    this.resetWorkspaceUiPanelPositions(position, yaw);
  }

  restoreUiAfterXrSessionChange(statusText = null) {
    this.speechInput?.cancel();
    if (this.isPromptEditorOpen) this.hidePromptEditor('Prompt edit cancelled.');
    this.assetToolbox?.invalidatePendingPresses();
    if (this.debugResetConfirmationAssetId) this.cancelDebugSegmentationReset();
    if (this.legacyRemovalConfirmation) this.cancelLegacyRemoval();
    this.assetToolbox?.interactingSources.clear();
    this.toolboxPlacement.update(this.activeAssetId, null);
    this.assetChooser?.close();
    this.transformGizmoController?.stopInteraction();
    this.cancelTwoHandScale();
    this.assetInteractionController?.cancelPendingSelections();
    this.uiInteractionControllers.clear();
    this.selectionController?.setDrawMode(false);
    this.clearDevUiSwitchHold();
    for (const controller of this.workspaceGestureOwners.keys()) this.releaseWorkspaceSource(controller);
    this.resetWorkspaceUiPanelPositions();
    this.setDebugPanelVisibility(this.debugUiEnabled);
    this.refreshCatalogUi();
    this.refreshWorkspaceCatalogUi();
    this.refreshWorkspaceStatusText();
    this.updateMicDiagnostics();
    this.updateSelectionUi();
    this.updateTransformUi();
    this.refreshPromptText();
    this.syncSelectionController();
    this.syncTransformGizmo();
    if (this.isPromptEditorOpen) this.syncPromptEditor();
    else this.promptKeyboard?.setValue('');
    this.setPromptKeyboardInteractionEnabled(this.isPromptEditorOpen);
    this.updateUserFlowUi();
    if (statusText) {
      this.setStatus(statusText);
    }
  }

  onXRSessionStarted() {
    this.restoreUiAfterXrSessionChange('XR session resumed. UI refreshed.');
    this.needsXrPanelPlacement = true;
  }

  onXRSessionEnded() {
    this.needsXrPanelPlacement = false;
    this.restoreUiAfterXrSessionChange('Exited XR. UI refreshed.');
  }

  onSelectStart(event) {
    const controller = event.source.controller;
    if (this.workspaceModeTransition) return;
    if (this.workspaceGestureOwners.has(controller)) return;
    if (this.assetChooser?.group && !this.isSelectionMode) {
      this.assetChooser.begin(controller, this.assetInteractionController.rayFromController(controller));
      return;
    }
    const isGizmoTarget = event.target?.userData?.isTransformGizmo ||
      event.target?.userData?.isTransformGizmoRoot;
    if (this.isUiTargetObject(event.surface) || this.isUiTargetObject(event.target) ||
        (event.target !== undefined && !isGizmoTarget)) {
      // Workspace panels and other SDK targets retain ownership near the sphere.
      this.uiInteractionControllers.add(controller);
      this.assetInteractionController?.cancelSelection(controller);
      this.twoHandScaleClaims.delete(controller);
      return;
    }
    if (this.twoHandScaleController?.isActive()) {
      this.assetInteractionController?.cancelSelection(controller);
      return;
    }
    // Paint owns every non-UI pinch, including stationary dabs and pinches in
    // empty space. Asset picking and manipulation resume only in Select.
    if (this.isSelectionMode || this.selectionController?.getDrawMode()) {
      if (this.selectionController?.getDrawMode() && !this.assetToolbox?.brushSliderSource) {
        this.selectionController.onSelectStart(event);
        if (this.selectionController.isPinching) this.claimWorkspaceSource(controller, 'paint');
      }
      return;
    }
    if (this.transformGizmoController?.onSelectStart(event)) {
      this.claimWorkspaceSource(controller, 'move');
      this.twoHandScaleClaims.clear();
      this.assetInteractionController?.cancelPendingSelections();
      return;
    }
    if (this.transformGizmoController?.isInteracting()) return;
    if (event.target !== undefined) return;
    const nearPoint = this.getNearFieldPoint(controller);
    if (this.tryClaimTwoHandScale(controller, event.source.type)) return;

    this.assetInteractionController?.beginSelection(controller, {
      blocked: event.target !== undefined,
      nearPoint,
    });
  }

  onSelecting(event) {
    if (this.assetChooser?.group && !this.isSelectionMode) return;
    if (this.uiInteractionControllers.has(event.source.controller)) {
      return;
    }
    if (this.isSelectionMode || this.selectionController?.getDrawMode()) {
      if (this.selectionController?.getDrawMode()) this.selectionController.onSelecting(event);
      return;
    }
    if (this.isUiTargetObject(event.surface) && !this.workspaceGestureOwners.has(event.source.controller)) return;
    this.transformGizmoController?.onSelecting(event);
  }

  onSelectEnd(event) {
    const controller = event.source.controller;
    const owner = this.workspaceGestureOwners.get(controller)?.kind;
    this.releaseWorkspaceSource(controller);
    if (owner === 'scale' || owner === 'spent') {
      this.twoHandScaleController?.end(controller);
      this.twoHandScaleClaims.delete(controller);
      return;
    }
    if (owner === 'move') {
      this.transformGizmoController?.onSelectEnd(event);
      return;
    }
    if (this.assetInteractionController?.selectionCandidates.get(controller)?.nearField &&
        !this.getNearFieldPoint(controller)) {
      this.assetInteractionController.cancelSelection(controller);
    }
    if (this.assetChooser?.group && !this.isSelectionMode) {
      this.assetChooser.finish(controller,
        this.assetInteractionController.rayFromController(controller),
        event.reason === 'released' || event.reason === 'released-outside');
      return;
    }
    if (this.twoHandScaleController?.hasSource(controller)) {
      this.twoHandScaleController.end(controller);
      this.twoHandScaleClaims.clear();
      return;
    } else {
      this.twoHandScaleClaims.delete(controller);
    }
    if (this.uiInteractionControllers.delete(controller)) {
      return;
    }
    if (this.isSelectionMode || this.selectionController?.getDrawMode()) {
      this.assetInteractionController?.cancelSelection(controller);
      if (this.selectionController?.getDrawMode()) {
        this.selectionController.onSelectEnd(event);
      }
      return;
    }
    if (this.assetInteractionController?.selectionCandidates.has(controller)) {
      this.assetInteractionController.endSelection(controller, {
        released: event.reason === 'released',
        blocked: event.target !== undefined || this.isUiTargetObject(event.surface),
      });
      return;
    }
    if (this.transformGizmoController?.onSelectEnd(event)) {
      return;
    }
    this.assetInteractionController?.endSelection(controller, {
      released: event.reason === 'released',
      blocked: event.target !== undefined,
    });
  }

  update(_time, frame) {
    this.placeWorkspaceUiOnXrEntry(frame);
    if (this.devUiSwitchHoldButton && !this.devUiSwitchHoldTriggered) {
      if (performance.now() - this.devUiSwitchHoldStartMs >= DEV_UI_SWITCH_HOLD_MS) {
        this.devUiSwitchHoldTriggered = true;
        this.toggleDeveloperUiShell();
      }
    }
    this.transformGizmoController?.update();
    this.pruneTwoHandScaleClaims();
    this.twoHandScaleController?.update();
    this.rockGestureRecallController?.update();
    const input = xb.core?.input;
    const isSourceAvailable = (controller) => controller.visible !== false &&
      controller.userData?.connected !== false && input?.controllersEnabled !== false && (!input?.controllers ||
        input.controllers.includes(controller) || controller === input.mouseController ||
        controller === input.gazeController);
    const strokeSource = this.selectionController?.activePinchSource;
    if (strokeSource && !isSourceAvailable(strokeSource)) this.selectionController.cancelStroke();
    this.selectionController?.update();
    for (const controller of this.assetToolbox?.interactingSources || []) {
      if (!isSourceAvailable(controller)) this.assetToolbox.interactingSources.delete(controller);
    }
    for (const [controller, owner] of this.workspaceGestureOwners) {
      if (!isSourceAvailable(controller) || controller.inputSource !== owner.inputSource) {
        if (owner.kind === 'move') this.transformGizmoController?.stopInteraction();
        if (owner.kind === 'paint') this.selectionController?.cancelStroke();
        if (owner.kind === 'scale') this.cancelTwoHandScale();
        this.assetInteractionController?.cancelSelection(controller);
        this.releaseWorkspaceSource(controller);
      }
    }
    if (this.pendingGeneratedSelection) this.selectGeneratedAssetWhenIdle();
    this.updateToolboxPlacement(frame, _time);
    this.assetInteractionController?.updatePendingSelections((controller, pending) =>
      isSourceAvailable(controller) && (!pending.nearField || !!this.getNearFieldPoint(controller))
    );
    this.assetInteractionController?.setSelectedAsset(this.activeAssetId);
    this.assetInteractionController?.setPaintingAsset(
      this.selectionController?.getDrawMode() ? this.activeAssetId : null
    );
    if (this.assetChooser?.group) {
      this.assetChooser.cancelUnavailableSources(isSourceAvailable);
      const controllers = (input?.controllers || []).filter((source) => source.userData?.connected);
      if (input?.mouseController) controllers.push(input.mouseController);
      this.assetChooser.updateHover(controllers.map((source) =>
        this.assetInteractionController.rayFromController(source)));
    } else {
      this.updateAssetHover();
    }
    this.assetInteractionController?.refreshVisuals();
  }

  dispose() {
    window.removeEventListener('keydown', this.promptEditorKeyHandler);
    this.speechInput?.dispose();
    this.generationRequests.dispose();
    this.captureState.dispose();
    this.removeInteractionHitPolicy?.();
    this.workspaceGestureOwners.clear();
    this.workspaceModeTransition = null;
    this.stopRayPresentation?.();
    this.assetChooser?.close();
    this.assetToolbox?.dispose();
    if (this.devUiSwitchEnabled || this.keyboardPromptInputEnabled) {
      window.removeEventListener('keydown', this.devUiToggleKeyHandler);
    }
    this.clearDevUiSwitchHold();

    if (this.pollHandle) {
      clearTimeout(this.pollHandle);
      this.pollHandle = null;
    }
    this.activeJobs.clear();
    this.jobGroupState.clear();
    this.handledCompletedJobIds.clear();
    this.isPollingJobs = false;
    this.hideUserFlowCapturePreview();
    this.clearUserFlowPromptCaptureSchedule();
    this.cancelTwoHandScale();
    this.twoHandScaleController = null;
    this.transformGizmoController?.dispose();
    this.transformGizmoController = null;
    this.rockGestureRecallController?.dispose();
    this.rockGestureRecallController = null;
    this.selectionController?.dispose();
    this.assetInteractionController?.dispose();
    this.selectionController = null;
    this.clearAssetInstances();
    this.toolboxPlacement.dispose();
    if (xb.core?.scene && xb.core.scene.environment === this.environmentTexture) {
      xb.core.scene.environment = this.previousEnvironment;
    }
    this.environmentTarget?.dispose?.();
    this.environmentTarget = null;
    this.environmentTexture = null;
    this.previousEnvironment = null;
    super.dispose();
  }
}







