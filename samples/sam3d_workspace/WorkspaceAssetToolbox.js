import * as xb from 'xrblocks';
import {
  DEFAULT_BRUSH_RADIUS,
  MAX_BRUSH_RADIUS,
  MIN_BRUSH_RADIUS,
} from './MeshSelectionController.js';
import {TOOLBOX_SIZE} from './WorkspaceToolboxPlacement.js';

const KEEP_COLOR = '#16a34a';
const DROP_COLOR = '#dc2626';
const MODE_ROW_HEIGHT = 42;
const MODE_BUTTON_HEIGHT = 36;

/** A contextual toolbox for the committed workspace selection. */
export class WorkspaceAssetToolbox {
  constructor(onAction, onBrushRadiusInput = () => {}) {
    this.onAction = onAction;
    this.assetId = null;
    this.mode = null;
    this.confirmation = null;
    this.revision = 0;
    this.interactingSources = new Set();
    this.buttons = new Map();
    this.card = new xb.UICard({
      size: TOOLBOX_SIZE,
      manipulation: false,
      visible: false,
      style: {
        flexDirection: 'column',
        padding: 12,
        gap: 8,
        backgroundColor: '#0b1220',
        borderRadius: 10,
      },
    });
    this.card.userData.isWorkspaceUiRoot = true;
    this.card.onObjectSelectStart = (event) => {
      if (event.source?.controller)
        this.interactingSources.add(event.source.controller);
      event.stopGlobalPropagation();
    };
    this.card.onObjectSelectEnd = (event) => {
      this.interactingSources.delete(event.source?.controller);
      event.stopGlobalPropagation();
    };
    this.title = new xb.UIText({
      text: 'Asset',
      style: {height: 32, fontSize: 22, color: '#ffffff'},
    });
    this.card.add(this.title);
    this.confirmationText = new xb.UIText({
      text: '',
      style: {height: 32, fontSize: 17, color: '#e2e8f0'},
    });
    this.card.add(this.confirmationText);

    this.rows = [];
    for (const actions of [
      ['select', 'paint'],
      ['chooseAsset', 'duplicate'],
      ['keep', 'drop', 'resetSegmentation'],
      ['undo', 'redo', 'preview', 'hand'],
      ['delete'],
      ['cancel', 'confirmResetSegmentation', 'confirmDelete'],
    ]) {
      const modeRow = actions[0] === 'select';
      const row = new xb.UIPanel({
        style: modeRow
          ? {
              flexDirection: 'row', height: MODE_ROW_HEIGHT, flexShrink: 0,
              padding: 3, gap: 4, backgroundColor: '#111e30', borderRadius: 8,
            }
          : {flexDirection: 'row', flexGrow: 1, flexBasis: 0, minHeight: 36, gap: 8},
      });
      this.card.add(row);
      this.rows.push(row);
      for (const action of actions) {
        let pressedRevision = -1;
        const button = new xb.UIButton({
          label: action,
          onClick: () => {
            if (pressedRevision === this.revision) this.activate(action);
          },
          style: {
            flexBasis: 0,
            flexGrow: action === 'resetSegmentation' ? 1.6 : 1,
            fontSize: action === 'resetSegmentation' ? 16 : 20,
            borderRadius: 6,
            color: '#ffffff',
            backgroundColor:
              action === 'delete' || action === 'confirmDelete' || action === 'confirmResetSegmentation'
                ? '#9f1239'
                : '#243b53',
            ':hover': {backgroundColor: '#365f82'},
            ':active': {backgroundColor: '#00676b'},
          },
        });
        const onSelectStart = button.onObjectSelectStart.bind(button);
        button.onObjectSelectStart = (event) => {
          pressedRevision = this.revision;
          if (event.source?.controller)
            this.interactingSources.add(event.source.controller);
          onSelectStart(event);
        };
        const onSelectEnd = button.onObjectSelectEnd.bind(button);
        button.onObjectSelectEnd = (event) => {
          this.interactingSources.delete(event.source?.controller);
          onSelectEnd(event);
        };
        button.userData.toolboxAction = action;
        this.buttons.set(action, button);
        row.add(button);
      }
    }

    this.radiusRow = new xb.UIPanel({
      style: {flexDirection: 'row', flexGrow: 1, flexBasis: 0, minHeight: 36, gap: 12, alignItems: 'center'},
    });
    this.card.add(this.radiusRow);
    this.radiusLabel = new xb.UIText({
      text: '',
      style: {width: 134, fontSize: 18, color: '#ffffff'},
    });
    this.radiusSlider = new xb.UISlider({
      ariaLabel: 'Brush radius',
      min: MIN_BRUSH_RADIUS,
      max: MAX_BRUSH_RADIUS,
      step: 0.001,
      value: DEFAULT_BRUSH_RADIUS,
      style: {flexGrow: 1, flexBasis: 0, height: 36},
      onInput: (radius) => {
        const accepted = onBrushRadiusInput(radius);
        const value = Number.isFinite(accepted) ? accepted : radius;
        if (this.radiusSlider.value !== value) this.radiusSlider.value = value;
        this.state.brushRadius = value;
        this.updateRadiusLabel(value);
      },
    });
    this.radiusRow.add(this.radiusLabel, this.radiusSlider);
    // Place the track between the operation buttons and the asset actions.
    const trailingRows = this.rows.slice(3);
    this.card.remove(...trailingRows);
    this.card.add(...trailingRows);

    const slider = this.radiusSlider;
    const start = slider.onObjectSelectStart.bind(slider);
    const end = slider.onObjectSelectEnd.bind(slider);
    slider.onObjectSelectStart = (event) => {
      if (!slider.disabled && !this.brushSliderSource && event.source?.controller) {
        this.brushSliderSource = event.source.controller;
        this.brushSliderRevision = this.revision;
        this.interactingSources.add(this.brushSliderSource);
      }
      start(event);
    };
    slider.onObjectSelectEnd = (event) => {
      if (this.brushSliderSource === event.source?.controller) {
        this.interactingSources.delete(this.brushSliderSource);
        this.brushSliderSource = null;
        this.updateRadiusControl();
      }
      end(event);
    };
  }

  activate(action) {
    const button = this.buttons.get(action);
    if (
      !this.assetId ||
      !this.card.visible ||
      !this.card.xb.interactionEnabled ||
      this.card.xb.pointerEvents !== 'auto' ||
      button?.disabled ||
      button?.xb.pointerEvents !== 'auto'
    )
      return;
    if (action === 'cancel') {
      this.confirmation = null;
      this.revision += 1;
      this.render();
      return;
    }
    if (action === 'delete' || action === 'resetSegmentation') {
      if (this.onAction(action, this.assetId) === false) return;
      this.confirmation = action === 'delete' ? 'remove' : 'reset';
      this.revision += 1;
      this.render();
      return;
    }
    if (action === 'confirmDelete' || action === 'confirmResetSegmentation') {
      const expected = action === 'confirmDelete' ? 'remove' : 'reset';
      if (this.confirmation !== expected) return;
      if (this.onAction(action, this.assetId) === false) return;
      this.confirmation = null;
      this.revision += 1;
      this.render();
      return;
    }
    this.onAction(action, this.assetId);
  }

  invalidatePendingPresses() {
    this.revision += 1;
    this.confirmation = null;
  }

  update({
    assetId,
    assetLabel,
    mode,
    paintEnabled,
    canChooseAsset,
    paintMode,
    viewMode,
    brushRadius,
    history,
    canResetSegmentation,
    visible,
    interactive,
    chooserOpen,
  }) {
    const isVisible = !!assetId && visible && !chooserOpen;
    if (
      assetId !== this.assetId ||
      mode !== this.mode ||
      paintEnabled !== this.state?.paintEnabled ||
      history?.undoCount !== this.state?.history?.undoCount ||
      history?.redoCount !== this.state?.history?.redoCount ||
      interactive !== this.interactive ||
      isVisible !== this.isVisible
    ) {
      this.confirmation = null;
      this.revision += 1;
      this.interactingSources.clear();
    }
    this.isVisible = isVisible;
    this.interactive = interactive;
    this.assetId = assetId;
    this.mode = mode;
    this.state = {assetLabel, paintEnabled, canChooseAsset, paintMode, viewMode, brushRadius, history, canResetSegmentation};
    this.card.visible = isVisible;
    if (!interactive || !this.card.visible) this.interactingSources.clear();
    this.card.xb.interactionEnabled = interactive && this.card.visible;
    this.card.xb.pointerEvents = this.card.xb.interactionEnabled ? 'auto' : 'none';
    this.render();
  }

  render() {
    const segment = this.mode === 'segment';
    const compose = this.mode === 'compose';
    const generate = this.mode === 'generate';
    const hasAsset = !!this.assetId;
    const main = !this.confirmation;
    const painting = !!this.state?.paintEnabled;
    const showModes = main && hasAsset && segment;
    const showChooser = showModes && !painting && this.state?.canChooseAsset;
    const showDuplicate = main && hasAsset && compose;
    const showRemove = main && hasAsset && ((segment && !painting) || compose || generate);
    const [modeRow, assetRow, operationRow, actionRow, removeRow, confirmationRow] = this.rows;
    const label = this.state?.assetLabel || 'Asset';
    const title = this.confirmation === 'reset' ? `Reset ${label}?`
      : this.confirmation === 'remove' ? `Remove ${label}?`
      : label;
    if (this.title.text !== title) this.title.text = title;
    const detail = this.confirmation === 'reset' ? 'Restore all vertices. Pose stays unchanged.'
      : this.confirmation === 'remove' ? 'Remove this workspace instance.' : '';
    if (this.confirmationText.text !== detail) this.confirmationText.text = detail;
    this.confirmationText.visible = !!this.confirmation;
    this.confirmationText.style.display = this.confirmation ? 'flex' : 'none';
    this.setRow(modeRow, showModes, {select: true, paint: true}, MODE_BUTTON_HEIGHT);
    this.setRow(assetRow, showChooser || showDuplicate, {
      chooseAsset: showChooser,
      duplicate: compose,
    });
    this.setRow(operationRow, showModes && painting, {
      keep: true,
      drop: true,
      resetSegmentation: true,
    });
    this.setRow(actionRow, main && hasAsset, {
      undo: segment && painting,
      redo: segment && painting,
      preview: segment,
      hand: !segment || !this.state?.paintEnabled,
    });
    this.setRow(removeRow, showRemove, {delete: true});
    this.setRow(confirmationRow, !!this.confirmation, {
      cancel: true,
      confirmResetSegmentation: this.confirmation === 'reset',
      confirmDelete: this.confirmation === 'remove',
    });
    const rowCount =
      (showModes ? 1 : 0) +
      (showChooser || showDuplicate ? 1 : 0) +
      (showModes && painting ? 2 : 0) +
      (main && hasAsset ? 1 : 0) +
      (showRemove ? 1 : 0) +
      (this.confirmation ? 2 : 0);
    const height = Math.min(TOOLBOX_SIZE.height, Math.max(0.18, 0.06 + rowCount * 0.06));
    if (this.card.size.height !== height) this.card.size.height = height;
    this.setLabel('select', 'Select');
    this.setLabel('paint', 'Paint');
    this.setLabel('keep', '+ Keep');
    this.setLabel('drop', '− Drop');
    this.setLabel('duplicate', 'Duplicate');
    this.setLabel('chooseAsset', 'Choose asset');
    this.setLabel('undo', 'Undo');
    this.setLabel('redo', 'Redo');
    for (const action of ['undo', 'redo']) {
      const button = this.buttons.get(action);
      button.disabled = !this.state?.history?.[action === 'undo' ? 'canUndo' : 'canRedo'];
    }
    this.buttons.get('resetSegmentation').disabled = !this.state?.canResetSegmentation;
    for (const action of ['undo', 'redo', 'preview', 'hand']) {
      const button = this.buttons.get(action);
      const size = painting && segment ? 16 : 20;
      if (button.style.fontSize !== size) button.style.fontSize = size;
    }
    this.setLabel(
      'preview',
      this.state?.viewMode === 'kept-only' ? 'Full view' : 'Kept view'
    );
    this.setLabel('hand', 'To hand');
    this.setLabel('resetSegmentation', 'Reset segmentation');
    this.setLabel('delete', 'Remove from workspace');
    this.setLabel('cancel', 'Cancel');
    this.setLabel('confirmDelete', 'Remove');
    this.setLabel('confirmResetSegmentation', 'Reset');
    this.setActive('select', !painting, '#00676b', '#111e30');
    this.setActive('paint', painting, '#00676b', '#111e30');
    this.setActive('keep', this.state?.paintMode === 'keep', KEEP_COLOR);
    this.setActive('drop', this.state?.paintMode === 'discard', DROP_COLOR);
    this.updateRadiusControl();
  }

  updateRadiusControl() {
    const slider = this.radiusSlider;
    const shown = this.mode === 'segment' && !!this.assetId &&
      this.state?.paintEnabled && !this.confirmation;
    const display = shown ? 'flex' : 'none';
    if (this.radiusRow.style.display !== display) this.radiusRow.style.display = display;
    this.radiusRow.visible = !!shown;
    slider.disabled = !shown || !this.card.xb.interactionEnabled ||
      (!!this.brushSliderSource && this.brushSliderRevision !== this.revision);
    const pointerEvents = slider.disabled ? 'none' : 'auto';
    if (slider.xb.pointerEvents !== pointerEvents) slider.xb.pointerEvents = pointerEvents;
    if (!this.brushSliderSource && Number.isFinite(this.state?.brushRadius) &&
        Math.abs(slider.value - this.state.brushRadius) > 0.000001) {
      slider.value = this.state.brushRadius;
    }
    this.updateRadiusLabel(slider.value);
  }

  updateRadiusLabel(radius) {
    const text = `Radius ${(radius * 100).toFixed(1)} cm`;
    if (this.radiusLabel.text !== text) this.radiusLabel.text = text;
  }

  setRow(row, visible, actions, height = 36) {
    const display = visible ? 'flex' : 'none';
    if (row.style.display !== display) row.style.display = display;
    row.visible = !!visible;
    for (const button of row.children) {
      const shown = visible && actions[button.userData.toolboxAction];
      const display = shown ? 'flex' : 'none';
      if (button.style.display !== display) button.style.display = display;
      button.visible = !!shown;
      if (button.style.height !== height) button.style.height = height;
      const pointerEvents = shown ? 'auto' : 'none';
      if (button.xb.pointerEvents !== pointerEvents)
        button.xb.pointerEvents = pointerEvents;
    }
  }

  setLabel(action, label) {
    const button = this.buttons.get(action);
    if (button.label !== label) button.label = label;
  }

  setActive(action, active, activeColor, inactiveColor = '#243b53') {
    const button = this.buttons.get(action);
    const color = active ? activeColor : inactiveColor;
    if (button.style.backgroundColor !== color)
      button.style.backgroundColor = color;
    const borderWidth = active ? 2 : 0;
    if (button.style.borderWidth !== borderWidth) button.style.borderWidth = borderWidth;
    if (button.style.borderColor !== '#ffffff') button.style.borderColor = '#ffffff';
    const label = active ? button.label + ', active' : button.label;
    if (button.ariaLabel !== label) button.ariaLabel = label;
  }

  dispose() {
    this.card.removeFromParent();
    this.interactingSources.clear();
    this.buttons.clear();
    this.rows.length = 0;
  }
}
