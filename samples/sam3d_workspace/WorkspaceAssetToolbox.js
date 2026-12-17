import * as xb from 'xrblocks';
import {TOOLBOX_SIZE} from './WorkspaceToolboxPlacement.js';

const KEEP_COLOR = '#16a34a';
const DROP_COLOR = '#dc2626';

/** A contextual toolbox for the committed workspace selection. */
export class WorkspaceAssetToolbox {
  constructor(onAction) {
    this.onAction = onAction;
    this.assetId = null;
    this.mode = null;
    this.confirmingDelete = false;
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

    this.rows = [];
    for (const actions of [
      ['paint', 'duplicate'],
      ['paintMode', 'brushDown', 'brushUp'],
      ['preview', 'hand', 'delete'],
      ['cancel', 'confirmDelete'],
    ]) {
      const row = new xb.UIPanel({
        style: {flexDirection: 'row', flexGrow: 1, gap: 8},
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
            flexGrow: 1,
            fontSize: 20,
            borderRadius: 6,
            color: '#ffffff',
            backgroundColor:
              action === 'delete' || action === 'confirmDelete'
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
  }

  activate(action) {
    const button = this.buttons.get(action);
    if (
      !this.assetId ||
      !this.card.visible ||
      !this.card.xb.interactionEnabled ||
      this.card.xb.pointerEvents !== 'auto' ||
      button?.xb.pointerEvents !== 'auto'
    )
      return;
    if (
      action === 'delete' ||
      action === 'cancel' ||
      action === 'confirmDelete'
    ) {
      this.confirmingDelete = action === 'delete';
      this.revision += 1;
      this.render();
      if (action !== 'confirmDelete') return;
    }
    this.onAction(action, this.assetId);
  }

  update({
    assetId,
    assetLabel,
    mode,
    paintEnabled,
    paintMode,
    viewMode,
    brushRadius,
    visible,
    interactive,
    chooserOpen,
  }) {
    if (
      assetId !== this.assetId ||
      mode !== this.mode ||
      visible !== this.isVisible
    ) {
      this.confirmingDelete = false;
      this.revision += 1;
      this.interactingSources.clear();
    }
    this.isVisible = visible;
    this.assetId = assetId;
    this.mode = mode;
    this.state = {assetLabel, paintEnabled, paintMode, viewMode, brushRadius};
    this.card.visible = !!assetId && visible;
    if (!interactive || !this.card.visible) this.interactingSources.clear();
    // The chooser owns pointer settings until it closes.
    if (!chooserOpen) {
      this.card.xb.interactionEnabled = interactive && this.card.visible;
      this.card.xb.pointerEvents = this.card.xb.interactionEnabled
        ? 'auto'
        : 'none';
    }
    this.render();
  }

  render() {
    const segment = this.mode === 'segment';
    const compose = this.mode === 'compose';
    const hasAsset = !!this.assetId;
    const editing = !this.confirmingDelete;
    const title = this.confirmingDelete
      ? `Delete ${this.state?.assetLabel || 'this asset'}?`
      : this.state?.assetLabel || 'Asset';
    if (this.title.text !== title) this.title.text = title;
    this.setRow(this.rows[0], editing && hasAsset && (segment || compose), {
      paint: segment,
      duplicate: compose,
    });
    this.setRow(this.rows[1], editing && segment && this.state?.paintEnabled, {
      paintMode: true,
      brushDown: true,
      brushUp: true,
    });
    this.setRow(this.rows[2], editing && hasAsset, {
      preview: segment,
      hand: true,
      delete: true,
    });
    this.setRow(this.rows[3], this.confirmingDelete, {
      cancel: true,
      confirmDelete: true,
    });
    const rowCount =
      (editing && hasAsset && (segment || compose) ? 1 : 0) +
      (editing && segment && this.state?.paintEnabled ? 1 : 0) +
      (editing && hasAsset ? 1 : 0) +
      (this.confirmingDelete ? 1 : 0);
    const height = Math.max(0.18, 0.06 + rowCount * 0.06);
    if (this.card.size.height !== height) this.card.size.height = height;
    this.setLabel(
      'paint',
      this.state?.paintEnabled ? 'Paint: On' : 'Paint: Off'
    );
    this.setLabel(
      'paintMode',
      this.state?.paintMode === 'keep' ? 'Keep' : 'Drop'
    );
    this.setLabel('duplicate', 'Duplicate');
    const radius = this.state?.brushRadius;
    this.setLabel(
      'brushDown',
      radius ? `Brush − ${radius.toFixed(2)}` : 'Brush −'
    );
    this.setLabel('brushUp', 'Brush +');
    this.setLabel(
      'preview',
      this.state?.viewMode === 'kept-only' ? 'Full view' : 'Kept view'
    );
    this.setLabel('hand', 'To hand');
    this.setLabel('delete', 'Delete');
    this.setLabel('cancel', 'Cancel');
    this.setLabel('confirmDelete', 'Delete');
    this.setColor('paint', this.state?.paintEnabled ? '#00676b' : '#243b53');
    this.setColor(
      'paintMode',
      this.state?.paintMode === 'keep' ? KEEP_COLOR : DROP_COLOR
    );
  }

  setRow(row, visible, actions) {
    const display = visible ? 'flex' : 'none';
    if (row.style.display !== display) row.style.display = display;
    for (const button of row.children) {
      const shown = visible && actions[button.userData.toolboxAction];
      const display = shown ? 'flex' : 'none';
      if (button.style.display !== display) button.style.display = display;
      const pointerEvents = shown ? 'auto' : 'none';
      if (button.xb.pointerEvents !== pointerEvents)
        button.xb.pointerEvents = pointerEvents;
    }
  }

  setLabel(action, label) {
    const button = this.buttons.get(action);
    if (button.label !== label) button.label = label;
  }

  setColor(action, color) {
    const button = this.buttons.get(action);
    if (button.style.backgroundColor !== color)
      button.style.backgroundColor = color;
  }

  dispose() {
    this.card.removeFromParent();
    this.interactingSources.clear();
    this.buttons.clear();
    this.rows.length = 0;
  }
}
