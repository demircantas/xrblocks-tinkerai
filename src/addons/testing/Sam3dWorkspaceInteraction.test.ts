import {afterEach, describe, expect, it, vi} from 'vitest';
import * as THREE from 'three';
import {acceleratedRaycast, MeshBVH} from 'three-mesh-bvh';
import {core, ModelViewer} from 'xrblocks';

const inputControllers = vi.hoisted(() => [] as THREE.Group[]);

vi.mock('xrblocks', async () => ({
  core: {
    camera: new THREE.PerspectiveCamera(),
    deviceCamera: null,
    screenshotSynthesizer: {getScreenshot: vi.fn()},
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
  user: {controllers: [], height: 1.6},
  Script: THREE.Group,
  UIText: (await import('../../ui/components/UIText.js')).UIText,
  UITextInput: (await import('../../ui/components/UITextInput.js')).UITextInput,
  UIButton: (await import('../../ui/components/UIButton.js')).UIButton,
  UISlider: (await import('../../ui/components/UISlider.js')).UISlider,
  UIImage: (await import('../../ui/components/UIImage.js')).UIImage,
  UIPanel: (await import('../../ui/components/UIPanel.js')).UIPanel,
  UICard: (await import('../../ui/components/UICard.js')).UICard,
  ModelViewer: class extends THREE.Group {
    options: unknown;
    constructor(options: unknown) {
      super();
      this.options = options;
    }
    async load(url: string) {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.4, 0.4));
      mesh.position.z = url === 'mug.glb' ? -2 : -3;
      this.add(mesh);
    }
  },
  getUrlParamBool: (_name: string, fallback: boolean) => fallback,
  getUrlParamFloat: (_name: string, fallback: number) => fallback,
}));
vi.mock('xrblocks/addons/virtualkeyboard/Keyboard.js', () =>
  import('../../addons/virtualkeyboard/Keyboard.js'));

import {UICard} from '../../ui/components/UICard.js';
import {createUIBackend} from '../../ui/internal/UIKitBackend.js';
import {ui} from '../../ui/UI.js';
import {getSemanticControl, type SemanticControlInput} from '../../interaction/SemanticControl.js';
import {Interaction} from '../../interaction/Interaction.js';
import {ScriptsManager} from '../../core/components/ScriptsManager.js';
import {Script, type SelectEvent, type SelectEndEvent} from '../../core/Script.js';
import {UIButton} from '../../ui/components/UIButton.js';
import type {Controller} from '../../input/Controller.js';
import {Reticle} from '../../interaction/reticle/Reticle.js';
import {ControllerRayVisual} from '../../input/components/ControllerRayVisual.js';
import {Sam3dWorkspaceScene} from '../../../samples/sam3d_workspace/Sam3dWorkspaceScene.js';
import {WorkspaceAssetInteractionController} from '../../../samples/sam3d_workspace/WorkspaceAssetInteractionController.js';
import {WorkspaceAssetChooser} from '../../../samples/sam3d_workspace/WorkspaceAssetChooser.js';
import {WorkspaceAssetToolbox} from '../../../samples/sam3d_workspace/WorkspaceAssetToolbox.js';
import {findNearFieldAsset} from '../../../samples/sam3d_workspace/WorkspaceNearField.js';
import {TransformGizmoController} from '../../../samples/sam3d_workspace/TransformGizmoController.js';
import {
  canClaimWorkspaceScale,
  WorkspaceTwoHandScaleController,
} from '../../../samples/sam3d_workspace/WorkspaceTwoHandScaleController.js';
import {
  applyAuthoredAssetTransform,
  readAuthoredAssetTransform,
} from '../../../samples/sam3d_workspace/AssetTransformState.js';

describe('workspace generation request integration', () => {
  afterEach(() => vi.restoreAllMocks());

  function generationScene() {
    const scene = new Sam3dWorkspaceScene();
    scene.currentPrompt = 'a mug';
    scene.lastScreenshotDataUrl = 'data:image/png;base64,first';
    vi.spyOn(scene, 'setStatus').mockImplementation(() => {});
    const polling = vi.spyOn(scene, 'startPollingJob').mockImplementation(() => {});
    return {scene, polling};
  }

  it('submits once and retains edits made while submission is pending', async () => {
    const {scene, polling} = generationScene();
    const pending = Promise.withResolvers<{jobId: string}>();
    const submit = vi.spyOn(scene.apiClient, 'createGenerationJob').mockReturnValue(pending.promise);
    const first = scene.generateAsset();
    await scene.generateAsset();
    scene.currentPrompt = 'a lamp';
    pending.resolve({jobId: 'job-1'});
    await first;
    expect(submit).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledWith({
      sessionId: scene.sessionId, prompt: 'a mug', image: 'data:image/png;base64,first',
    });
    expect(polling).toHaveBeenCalledOnce();
    expect(scene.generationRequests.phase).toBe('waiting');
    expect(scene.currentPrompt).toBe('a lamp');
  });

  it('ignores a submission that resolves after workspace invalidation', async () => {
    const {scene, polling} = generationScene();
    const pending = Promise.withResolvers<{jobId: string}>();
    vi.spyOn(scene.apiClient, 'createGenerationJob').mockReturnValue(pending.promise);
    const submitting = scene.generateAsset();
    scene.invalidateGenerationRequest();
    pending.resolve({jobId: 'old-job'});
    await submitting;
    expect(polling).not.toHaveBeenCalled();
    expect(scene.generationRequests.phase).toBe('ready');
  });

  it('releases the submission lock on failure and keeps the draft', async () => {
    const {scene, polling} = generationScene();
    vi.spyOn(scene.apiClient, 'createGenerationJob').mockRejectedValueOnce(new Error('offline'));
    await scene.generateAsset();
    expect(polling).not.toHaveBeenCalled();
    expect(scene.generationRequests.request).toMatchObject({phase: 'failed', failureStage: 'submitting'});
    expect(scene.currentPrompt).toBe('a mug');
    expect(scene.generationRequests.canSubmit).toBe(true);
  });

  it('shows queued and running states, stops only frontend waiting, and ignores an old poll after resuming', async () => {
    const scene = new Sam3dWorkspaceScene();
    scene.createWorkspaceUI();
    scene.setDebugPanelVisibility(false);
    scene.currentPrompt = 'a mug';
    scene.lastScreenshotDataUrl = 'image';
    vi.spyOn(scene, 'scheduleJobPoll').mockImplementation(() => {});
    const submit = vi.spyOn(scene.apiClient, 'createGenerationJob').mockResolvedValue({jobId: 'job-1'});
    vi.spyOn(scene.apiClient, 'listJobs').mockResolvedValue({items: []});
    const pending = Promise.withResolvers<any>();
    const getJob = vi.spyOn(scene.apiClient, 'getJob').mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({status: 'completed', asset: {assetId: 'new', glbUrl: 'new.glb'}});
    const load = vi.spyOn(scene, 'loadGeneratedAsset').mockResolvedValue(new THREE.Group());
    await scene.generateAsset();
    expect(scene.userFlowGenerationStatusText.text).toContain('queued');
    expect(scene.userFlowButtons[6].text).toBe('Stop waiting');
    const oldPoll = scene.pollTrackedJobs();
    await vi.waitFor(() => expect(getJob).toHaveBeenCalledOnce());
    await scene.handleGenerationAction();
    expect(scene.userFlowGenerationStatusText.text).toContain('backend job may still run');
    expect(scene.generationRequests.canSubmit).toBe(true);
    expect(scene.activeJobs.size).toBe(0);
    await scene.handleGenerationAction();
    pending.resolve({status: 'completed', asset: {assetId: 'stale', glbUrl: 'stale.glb'}});
    await oldPoll;
    expect(load).not.toHaveBeenCalled();
    expect(scene.generationRequests.phase).toBe('waiting');
    await scene.pollTrackedJobs();
    expect(load).toHaveBeenCalledOnce();
    expect(load).toHaveBeenCalledWith(expect.objectContaining({assetId: 'new'}), 'Generated',
      expect.objectContaining({preserveSelection: true, quiet: true, requestPrompt: 'a mug'}));
    await vi.waitFor(() => expect(scene.generationRequests.phase).toBe('complete'));
    expect(scene.userFlowGenerationStatusText.text).toContain('Asset added');
    expect(submit).toHaveBeenCalledOnce();
  });

  it('resumes a failed poll and retries loading the same result without another submission', async () => {
    const {scene} = generationScene();
    vi.mocked(scene.startPollingJob).mockRestore();
    vi.spyOn(scene, 'scheduleJobPoll').mockImplementation(() => {});
    const submit = vi.spyOn(scene.apiClient, 'createGenerationJob').mockResolvedValue({jobId: 'job-1'});
    vi.spyOn(scene.apiClient, 'listJobs').mockResolvedValue({items: []});
    vi.spyOn(scene.apiClient, 'getJob').mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({status: 'running', progress: 0.5})
      .mockResolvedValueOnce({status: 'completed', asset: {assetId: 'new', glbUrl: 'new.glb'}});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const load = vi.spyOn(scene, 'loadGeneratedAsset').mockRejectedValueOnce(new Error('model offline'))
      .mockResolvedValueOnce(new THREE.Group());
    await scene.generateAsset();
    await scene.pollTrackedJobs();
    expect(scene.generationRequests.request).toMatchObject({phase: 'failed', failureStage: 'polling'});
    expect(scene.getGenerationFeedback().action).toBe('Resume waiting');
    await scene.handleGenerationAction();
    await scene.pollTrackedJobs();
    expect(scene.getGenerationFeedback().text).toContain('Generating asset');
    expect(scene.getGenerationFeedback().text).not.toContain('%');
    await scene.pollTrackedJobs();
    expect(scene.getGenerationFeedback().action).toBe('Retry loading');
    await scene.handleGenerationAction();
    await vi.waitFor(() => expect(scene.generationRequests.phase).toBe('complete'));
    expect(load).toHaveBeenCalledTimes(2);
    expect(submit).toHaveBeenCalledOnce();
  });

  it('retries the submitted request only while the reviewed draft still matches', async () => {
    const {scene} = generationScene();
    const submit = vi.spyOn(scene.apiClient, 'createGenerationJob')
      .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({jobId: 'job-2'});
    await scene.generateAsset();
    expect(scene.getGenerationFeedback().action).toBe('Retry request');
    scene.currentPrompt = 'a lamp';
    expect(scene.getGenerationFeedback().action).toBe('');
    await scene.handleGenerationAction();
    expect(submit).toHaveBeenCalledOnce();
    scene.currentPrompt = 'a mug';
    await scene.handleGenerationAction();
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit.mock.calls[1][0]).toEqual(submit.mock.calls[0][0]);
    expect(scene.generationRequests.phase).toBe('waiting');
  });

  it('runs the existing mock generation through completion', async () => {
    vi.useFakeTimers();
    try {
      const scene = new Sam3dWorkspaceScene();
      scene.currentPrompt = 'a mug';
      scene.lastScreenshotDataUrl = 'image';
      scene.apiClient.useBackend = false;
      scene.apiClient.mockDelayMs = 40;
      vi.spyOn(scene, 'scheduleJobPoll').mockImplementation(() => {});
      const load = vi.spyOn(scene, 'loadGeneratedAsset').mockResolvedValue(new THREE.Group());
      await scene.generateAsset();
      expect(scene.generationRequests.phase).toBe('waiting');
      await vi.advanceTimersByTimeAsync(50);
      await scene.pollTrackedJobs();
      expect(scene.generationRequests.phase).toBe('complete');
      expect(load).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it('treats an invalid job response as a recoverable polling failure', async () => {
    const scene = new Sam3dWorkspaceScene();
    scene.currentPrompt = 'a mug';
    scene.lastScreenshotDataUrl = 'image';
    vi.spyOn(scene, 'scheduleJobPoll').mockImplementation(() => {});
    vi.spyOn(scene.apiClient, 'createGenerationJob').mockResolvedValue({jobId: 'job-1'});
    vi.spyOn(scene.apiClient, 'listJobs').mockResolvedValue({items: []});
    vi.spyOn(scene.apiClient, 'getJob').mockResolvedValue({error: 'unavailable'});
    await scene.generateAsset();
    await scene.pollTrackedJobs();
    expect(scene.generationRequests.request).toMatchObject({phase: 'failed', failureStage: 'polling'});
    expect(scene.getGenerationFeedback().action).toBe('Resume waiting');
  });

  it('recovers when a generation status lookup never responds', async () => {
    vi.useFakeTimers();
    try {
      const scene = new Sam3dWorkspaceScene();
      scene.currentPrompt = 'a mug';
      scene.lastScreenshotDataUrl = 'image';
      vi.spyOn(scene, 'scheduleJobPoll').mockImplementation(() => {});
      vi.spyOn(scene.apiClient, 'createGenerationJob').mockResolvedValue({jobId: 'job-1'});
      vi.spyOn(scene.apiClient, 'listJobs').mockResolvedValue({items: []});
      vi.spyOn(scene.apiClient, 'getJob').mockReturnValue(new Promise(() => {}));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      await scene.generateAsset();
      const polling = scene.pollTrackedJobs();
      await vi.advanceTimersByTimeAsync(15000);
      await polling;
      expect(scene.generationRequests.request).toMatchObject({phase: 'failed', failureStage: 'polling'});
      expect(scene.activeJobs.size).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('continues polling other jobs while a generated model loads', async () => {
    const {scene} = generationScene();
    vi.mocked(scene.startPollingJob).mockRestore();
    vi.spyOn(scene, 'scheduleJobPoll').mockImplementation(() => {});
    vi.spyOn(scene.apiClient, 'createGenerationJob').mockResolvedValue({jobId: 'generation'});
    vi.spyOn(scene.apiClient, 'listJobs').mockResolvedValue({items: []});
    vi.spyOn(scene.apiClient, 'getJob').mockImplementation(async (id) => id === 'generation'
      ? {status: 'completed', asset: {assetId: 'new', glbUrl: 'new.glb'}} : {status: 'completed'});
    const loading = Promise.withResolvers<THREE.Group>();
    vi.spyOn(scene, 'loadGeneratedAsset').mockReturnValue(loading.promise);
    const otherDone = vi.fn();
    await scene.generateAsset();
    scene.startPollingJob('other', {onCompleted: otherDone});
    await scene.pollTrackedJobs();
    expect(scene.generationRequests.phase).toBe('loading');
    expect(otherDone).toHaveBeenCalledOnce();
    loading.resolve(new THREE.Group());
    await vi.waitFor(() => expect(scene.generationRequests.phase).toBe('complete'));
  });

  it('discards a pending model when its request becomes stale', async () => {
    const {scene} = generationScene();
    const pending = Promise.withResolvers<void>();
    const load = vi.spyOn(ModelViewer.prototype, 'load').mockReturnValueOnce(pending.promise);
    let current = true;
    try {
      const loading = scene.instantiateAssetRecord(
        {assetId: 'late', glbUrl: 'late.glb'}, {isCurrent: () => current}
      );
      current = false;
      pending.resolve();
      expect(await loading).toBeNull();
      expect(scene.assetInstances.has('late')).toBe(false);
      expect(scene.children.some(child => child.userData.assetId === 'late')).toBe(false);
    } finally { load.mockRestore(); }
  });

  it('keeps the edited draft when a generated asset arrives', async () => {
    const {scene} = makeInteractionScene();
    scene.currentPrompt = 'a new draft';
    scene.lastScreenshotDataUrl = 'new image';
    scene.workspaceState.prompt = scene.currentPrompt;
    await scene.loadGeneratedAsset(
      {assetId: 'new', glbUrl: 'new.glb'}, 'Generated',
      {preserveDraft: true, requestPrompt: 'the submitted prompt', requestImage: 'submitted image'}
    );
    expect(scene.currentPrompt).toBe('a new draft');
    expect(scene.workspaceState.prompt).toBe('a new draft');
    expect(scene.getAssetRecord('new').prompt).toBe('the submitted prompt');
    expect(scene.getAssetRecord('new').thumbnailUrl).toBe('submitted image');
  });

  it('keeps a submitted request across XR reentry and clears its notice on workspace replacement', async () => {
    const {scene} = makeInteractionScene();
    addModeNavigation(scene);
    scene.currentPrompt = 'first draft';
    scene.lastScreenshotDataUrl = 'reference';
    const submit = Promise.withResolvers<{jobId: string}>();
    vi.spyOn(scene.apiClient, 'createGenerationJob').mockReturnValue(submit.promise);
    vi.spyOn(scene, 'saveUserFlowWorkspaceOverwrite').mockResolvedValue({});
    vi.spyOn(scene, 'scheduleJobPoll').mockImplementation(() => {});
    const generating = scene.generateAsset();
    scene.currentPrompt = 'next draft';
    await scene.switchWorkspaceMode('compose');
    scene.onXRSessionEnded();
    scene.onXRSessionStarted();
    submit.resolve({jobId: 'job'});
    await generating;
    expect(scene.generationRequests.request.snapshot.prompt).toBe('first draft');
    expect(scene.currentPrompt).toBe('next draft');
    expect(scene.userFlowMode).toBe('compose');
    vi.spyOn(scene.apiClient, 'listJobs').mockResolvedValue({items: []});
    vi.spyOn(scene.apiClient, 'getJob').mockResolvedValue({status: 'failed', error: 'offline'});
    await scene.pollTrackedJobs();
    expect(scene.workspaceModeButtons.get('generate').label).toContain('*');
    vi.spyOn(scene.apiClient, 'loadWorkspace').mockResolvedValue({
      workspace: {assets: [], prompt: '', lastScreenshotDataUrl: 'saved'},
    });
    await scene.loadWorkspace();
    scene.updateWorkspaceModeNavigation();
    expect(scene.workspaceModeButtons.get('generate').label).toBe('Generate');
    expect(scene.generationRequests.request).toBeNull();
    expect(scene.currentPrompt).toBe('');
    expect(scene.getGenerationFeedback().text).toContain('type a prompt');
  });

  it('keeps unfinished prompt edits and captures in Generate until review is finished', async () => {
    const {scene} = makeInteractionScene();
    const save = vi.spyOn(scene, 'saveUserFlowWorkspaceOverwrite').mockResolvedValue({});
    scene.isPromptEditorOpen = true;
    scene.promptEditDraft = 'unfinished';
    await scene.switchWorkspaceMode('segment');
    expect(scene.promptEditDraft).toBe('unfinished');
    scene.isPromptEditorOpen = false;
    const capture = scene.captureState.begin();
    await scene.switchWorkspaceMode('compose');
    expect(save).not.toHaveBeenCalled();
    scene.captureState.fail(capture, 'unavailable');
    await scene.switchWorkspaceMode('segment');
    expect(scene.userFlowMode).toBe('segment');
  });

  it('does not submit composition on a rejected or unsuccessful save', async () => {
    const {scene} = makeInteractionScene();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(scene, 'saveUserFlowWorkspaceOverwrite')
      .mockRejectedValueOnce(new Error('storage full')).mockResolvedValueOnce({error: 'failed'});
    const submit = vi.spyOn(scene.apiClient, 'createComposeJob');
    await scene.composeUserFlowWorkspace();
    await scene.composeUserFlowWorkspace();
    expect(submit).not.toHaveBeenCalled();
  });

  it('removes the pending preview after a failed ordinary model load', async () => {
    const {scene} = generationScene();
    vi.spyOn(ModelViewer.prototype, 'load').mockRejectedValueOnce(new Error('bad model'));
    await expect(scene.instantiateAssetRecord({assetId: 'bad', glbUrl: 'bad.glb'})).rejects.toThrow('bad model');
    expect(scene.children.some(child => child.userData.assetId === 'bad')).toBe(false);
  });

  it('selects each new result immediately when idle and keeps the full submitted prompt', async () => {
    const scene = new Sam3dWorkspaceScene();
    scene.createWorkspaceUI();
    scene.setDebugPanelVisibility(false);
    const prompt = 'A very detailed blue vase with flowers.\n'.repeat(12);
    scene.currentPrompt = prompt;
    scene.lastScreenshotDataUrl = 'image';
    scene.updateUserFlowUi();
    expect(scene.userFlowDetailText.text.length).toBeLessThan(100);
    expect(scene.userFlowDetailText.text).toMatch(/\.\.\.$/);
    expect(scene.workspaceModeNavigationRow.style.flexShrink).toBe(0);
    for (const assetId of ['first', 'second']) {
      const request = scene.generationRequests.beginSubmission();
      expect(request.snapshot.prompt).toBe(prompt.trim());
      scene.generationRequests.markWaiting(request.id, assetId);
      scene.generationRequests.markLoading(request.id);
      await scene.loadGenerationResult(request.id, request.snapshot, {assetId, glbUrl: assetId + '.glb'});
      expect(scene.activeAssetId).toBe(assetId);
    }
  });

  it('selects the latest result after an active paint stroke ends without cancelling it', async () => {
    const {scene} = makeInteractionScene();
    scene.createSelectionController();
    scene.syncSelectionController();
    scene.currentPrompt = 'a lamp';
    scene.lastScreenshotDataUrl = 'image';
    vi.spyOn(scene, 'scheduleJobPoll').mockImplementation(() => {});
    vi.spyOn(scene, 'saveUserFlowWorkspaceOverwrite').mockResolvedValue({});
    vi.spyOn(scene.apiClient, 'createGenerationJob').mockResolvedValue({jobId: 'job-1'});
    vi.spyOn(scene.apiClient, 'listJobs').mockResolvedValue({items: []});
    vi.spyOn(scene.apiClient, 'getJob').mockResolvedValue({status: 'completed', asset: {assetId: 'new', glbUrl: 'new.glb'}});
    await scene.generateAsset();
    await scene.switchWorkspaceMode('segment');
    expect(scene.userFlowMode).toBe('segment');
    scene.isSelectionMode = true;
    scene.selectionController.setDrawMode(true);
    scene.selectionController.isPinching = true;
    const cancelStroke = vi.spyOn(scene.selectionController, 'cancelStroke');
    const select = vi.spyOn(scene, 'setActiveAsset');
    const policy = vi.spyOn(scene, 'applyWorkspaceInteractionPolicy');
    await scene.pollTrackedJobs();
    await vi.waitFor(() => expect(scene.generationRequests.phase).toBe('complete'));
    expect(scene.generationNoticeUnread).toBe(true);
    expect(scene.userFlowMode).toBe('segment');
    expect(scene.activeAssetId).toBe('mug');
    expect(scene.isSelectionMode).toBe(true);
    expect(scene.getAssetRoot('new')).toBeTruthy();
    expect(scene.getAssetRecord('new').viewMode).toBe('kept-only');
    expect(select).not.toHaveBeenCalled();
    expect(cancelStroke).not.toHaveBeenCalled();
    expect(policy).not.toHaveBeenCalled();
    scene.selectionController.isPinching = false;
    scene.update();
    expect(scene.activeAssetId).toBe('new');
    expect(scene.selectionController.activeAssetId).toBe('new');
    expect(scene.pendingGeneratedSelection).toBeNull();
    scene.selectionController.dispose();
  });
});

describe('workspace capture and review', () => {
  afterEach(() => vi.restoreAllMocks());

  function captureScene() {
    const scene = new Sam3dWorkspaceScene();
    scene.currentPrompt = 'a mug';
    vi.spyOn(scene, 'setStatus').mockImplementation(() => {});
    vi.spyOn(scene, 'updateUserFlowUi').mockImplementation(() => {});
    vi.spyOn(scene, 'showUserFlowCapturePreview').mockImplementation(() => {});
    return scene;
  }

  it('exposes the prompt editor from the normal Generate panel', () => {
    const scene = new Sam3dWorkspaceScene();
    scene.createWorkspaceUI();
    scene.createPromptKeyboard();
    scene.setDebugPanelVisibility(false);
    scene.updateUserFlowUi();
    const edit = scene.userFlowButtons[5];
    expect(scene.userFlowPanel.visible).toBe(true);
    expect(edit.text).toBe('Edit prompt');
    expect(edit.visible).toBe(true);
    expect(scene.userFlowButtonRows[2].style.display).toBe('flex');
    expect(scene.userFlowButtons[1].visible).toBe(false);
    edit.onClick();
    expect(scene.isPromptEditorOpen).toBe(true);
    expect(scene.promptKeyboardCard.visible).toBe(true);
    expect(scene.promptKeyboard.open).toBe(true);
    expect(scene.promptKeyboard.input).toBeUndefined();
    expect(scene.promptEditorText.text).toContain(scene.currentPrompt);
    expect(scene.promptKeyboardCard.position.z).toBeLessThan(0);
    expect(scene.promptKeyboardCard.position.y).toBeLessThan(scene.userFlowPanel.position.y);
    scene.hidePromptEditor();
  });

  it('edits, clears, cancels and confirms text without generating', () => {
    const scene = new Sam3dWorkspaceScene();
    scene.currentPrompt = 'a blue mug';
    scene.createWorkspaceUI();
    scene.createPromptKeyboard();
    scene.setDebugPanelVisibility(false);
    scene.updateUserFlowUi();
    const generate = vi.spyOn(scene, 'generateAsset');
    scene.togglePromptEditor();
    expect(scene.promptKeyboard.input).toBeUndefined();
    scene.promptKeyboard.pressKey('x');
    scene.hidePromptEditor('Cancelled');
    expect(scene.currentPrompt).toBe('a blue mug');
    scene.togglePromptEditor();
    expect(scene.promptKeyboard.open).toBe(true);
    scene.movePromptEditorCursor(-1);
    scene.promptKeyboard.pressKey('x');
    expect(scene.promptEditDraft).toBe('a blue muxg');
    scene.promptKeyboard.pressKey('Backspace');
    scene.promptKeyboard.pressKey('Enter');
    expect(scene.promptEditDraft).toBe('a blue mu\ng');
    scene.promptEditSelectAll = true;
    scene.replacePromptEditorSelection('');
    scene.finishPromptEditing();
    expect(scene.currentPrompt).toBe('');
    expect(scene.isPromptEditorOpen).toBe(false);
    expect(scene.userFlowGenerateButton.disabled).toBe(true);
    expect(generate).not.toHaveBeenCalled();
  });

  it('edits with hardware keys without focusing a native field', () => {
    const scene = new Sam3dWorkspaceScene();
    scene.createWorkspaceUI();
    scene.createPromptKeyboard();
    scene.togglePromptEditor();
    try {
      window.dispatchEvent(new KeyboardEvent('keydown', {key: 'a', ctrlKey: true, cancelable: true}));
      window.dispatchEvent(new KeyboardEvent('keydown', {key: '🙂', cancelable: true}));
      window.dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowLeft', cancelable: true}));
      window.dispatchEvent(new KeyboardEvent('keydown', {key: 'x', cancelable: true}));
      expect(scene.promptEditDraft).toBe('x🙂');
      expect(scene.promptKeyboard.input).toBeUndefined();
      scene.finishPromptEditing();
      expect(scene.currentPrompt).toBe('x🙂');
    } finally {
      if (scene.isPromptEditorOpen) scene.hidePromptEditor();
    }
  });

  it('preserves Generate button sizes after capture and retake', async () => {
    // jsdom lacks the canvas used for the reference caption's Unicode glyphs.
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      measureText: (text: string) => ({width: text.length * 9}),
      setTransform() {}, clearRect() {}, fillText() {},
    } as unknown as CanvasRenderingContext2D);
    const scene = new Sam3dWorkspaceScene();
    scene.createWorkspaceUI();
    scene.setDebugPanelVisibility(false);
    scene.updateUserFlowUi();
    const backend = createUIBackend();
    const mount = backend.createMount(scene.userFlowPanel);
    try {
      const viewport = {width: 800, height: 600};
      const controls = [scene.userFlowButtons[0], scene.userFlowButtons[4],
        scene.userFlowButtons[5], scene.userFlowGenerateButton];
      let mappings = mount.commit(ui.theme, viewport, 0);
      const sizes = () => {
        mount.update(0.016);
        return controls.map(button =>
          mappings?.find(({logical}) => logical === button)?.physical.size.peek()?.map(Math.round));
      };
      await vi.waitFor(() => expect(sizes()[0]?.[1]).toBeGreaterThan(0));
      const before = sizes();
      const compactHeight = scene.userFlowPanel.size.height;
      expect(before.map(size => size?.[1])).toEqual([76, 76, 76, 76]);
      vi.spyOn(scene, 'getDeviceCameraSnapshotWithRetry')
        .mockResolvedValueOnce('first image').mockResolvedValueOnce('second image');
      for (let i = 0; i < 2; i++) {
        await scene.captureScreenshot('camera');
        mappings = mount.commit(ui.theme, viewport, 0) ?? mappings;
        expect(sizes()).toEqual(before);
        expect(scene.userFlowPanel.size.height).toBeCloseTo(compactHeight + 0.176);
      }
      scene.userFlowMode = 'segment';
      scene.updateUserFlowUi();
      expect(scene.userFlowPanel.size.height).toBeCloseTo(compactHeight);
      scene.userFlowMode = 'generate';
      scene.updateUserFlowUi();
      mappings = mount.commit(ui.theme, viewport, 0) ?? mappings;
      expect(sizes()).toEqual(before);
      expect(scene.userFlowPanel.size.height).toBeCloseTo(compactHeight + 0.176);
    } finally {
      mount.dispose();
      backend.dispose();
    }
  });

  it('updates the preview on retake and after a direct preview reset', async () => {
    const scene = new Sam3dWorkspaceScene();
    scene.createWorkspaceUI();
    scene.setDebugPanelVisibility(false);
    const camera = vi.spyOn(scene, 'getDeviceCameraSnapshotWithRetry')
      .mockResolvedValueOnce('first image').mockResolvedValueOnce('second image')
      .mockResolvedValueOnce('second image');
    await scene.captureScreenshot('camera');
    expect(scene.userFlowPreviewImage.source).toBe('first image');
    await scene.userFlowButtons[0].onTriggered();
    expect(scene.userFlowPreviewImage.source).toBe('second image');
    scene.userFlowPreviewImage.load('');
    await scene.userFlowButtons[0].onTriggered();
    expect(scene.userFlowPreviewImage.source).toBe('second image');
    expect(scene.lastScreenshotDataUrl).toBe('second image');
    expect(camera).toHaveBeenCalledTimes(3);
  });

  it('retakes the displayed scene capture using the scene source', async () => {
    const scene = new Sam3dWorkspaceScene();
    scene.createWorkspaceUI();
    scene.setDebugPanelVisibility(false);
    const capture = vi.spyOn(core.screenshotSynthesizer, 'getScreenshot')
      .mockResolvedValueOnce('first scene').mockResolvedValueOnce('second scene');
    await scene.captureScreenshot('scene');
    await scene.userFlowButtons[0].onTriggered();
    expect(capture).toHaveBeenCalledTimes(2);
    expect(scene.userFlowPreviewImage.source).toBe('second scene');
    expect(scene.captureState.source).toBe('scene');
  });

  it('keeps speech available when the keyboard is the preferred input', () => {
    const scene = new Sam3dWorkspaceScene();
    scene.keyboardPromptInputEnabled = true;
    scene.createWorkspaceUI();
    scene.setDebugPanelVisibility(false);
    scene.updateUserFlowUi();
    const speak = vi.spyOn(scene, 'togglePromptRecording').mockImplementation(() => {});
    expect(scene.userFlowButtons[4].text).toBe('Type prompt');
    expect(scene.userFlowButtons[5].text).toBe('Speak');
    scene.userFlowButtons[5].onTriggered();
    expect(speak).toHaveBeenCalledWith('prompt');
    scene.isRecordingPrompt = true;
    scene.updateUserFlowUi();
    expect(scene.userFlowButtons[4].disabled).toBe(true);
    expect(scene.userFlowButtons[5].text).toBe('Stop listening');
  });

  it('commits only the final speech transcript to the workspace draft', () => {
    const scene = new Sam3dWorkspaceScene();
    const recognizer = Object.assign(new THREE.EventDispatcher(), {
      recognition: {}, isListening: false,
      start() { this.isListening = true; }, stop() {},
    });
    const previousSound = core.sound;
    Object.assign(core, {sound: {speechRecognizer: recognizer}});
    try {
      scene.bindSpeechRecognizer();
      scene.togglePromptRecording();
      recognizer.dispatchEvent({type: 'start'});
      recognizer.dispatchEvent({type: 'result', transcript: 'blue', isFinal: false});
      expect(scene.currentPrompt).toBe('');
      expect(scene.speechInput.interim).toBe('blue');
      recognizer.dispatchEvent({type: 'result', transcript: 'blue mug', isFinal: true});
      recognizer.isListening = false;
      recognizer.dispatchEvent({type: 'end'});
      expect(scene.currentPrompt).toBe('blue mug');
      expect(scene.isRecordingPrompt).toBe(false);
    } finally {
      scene.speechInput?.dispose();
      Object.assign(core, {sound: previousSound});
    }
  });

  it('uses the example for generation after no speech when the prompt is empty', async () => {
    const scene = new Sam3dWorkspaceScene();
    const recognizer = Object.assign(new THREE.EventDispatcher(), {
      recognition: {}, isListening: false,
      start() { this.isListening = true; }, stop() {},
    });
    const previousSound = core.sound;
    Object.assign(core, {sound: {speechRecognizer: recognizer}});
    try {
      scene.createWorkspaceUI();
      scene.setDebugPanelVisibility(false);
      scene.bindSpeechRecognizer();
      scene.lastScreenshotDataUrl = 'reference';
      scene.updateUserFlowUi();
      expect(scene.currentPrompt).toBe('');
      expect(scene.userFlowDetailText.text).toContain('Describe the object');
      expect(scene.userFlowDetailText.text).not.toContain('coffee mug');
      expect(scene.userFlowGenerateButton.disabled).toBe(true);

      scene.togglePromptRecording();
      recognizer.dispatchEvent({type: 'start'});
      recognizer.isListening = false;
      recognizer.dispatchEvent({type: 'end'});
      expect(scene.userFlowDetailText.text).toBe('Prompt\nGenerate this coffee mug');
      expect(scene.currentPrompt).toBe('Generate this coffee mug');
      expect(scene.workspaceState.prompt).toBe('Generate this coffee mug');
      expect(scene.userFlowGenerateButton.disabled).toBe(false);
      const submit = vi.spyOn(scene.apiClient, 'createGenerationJob').mockResolvedValue({jobId: 'test-job'});
      vi.spyOn(scene, 'startPollingJob').mockImplementation(() => {});
      await scene.generateAsset();
      expect(submit).toHaveBeenCalledWith(expect.objectContaining({
        prompt: 'Generate this coffee mug', image: 'reference',
      }));

      scene.currentPrompt = 'a blue vase';
      scene.togglePromptRecording();
      recognizer.dispatchEvent({type: 'start'});
      recognizer.isListening = false;
      recognizer.dispatchEvent({type: 'end'});
      expect(scene.currentPrompt).toBe('a blue vase');
      expect(scene.userFlowDetailText.text).toContain('a blue vase');
      expect(scene.userFlowDetailText.text).not.toContain('coffee mug');
    } finally {
      scene.speechInput?.dispose();
      Object.assign(core, {sound: previousSound});
    }
  });

  it('preserves the prompt and previous image when a retake fails', async () => {
    const scene = captureScene();
    vi.spyOn(scene, 'getDeviceCameraSnapshotWithRetry')
      .mockResolvedValueOnce('camera image').mockResolvedValueOnce(null);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await scene.captureScreenshot('camera');
    expect(scene.captureState.source).toBe('device-camera');
    await scene.captureScreenshot('camera');
    expect(scene.lastScreenshotDataUrl).toBe('camera image');
    expect(scene.currentPrompt).toBe('a mug');
    expect(scene.captureState.source).toBe('device-camera');
    expect(scene.captureState.error).toContain('Camera unavailable');
    expect(scene.setStatus).toHaveBeenLastCalledWith(expect.stringContaining('Capture scene'));
  });

  it('ignores overlapping and obsolete captures', async () => {
    const scene = captureScene();
    const pending = Promise.withResolvers<string>();
    const capture = vi.spyOn(scene, 'getDeviceCameraSnapshotWithRetry').mockReturnValue(pending.promise);
    const first = scene.captureScreenshot('camera');
    await scene.captureScreenshot('camera');
    scene.lastScreenshotDataUrl = 'restored image';
    pending.resolve('late image');
    await first;
    expect(capture).toHaveBeenCalledOnce();
    expect(scene.lastScreenshotDataUrl).toBe('restored image');
    expect(scene.captureState.source).toBe('saved');
  });

  it('captures the rendered scene with workspace panels hidden and restores them on failure', async () => {
    const scene = captureScene();
    const panel = scene.userFlowPanel = new THREE.Group();
    vi.spyOn(scene, 'updateWorkspaceModeNavigation').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const capture = vi.spyOn(core.screenshotSynthesizer, 'getScreenshot').mockImplementation(async () => {
      expect(panel.visible).toBe(false);
      throw new Error('readback failed');
    });
    await scene.captureScreenshot('scene');
    expect(capture).toHaveBeenCalledWith(false);
    expect(panel.visible).toBe(true);
    expect(scene.workspaceModeCaptureDepth).toBe(0);
    expect(scene.captureState.error).toBe('readback failed');
  });

  it('uses a fresh camera snapshot and labels a subsequent scene capture', async () => {
    const scene = captureScene();
    const camera = {loaded: true, captureSnapshot: vi.fn().mockResolvedValue('fresh camera')};
    const previousCamera = core.deviceCamera;
    Object.assign(core, {deviceCamera: camera});
    try {
      await scene.captureScreenshot('camera');
      expect(camera.captureSnapshot).toHaveBeenCalledWith({outputFormat: 'base64'});
      expect(scene.lastScreenshotDataUrl).toBe('fresh camera');
      vi.spyOn(core.screenshotSynthesizer, 'getScreenshot').mockResolvedValue('rendered image');
      await scene.captureScreenshot('scene');
      expect(scene.lastScreenshotDataUrl).toBe('rendered image');
      expect(scene.captureState.source).toBe('scene');
      expect(scene.currentPrompt).toBe('a mug');
    } finally { Object.assign(core, {deviceCamera: previousCamera}); }
  });

  it('restores the panel and retains the previous image when scene capture times out', async () => {
    vi.useFakeTimers();
    const scene = captureScene();
    const panel = scene.userFlowPanel = new THREE.Group();
    vi.spyOn(scene, 'updateWorkspaceModeNavigation').mockImplementation(() => {});
    vi.spyOn(core.screenshotSynthesizer, 'getScreenshot').mockReturnValue(new Promise(() => {}));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    scene.lastScreenshotDataUrl = 'previous';
    try {
      const capture = scene.captureScreenshot('scene');
      expect(panel.visible).toBe(false);
      await vi.advanceTimersByTimeAsync(5000);
      await capture;
      expect(panel.visible).toBe(true);
      expect(scene.lastScreenshotDataUrl).toBe('previous');
      expect(scene.captureState.error).toContain('timed out');
    } finally { vi.useRealTimers(); }
  });

  it('leaves typed and spoken prompts for explicit review', async () => {
    const scene = captureScene();
    const generate = vi.spyOn(scene, 'generateAsset');
    scene.isKeyboardPromptCaptureActive = true;
    await scene.finishKeyboardPromptEntry();
    expect(scene.userFlowAwaitingPromptConfirmation).toBe(false);
    await scene.handleUserFlowPromptRecordingEnded();
    expect(scene.userFlowAwaitingPromptConfirmation).toBe(false);
    expect(generate).not.toHaveBeenCalled();
  });

  it('keeps the reference visible and reuses its image across review updates', () => {
    const scene = new Sam3dWorkspaceScene();
    const row = () => ({element: {style: {display: '', flexGrow: 0}}});
    scene.userFlowPanel = {};
    scene.userFlowModeText = {text: ''};
    scene.userFlowDetailText = {text: ''};
    scene.userFlowDetailRow = row();
    scene.userFlowStatusRow = row();
    scene.userFlowReferenceGalleryRow = row();
    scene.userFlowPreviewRow = row();
    scene.userFlowPreviewImageRow = row();
    scene.userFlowCaptureCaptionRow = row();
    scene.userFlowCaptureCaption = {text: ''};
    scene.userFlowPreviewPanel = {visible: false};
    const image = {source: '', load: vi.fn((source: string) => { image.source = source; })};
    const load = image.load;
    scene.userFlowPreviewImage = image;
    scene.userFlowGenerateButton = {};
    scene.userFlowGenerateRow = {style: {}};
    scene.userFlowComposeButton = {};
    scene.userFlowComposeRow = {style: {}};
    scene.userFlowButtons = Array.from({length: 10}, () => ({}));
    scene.userFlowButtonRows = Array.from({length: 5}, () => ({style: {}}));
    vi.spyOn(scene, 'updateWorkspaceModeNavigation').mockImplementation(() => {});
    scene.currentPrompt = 'a mug';
    scene.lastScreenshotDataUrl = 'image';
    scene.captureState.source = 'device-camera';
    scene.updateUserFlowUi();
    expect(scene.userFlowCaptureCaption.text).toContain('Camera');
    expect(scene.userFlowDetailText.text).toContain('a mug');
    expect(scene.userFlowPreviewPanel.visible).toBe(true);
    expect(scene.userFlowGenerateButton.disabled).toBe(false);
    scene.captureState.source = 'scene';
    scene.updateUserFlowUi();
    expect(scene.userFlowCaptureCaption.text).toContain('Rendered scene');
    expect(scene.userFlowButtons[1].visible).toBe(false);
    scene.captureState.cameraUnavailable = true;
    scene.updateUserFlowUi();
    expect(scene.userFlowButtons[1].visible).toBe(true);
    const pending = scene.captureState.begin()!;
    scene.updateUserFlowUi();
    expect(scene.userFlowGenerateButton.disabled).toBe(true);
    scene.captureState.fail(pending, 'failed');
    scene.hideUserFlowCapturePreview();
    scene.updateUserFlowUi();
    expect(scene.userFlowPreviewPanel.visible).toBe(true);
    expect(load).toHaveBeenCalledOnce();
    scene.userFlowMode = 'segment';
    scene.updateUserFlowUi();
    expect(scene.userFlowPreviewPanel.visible).toBe(false);
    scene.userFlowMode = 'generate';
    scene.updateUserFlowUi();
    expect(scene.userFlowPreviewPanel.visible).toBe(true);
    expect(load).toHaveBeenCalledOnce();
  });
});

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

function addModeNavigation(scene: Sam3dWorkspaceScene) {
  const panel = scene.userFlowPanel = new UICard({size: {width: 0.6, height: 1.02}});
  panel.userData.isWorkspaceUiRoot = true;
  scene.add(panel);
  scene.createWorkspaceModeNavigation();
  return panel;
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

describe('Workspace priority through the SDK', () => {
  async function setup() {
    const fixture = makeInteractionScene();
    const {scene} = fixture;
    const callbacks = new ScriptsManager(async () => {});
    const interaction = new Interaction({callbacks});
    const bridge = new class extends Script {
      override onSelectStart(event: SelectEvent) { scene.onSelectStart(event); }
      override onSelecting(event: SelectEvent) { scene.onSelecting(event); }
      override onSelectEnd(event: SelectEndEvent) { scene.onSelectEnd(event); }
    }();
    const panel = new UICard({size: {width: 0.6, height: 0.8}});
    panel.userData.isWorkspaceUiRoot = true;
    const click = vi.fn();
    const button = new UIButton({label: 'Action', onClick: click});
    panel.add(button);
    scene.add(panel);
    await callbacks.initScript(bridge);
    await callbacks.initScript(button);
    interaction.addHitPolicy(scene.workspaceInteractionIntent);
    const physical = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
    interaction.registerHitSurface(physical, button);
    const previous = core.ignoreDirectTouchUntilExit;
    core.ignoreDirectTouchUntilExit = (source) => interaction.ignoreDirectTouchUntilExit(source);
    vi.spyOn(core.renderer.xr, 'isPresenting', 'get').mockReturnValue(true);
    const frame = (sources: Array<{source: THREE.Group; selected: boolean}>, touch?: THREE.Vector3) => {
      for (const {source, selected} of sources) source.userData.selected = selected;
      interaction.update({
        raySources: sources.map(({source, selected}) => ({
          controller: source as unknown as Controller, sourceType: 'hand-ray', selected,
          ray: scene.assetInteractionController.rayFromController(source),
          intersections: [{object: button, point: new THREE.Vector3(0, 0, -1), distance: 1}],
        })),
        directTouches: touch ? [{controller: fixture.left as unknown as Controller,
          handIndex: 0, point: touch, selected: sources[0]?.selected ?? false}] : [],
      });
    };
    return {...fixture, interaction, button, panel, physical, click, frame, cleanup: () => {
      interaction.clear();
      core.ignoreDirectTouchUntilExit = previous;
      physical.geometry.dispose();
      (physical.material as THREE.Material).dispose();
      vi.restoreAllMocks();
      inputControllers.length = 0;
    }};
  }

  it('lets sphere contact win over a UI ray and prevents a touch click on release', async () => {
    const {scene, left, frame, click, cleanup} = await setup();
    try {
      const tip = new THREE.Vector3();
      Object.assign(left, {inputSource: {hand: {}, handedness: 'left'}});
      vi.spyOn(scene, 'getNearFieldPoint').mockImplementation((_source, target = new THREE.Vector3()) => target.copy(tip));
      scene.transformGizmoController.root.getWorldPosition(tip);
      left.position.copy(tip);
      frame([{source: left, selected: false}], tip);
      frame([{source: left, selected: true}], tip);
      expect(scene.transformGizmoController.isInteracting()).toBe(true);
      expect(click).not.toHaveBeenCalled();
      tip.set(0.3, 0, 0);
      frame([{source: left, selected: false}], tip);
      frame([{source: left, selected: false}], tip);
      expect(scene.transformGizmoController.isInteracting()).toBe(false);
      expect(click).not.toHaveBeenCalled();
      // A fresh physical touch after leaving the control still works.
      tip.set(2, 0, 0);
      frame([{source: left, selected: false}], tip);
      tip.set(0.3, 0, 0);
      frame([{source: left, selected: false}], tip);
      tip.set(2, 0, 0);
      frame([{source: left, selected: false}], tip);
      expect(click).toHaveBeenCalledOnce();
    } finally { cleanup(); }
  });

  it('keeps a UI press immediate and owned even if the hand later touches the sphere', async () => {
    const {scene, left, frame, click, cleanup} = await setup();
    try {
      const tip = new THREE.Vector3(4, 0, 0);
      Object.assign(left, {inputSource: {hand: {}, handedness: 'left'}});
      vi.spyOn(scene, 'getNearFieldPoint').mockImplementation((_source, target = new THREE.Vector3()) => target.copy(tip));
      left.position.copy(tip);
      frame([{source: left, selected: false}]);
      frame([{source: left, selected: true}]);
      scene.transformGizmoController.root.getWorldPosition(tip);
      left.position.copy(tip);
      frame([{source: left, selected: false}]);
      expect(click).toHaveBeenCalledOnce();
      expect(scene.transformGizmoController.isInteracting()).toBe(false);
    } finally { cleanup(); }
  });

  it('allows a UI click near an asset without physical contact', async () => {
    const {scene, left, frame, click, cleanup} = await setup();
    try {
      Object.assign(left, {inputSource: {hand: {}, handedness: 'left'}});
      vi.spyOn(scene, 'getNearFieldPoint').mockImplementation((source, target = new THREE.Vector3()) => source.getWorldPosition(target));
      left.position.set(0, 0, -1.7);
      frame([{source: left, selected: false}]);
      frame([{source: left, selected: true}]);
      frame([{source: left, selected: false}]);
      expect(click).toHaveBeenCalledOnce();
      expect(scene.workspaceGestureOwners.size).toBe(0);
    } finally { cleanup(); }
  });

  it('allows a UI click from the selected surface when the ray points away', async () => {
    const {scene, left, frame, click, cleanup} = await setup();
    try {
      Object.assign(left, {inputSource: {hand: {}, handedness: 'left'}});
      vi.spyOn(scene, 'getNearFieldPoint').mockImplementation((source, target = new THREE.Vector3()) => source.getWorldPosition(target));
      left.position.set(0.205, 0, -2);
      left.rotation.y = -Math.PI / 2;
      frame([{source: left, selected: false}]);
      frame([{source: left, selected: true}]);
      frame([{source: left, selected: false}]);
      expect(click).toHaveBeenCalledOnce();
      expect(scene.workspaceGestureOwners.size).toBe(0);
    } finally { cleanup(); }
  });

  it('keeps UI rays available outside XR even at the sphere position', async () => {
    const {scene, left, frame, click, cleanup} = await setup();
    try {
      vi.spyOn(core.renderer.xr, 'isPresenting', 'get').mockReturnValue(false);
      scene.transformGizmoController.root.getWorldPosition(left.position);
      frame([{source: left, selected: false}]);
      frame([{source: left, selected: true}]);
      frame([{source: left, selected: false}]);
      expect(click).toHaveBeenCalledOnce();
      expect(scene.transformGizmoController.isInteracting()).toBe(false);
    } finally { cleanup(); }
  });

  it('preserves direct UI touch even when the selected surface is aligned', async () => {
    const {scene, left, physical, frame, click, cleanup} = await setup();
    try {
      Object.assign(left, {inputSource: {hand: {}, handedness: 'left'}});
      vi.spyOn(scene, 'getNearFieldPoint').mockImplementation((source, target = new THREE.Vector3()) => source.getWorldPosition(target));
      left.position.set(0, 0, -2);
      physical.position.copy(left.position);
      physical.updateMatrixWorld(true);
      frame([{source: left, selected: false}], left.position);
      expect(scene.workspaceGestureOwners.size).toBe(0);
      frame([{source: left, selected: false}], new THREE.Vector3(3, 0, -2));
      expect(click).toHaveBeenCalledOnce();
    } finally { cleanup(); }
  });

  it.each([false, true])('starts a pair over ray-only UI with either hand first (%s)', async (reverse) => {
    const {scene, left, right, third, frame, click, cleanup} = await setup();
    try {
      for (const source of [left, right, third]) Object.assign(source, {inputSource: {hand: {}, handedness: 'left'}});
      vi.spyOn(scene, 'getNearFieldPoint').mockImplementation((source, target = new THREE.Vector3()) => source.getWorldPosition(target));
      left.position.set(-0.2, 0, -2);
      right.position.set(0.2, 0, -2);
      third.position.set(4, 0, 0);
      frame([{source: left, selected: false}, {source: right, selected: false}, {source: third, selected: false}]);
      const first = reverse ? right : left;
      frame([{source: left, selected: first === left}, {source: right, selected: first === right}, {source: third, selected: false}]);
      expect(scene.workspaceGestureOwners.get(first)?.kind).toBe('pending');
      frame([{source: left, selected: true}, {source: right, selected: true}, {source: third, selected: false}]);
      expect(scene.twoHandScaleController.isActive()).toBe(true);
      const scale = scene.getAssetRoot('mug').scale.x;
      right.position.x += 0.1;
      scene.twoHandScaleController.update();
      expect(scene.getAssetRoot('mug').scale.x).toBeGreaterThan(scale);
      frame([{source: left, selected: true}, {source: right, selected: true}, {source: third, selected: true}]);
      frame([{source: left, selected: true}, {source: right, selected: true}, {source: third, selected: false}]);
      expect(click).toHaveBeenCalledOnce();
      frame([{source: left, selected: false}, {source: right, selected: true}, {source: third, selected: false}]);
      expect(scene.workspaceGestureOwners.get(right)?.kind).toBe('spent');
      frame([{source: left, selected: false}, {source: right, selected: false}, {source: third, selected: false}]);
      expect(click).toHaveBeenCalledOnce();
      expect(scene.workspaceGestureOwners.size).toBe(0);
    } finally { cleanup(); }
  });

  it('cancels a pair on tracking loss and consumes the remaining release', async () => {
    const {scene, left, right, frame, interaction, click, cleanup} = await setup();
    try {
      for (const source of [left, right]) Object.assign(source, {inputSource: {hand: {}, handedness: 'left'}});
      vi.spyOn(scene, 'getNearFieldPoint').mockImplementation((source, target = new THREE.Vector3()) => source.getWorldPosition(target));
      left.position.set(-0.2, 0, -2);
      right.position.set(0.2, 0, -2);
      frame([{source: left, selected: true}, {source: right, selected: true}]);
      expect(scene.twoHandScaleController.isActive()).toBe(true);
      interaction.removeSource(left as unknown as Controller, 'source-lost');
      expect(scene.twoHandScaleController.isActive()).toBe(false);
      expect(scene.workspaceGestureOwners.get(right)?.kind).toBe('spent');
      frame([{source: right, selected: false}]);
      expect(scene.workspaceGestureOwners.size).toBe(0);
      expect(click).not.toHaveBeenCalled();
    } finally { cleanup(); }
  });
});

describe('SAM3D workspace gesture routing', () => {
  afterEach(() => {
    inputControllers.length = 0;
    vi.restoreAllMocks();
  });

  it('disables autoplay for workspace previews while preserving asset transforms', async () => {
    const {scene} = makeInteractionScene();
    const transform = new THREE.Matrix4().makeTranslation(1, 2, -3).toArray();
    const root = await scene.instantiateAssetRecord({
      assetId: 'cat', glbUrl: 'cat.glb', selections: [], viewMode: 'full', transformMatrix: transform,
    }, {setActive: false});
    expect(scene.assetPreviewModels.get('cat').options).toEqual({manipulation: false, autoplay: false});
    expect(readAuthoredAssetTransform(root)).toEqual(transform);
  });

  it('sets preview pointer ownership once and skips unrelated trees on mode changes', async () => {
    const {scene} = makeInteractionScene();
    await scene.instantiateAssetRecord({
      assetId: 'cat', glbUrl: 'cat.glb', selections: [], viewMode: 'full',
    }, {setActive: false});
    const preview = scene.getAssetPreviewModel('cat');
    preview.traverse((node: THREE.Object3D) => expect(node.xb?.pointerEvents).toBe('none'));
    const traverse = vi.spyOn(preview, 'traverse');
    scene.applyWorkspaceInteractionPolicy();
    expect(traverse).not.toHaveBeenCalled();
  });

  it('updates the selection summary without rerendering unrelated controls', () => {
    const {scene} = makeInteractionScene();
    scene.promptText = {text: ''};
    vi.clearAllMocks();
    const selections = [{nodePath: '/Mesh_0', vertexIndices: [1, 2, 3]}];
    scene.handleSelectionChanged('mug', selections, 3);
    expect(scene.getAssetRecord('mug').selections).toEqual(selections);
    expect(scene.promptText.text).toContain('Selection groups: 1');
    expect(scene.updateSelectionUi).not.toHaveBeenCalled();
    expect(scene.updateTransformUi).not.toHaveBeenCalled();
    expect(scene.updateUserFlowUi).not.toHaveBeenCalled();
  });

  it('fits indexed chooser miniatures to the drawn vertices of every instance', () => {
    const parent = new THREE.Group();
    const chooser = new WorkspaceAssetChooser(parent, 300);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute([
      0, 0, 0, 1, 0, 0, 0, 1, 0, 100, 0, 0,
    ], 3));
    geometry.setIndex([0, 1, 3, 0, 1, 2, 2, 1, 0]);
    geometry.setDrawRange(3, 6);
    const mesh = new THREE.InstancedMesh(geometry, new THREE.MeshBasicMaterial(), 2);
    mesh.setMatrixAt(1, new THREE.Matrix4().makeTranslation(3, 0, 0));
    chooser.addMiniature(parent, mesh, 0, 0, 1);
    const holder = parent.children[0];
    expect(holder.scale.x).toBeCloseTo(0.25);
    expect(holder.children[0].position.x).toBeCloseTo(-2);
    chooser.close();
  });

  it('keeps the XR line visible on misses and preserves hit and suppression feedback', () => {
    const {scene, left} = makeInteractionScene();
    const visual = new ControllerRayVisual();
    left.add(visual);
    vi.spyOn(core.renderer.xr, 'isPresenting', 'get').mockReturnValue(true);
    const uiHit = vi.spyOn(scene, 'findFirstValidUiIntersection').mockReturnValue(null);
    scene.assetInteractionController.updateHover(left);
    expect(scene.assetInteractionController.getHoveredAssetId(left)).toBe('mug');
    scene.updateXrUiRayVisibility();
    expect(visual.visible).toBe(true);
    expect(visual.scale.z).toBe(3.5);
    uiHit.mockReturnValue({distance: 1.2});
    scene.updateXrUiRayVisibility();
    expect(visual.scale.z).toBe(1.2);
    scene.claimWorkspaceSource(left, 'move');
    uiHit.mockReturnValue(null);
    scene.updateXrUiRayVisibility();
    expect(visual.visible).toBe(true);
    expect(visual.scale.z).toBe(3.5);
    scene.releaseWorkspaceSource(left);
    left.visible = false;
    scene.updateXrUiRayVisibility();
    expect(visual.visible).toBe(false);
  });

  it('marks the current mode and disables editing tabs in an empty workspace', () => {
    const scene = new Sam3dWorkspaceScene();
    const panel = addModeNavigation(scene);
    const card = scene.workspaceModeCard;
    const buttons = scene.workspaceModeButtons;
    expect(buttons.get('generate').ariaLabel).toBe('Generate, current mode');
    expect(buttons.get('segment').disabled).toBe(true);
    expect(buttons.get('compose').disabled).toBe(true);
    expect(scene.isUiTargetObject(buttons.get('generate'))).toBe(true);
    expect(card.parent).toBe(panel);

    scene.workspaceState.assets.push({assetId: 'mug'});
    scene.userFlowMode = 'segment';
    scene.updateWorkspaceModeNavigation();
    expect(buttons.get('segment').ariaLabel).toBe('Segment, current mode');
    expect(buttons.get('compose').disabled).toBe(false);

    scene.createAssetInteractionController();
    scene.assetChooser.open(['mug', 'other'], new Map(),
      new THREE.Ray(new THREE.Vector3(), new THREE.Vector3(0, 0, -1)));
    scene.updateWorkspaceModeNavigation();
    expect(panel.xb.pointerEvents).toBe('none');
    scene.assetChooser.close();
    expect(panel.xb.pointerEvents).toBe('auto');

    scene.workspaceModeTransition = {};
    scene.updateWorkspaceModeNavigation();
    expect(card.xb.pointerEvents).toBe('none');
    scene.workspaceModeTransition = null;
    scene.debugUiEnabled = true;
    scene.updateWorkspaceModeNavigation();
    expect(card.visible).toBe(false);
    expect(card.xb.interactionEnabled).toBe(false);
  });

  it('shows contextual actions for the committed asset and protects stale presses', () => {
    const {scene, left} = makeInteractionScene();
    scene.createSelectionController();
    scene.syncSelectionController();
    scene.assetToolbox = new WorkspaceAssetToolbox((action, assetId) =>
      scene.handleAssetToolboxAction(action, assetId)
    );
    scene.assetToolboxCard = scene.assetToolbox.card;
    scene.add(scene.assetToolboxCard);
    const toolbox = scene.assetToolbox;
    const press = (action: string) => {
      const button = toolbox.buttons.get(action);
      button.onObjectSelectStart({stopPropagation() {}, stopGlobalPropagation() {}});
      return () => button.onClick();
    };
    scene.userFlowMode = 'generate';
    scene.updateAssetToolbox();
    expect(toolbox.buttons.get('delete').style.display).toBe('flex');
    press('delete')();
    expect(toolbox.confirmation).toBe('remove');
    press('cancel')();
    scene.userFlowMode = 'segment';
    scene.updateAssetToolbox();
    expect(toolbox.title.text).toBe('Asset 1 / 2');
    expect(toolbox.buttons.get('paint').style.display).toBe('flex');
    expect(toolbox.buttons.get('duplicate').style.display).toBe('none');

    const release = press('paint');
    scene.setActiveAsset('other');
    scene.updateAssetToolbox();
    release();
    expect(scene.isSelectionMode).toBe(false);
    expect(toolbox.title.text).toBe('Asset 2 / 2');
    expect(toolbox.buttons.get('select').ariaLabel).toBe('Select, active');
    expect(toolbox.buttons.get('keep').style.display).toBe('none');
    expect(toolbox.radiusSlider.disabled).toBe(true);
    press('paint')();
    expect(scene.isSelectionMode).toBe(true);
    expect(toolbox.buttons.get('paint').ariaLabel).toBe('Paint, active');
    expect(toolbox.buttons.get('keep').style.display).toBe('flex');
    expect(toolbox.radiusSlider.disabled).toBe(false);
    press('paint')();
    expect(scene.isSelectionMode).toBe(true);
    press('keep')();
    expect(scene.selectionController.getPaintMode()).toBe('keep');
    expect(toolbox.buttons.get('keep').ariaLabel).toBe('+ Keep, active');
    expect(toolbox.buttons.get('keep').style.backgroundColor).toBe('#16a34a');
    press('drop')();
    expect(scene.selectionController.getPaintMode()).toBe('discard');
    expect(toolbox.buttons.get('drop').style.backgroundColor).toBe('#dc2626');
    press('select')();
    expect(scene.isSelectionMode).toBe(false);
    expect(toolbox.radiusSlider.disabled).toBe(true);
    expect(toolbox.buttons.get('chooseAsset').style.display).toBe('flex');
    press('paint')();

    const remove = vi.spyOn(scene, 'deleteActiveAssetFromWorkspace').mockImplementation(() => {});
    expect(toolbox.buttons.has('more')).toBe(false);
    expect(toolbox.buttons.get('preview').style.display).toBe('flex');
    expect(toolbox.buttons.get('hand').style.display).toBe('none');
    expect(toolbox.buttons.get('chooseAsset').style.display).toBe('none');
    expect(toolbox.buttons.get('resetSegmentation').style.display).toBe('flex');
    expect(toolbox.buttons.get('resetSegmentation').disabled).toBe(true);
    expect(toolbox.buttons.get('delete').style.display).toBe('none');
    press('select')();
    expect(scene.isSelectionMode).toBe(false);
    expect(toolbox.title.text).toBe('Asset 2 / 2');
    expect(toolbox.buttons.get('resetSegmentation').style.display).toBe('none');
    expect(toolbox.buttons.get('delete').style.display).toBe('flex');
    press('delete')();
    expect(toolbox.title.text).toBe('Remove Asset 2 / 2?');
    expect(toolbox.confirmationText.text).toBe('Remove this workspace instance.');
    expect(remove).not.toHaveBeenCalled();
    press('cancel')();
    press('delete')();
    press('confirmDelete')();
    expect(remove).toHaveBeenCalledOnce();

    scene.assetInteractionController.updateHover(left, {blocked: true});
    scene.updateAssetToolbox();
    expect(toolbox.assetId).toBe('other');

    const chooser = scene.assetChooser;
    expect(chooser.open(['mug', 'other'], scene.assetInteractionController.assets,
      new THREE.Ray(new THREE.Vector3(), new THREE.Vector3(0, 0, -1)))).toBe(true);
    // Opening and closing update the toolbox immediately, before the next frame.
    expect(toolbox.card.visible).toBe(false);
    expect(toolbox.card.xb.pointerEvents).toBe('none');
    scene.updateAssetToolbox();
    expect(toolbox.card.xb.pointerEvents).toBe('none');
    press('delete')();
    expect(toolbox.confirmation).toBe(null);
    chooser.close();
    expect(toolbox.card.visible).toBe(true);
    scene.updateAssetToolbox();
    expect(toolbox.card.xb.pointerEvents).toBe('auto');

    scene.workspaceModeTransition = {};
    scene.updateAssetToolbox();
    expect(toolbox.card.xb.pointerEvents).toBe('none');
    expect(toolbox.card.xb.interactionEnabled).toBe(false);
    press('delete')();
    expect(toolbox.confirmation).toBe(null);
    scene.workspaceModeTransition = null;
    scene.activeAssetId = null;
    scene.updateAssetToolbox();
    expect(toolbox.card.visible).toBe(false);
    toolbox.dispose();
  });

  it('uses Paint toolbox undo and redo to refresh the active preview and snapshot', () => {
    const {scene, asset} = makeInteractionScene();
    scene.createSelectionController();
    scene.syncSelectionController();
    scene.userFlowMode = 'segment';
    scene.assetToolbox = new WorkspaceAssetToolbox((action, id) =>
      scene.handleAssetToolboxAction(action, id));
    scene.add(scene.assetToolbox.card);
    scene.toggleSculptMode();
    scene.updateAssetToolbox();
    const toolbox = scene.assetToolbox;
    const press = (action: string) => {
      const button = toolbox.buttons.get(action);
      button.onObjectSelectStart({stopPropagation() {}, stopGlobalPropagation() {}});
      button.onClick();
    };
    expect(toolbox.buttons.get('undo').style.display).toBe('flex');
    expect(toolbox.buttons.get('undo').disabled).toBe(true);
    expect(toolbox.buttons.get('redo').disabled).toBe(true);
    const brush = scene.selectionController;
    vi.spyOn(brush, 'sampleDrawFromSource').mockImplementation(() => {});
    const source = makeScaleSource(0);
    const event = {source: {controller: source}, reason: 'released'};
    brush.onSelectStart(event);
    brush.strokeWorldPoints = [asset.mesh.localToWorld(new THREE.Vector3(0.2, 0.2, 0.2))];
    brush.onSelectEnd(event);
    const edited = structuredClone(scene.getAssetRecord('mug').selections);
    const pose = scene.buildWorkspaceSnapshot().assets[0].transformMatrix;
    expect(edited.length).toBeGreaterThan(0);
    expect(scene.assetDerivedViews.has('mug')).toBe(true);
    expect(toolbox.buttons.get('undo').disabled).toBe(false);
    press('undo');
    expect(scene.getAssetRecord('mug').selections).toEqual([]);
    expect(scene.assetDerivedViews.has('mug')).toBe(false);
    expect(toolbox.buttons.get('redo').disabled).toBe(false);
    press('redo');
    expect(scene.buildWorkspaceSnapshot().assets[0].selections).toEqual(edited);
    expect(scene.buildWorkspaceSnapshot().assets[0].transformMatrix).toEqual(pose);
    expect(scene.assetDerivedViews.has('mug')).toBe(true);
    const pendingUndo = toolbox.buttons.get('undo');
    pendingUndo.onObjectSelectStart({stopPropagation() {}, stopGlobalPropagation() {}});
    brush.onSelectStart(event);
    brush.strokeWorldPoints = [asset.mesh.localToWorld(new THREE.Vector3(0.2, 0.2, -0.2))];
    brush.onSelectEnd(event);
    const secondEdit = structuredClone(scene.getAssetRecord('mug').selections);
    pendingUndo.onClick();
    expect(scene.getAssetRecord('mug').selections).toEqual(secondEdit);
    press('undo');
    expect(scene.getAssetRecord('mug').selections).toEqual(edited);
    scene.setActiveAsset('other');
    scene.updateAssetToolbox();
    expect(toolbox.buttons.get('undo').disabled).toBe(true);
    scene.setActiveAsset('mug');
    scene.updateAssetToolbox();
    expect(toolbox.buttons.get('undo').disabled).toBe(false);
    scene.removeAssetInstance('mug');
    expect(brush.hasTarget()).toBe(false);
    expect(brush.meshMetaByNodePath.size).toBe(0);
    expect(scene.assetDerivedViews.has('mug')).toBe(false);
    expect(scene.segmentationHistory.getStatus('mug').canUndo).toBe(false);
    toolbox.dispose();
  });

  it('keeps redo through mode and XR changes and discards them on reload', async () => {
    const {scene, asset} = makeInteractionScene();
    scene.createSelectionController();
    scene.syncSelectionController();
    const brush = scene.selectionController;
    const path = asset.mesh.userData.selectionNodePath;
    const edited = [{nodePath: path, vertexIndices: [0, 1, 2], proximity: brush.proximity}];
    brush.applySelections(edited);
    brush.clearSelection();
    brush.moveSegmentationHistory('undo');
    const pose = scene.buildWorkspaceSnapshot().assets[0].transformMatrix;
    vi.spyOn(scene, 'saveUserFlowWorkspaceOverwrite').mockResolvedValue({});
    for (const mode of ['segment', 'compose', 'generate', 'segment']) {
      await scene.switchWorkspaceMode(mode);
      expect(scene.userFlowMode).toBe(mode);
      expect(brush.exportSelections()).toEqual(edited);
      expect(scene.segmentationHistory.getStatus('mug').canRedo).toBe(true);
    }
    scene.onXRSessionEnded();
    scene.onXRSessionStarted();
    expect(brush.moveSegmentationHistory('redo')).toBe(true);
    expect(brush.exportSelections()).toEqual([]);
    expect(brush.moveSegmentationHistory('undo')).toBe(true);
    const workspace = scene.buildWorkspaceSnapshot();
    expect(workspace.assets[0].transformMatrix).toEqual(pose);
    expect(workspace.assets[0].selections).toEqual(edited);
    vi.spyOn(scene.apiClient, 'loadWorkspace').mockResolvedValue({workspace});
    await scene.loadWorkspace();
    expect(scene.segmentationHistory.estimatedBytes).toBe(0);
    expect(scene.getAssetRecord('mug').selections).toEqual(edited);
  });

  it('duplicates an edited mask without sharing its vertices or history', async () => {
    const {scene, asset} = makeInteractionScene();
    scene.createSelectionController();
    scene.syncSelectionController();
    const brush = scene.selectionController;
    brush.applySelections([{nodePath: asset.mesh.userData.selectionNodePath, vertexIndices: [0, 1, 2]}]);
    brush.clearSelection();
    brush.moveSegmentationHistory('undo');
    const original = scene.getAssetRecord('mug');
    await scene.duplicateActiveAsset();
    const copy = scene.getAssetRecord(scene.activeAssetId);
    expect(copy.assetId).not.toBe('mug');
    expect(copy.selections).toEqual(original.selections);
    copy.selections[0].vertexIndices.pop();
    expect(original.selections[0].vertexIndices).toEqual([0, 1, 2]);
    expect(scene.segmentationHistory.getStatus(copy.assetId).estimatedBytes).toBe(0);
    scene.deleteActiveAssetFromWorkspace();
    expect(scene.segmentationHistory.getStatus('mug').canRedo).toBe(true);
  });

  it('releases every replaced preview without disposing source buffers or editing the mask', () => {
    const {scene, asset} = makeInteractionScene();
    scene.createSelectionController();
    scene.syncSelectionController();
    const brush = scene.selectionController;
    brush.applySelections([{nodePath: asset.mesh.userData.selectionNodePath, vertexIndices: [0, 1, 2, 3]}]);
    const mask = brush.exportSelections();
    const sourceDispose = vi.spyOn(asset.mesh.geometry, 'dispose');
    for (let i = 0; i < 12; i++) {
      const previous = scene.assetDerivedViews.get('mug');
      const mesh = previous.children[0];
      const dispose = vi.spyOn(mesh.geometry, 'dispose');
      const materials = [mesh.material].flat().map(material => vi.spyOn(material, 'dispose'));
      scene.toggleActiveAssetViewMode();
      expect(previous.parent).toBeNull();
      expect(dispose).toHaveBeenCalledOnce();
      for (const spy of materials) expect(spy).toHaveBeenCalledOnce();
      expect(scene.assetDerivedViews.size).toBe(1);
      expect(brush.exportSelections()).toEqual(mask);
      expect(scene.getAssetRecord('mug').selections).toEqual(mask);
    }
    expect(sourceDispose).not.toHaveBeenCalled();
  });

  it('confirms segmentation reset and invalidates confirmations when the asset changes', () => {
    const {scene, asset} = makeInteractionScene();
    scene.createSelectionController();
    scene.syncSelectionController();
    scene.userFlowMode = 'segment';
    scene.assetToolbox = new WorkspaceAssetToolbox((action, id) =>
      scene.handleAssetToolboxAction(action, id));
    scene.add(scene.assetToolbox.card);
    const toolbox = scene.assetToolbox;
    const press = (action: string) => {
      const button = toolbox.buttons.get(action);
      button.onObjectSelectStart({stopPropagation() {}, stopGlobalPropagation() {}});
      button.onClick();
    };
    scene.updateAssetToolbox();
    press('paint');
    const brush = scene.selectionController;
    vi.spyOn(brush, 'sampleDrawFromSource').mockImplementation(() => {});
    const event = {source: {controller: makeScaleSource(0)}, reason: 'released'};
    brush.onSelectStart(event);
    brush.strokeWorldPoints = [asset.mesh.localToWorld(new THREE.Vector3(0.2, 0.2, 0.2))];
    brush.onSelectEnd(event);
    const edited = structuredClone(scene.getAssetRecord('mug').selections);
    const pose = scene.buildWorkspaceSnapshot().assets[0].transformMatrix;
    expect(scene.isSelectionMode).toBe(true);
    expect(toolbox.buttons.get('resetSegmentation').style.display).toBe('flex');
    expect(toolbox.buttons.get('delete').style.display).toBe('none');
    expect(toolbox.buttons.get('resetSegmentation').disabled).toBe(false);
    brush.onSelectStart(event);
    expect(brush.isPinching).toBe(true);
    press('resetSegmentation');
    expect(toolbox.confirmation).toBeNull();
    brush.cancelStroke();
    press('resetSegmentation');
    expect(toolbox.confirmationText.text).toContain('Pose stays unchanged');
    press('cancel');
    expect(scene.getAssetRecord('mug').selections).toEqual(edited);
    press('resetSegmentation');
    const gesture = makeScaleSource(0);
    scene.claimWorkspaceSource(gesture, 'move');
    expect(toolbox.confirmation).toBe(null);
    scene.releaseWorkspaceSource(gesture);
    press('resetSegmentation');
    const confirm = toolbox.buttons.get('confirmResetSegmentation');
    confirm.onObjectSelectStart({stopPropagation() {}, stopGlobalPropagation() {}});
    scene.setActiveAsset('other');
    scene.updateAssetToolbox();
    confirm.onClick();
    expect(scene.getAssetRecord('mug').selections).toEqual(edited);
    expect(toolbox.confirmation).toBe(null);
    scene.setActiveAsset('mug');
    scene.updateAssetToolbox();
    press('resetSegmentation');
    press('confirmResetSegmentation');
    expect(scene.getAssetRecord('mug').selections).toEqual([]);
    expect(scene.buildWorkspaceSnapshot().assets[0].transformMatrix).toEqual(pose);
    press('paint');
    press('undo');
    expect(scene.getAssetRecord('mug').selections).toEqual(edited);
    toolbox.dispose();
  });

  it('requires a separate confirmation for catalog and legacy mesh removal', () => {
    const {scene} = makeInteractionScene();
    scene.apiClient.useBackend = true;
    scene.catalogItems = [{assetId: 'catalog-a'}, {assetId: 'catalog-b'}];
    scene.workspaceCatalogItems = [{workspaceId: 'ws-a'}];
    const deleteAsset = vi.spyOn(scene, 'deleteSelectedCatalogAsset').mockResolvedValue();
    const deleteWorkspace = vi.spyOn(scene, 'deleteSelectedWorkspaceCatalogItem').mockResolvedValue();
    const removeMesh = vi.spyOn(scene, 'deleteActiveAssetFromWorkspace').mockImplementation(() => {});
    const confirmButton = {userData: {}, onObjectSelectStart: vi.fn()};
    scene.trackConfirmationPress(confirmButton);
    confirmButton.onObjectSelectStart({});
    expect(scene.requestLegacyRemoval('asset')).toBe(true);
    expect(deleteAsset).not.toHaveBeenCalled();
    expect(scene.confirmLegacyRemoval('asset', confirmButton)).toBe(false);
    scene.catalogIndex = 1;
    expect(scene.confirmLegacyRemoval('asset')).toBe(false);
    scene.cancelLegacyRemoval();
    scene.requestLegacyRemoval('asset');
    expect(scene.confirmLegacyRemoval('asset')).toBe(true);
    expect(deleteAsset).toHaveBeenCalledOnce();
    scene.requestLegacyRemoval('workspace');
    scene.cancelLegacyRemoval();
    expect(deleteWorkspace).not.toHaveBeenCalled();
    scene.requestLegacyRemoval('workspace');
    expect(scene.confirmLegacyRemoval('workspace')).toBe(true);
    expect(deleteWorkspace).toHaveBeenCalledOnce();
    scene.baselineUiEnabled = true;
    scene.nanobananaFlowMode = '3d';
    scene.requestLegacyRemoval('mesh');
    scene.setActiveAsset('other');
    expect(scene.confirmLegacyRemoval('mesh')).toBe(false);
    expect(removeMesh).not.toHaveBeenCalled();
    scene.requestLegacyRemoval('mesh');
    expect(scene.confirmLegacyRemoval('mesh')).toBe(true);
    expect(removeMesh).toHaveBeenCalledOnce();
  });

  it('confirms debug segmentation reset and rejects a stale confirmation press', () => {
    const {scene, asset} = makeInteractionScene();
    scene.createSelectionController();
    scene.syncSelectionController();
    const brush = scene.selectionController;
    brush.applySelections([{nodePath: asset.mesh.userData.selectionNodePath, vertexIndices: [0, 1, 2]}]);
    const edited = structuredClone(scene.getAssetRecord('mug').selections);
    const button = {userData: {}, onObjectSelectStart: vi.fn()};
    scene.trackConfirmationPress(button);
    button.onObjectSelectStart({});
    scene.requestDebugSegmentationReset();
    scene.confirmDebugSegmentationReset(button);
    expect(scene.getAssetRecord('mug').selections).toEqual(edited);
    scene.cancelDebugSegmentationReset();
    expect(scene.debugResetConfirmationAssetId).toBe(null);
    scene.requestDebugSegmentationReset();
    button.onObjectSelectStart({});
    scene.confirmDebugSegmentationReset(button);
    expect(scene.getAssetRecord('mug').selections).toEqual([]);
    expect(brush.moveSegmentationHistory('undo')).toBe(true);
    expect(scene.getAssetRecord('mug').selections).toEqual(edited);
  });

  it('places new assets in front of the viewer and arranges later assets to the right', () => {
    const {scene} = makeInteractionScene();
    const camera = core.camera;
    const position = camera.position.clone();
    const quaternion = camera.quaternion.clone();
    try {
      camera.position.set(2, 1.6, 3);
      camera.rotation.set(0, 0, 0);
      camera.updateMatrixWorld(true);
      const first = scene.getDefaultPlacementForIndex(0);
      const second = scene.getDefaultPlacementForIndex(1);
      expect(first.x).toBeCloseTo(2);
      expect(first.y).toBeCloseTo(0.78);
      expect(first.z).toBeCloseTo(1.9);
      expect(second.x).toBeCloseTo(first.x + 0.32);
      expect(second.z).toBeCloseTo(first.z);

      camera.rotation.y = Math.PI / 2;
      camera.updateMatrixWorld(true);
      const turned = scene.getDefaultPlacementForIndex(0);
      expect(turned.x).toBeCloseTo(0.9);
      expect(turned.z).toBeCloseTo(3);
    } finally {
      camera.position.copy(position);
      camera.quaternion.copy(quaternion);
      camera.updateMatrixWorld(true);
    }
  });

  it('positions the toolbox in world space and holds it during a UI press', () => {
    const {scene, asset, left} = makeInteractionScene();
    scene.assetToolbox = new WorkspaceAssetToolbox(() => {});
    scene.assetToolboxCard = scene.assetToolbox.card;
    scene.add(scene.assetToolboxCard);
    scene.transformGizmoController.setEnabled(false);
    scene.toolboxPlacement.refreshAsset('mug', asset.root, asset.content);
    scene.updateAssetToolbox();
    scene.updateToolboxPlacement();
    expect(scene.assetToolboxCard.visible).toBe(true);
    const initial = scene.assetToolboxCard.position.clone();
    const button = scene.assetToolbox.buttons.get('select');
    const event = {source: {controller: left}, stopPropagation() {}, stopGlobalPropagation() {}};
    button.onObjectSelectStart(event);
    asset.root.position.x += 0.2;
    scene.updateToolboxPlacement();
    expect(scene.assetToolboxCard.position.equals(initial)).toBe(true);
    button.onObjectSelectEnd(event);
    scene.updateToolboxPlacement();
    expect(scene.assetToolboxCard.position.equals(initial)).toBe(false);

    button.onObjectSelectStart(event);
    left.visible = false;
    scene.update(16);
    expect(scene.assetToolbox.interactingSources.has(left)).toBe(false);

    vi.spyOn(core.renderer.xr, 'isPresenting', 'get').mockReturnValue(true);
    scene.updateToolboxPlacement({getViewerPose: () => null});
    expect(scene.assetToolboxCard.visible).toBe(false);
    const viewer = new THREE.Matrix4().makeRotationY(Math.PI / 2);
    const frame = {getViewerPose: () => ({transform: {matrix: viewer.elements}})};
    scene.updateToolboxPlacement(frame);
    expect(scene.assetToolboxCard.visible).toBe(false);
    expect(scene.activeAssetId).toBe('mug');
    viewer.identity();
    scene.updateToolboxPlacement(frame);
    expect(scene.assetToolboxCard.visible).toBe(true);

    scene.assetToolbox.dispose();
  });

  it('switches directly between modes while preserving active selection, masks and chosen previews', async () => {
    const {scene, asset} = makeInteractionScene();
    vi.spyOn(scene, 'saveUserFlowWorkspaceOverwrite').mockResolvedValue({});
    const mask = [{nodePath: '/Mesh_0', vertexIndices: [0, 1, 2]}];
    scene.getAssetRecord('other').selections = mask;
    scene.getAssetRecord('other').viewMode = 'full';
    asset.root.position.x = 0.5;
    const pose = scene.buildWorkspaceSnapshot().assets[0].transformMatrix;
    scene.setActiveAsset('other');

    await scene.switchWorkspaceMode('compose');
    expect(scene.userFlowMode).toBe('compose');
    await scene.switchWorkspaceMode('segment');
    expect(scene.userFlowMode).toBe('segment');
    expect(scene.getAssetRecord('mug').viewMode).toBe('kept-only');
    scene.setAssetViewMode('mug', 'full');
    await scene.switchWorkspaceMode('generate');
    expect(scene.userFlowMode).toBe('generate');
    await scene.switchWorkspaceMode('segment');

    expect(scene.activeAssetId).toBe('other');
    expect(scene.getAssetRecord('other').selections).toEqual(mask);
    expect(scene.getAssetRecord('other').viewMode).toBe('full');
    expect(scene.getAssetRecord('mug').viewMode).toBe('full');
    expect(scene.buildWorkspaceSnapshot().assets[0].transformMatrix).toEqual(pose);
  });

  it('keeps the previous mode until save completes and handles a failed save or stale workspace', async () => {
    const {scene} = makeInteractionScene();
    addModeNavigation(scene);
    let finishSave!: (value: object) => void;
    const save = vi.spyOn(scene, 'saveUserFlowWorkspaceOverwrite').mockImplementation(
      () => new Promise((resolve) => { finishSave = resolve; })
    );
    const transition = scene.switchWorkspaceMode('segment');
    await scene.switchWorkspaceMode('compose');
    expect(save).toHaveBeenCalledOnce();
    expect(scene.workspaceModeButtons.get('segment').disabled).toBe(true);
    expect(scene.userFlowMode).toBe('generate');
    finishSave({error: 'Save failed'});
    await transition;
    expect(scene.userFlowMode).toBe('generate');
    expect(scene.workspaceModeButtons.get('segment').disabled).toBe(false);

    const staleTransition = scene.switchWorkspaceMode('compose');
    scene.workspaceState = scene.createEmptyWorkspaceState();
    finishSave({});
    await staleTransition;
    expect(scene.userFlowMode).toBe('generate');
    expect(scene.workspaceModeButtons.get('compose').disabled).toBe(true);
  });

  it('shows the UI reticle at the current hit and clears it on misses or tracking loss', () => {
    const {scene, left} = makeInteractionScene();
    const reticle = new Reticle();
    Object.assign(left, {reticle});
    vi.spyOn(core.renderer.xr, 'isPresenting', 'get').mockReturnValue(true);
    const object = new THREE.Group();
    const point = new THREE.Vector3(0.2, 1, -1);
    const uiHit = vi.spyOn(scene, 'findFirstValidUiIntersection').mockReturnValue({
      object, point, distance: 1,
    });
    scene.updateXrUiRayVisibility();
    expect(reticle.visible).toBe(true);
    expect(reticle.position.toArray()).toEqual(point.toArray());

    point.x += 0.1;
    scene.updateXrUiRayVisibility();
    expect(reticle.position.toArray()).toEqual(point.toArray());
    uiHit.mockReturnValueOnce(null);
    scene.updateXrUiRayVisibility();
    expect(reticle.visible).toBe(false);
    scene.updateXrUiRayVisibility();
    expect(reticle.visible).toBe(true);
    left.visible = false;
    scene.updateXrUiRayVisibility();
    expect(reticle.visible).toBe(false);
    expect(reticle.targetObject).toBeUndefined();
    reticle.dispose();
  });

  it('shows the reticle over card backgrounds when changing screens', () => {
    const {scene, left} = makeInteractionScene();
    const reticle = new Reticle();
    Object.assign(left, {reticle});
    left.position.set(0.1, 0, 0);
    vi.spyOn(core.renderer.xr, 'isPresenting', 'get').mockReturnValue(true);
    const makePanel = (z: number) => {
      const panel = Object.assign(new THREE.Group(), {size: {width: 0.6, height: 0.8}});
      panel.position.z = z;
      return panel;
    };
    scene.userFlowPanel = makePanel(-1);
    scene.mainPanel = makePanel(-0.8);
    scene.mainPanel.visible = false;
    scene.add(scene.userFlowPanel, scene.mainPanel);
    for (const mode of ['generate', 'segment', 'compose']) {
      scene.userFlowMode = mode;
      scene.updateXrUiRayVisibility();
      expect(reticle.visible).toBe(true);
      expect(reticle.targetObject).toBe(scene.userFlowPanel);
      expect(reticle.position.toArray()).toEqual([0.1, 0, -1]);
    }
    scene.userFlowPanel.visible = false;
    scene.mainPanel.visible = true;
    scene.updateXrUiRayVisibility();
    expect(reticle.targetObject).toBe(scene.mainPanel);
    left.position.x = 0.4;
    scene.updateXrUiRayVisibility();
    expect(reticle.visible).toBe(false);
    reticle.dispose();
  });

  it('lands the pointer dot on chooser tiles and background, and clears it on a miss', () => {
    const {scene, left} = makeInteractionScene();
    const reticle = new Reticle();
    const line = new ControllerRayVisual();
    Object.assign(left, {reticle});
    left.add(line);
    left.position.set(0, 0, 0);
    vi.spyOn(core.renderer.xr, 'isPresenting', 'get').mockReturnValue(true);
    const chooser = scene.assetChooser;
    chooser.open(['mug', 'other'], scene.assetInteractionController.assets,
      new THREE.Ray(new THREE.Vector3(), new THREE.Vector3(0, 0, -1)));
    const tile = chooser.targets[1];
    const direction = tile.getWorldPosition(new THREE.Vector3()).normalize();
    left.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, -1), direction);
    scene.updateXrUiRayVisibility();
    expect(reticle.visible).toBe(true);
    expect(reticle.targetObject).toBe(tile);
    expect(reticle.position.distanceTo(reticle.intersection!.point)).toBeCloseTo(0);
    expect(line.scale.z).toBeCloseTo(reticle.intersection!.distance);

    left.quaternion.identity();
    scene.updateXrUiRayVisibility();
    expect(reticle.visible).toBe(true);
    expect(reticle.targetObject).toBe(chooser.panel);

    left.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, -1), new THREE.Vector3(1, 0, -1).normalize());
    scene.updateXrUiRayVisibility();
    expect(reticle.visible).toBe(false);
    expect(reticle.targetObject).toBeUndefined();
    expect(line.scale.z).toBe(3.5);
    chooser.close();
    reticle.dispose();
  });

  it('places the interface from the first valid headset pose and anchors it there', () => {
    const {scene} = makeInteractionScene();
    const panel = addModeNavigation(scene);
    panel.position.set(0, 1.6, -0.82);
    scene.captureInitialUiTransform('userFlowPanel', panel);
    const navigation = scene.workspaceModeCard;
    expect(navigation.parent).toBe(panel);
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
    expect(navigation.getWorldPosition(new THREE.Vector3()).distanceTo(panel.position)).toBeCloseTo(0, 8);

    pose.identity().setPosition(-2, 1.5, 1);
    scene.update(0, frame);
    expect(panel.position.distanceTo(new THREE.Vector3(2.82, 1.8, 3))).toBeCloseTo(0, 8);

    scene.onXRSessionEnded();
    expect(navigation.getWorldPosition(new THREE.Vector3()).toArray()).toEqual(panel.position.toArray());
    expect(panel.position.toArray()).toEqual([0, 1.6, -0.82]);
    scene.update(0, frame);
    expect(panel.position.toArray()).toEqual([0, 1.6, -0.82]);
    scene.onXRSessionStarted();
    scene.update(0, frame);
    expect(panel.position.distanceTo(new THREE.Vector3(-2, 1.5, 0.18))).toBeCloseTo(0, 8);
  });

  it('clears source ownership when the XR session ends', () => {
    const {scene, left} = makeInteractionScene();
    const panel = scene.userFlowPanel = Object.assign(new THREE.Group(), {draggable: true});
    scene.claimWorkspaceSource(left, 'move');
    scene.onXRSessionEnded();
    expect(scene.workspaceGestureOwners.size).toBe(0);
    expect(panel.draggable).toBe(true);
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

  it('keeps a nearby first pinch eligible for a click until a valid pair starts', () => {
    const {scene, left, right, start, end} = makeInteractionScene();
    const picker = scene.assetInteractionController;
    picker.hoveredByController.set(left, 'other');
    start(left);
    expect(scene.twoHandScaleClaims.has(left)).toBe(true);
    expect(picker.selectionCandidates.has(left)).toBe(true);
    expect(scene.twoHandScaleController.isActive()).toBe(false);
    end(left);
    expect(scene.activeAssetId).toBe('other');

    scene.setActiveAsset('mug');
    picker.hoveredByController.set(left, 'other');
    picker.hoveredByController.set(right, 'mug');
    start(left);
    start(right);
    expect(scene.twoHandScaleController.isActive()).toBe(true);
    expect(picker.selectionCandidates.size).toBe(0);
    end(left);
    end(right);
    expect(scene.activeAssetId).toBe('mug');
  });

  it('opens and selects from the chooser through scene gesture routing', () => {
    const {scene, left, start, end} = makeInteractionScene();
    const other = scene.getAssetPreviewModel('other').children[0];
    other.position.z = -2.5;
    left.position.set(0, 0, 0);
    scene.assetInteractionController.updateHover(left);
    start(left);
    end(left);
    expect(scene.assetChooser.group).toBeTruthy();
    expect(scene.activeAssetId).toBe('mug');
    const tile = scene.assetChooser.targets[1];
    const direction = tile.getWorldPosition(new THREE.Vector3()).normalize();
    left.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, -1), direction);
    start(left);
    end(left);
    expect(scene.assetChooser.group).toBeNull();
    expect(scene.activeAssetId).toBe('other');

    scene.assetChooser.open(['mug', 'other'], scene.assetInteractionController.assets,
      new THREE.Ray(new THREE.Vector3(), new THREE.Vector3(0, 0, -1)));
    const cancel = scene.assetChooser.targets[2];
    const cancelDirection = cancel.getWorldPosition(new THREE.Vector3()).normalize();
    left.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, -1), cancelDirection);
    start(left);
    end(left);
    expect(scene.assetChooser.group).toBeNull();
    expect(scene.activeAssetId).toBe('other');
  });

  it('acquires the sphere from physical contact without reserving a larger margin', () => {
    const {scene, left, start, end} = makeInteractionScene();
    const gizmo = scene.transformGizmoController;
    vi.spyOn(core.renderer.xr, 'isPresenting', 'get').mockReturnValue(true);
    gizmo.root.getWorldPosition(left.position);
    start(left);
    expect(gizmo.isInteracting()).toBe(true);
    expect(scene.workspaceGestureOwners.get(left)?.kind).toBe('move');
    end(left);
    expect(gizmo.isInteracting()).toBe(false);
    expect(scene.workspaceGestureOwners.has(left)).toBe(false);
  });

  it('blocks other workspace controls while the chooser is open and preserves selection on close', () => {
    const {scene, left, start, end} = makeInteractionScene();
    const panel = new THREE.Group();
    panel.xb = {pointerEvents: 'auto'};
    panel.userData.isWorkspaceUiRoot = true;
    scene.add(panel);
    const picker = scene.assetInteractionController;
    const ray = picker.rayFromController(left);
    scene.assetChooser.open(['mug', 'other'], picker.assets, ray);
    expect(panel.xb.pointerEvents).toBe('none');
    expect(scene.assetChooser.group.userData.xrblocksOverlay).toBe(true);
    start(left, panel);
    end(left);
    expect(scene.assetChooser.group).toBeTruthy();
    expect(scene.activeAssetId).toBe('mug');
    const close = scene.assetChooser.targets.at(-1);
    const direction = close.getWorldPosition(new THREE.Vector3()).sub(left.position).normalize();
    left.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, -1), direction);
    start(left);
    end(left);
    expect(scene.assetChooser.group).toBeNull();
    expect(scene.activeAssetId).toBe('mug');
    expect(panel.xb.pointerEvents).toBe('auto');
  });

  it('keeps clicks available when a nearby pair cannot start', () => {
    const {scene, left, right, start, end} = makeInteractionScene();
    right.position.copy(left.position);
    const picker = scene.assetInteractionController;
    picker.hoveredByController.set(left, 'other');
    picker.hoveredByController.set(right, 'mug');
    start(left);
    start(right);
    expect(scene.twoHandScaleController.isActive()).toBe(false);
    expect(scene.twoHandScaleClaims.size).toBe(0);
    expect(picker.selectionCandidates.has(left)).toBe(true);
    expect(picker.selectionCandidates.has(right)).toBe(true);
    end(left);
    expect(scene.activeAssetId).toBe('other');
    end(right);
    expect(scene.twoHandScaleController.isActive()).toBe(false);
  });

  it('commits a nearby click when the held flag clears before selectend', () => {
    const {scene, left, start, end} = makeInteractionScene();
    const picker = scene.assetInteractionController;
    const other = scene.getAssetPreviewModel('other').children[0];
    other.position.set(-0.35, 0, -2.32);
    left.position.x = -0.28;
    expect(picker.updateHover(left)).toBe('other');
    start(left);
    expect(scene.twoHandScaleClaims.has(left)).toBe(true);
    left.userData.selected = false;
    scene.update();
    expect(scene.twoHandScaleClaims.has(left)).toBe(false);
    expect(picker.selectionCandidates.get(left)?.assetId).toBe('other');
    end(left);
    expect(scene.activeAssetId).toBe('other');
  });

  it('lets a nearby ray click through the translation sphere grab margin', () => {
    const {scene, left, start, end} = makeInteractionScene();
    const picker = scene.assetInteractionController;
    vi.spyOn(core.renderer.xr, 'isPresenting', 'get').mockReturnValue(true);
    const gizmo = scene.transformGizmoController;
    const other = scene.getAssetPreviewModel('other').children[0];
    scene.getAssetRoot('mug').position.x = -0.5;
    other.position.set(0.38, 0, -2.15);
    gizmo.root.updateWorldMatrix(true, true);
    left.position.copy(gizmo.root.localToWorld(new THREE.Vector3(0.17, 0, 0)));
    const direction = other.getWorldPosition(new THREE.Vector3()).sub(left.position).normalize();
    left.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, -1), direction);
    expect(gizmo.findHandleByContact(left.getWorldPosition(new THREE.Vector3()))).toBeNull();
    expect(picker.updateHover(left)).toBe('other');
    start(left);
    expect(gizmo.isInteracting()).toBe(false);
    expect(scene.workspaceGestureOwners.has(left)).toBe(false);
    end(left);
    expect(scene.activeAssetId).toBe('other');
  });

  it('does not query or highlight asset selection while painting', () => {
    const {scene, left, start, end} = makeInteractionScene();
    const picker = scene.assetInteractionController;
    scene.getAssetPreviewModel('other').position.x = 1;
    left.position.set(0, 0, 0);
    expect(picker.updateHover(left)).toBe('mug');
    const paint = {
      getDrawMode: () => true, onSelectStart: vi.fn(), onSelectEnd: vi.fn(), cancelStroke: vi.fn(),
      strokeWorldPoints: [new THREE.Vector3(), new THREE.Vector3(0.03, 0, 0)],
    };
    scene.selectionController = paint;
    scene.isSelectionMode = true;
    start(left);
    end(left);
    expect(paint.onSelectStart).toHaveBeenCalledOnce();
    expect(paint.onSelectEnd).toHaveBeenCalledOnce();
    expect(scene.activeAssetId).toBe('mug');
    const hover = vi.spyOn(picker, 'updateHover');
    const begin = vi.spyOn(picker, 'beginSelection');
    scene.updateAssetHover();
    expect(hover).not.toHaveBeenCalled();
    expect(picker.getHoveredAssetId(left)).toBeNull();
    expect(begin).not.toHaveBeenCalled();
  });

  it('treats a stationary pinch on the active asset as a paint stroke', () => {
    const {scene, left, start, end} = makeInteractionScene();
    const picker = scene.assetInteractionController;
    const paint = {
      getDrawMode: () => true, onSelectStart: vi.fn(), onSelectEnd: vi.fn(), cancelStroke: vi.fn(),
      strokeWorldPoints: [new THREE.Vector3()],
    };
    scene.selectionController = paint;
    scene.isSelectionMode = true;
    left.position.set(0, 0, 0);
    scene.updateAssetHover();
    expect(picker.getHoveredAssetId(left)).toBeNull();
    start(left);
    end(left);
    expect(paint.onSelectStart).toHaveBeenCalledOnce();
    expect(paint.onSelectEnd).toHaveBeenCalledOnce();
    expect(picker.selectionCandidates.size).toBe(0);
    expect(scene.assetChooser.group).toBeNull();
  });

  it.each(['another asset', 'overlapping assets', 'empty space'])('routes a pinch toward %s only to paint', (target) => {
    const {scene, left, start, end} = makeInteractionScene();
    const picker = scene.assetInteractionController;
    const paint = {
      getDrawMode: () => true, onSelectStart: vi.fn(), onSelectEnd: vi.fn(), cancelStroke: vi.fn(),
      strokeWorldPoints: [new THREE.Vector3()],
    };
    scene.selectionController = paint;
    scene.isSelectionMode = true;
    if (target !== 'empty space') picker.hoveredByController.set(left, 'other');
    if (target === 'overlapping assets') {
      picker.hoverHitsByController.set(left, {choices: [{assetId: 'mug'}, {assetId: 'other'}]});
    }
    const begin = vi.spyOn(picker, 'beginSelection');
    const select = vi.spyOn(picker, 'endSelection');
    start(left);
    end(left);
    expect(begin).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
    expect(paint.onSelectStart).toHaveBeenCalledOnce();
    expect(paint.onSelectEnd).toHaveBeenCalledOnce();
    expect(scene.assetChooser.group).toBeNull();
    expect(scene.activeAssetId).toBe('mug');
  });

  it.each([false, true])('opens the toolbox chooser only in Select (paint=%s)', (painting) => {
    const {scene, left, start, end} = makeInteractionScene();
    scene.createSelectionController();
    scene.syncSelectionController();
    const brush = scene.selectionController;
    const path = brush.meshes[0].userData.selectionNodePath;
    brush.applySelections([{nodePath: path, vertexIndices: [0, 1, 2]}]);
    scene.setActiveAsset('other');
    brush.applySelections([{nodePath: brush.meshes[0].userData.selectionNodePath, vertexIndices: [3, 4]}]);
    scene.setActiveAsset('mug');
    scene.userFlowMode = 'segment';
    scene.isSelectionMode = painting;
    brush.setDrawMode(painting);
    scene.syncTransformGizmo();
    scene.assetToolbox = new WorkspaceAssetToolbox((action: string, id: string) =>
      scene.handleAssetToolboxAction(action, id));
    scene.assetToolboxCard = scene.assetToolbox.card;
    scene.add(scene.assetToolbox.card);
    scene.updateAssetToolbox();
    const masks = structuredClone(scene.workspaceState.assets.map((asset: {selections: unknown}) => asset.selections));
    left.position.set(0, 0, 0);
    if (painting) {
      start(left);
      expect(brush.isPinching).toBe(true);
    }
    scene.assetToolbox.activate('chooseAsset');
    if (painting) {
      expect(scene.assetToolbox.buttons.get('chooseAsset').style.display).toBe('none');
      expect(scene.assetChooser.group).toBeNull();
      expect(scene.openWorkspaceAssetChooser(['mug', 'other'],
        new THREE.Ray(new THREE.Vector3(), new THREE.Vector3(0, 0, -1)))).toBe(false);
      expect(brush.isPinching).toBe(true);
      brush.cancelStroke();
      end(left);
      expect(scene.activeAssetId).toBe('mug');
      expect(scene.workspaceState.assets.map((asset: {selections: unknown}) => asset.selections)).toEqual(masks);
      scene.assetToolbox.dispose();
      brush.dispose();
      return;
    }
    expect(scene.assetChooser.group).toBeTruthy();
    expect(brush.isPinching).toBe(false);
    const tile = scene.assetChooser.targets[1];
    const direction = tile.getWorldPosition(new THREE.Vector3()).normalize();
    left.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, -1), direction);
    start(left);
    end(left);
    expect(scene.activeAssetId).toBe('other');
    expect(scene.isSelectionMode).toBe(painting);
    expect(brush.getDrawMode()).toBe(painting);
    expect(scene.workspaceState.assets.map((asset: {selections: unknown}) => asset.selections)).toEqual(masks);
    scene.assetToolbox.dispose();
    scene.assetChooser.close();
    brush.dispose();
  });

  it('commits a stationary spatial dab only to the active asset', () => {
    const {scene, asset, left, start, end} = makeInteractionScene();
    scene.createSelectionController();
    scene.syncSelectionController();
    scene.isSelectionMode = true;
    scene.selectionController.setDrawMode(true);
    scene.syncTransformGizmo();
    const xr = vi.spyOn(core.renderer.xr, 'isPresenting', 'get').mockReturnValue(true);
    const vertex = new THREE.Vector3().fromBufferAttribute(asset.mesh.geometry.attributes.position, 0);
    asset.mesh.localToWorld(vertex);
    left.position.copy(vertex);
    const otherBefore = structuredClone(scene.getAssetRecord('other').selections || []);
    const select = vi.spyOn(scene.assetInteractionController, 'select');
    start(left);
    end(left);
    expect(scene.selectionController.getSelectionCount()).toBeLessThan(scene.selectionController.totalVertexCount);
    expect(scene.getAssetRecord('mug').selections.length).toBeGreaterThan(0);
    expect(scene.getAssetRecord('other').selections || []).toEqual(otherBefore);
    expect(select).not.toHaveBeenCalled();
    xr.mockRestore();
    scene.selectionController.dispose();
  });

  it('updates the brush live, restores a canceled drag and never edits the mask during adjustment', () => {
    const {scene, left, right, start, end} = makeInteractionScene();
    scene.createSelectionController();
    scene.syncSelectionController();
    const brush = scene.selectionController;
    scene.userFlowMode = 'segment';
    scene.assetToolbox = new WorkspaceAssetToolbox(
      () => {},
      (radius: number) => brush.setBrushRadius(radius)
    );
    scene.toggleSculptMode();
    scene.updateAssetToolbox();
    const toolbox = scene.assetToolbox;
    const slider = toolbox.radiusSlider;
    const semantic = getSemanticControl(slider)!;
    const event = {source: {controller: left}, stopPropagation() {}, stopGlobalPropagation() {}};
    const input = (x: number) => ({
      source: {controller: left, type: 'hand-ray', handedness: 'left'},
      point: new THREE.Vector3(),
      uv: new THREE.Vector2(x, 0.5),
    } as SemanticControlInput);
    brush.ensureIdlePreviewResources();
    const resizeBounds = vi.spyOn(brush, 'updateSculptBounds');
    const maskEdit = vi.spyOn(brush, 'applyStrokeToSelection');
    expect(slider.value).toBe(0.08);

    slider.onObjectSelectStart(event);
    semantic.begin!(input(0));
    expect(brush.getBrushRadius()).toBe(0.01);
    expect(toolbox.interactingSources.has(left)).toBe(true);
    start(right);
    expect(brush.isPinching).toBe(false);
    semantic.update!(input(0.5));
    expect(brush.getBrushRadius()).toBe(0.055);
    expect(brush.idlePreviewMeshes[0].scale.x).toBe(0.055);
    expect(toolbox.radiusLabel.text).toBe('Radius 5.5 cm');
    end(right);
    semantic.cancel!();
    slider.onObjectSelectEnd(event);
    expect(brush.getBrushRadius()).toBe(0.08);
    expect(toolbox.radiusLabel.text).toBe('Radius 8.0 cm');
    expect(toolbox.interactingSources.has(left)).toBe(false);

    slider.onObjectSelectStart(event);
    semantic.begin!(input(1));
    semantic.complete!();
    slider.onObjectSelectEnd(event);
    expect(brush.getBrushRadius()).toBe(0.1);
    expect(slider.value).toBe(0.1);
    expect(resizeBounds).not.toHaveBeenCalled();
    expect(maskEdit).not.toHaveBeenCalled();
    toolbox.dispose();
    brush.dispose();
  });

  it('keeps the dedicated mode buttons the same size in Select and Paint', async () => {
    const toolbox = new WorkspaceAssetToolbox(() => {});
    const state = {
      assetId: 'mug', assetLabel: 'Asset 12 / 12', mode: 'segment', paintEnabled: false,
      paintMode: 'discard', brushRadius: 0.1, viewMode: 'kept-only',
      visible: true, interactive: true, canChooseAsset: true, chooserOpen: false,
    };
    toolbox.update(state);
    const select = toolbox.buttons.get('select');
    const paint = toolbox.buttons.get('paint');
    expect(select.parent.children).toEqual([select, paint]);
    const backend = createUIBackend();
    const mount = backend.createMount(toolbox.card);
    try {
      const viewport = {width: 800, height: 600};
      let mappings = mount.commit(ui.theme, viewport, 0);
      const sizeOf = (button: typeof select) =>
        mappings?.find(({logical}) => logical === button)?.physical.size.peek();
      const validateVisible = () => {
        expect(mount.validate().filter(({element}) => element?.visible !== false)).toEqual([]);
      };
      await vi.waitFor(() => {
        mount.update(0.016);
        expect(sizeOf(select)?.[1]).toBe(36);
        expect(sizeOf(paint)).toEqual(sizeOf(select));
        validateVisible();
      });
      const selectSize = sizeOf(select)?.slice();
      expect(select.ariaLabel).toBe('Select, active');

      toolbox.update({...state, paintEnabled: true});
      mappings = mount.commit(ui.theme, viewport, 0) ?? mappings;
      const physicalSlider = mappings?.find(({logical}) => logical === toolbox.radiusSlider)?.physical;
      await vi.waitFor(() => {
        mount.update(0.016);
        expect(sizeOf(select)).toEqual(selectSize);
        expect(sizeOf(paint)).toEqual(selectSize);
        expect(physicalSlider?.size.peek()?.[0]).toBeGreaterThan(200);
        expect(physicalSlider?.size.peek()?.[1]).toBe(36);
        validateVisible();
      });
      expect(paint.ariaLabel).toBe('Paint, active');
      expect(toolbox.card.size).toMatchObject({width: 0.42, height: 0.24});
    } finally {
      mount.dispose();
      backend.dispose();
      toolbox.dispose();
    }
  });

  it('cancels pending selection on entering Paint and restores selection in Select', () => {
    const {scene, left, start, end} = makeInteractionScene();
    scene.createSelectionController();
    scene.syncSelectionController();
    scene.userFlowMode = 'segment';
    const picker = scene.assetInteractionController;
    picker.hoveredByController.set(left, 'other');
    start(left);
    expect(picker.selectionCandidates.has(left)).toBe(true);
    scene.toggleSculptMode();
    expect(picker.selectionCandidates.size).toBe(0);
    expect(picker.getHoveredAssetId(left)).toBeNull();
    end(left);
    expect(scene.activeAssetId).toBe('mug');
    scene.toggleSculptMode();
    picker.hoveredByController.set(left, 'other');
    start(left);
    end(left);
    expect(scene.activeAssetId).toBe('other');
    scene.selectionController.dispose();
  });

  it('continues and commits a stroke when its pointer crosses UI', () => {
    const {scene, left, start} = makeInteractionScene();
    scene.createSelectionController();
    scene.syncSelectionController();
    scene.isSelectionMode = true;
    scene.selectionController.setDrawMode(true);
    scene.syncTransformGizmo();
    left.position.set(0, 0, 0);
    const panel = new THREE.Group();
    panel.userData.isWorkspaceUiRoot = true;
    const apply = vi.spyOn(scene.selectionController, 'applyStrokeToSelection');
    const selecting = vi.spyOn(scene.selectionController, 'onSelecting');
    scene.onSelectStart({source: {controller: left}, surface: panel});
    expect(scene.selectionController.isPinching).toBe(false);
    scene.onSelectEnd({source: {controller: left}, surface: panel, reason: 'released'});
    start(left);
    expect(scene.selectionController.isPinching).toBe(true);
    scene.onSelecting({source: {controller: left}, surface: panel});
    expect(selecting).toHaveBeenCalledOnce();
    expect(scene.selectionController.isPinching).toBe(true);
    scene.onSelectEnd({source: {controller: left}, surface: panel, reason: 'released'});
    expect(apply).toHaveBeenCalledOnce();
    expect(scene.selectionController.isPinching).toBe(false);
    scene.selectionController.dispose();
  });

  it.each(['toolbox', 'navigation'])('ignores %s input during an active stroke', (surface) => {
    const {scene, left, right, start, end} = makeInteractionScene();
    scene.createSelectionController();
    scene.syncSelectionController();
    scene.userFlowMode = 'segment';
    scene.isSelectionMode = true;
    scene.selectionController.setDrawMode(true);
    scene.syncTransformGizmo();
    scene.assetToolbox = new WorkspaceAssetToolbox((action, assetId) =>
      scene.handleAssetToolboxAction(action, assetId));
    scene.assetToolboxCard = scene.assetToolbox.card;
    scene.add(scene.assetToolbox.card);
    scene.updateAssetToolbox();
    addModeNavigation(scene);
    left.position.set(0, 0, 0);
    const apply = vi.spyOn(scene.selectionController, 'applyStrokeToSelection');
    start(left);
    expect(scene.selectionController.isPinching).toBe(true);
    if (surface === 'toolbox') {
      expect(scene.assetToolbox.card.xb.pointerEvents).toBe('auto');
      scene.assetToolbox.activate('keep');
      expect(scene.selectionController.getPaintMode()).toBe('discard');
    } else {
      expect(scene.workspaceModeCard.xb.pointerEvents).toBe('auto');
      scene.workspaceModeButtons.get('compose').onClick();
      expect(scene.userFlowMode).toBe('segment');
    }
    start(right);
    end(right);
    expect(scene.selectionController.isPinching).toBe(true);
    end(left);
    expect(apply).toHaveBeenCalledOnce();
    expect(scene.assetToolbox.card.xb.pointerEvents).toBe('auto');
    expect(scene.workspaceModeCard.xb.pointerEvents).toBe('auto');
    scene.assetToolbox.dispose();
    scene.selectionController.dispose();
  });

  it('blocks new strokes while a mode-switch save is pending', async () => {
    const {scene, left, right, start, end} = makeInteractionScene();
    scene.createSelectionController();
    scene.syncSelectionController();
    scene.userFlowMode = 'segment';
    scene.isSelectionMode = true;
    scene.selectionController.setDrawMode(true);
    scene.syncTransformGizmo();
    left.position.set(0, 0, 0);
    right.position.set(0, 0, 0);
    const apply = vi.spyOn(scene.selectionController, 'applyStrokeToSelection');
    let finishSave!: (value: object) => void;
    vi.spyOn(scene, 'saveUserFlowWorkspaceOverwrite').mockImplementation(
      () => new Promise((resolve) => { finishSave = resolve; })
    );
    start(left);
    expect(scene.selectionController.isPinching).toBe(true);
    end(left);
    apply.mockClear();
    const transition = scene.switchWorkspaceMode('compose');
    expect(scene.selectionController.isPinching).toBe(false);
    start(right);
    expect(scene.selectionController.isPinching).toBe(false);
    end(left);
    end(right);
    finishSave({error: 'Save failed'});
    await transition;
    expect(scene.userFlowMode).toBe('segment');
    expect(apply).not.toHaveBeenCalled();
    scene.selectionController.dispose();
  });

  it('cancels a Paint stroke when the active view changes', () => {
    const {scene, left, start, end} = makeInteractionScene();
    const picker = scene.assetInteractionController;
    const paint = {
      getDrawMode: () => true, onSelectStart: vi.fn(), onSelectEnd: vi.fn(), cancelStroke: vi.fn(),
    };
    scene.selectionController = paint;
    scene.isSelectionMode = true;
    const onSelect = vi.fn();
    picker.onSelect = onSelect;
    picker.hoveredByController.set(left, 'other');
    start(left);
    expect(picker.selectionCandidates.has(left)).toBe(false);
    scene.setAssetViewMode('mug', 'kept-only');
    expect(picker.selectionCandidates.has(left)).toBe(false);
    expect(paint.onSelectStart).toHaveBeenCalledOnce();
    expect(paint.cancelStroke).toHaveBeenCalledOnce();
    end(left);
    expect(onSelect).not.toHaveBeenCalled();
    expect(scene.activeAssetId).toBe('mug');
  });

  it.each(['mode change', 'XR exit', 'tracking loss', 'asset removal'])(
    'cancels a pending click on %s',
    (reason) => {
      const {scene, left, start, end} = makeInteractionScene();
      const picker = scene.assetInteractionController;
      const onSelect = vi.fn();
      picker.onSelect = onSelect;
      picker.hoveredByController.set(left, 'other');
      start(left);
      expect(picker.selectionCandidates.has(left)).toBe(true);
      if (reason === 'mode change') scene.applyWorkspaceInteractionPolicy();
      if (reason === 'XR exit') scene.onXRSessionEnded();
      if (reason === 'tracking loss') {
        left.visible = false;
        scene.update();
        left.visible = true;
      }
      if (reason === 'asset removal') scene.removeAssetInstance('other');
      end(left);
      expect(onSelect).not.toHaveBeenCalled();
    }
  );

  it('keeps other sources and panels interactive during manipulation', () => {
    const {scene, left, right, start, end} = makeInteractionScene();
    const panel = new UICard({size: {width: 0.6, height: 0.8}});
    panel.userData.isWorkspaceUiRoot = true;
    scene.add(panel);
    vi.spyOn(core.renderer.xr, 'isPresenting', 'get').mockReturnValue(true);
    scene.transformGizmoController.root.getWorldPosition(left.position);
    start(left);
    expect(scene.workspaceGestureOwners.get(left)?.kind).toBe('move');
    expect(panel.xb.pointerEvents).toBe('auto');
    const query = (controller: typeof left) => ({
      controller, sourceType: 'controller-ray', selected: true,
      ray: scene.assetInteractionController.rayFromController(controller),
    });
    expect(scene.workspaceInteractionIntent.acceptHit(query(left), panel)).toBe(false);
    right.position.set(10, 0, 0);
    expect(scene.workspaceInteractionIntent.acceptHit(query(right), panel)).toBe(true);
    end(left);
    expect(scene.workspaceGestureOwners.has(left)).toBe(false);
    expect(panel.xb.pointerEvents).toBe('auto');
    panel.dispose();
  });

  it('preserves paint and SDK target ownership near the selected asset', () => {
    const {scene, left, start, end} = makeInteractionScene();
    const paint = {
      getDrawMode: () => true,
      onSelectStart: vi.fn(),
      onSelectEnd: vi.fn(),
      cancelStroke: vi.fn(),
    };
    scene.isSelectionMode = true;
    scene.selectionController = paint;
    scene.assetInteractionController.hoveredByController.set(left, 'mug');

    start(left, new THREE.Group());
    end(left);
    expect(paint.onSelectStart).not.toHaveBeenCalled();
    expect(scene.twoHandScaleClaims.size).toBe(0);

    start(left);
    expect(paint.onSelectStart).toHaveBeenCalledOnce();
    expect(scene.assetInteractionController.selectionCandidates.size).toBe(0);
    end(left);
    expect(paint.onSelectEnd).toHaveBeenCalledOnce();

    const onSelect = vi.fn();
    scene.assetInteractionController.onSelect = onSelect;
    scene.assetInteractionController.hoveredByController.set(left, 'other');
    start(left);
    expect(scene.assetInteractionController.selectionCandidates.has(left)).toBe(false);
    end(left);
    expect(onSelect).not.toHaveBeenCalled();
    expect(paint.onSelectStart).toHaveBeenCalledTimes(2);
    expect(paint.cancelStroke).not.toHaveBeenCalled();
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

  it('renders only dropped triangles translucently in Full view without changing the source', () => {
    const {scene, asset} = makeInteractionScene();
    scene.createSelectionController();
    scene.syncSelectionController();
    const brush = scene.selectionController;
    const geometry = asset.mesh.geometry;
    const positions = geometry.getAttribute('position');
    const index = geometry.index!;
    const triangle = Array.from(index.array.slice(0, 3));
    const sourceMaterial = asset.mesh.material;
    const sourceDispose = vi.spyOn(geometry, 'dispose');
    brush.applySelections([{nodePath: asset.mesh.userData.selectionNodePath, vertexIndices: triangle}]);
    const preview = scene.assetDerivedViews.get('mug').children[0] as THREE.Mesh;
    const materials = preview.material as THREE.Material[];
    const groups = preview.geometry.groups;
    expect(preview.geometry.getAttribute('position')).toBe(positions);
    expect(groups).toHaveLength(2);
    expect(groups[0].count).toBe(3);
    expect(materials[groups[0].materialIndex!].opacity).toBe(sourceMaterial.opacity);
    expect(materials[groups[0].materialIndex!].transparent).toBe(sourceMaterial.transparent);
    expect(materials[groups[0].materialIndex!].side).toBe(THREE.DoubleSide);
    expect(sourceMaterial.side).toBe(THREE.FrontSide);
    expect(materials[groups[1].materialIndex!].side).toBe(sourceMaterial.side);
    expect(materials[groups[1].materialIndex!].opacity).toBeCloseTo(sourceMaterial.opacity * 0.25);
    expect(materials[groups[1].materialIndex!].depthWrite).toBe(false);
    expect(groups.reduce((sum, group) => sum + group.count, 0)).toBe(index.count);
    const ray = new THREE.Ray(new THREE.Vector3(), new THREE.Vector3(0, 0, -1));
    expect(scene.assetInteractionController.collectSelectionHits(ray).map(hit => hit.assetId))
      .toContain('mug');
    expect(findNearFieldAsset(scene.assetInteractionController.assets,
      new THREE.Vector3(0, 0, -1.8), 0.05)?.assetId).toBe('mug');
    scene.setAssetViewMode('mug', 'kept-only');
    expect(sourceDispose).not.toHaveBeenCalled();
    expect(geometry.getAttribute('position')).toBe(positions);
    expect(preview.geometry.getAttribute('position')).toBeUndefined();
    scene.setAssetViewMode('mug', 'full');
    expect(scene.assetDerivedViews.get('mug').userData.isFullSegmentationView).toBe(true);
    expect(asset.mesh.material).toBe(sourceMaterial);
  });

  it('releases imported maps once after the last model, including stale loads', async () => {
    const {scene} = makeInteractionScene();
    const shared = new THREE.Texture();
    const environment = new THREE.Texture();
    const stale = new THREE.Texture();
    const release = vi.spyOn(shared, 'dispose');
    const skeleton = new THREE.Skeleton([new THREE.Bone()]);
    const releaseSkeleton = vi.spyOn(skeleton, 'dispose');
    const releaseStale = vi.spyOn(stale, 'dispose');
    const releaseEnvironment = vi.spyOn(environment, 'dispose');
    vi.spyOn(ModelViewer.prototype, 'load').mockImplementation(async function(this: THREE.Group, url) {
      const map = url === 'stale.glb' ? stale : shared;
      const mesh = new THREE.SkinnedMesh(new THREE.BoxGeometry(), [
        new THREE.MeshBasicMaterial({map, envMap: environment}),
        new THREE.MeshBasicMaterial({map}),
      ]);
      const count = mesh.geometry.attributes.position.count;
      mesh.geometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Uint16Array(count * 4), 4));
      mesh.geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(new Float32Array(count * 4), 4));
      mesh.normalizeSkinWeights();
      mesh.bind(skeleton, new THREE.Matrix4());
      this.add(mesh);
    });
    for (const id of ['a', 'b', 'stale']) {
      const current = vi.fn().mockReturnValueOnce(true).mockReturnValue(id !== 'stale');
      await scene.instantiateAssetRecord({assetId: id, glbUrl: id + '.glb'}, {isCurrent: current});
    }
    expect(releaseStale).toHaveBeenCalledTimes(1);
    scene.removeAssetInstance('a');
    expect(release).not.toHaveBeenCalled();
    expect(releaseSkeleton).not.toHaveBeenCalled();
    scene.clearAssetInstances();
    expect(releaseSkeleton).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(releaseEnvironment).not.toHaveBeenCalled();
    expect(scene.modelResources.size).toBe(0);
    environment.dispose();
  });

  it('keeps first-seen preview order across overlapping groups and the 16-bit restart index', () => {
    const {scene} = makeInteractionScene();
    const geometry = new THREE.BufferGeometry();
    const positions = new THREE.BufferAttribute(new Float32Array(65536 * 3), 3);
    positions.setXYZ(1, 1, 0, 0);
    positions.setXYZ(2, 0, 1, 0);
    positions.setXYZ(65535, 0, 0, 1);
    geometry.setAttribute('position', positions);
    geometry.setIndex([0, 1, 65535, 0, 1, 2]);
    geometry.addGroup(0, 6, 0);
    geometry.addGroup(3, 3, 1);
    geometry.addGroup(0, 3, 0);
    const mesh = new THREE.Mesh(geometry, [new THREE.MeshBasicMaterial(), new THREE.MeshBasicMaterial()]);
    const preview = scene.createFullSegmentationMesh(mesh, [0, 1, 2])!;
    expect(preview.geometry.index!.array).toBeInstanceOf(Uint32Array);
    expect(Array.from(preview.geometry.index!.array)).toEqual([0, 1, 65535, 0, 1, 65535, 0, 1, 2, 0, 1, 2]);
    expect(preview.geometry.groups.map(g => [g.start, g.count])).toEqual([[0, 6], [6, 3], [9, 3]]);
    const previewMaterials = preview.material as THREE.Material[];
    expect(previewMaterials.map(m => m.opacity)).toEqual([0.25, 1, 1]);
    const kept = scene.createKeptOnlyGeometry(geometry, [0, 1, 2])!;
    expect(kept.index!.array).toBeInstanceOf(Uint16Array);
    expect(Array.from(kept.index!.array)).toEqual([0, 1, 2]);
    expect(geometry.index!.count).toBe(6);
    expect(geometry.attributes.normal).toBeUndefined();
    kept.dispose();
    preview.geometry.dispose();
    previewMaterials.forEach(m => m.dispose());
    geometry.dispose();
    mesh.material.forEach(m => m.dispose());
  });

  it('preserves material groups and draw ranges in the Full preview', () => {
    const {scene} = makeInteractionScene();
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute([
      0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0, 2, 0, 0, 2, 1, 0,
    ], 3));
    geometry.setIndex([0, 1, 2, 1, 3, 2, 1, 4, 5]);
    geometry.addGroup(0, 3, 1);
    geometry.addGroup(3, 6, 0);
    geometry.setDrawRange(3, 6);
    const materials = [new THREE.MeshBasicMaterial({color: 'red'}),
      new THREE.MeshBasicMaterial({color: 'blue'})];
    const mesh = new THREE.Mesh(geometry, materials);
    const preview = scene.createFullSegmentationMesh(mesh, new Set([1, 2, 3]))!;
    expect(Array.from(preview.geometry.index!.array)).toEqual([1, 3, 2, 1, 4, 5]);
    const previewMaterials = preview.material as THREE.Material[];
    expect(previewMaterials.map(material => material.opacity)).toEqual([1, 0.25]);
    expect(previewMaterials.map(material => (material as THREE.MeshBasicMaterial).color.getHex()))
      .toEqual([materials[0].color.getHex(), materials[0].color.getHex()]);
    expect(geometry.groups).toHaveLength(2);
    expect(materials[0].transparent).toBe(false);
    preview.geometry.dispose();
    previewMaterials.forEach(material => material.dispose());
    geometry.dispose();
    materials.forEach(material => material.dispose());
  });

  it.each([[], [0, 1]].map(indices => ({indices})))(
    'preserves a mask with no complete triangles across asset switches ($indices)', ({indices}) => {
      const {scene, asset} = makeInteractionScene();
      scene.createSelectionController();
      scene.syncSelectionController();
      const brush = scene.selectionController;
      const nodePath = asset.mesh.userData.selectionNodePath;
      scene.setAssetViewMode('mug', 'kept-only');
      const triangle = Array.from(asset.mesh.geometry.index!.array.slice(0, 3));
      brush.applySelections([{nodePath, vertexIndices: triangle}]);
      const preview = scene.assetDerivedViews.get('mug').children[0];
      expect(preview.geometry.index.count).toBe(3);
      expect(asset.mesh.visible).toBe(false);
      scene.setActiveAsset('other');
      scene.setActiveAsset('mug');
      expect(brush.meshes).toEqual([asset.mesh]);
      const current = scene.assetDerivedViews.get('mug').children[0];
      const dispose = vi.spyOn(current.geometry, 'dispose');
      brush.applySelections([{nodePath, vertexIndices: indices}]);
      expect(dispose).toHaveBeenCalledOnce();
      expect(scene.assetDerivedViews.get('mug').userData.isFullSegmentationView).toBe(true);
      expect(scene.getAssetRecord('mug').viewMode).toBe('full');
      expect(asset.mesh.visible).toBe(false);
      scene.setActiveAsset('other');
      scene.setActiveAsset('mug');
      expect(brush.getSelectionCount()).toBe(indices.length);
      expect(brush.exportSelections()[0].vertexIndices).toEqual(indices);
      brush.applySelections([{nodePath, vertexIndices: triangle}]);
      scene.setAssetViewMode('mug', 'kept-only');
      expect(scene.assetDerivedViews.get('mug').children[0].geometry.index.count).toBe(3);
      scene.setAssetViewMode('mug', 'full');
      expect(scene.assetDerivedViews.get('mug').userData.isFullSegmentationView).toBe(true);
    }
  );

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

      const capture = 'data:image/png;base64,shared';
      scene.lastScreenshotDataUrl = capture;
      scene.getAssetRecord('mug').thumbnailUrl = capture;
      scene.getAssetRecord('other').thumbnailUrl = 'other.png';
      scene.userFlowMode = 'segment';
      scene.setActiveAsset('other');
      await scene.switchWorkspaceMode('compose');
      expect(localStorage.getItem(storage)!.split(capture)).toHaveLength(2);
      const status = vi.spyOn(scene, 'setStatus');
      await scene.refreshAssetCatalog({quiet: true});
      expect(status).not.toHaveBeenCalled();
      expect(scene.catalogItems.map(item => item.thumbnailUrl)).toEqual([capture, 'other.png']);
      expect(scene.getAssetRecord('mug').thumbnailUrl).toBe(capture);
      expect(scene.activeAssetId).toBe('other');
      expect(scene.userFlowMode).toBe('compose');

      await scene.loadWorkspace();
      expect(scene.getAssetRecord('mug').thumbnailUrl).toBe(capture);
      expect(scene.getAssetRecord('other').thumbnailUrl).toBe('other.png');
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
    vi.restoreAllMocks();
  });

  it('accepts short releases and expires long pinches even without a frame update', () => {
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    scene = new THREE.Group();
    const onSelect = vi.fn();
    picker = new WorkspaceAssetInteractionController({sceneRoot: scene, onSelect});
    const asset = makeAsset(-2);
    picker.registerAsset('mug', asset.root, asset.content);
    const controller = makeController();

    picker.beginSelection(controller);
    now += 300;
    expect(picker.endSelection(controller, {released: true})).toBe('mug');
    picker.beginSelection(controller);
    now += 301;
    expect(picker.endSelection(controller, {released: true})).toBeNull();
    picker.beginSelection(controller);
    now += 301;
    picker.updatePendingSelections();
    expect(picker.selectionCandidates.size).toBe(0);
    expect(picker.endSelection(controller, {released: true})).toBeNull();
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('uses the configured click duration and cancels lost, replaced, or removed targets', () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    scene = new THREE.Group();
    picker = new WorkspaceAssetInteractionController({sceneRoot: scene, clickDurationMs: 80});
    const asset = makeAsset(-2);
    picker.registerAsset('mug', asset.root, asset.content);
    const controller = makeController();
    picker.beginSelection(controller);
    now = 81;
    expect(picker.endSelection(controller, {released: true})).toBeNull();

    picker.beginSelection(controller);
    controller.visible = false;
    picker.updatePendingSelections();
    controller.visible = true;
    expect(picker.endSelection(controller, {released: true})).toBeNull();

    picker.beginSelection(controller);
    Object.assign(controller, {inputSource: {} as XRInputSource});
    expect(picker.endSelection(controller, {released: true})).toBeNull();
    picker.beginSelection(controller);
    picker.updatePendingSelections(() => false);
    expect(picker.endSelection(controller, {released: true})).toBeNull();
    picker.beginSelection(controller);
    picker.unregisterAsset('mug');
    expect(picker.endSelection(controller, {released: true})).toBeNull();
  });

  it('resolves the front visible asset without enabling its XR pointer hits', () => {
    scene = new THREE.Group();
    picker = new WorkspaceAssetInteractionController({sceneRoot: scene});
    const far = makeAsset(-3);
    const near = makeAsset(-2);
    far.root.xb = {pointerEvents: 'none'};
    near.root.xb = {pointerEvents: 'none'};
    picker.registerAsset('far', far.root, far.content);
    picker.registerAsset('near', near.root, near.content);

    expect(picker.collectSelectionHits(
      new THREE.Ray(new THREE.Vector3(), new THREE.Vector3(0, 0, -1))
    )[0].assetId).toBe('near');
    expect(far.root.xb?.pointerEvents).toBe('none');
    expect(near.root.xb?.pointerEvents).toBe('none');
  });

  it('skips hidden full meshes when raycasting', () => {
    scene = new THREE.Group();
    picker = new WorkspaceAssetInteractionController({
      sceneRoot: scene, outlinesEnabled: false,
    });
    const hidden = makeAsset(-2);
    const hiddenRaycast = vi.spyOn(hidden.mesh, 'raycast');
    const kept = makeAsset(-3);
    hidden.content.visible = false;
    kept.content.add(hidden.content);
    picker.registerAsset('kept', kept.root, kept.content);
    const neighbor = makeAsset(-4);
    picker.registerAsset('neighbor', neighbor.root, neighbor.content);
    expect(picker.updateHover(makeController())).toBe('kept');
    expect(hiddenRaycast).not.toHaveBeenCalled();
  });

  it('opens the chooser for overlapping assets ordered by their first surface', () => {
    scene = new THREE.Group();
    const onSelect = vi.fn();
    const onChoose = vi.fn();
    picker = new WorkspaceAssetInteractionController({sceneRoot: scene, onSelect, onChoose});
    for (const [id, z] of [['rear', -2.3], ['middle', -2.15], ['front', -2]] as const) {
      const {root, content} = makeAsset(z);
      picker.registerAsset(id, root, content);
    }
    const controller = makeController();
    expect(picker.updateHover(controller)).toBe('front');
    expect(picker.beginSelection(controller)).toBe('front');
    picker.endSelection(controller, {released: true});
    expect(onChoose).toHaveBeenCalledExactlyOnceWith(['front', 'middle', 'rear'], controller);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it.each([false, true])('finds enclosed and exit surfaces with BVH enabled = %s', (useBvh) => {
    scene = new THREE.Group();
    picker = new WorkspaceAssetInteractionController({sceneRoot: scene});
    const outer = makeAsset(-2);
    outer.mesh.scale.setScalar(3);
    const inner = makeAsset(-2);
    if (useBvh) {
      for (const {mesh} of [inner, outer]) {
        Object.assign(mesh.geometry, {boundsTree: new MeshBVH(mesh.geometry)});
        mesh.raycast = acceleratedRaycast;
      }
    }
    picker.registerAsset('inner', inner.root, inner.content);
    picker.registerAsset('outer', outer.root, outer.content);
    const controller = makeController();
    expect(picker.collectSelectionHits(picker.rayFromController(controller)).map((hit) => hit.assetId))
      .toEqual(['outer', 'inner']);
    picker.setSelectedAsset('outer');
    expect(picker.updateHover(controller)).toBe('outer');
    expect(picker.hoverHitsByController.get(controller)?.choices?.map(({assetId}) => assetId))
      .toEqual(['outer', 'inner']);
    controller.position.z = -2;
    const insideRay = picker.rayFromController(controller);
    const candidates = picker.collectSelectionHits(insideRay);
    expect(candidates.map((hit) => hit.assetId)).toEqual(['inner', 'outer']);
    expect(candidates[0].distance).toBeCloseTo(0.2);
    expect(picker.collectSelectionHits(insideRay)).toHaveLength(2);
    expect(inner.mesh.material.side).toBe(THREE.FrontSide);
  });

  it('breaks equal-depth ties by asset ID and retains a sole selected candidate', () => {
    scene = new THREE.Group();
    const onSelect = vi.fn();
    picker = new WorkspaceAssetInteractionController({sceneRoot: scene, onSelect});
    for (const id of ['z', 'a', 'm']) {
      const {root, content} = makeAsset(-2);
      picker.registerAsset(id, root, content);
    }
    const controller = makeController();
    const ray = picker.rayFromController(controller);
    expect(picker.collectSelectionHits(ray).map((hit) => hit.assetId)).toEqual(['a', 'm', 'z']);
    picker.unregisterAsset('m');
    picker.unregisterAsset('z');
    picker.setSelectedAsset('a');
    expect(picker.updateHover(controller)).toBe('a');
    picker.beginSelection(controller);
    picker.endSelection(controller, {released: true});
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('a');
    expect(picker.selectedAssetId).toBe('a');
  });

  it('opens a chooser only after a multi-asset click and selects directly for one hit', () => {
    scene = new THREE.Group();
    const onChoose = vi.fn();
    const onSelect = vi.fn();
    picker = new WorkspaceAssetInteractionController({
      sceneRoot: scene, outlinesEnabled: false, onChoose, onSelect,
    });
    const front = makeAsset(-2);
    const back = makeAsset(-3);
    picker.registerAsset('front', front.root, front.content);
    picker.registerAsset('back', back.root, back.content);
    const controller = makeController();
    expect(picker.updateHover(controller)).toBe('front');
    expect(onChoose).not.toHaveBeenCalled();
    picker.beginSelection(controller);
    picker.endSelection(controller, {released: false});
    expect(onChoose).not.toHaveBeenCalled();
    picker.beginSelection(controller);
    picker.endSelection(controller, {released: true});
    expect(onChoose).toHaveBeenCalledExactlyOnceWith(['front', 'back'], controller);
    expect(onSelect).not.toHaveBeenCalled();
    picker.unregisterAsset('back');
    picker.updateHover(controller);
    picker.beginSelection(controller);
    expect(picker.endSelection(controller, {released: true})).toBe('front');
  });

  it('uses the chooser for stacked hits even when the hand is inside an asset', () => {
    scene = new THREE.Group();
    const onChoose = vi.fn();
    picker = new WorkspaceAssetInteractionController({
      sceneRoot: scene, outlinesEnabled: false, onChoose,
    });
    const front = makeAsset(-2);
    const back = makeAsset(-3);
    picker.registerAsset('front', front.root, front.content);
    picker.registerAsset('back', back.root, back.content);
    picker.setSelectedAsset('front');
    const controller = makeController(-2);
    const nearPoint = new THREE.Vector3(0.19, 0, -2);
    expect(findNearFieldAsset(picker.assets, nearPoint, 0.035)?.assetId).toBe('front');
    const expected = 'front';

    expect(picker.beginSelection(controller, {nearPoint})).toBe(expected);
    expect(picker.selectionCandidates.get(controller)?.nearField).toBe(false);
    picker.cancelSelection(controller);
    expect(picker.updateHover(controller, {nearPoint})).toBe(expected);
    expect(picker.beginSelection(controller, {nearPoint})).toBe(expected);
    expect(picker.endSelection(controller, {released: true})).toBeNull();
    expect(onChoose).toHaveBeenCalledExactlyOnceWith(['front', 'back'], controller);

    front.mesh.position.x = 1;
    expect(picker.updateHover(controller, {nearPoint: new THREE.Vector3(1.19, 0, -2)})).toBe('front');
    expect(picker.hoverHitsByController.get(controller)?.nearField).toBe(true);
  });

  it('prioritizes a nearby surface over the ray and commits only on release', () => {
    scene = new THREE.Group();
    const onSelect = vi.fn();
    picker = new WorkspaceAssetInteractionController({
      sceneRoot: scene, nearFieldTolerance: 0.035, outlinesEnabled: false, onSelect,
    });
    const front = makeAsset(-2);
    const near = makeAsset(-3);
    near.mesh.position.x = 0.3;
    scene.add(front.root, near.root);
    picker.registerAsset('front', front.root, front.content);
    picker.registerAsset('near', near.root, near.content);
    const controller = makeController();
    const point = new THREE.Vector3(0.52, 0, -3);
    expect(picker.updateHover(controller, {nearPoint: point})).toBe('near');
    expect(picker.hoverHitsByController.get(controller)?.nearField).toBe(true);
    expect(onSelect).not.toHaveBeenCalled();
    picker.beginSelection(controller, {nearPoint: point});
    expect(picker.endSelection(controller, {released: false})).toBeNull();
    picker.beginSelection(controller, {nearPoint: point});
    expect(picker.endSelection(controller, {released: true})).toBe('near');
    expect(picker.updateHover(controller, {nearPoint: new THREE.Vector3(0.54, 0, -3)})).toBe('near');
    expect(picker.updateHover(controller, {nearPoint: new THREE.Vector3(0.55, 0, -3)})).toBe('front');
    expect(picker.updateHover(controller, {nearPoint: new THREE.Vector3(0.54, 0, -3)})).toBe('front');
    expect(picker.updateHover(controller, {nearPoint: new THREE.Vector3(1, 0, 0)})).toBe('front');
  });

  it.each([true, false])('keeps dense ray and near hits current (indexed = %s)', (indexed) => {
    picker = new WorkspaceAssetInteractionController({outlinesEnabled: false});
    const plane = new THREE.PlaneGeometry(2, 2, 32, 32);
    const geometry = indexed ? plane : plane.toNonIndexed();
    const mesh = new THREE.Mesh(geometry);
    mesh.position.z = -2;
    mesh.scale.set(2, 0.5, 1);
    picker.registerAsset('plane', mesh, mesh);
    const ray = new THREE.Ray(new THREE.Vector3(0.1, 0.25, 0), new THREE.Vector3(0, 0, -1));
    const tip = ray.at(1.98, new THREE.Vector3());
    const near = () => findNearFieldAsset(picker!.assets, tip, 0.03);
    const originalIndex = geometry.index?.array.slice();
    expect(picker.collectSelectionHits(ray)[0].distance).toBe(2);
    expect(near()?.distance).toBeCloseTo(0.02);
    expect(geometry.index?.array).toEqual(originalIndex);
    expect(geometry.drawRange).toEqual({start: 0, count: Infinity});

    geometry.setDrawRange(3072, 3072);
    expect(picker.collectSelectionHits(ray)).toHaveLength(0);
    expect(near()).toBeNull();
    geometry.translate(0, 1, 0);
    expect(picker.collectSelectionHits(ray)[0].distance).toBe(2);
    expect(near()?.distance).toBeCloseTo(0.02);
    mesh.material.side = THREE.BackSide;
    expect(picker.collectSelectionHits(ray)).toHaveLength(1);
  });

  it('uses displayed surfaces and world-space tolerance for near targeting', () => {
    const asset = makeAsset(-2);
    asset.root.scale.set(2, 1, 0.5);
    const assets = new Map([['asset', {assetId: 'asset', content: asset.content}]]);
    expect(findNearFieldAsset(assets, new THREE.Vector3(0.42, 0, -1), 0.03)?.assetId).toBe('asset');
    expect(findNearFieldAsset(assets, new THREE.Vector3(0.45, 0, -1), 0.03)).toBeNull();
    asset.mesh.visible = false;
    expect(findNearFieldAsset(assets, new THREE.Vector3(0.42, 0, -1), 0.03)).toBeNull();
  });

  it('keeps chooser snapshots stable and disposes owned resources on cancel', () => {
    scene = new THREE.Group();
    picker = new WorkspaceAssetInteractionController({sceneRoot: scene, outlinesEnabled: false});
    const front = makeAsset(-2);
    const back = makeAsset(-3);
    scene.add(front.root, back.root);
    picker.registerAsset('front', front.root, front.content);
    picker.registerAsset('back', back.root, back.content);
    const chooser = new WorkspaceAssetChooser(scene, 300);
    const controller = makeController();
    const ray = picker.rayFromController(controller)!;
    expect(chooser.open(['front', 'back'], picker.assets, ray)).toBe(true);
    const group = chooser.group!;
    const tile = chooser.targets[1];
    const point = tile.getWorldPosition(new THREE.Vector3());
    const choiceRay = new THREE.Ray(new THREE.Vector3(), point.normalize());
    chooser.begin(controller, choiceRay);
    expect(chooser.end(controller, choiceRay, true)).toEqual({assetId: 'back'});
    const pose = group.matrixWorld.clone();
    back.root.position.x = 10;
    expect(group.matrixWorld.equals(pose)).toBe(true);
    const disposed = vi.fn();
    tile.geometry.addEventListener('dispose', disposed);
    chooser.close();
    expect(disposed).toHaveBeenCalledOnce();
    expect(chooser.group).toBeNull();
    expect(picker.selectedAssetId).toBeNull();
    expect(back.root.position.x).toBe(10);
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
    const controller = makeController();

    picker.updateHover(controller);
    const outline = picker.outline.assets.get('mug')!;
    const visuals = outline.meshes[0].instances[0];
    const color = () => visuals[1].material.uniforms.outlineColor.value.getHex();
    expect(outline.group.visible).toBe(true);
    expect(color()).toBe(0xfbbf24);
    expect(visuals[0].material.depthFunc).toBe(THREE.GreaterDepth);
    expect(visuals[1].material.depthFunc).toBe(THREE.LessEqualDepth);
    picker.setSelectedAsset('mug');
    expect(color()).toBe(0x22d3ee);
    picker.setPaintingAsset('mug');
    expect(color()).toBe(0xf97316);
    picker.updateHover(controller, {blocked: true});
    picker.setPaintingAsset(null);
    expect(outline.group.visible).toBe(true);
    expect(color()).toBe(0x22d3ee);
  });

  it('welds duplicated corners and suppresses the diagonal even with reversed winding', () => {
    scene = new THREE.Group();
    picker = new WorkspaceAssetInteractionController({sceneRoot: scene, outlineOptions: {geometry: 'mesh'}});
    const asset = makeAsset(-2);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute([
      0, 0, 0, 1, 0, 0, 0, 1, 0,
      1, 0, 0, 0, 1, 0, 1, 1, 0,
    ], 3));
    asset.mesh.geometry.dispose();
    asset.mesh.geometry = geometry;
    scene.add(asset.root);
    picker.registerAsset('mug', asset.root, asset.content);
    picker.setSelectedAsset('mug');
    const edges = picker.outline.assets.get('mug')!.meshes[0].edges.geometry;
    expect(edges.instanceCount).toBe(4);
    expect(Array.from(edges.attributes.faceNormalA.array).filter(Boolean)).toEqual([1, 1, -1, -1]);
    geometry.dispose();
  });

  it.each(['hull', 'mesh'])('follows displayed geometry and transforms without picking %s outlines', (mode) => {
    scene = new THREE.Group();
    picker = new WorkspaceAssetInteractionController({sceneRoot: scene, outlineOptions: {geometry: mode}});
    const asset = makeAsset(-2);
    scene.add(asset.root);
    picker.registerAsset('mug', asset.root, asset.content);
    picker.setSelectedAsset('mug');
    const outline = picker.outline.assets.get('mug')!;
    const original = outline.meshes[0];
    const geometry = original.edges.geometry;
    if (mode === 'hull') expect(original.source.geometry.attributes.position.count).toBe(8);
    else expect(original.source).toBe(asset.mesh);
    const disposed = vi.fn();
    geometry.addEventListener('dispose', disposed);
    asset.root.position.x = 2;
    picker.refreshVisuals();
    scene.updateMatrixWorld(true);
    const expectedTransform = mode === 'hull' ? asset.content.matrixWorld : asset.mesh.matrixWorld;
    expect(original.instances[0][1].matrixWorld.elements).toEqual(expectedTransform.elements);
    const raycaster = new THREE.Raycaster(new THREE.Vector3(2, 0, 0), new THREE.Vector3(0, 0, -1));
    expect(raycaster.intersectObject(picker.outline.root, true)).toHaveLength(0);

    asset.mesh.visible = false;
    const kept = new THREE.Mesh(new THREE.PlaneGeometry(0.1, 0.1), new THREE.MeshBasicMaterial());
    asset.content.add(kept);
    picker.refreshVisuals();
    expect(disposed).toHaveBeenCalledOnce();
    const keptOutline = picker.outline.assets.get('mug')!;
    expect(keptOutline.sources.map((part) => part.source)).toEqual([kept]);
    const keptGeometry = keptOutline.meshes[0].edges.geometry;
    const keptDisposed = vi.fn();
    keptGeometry.addEventListener('dispose', keptDisposed);
    picker.unregisterAsset('mug');
    expect(keptDisposed).toHaveBeenCalledOnce();
    expect(picker.outline.assets.size).toBe(0);
    kept.geometry.dispose();
    (kept.material as THREE.Material).dispose();
  });

  it('caches a single hull across hover changes and disposes it on removal', () => {
    scene = new THREE.Group();
    picker = new WorkspaceAssetInteractionController({sceneRoot: scene});
    const root = new THREE.Group();
    const sphere = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 16), new THREE.MeshBasicMaterial());
    root.add(sphere);
    picker.registerAsset('sphere', root, root);
    picker.setSelectedAsset('sphere');
    const entry = picker.outline.assets.get('sphere')!;
    const geometry = entry.meshes[0].edges.geometry;
    const normal = new THREE.Vector3();
    for (let i = 0; i < geometry.instanceCount; i++) {
      expect(normal.fromBufferAttribute(geometry.attributes.faceNormalB, i).lengthSq()).toBeGreaterThan(0);
    }
    const disposed = vi.fn();
    geometry.addEventListener('dispose', disposed);
    picker.setSelectedAsset(null);
    expect(entry.group.visible).toBe(false);
    expect(disposed).not.toHaveBeenCalled();
    picker.setSelectedAsset('sphere');
    expect(picker.outline.assets.get('sphere')).toBe(entry);
    picker.unregisterAsset('sphere');
    expect(disposed).toHaveBeenCalledOnce();
    expect(picker.outline.assets.size).toBe(0);
    sphere.geometry.dispose();
    (sphere.material as THREE.Material).dispose();
  });

  it('uses only displayed indexed triangles when building a kept-only hull', () => {
    scene = new THREE.Group();
    picker = new WorkspaceAssetInteractionController({sceneRoot: scene});
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute([
      0, 0, 0, 1, 0, 0, 0, 1, 0, 100, 100, 100,
    ], 3));
    geometry.setIndex([0, 1, 2]);
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
    scene.add(mesh);
    picker.registerAsset('kept', mesh, mesh);
    const entry = picker.outline.assets.get('kept')!;
    entry.hull.mesh.geometry.computeBoundingBox();
    expect(entry.hull.mesh.geometry.boundingBox!.max.x).toBe(1);
    expect(entry.hull.mesh.geometry.boundingBox!.max.z).toBe(0);

    geometry.setIndex([0, 1, 3]);
    picker.prepareOutline('kept');
    expect(picker.outline.assets.get('kept')).not.toBe(entry);
    mesh.geometry.dispose();
    (mesh.material as THREE.Material).dispose();
  });

  it('bypasses all outline resources while retaining selection when disabled', () => {
    scene = new THREE.Group();
    picker = new WorkspaceAssetInteractionController({sceneRoot: scene, outlinesEnabled: false});
    const asset = makeAsset(-2);
    scene.add(asset.root);
    picker.registerAsset('mug', asset.root, asset.content);
    picker.prepareOutline('mug');
    const controller = makeController();
    expect(picker.updateHover(controller)).toBe('mug');
    picker.beginSelection(controller);
    expect(picker.endSelection(controller, {released: true})).toBe('mug');
    picker.refreshVisuals();
    expect(picker.outline).toBeNull();
    expect(scene.getObjectByName('WorkspaceAssetOutlines')).toBeUndefined();
  });

  it('caches unoutlineable geometry until its displayed source changes', () => {
    scene = new THREE.Group();
    picker = new WorkspaceAssetInteractionController({sceneRoot: scene});
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute([
      0, 0, 0, 1, 0, 0, 2, 0, 0,
    ], 3));
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
    scene.add(mesh);
    picker.registerAsset('line', mesh, mesh);
    const empty = picker.outline.emptyAssets.get('line');
    expect(empty).toBeDefined();
    picker.setSelectedAsset('line');
    picker.refreshVisuals();
    expect(picker.outline.emptyAssets.get('line')).toBe(empty);
    picker.unregisterAsset('line');
    expect(picker.outline.emptyAssets.has('line')).toBe(false);
    geometry.dispose();
    (mesh.material as THREE.Material).dispose();
  });

  it('projects outlines with standard materials for the WebGPU fallback', () => {
    scene = new THREE.Group();
    picker = new WorkspaceAssetInteractionController({sceneRoot: scene, outlineOptions: {useWebGPU: true}});
    const asset = makeAsset(-2);
    scene.add(asset.root);
    picker.registerAsset('mug', asset.root, asset.content);
    picker.setSelectedAsset('mug');
    scene.updateMatrixWorld(true);
    const visual = picker.outline.assets.get('mug')!.meshes[0].instances[0][1];
    const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
    camera.updateMatrixWorld(true);
    const renderer = {getDrawingBufferSize: (target: THREE.Vector2) => target.set(800, 800)};
    visual.onBeforeRender(renderer, scene, camera, visual.geometry, visual.material);
    expect(visual.material.isMeshBasicMaterial).toBe(true);
    expect(visual.geometry.drawRange.count).toBeGreaterThan(0);
  });

  it.each(['hull', 'mesh'])('updates %s outlines when geometry deforms or changes', (mode) => {
    scene = new THREE.Group();
    picker = new WorkspaceAssetInteractionController({
      sceneRoot: scene, outlineOptions: {geometry: mode, widthPx: 3, occludedOpacity: 0},
    });
    const geometry = new THREE.PlaneGeometry(1, 1);
    const target = geometry.attributes.position.clone();
    for (let i = 0; i < target.count; i++) target.setZ(i, 0.5);
    geometry.morphAttributes.position = [target];
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
    scene.add(mesh);
    picker.registerAsset('plane', mesh, mesh);
    picker.setSelectedAsset('plane');
    const entry = picker.outline.assets.get('plane')!;
    const original = entry.meshes[0];
    const disposed = vi.fn();
    original.edges.geometry.addEventListener('dispose', disposed);
    mesh.morphTargetInfluences![0] = 1;
    picker.refreshVisuals();
    expect(original.edges.geometry.attributes.edgeStart.getZ(0)).toBeCloseTo(0.5);
    expect(original.instances[0][0].material.visible).toBe(false);
    expect(original.instances[0][1].material.uniforms.widthPx.value).toBe(3);

    mesh.geometry = new THREE.PlaneGeometry(0.5, 0.5);
    picker.refreshVisuals();
    expect(disposed).toHaveBeenCalledOnce();
    expect(picker.outline.assets.get('plane')!.meshes[0]).not.toBe(original);
    geometry.dispose();
    mesh.geometry.dispose();
    (mesh.material as THREE.Material).dispose();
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

  it('tracks the target under a moving parent without visiting unrelated panels', () => {
    const scene = new THREE.Group();
    const parent = new THREE.Group();
    const panel = new THREE.Group();
    const target = new THREE.Group();
    scene.add(parent);
    parent.add(panel, target);
    const gizmo = new TransformGizmoController({sceneRoot: scene});
    gizmo.setTarget(target);
    const update = vi.spyOn(panel, 'updateMatrix');
    parent.rotation.z = Math.PI / 2;
    target.position.x = 2;
    gizmo.update();
    expect(gizmo.root.position.y).toBeCloseTo(2);
    expect(gizmo.root.quaternion.angleTo(parent.quaternion)).toBeCloseTo(0);
    expect(update).not.toHaveBeenCalled();
    gizmo.dispose();
  });

  it('grabs and drags the white translation ball in XR without a ray hit', () => {
    const scene = new THREE.Group();
    const onTransformChanged = vi.fn();
    const gizmo = new TransformGizmoController({
      sceneRoot: scene,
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
    expect(gizmo.handles.map((mesh) => mesh.name)).toEqual(['move']);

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
    } finally {
      xr.mockRestore();
      gizmo.dispose();
      scene.clear();
    }
  });

  it('stops a translation drag when tracking is lost before the release event', () => {
    const scene = new THREE.Scene();
    const changed = vi.fn();
    const gizmo = new TransformGizmoController({
      sceneRoot: scene, onTransformChanged: changed,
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
