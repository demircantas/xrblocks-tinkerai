import * as xb from 'xrblocks';

const EMPTY_IMAGE = 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=';

function fraction(value, fallback = '100%') {
  return Number.isFinite(value) && value > 0 && value <= 1
    ? `${value * 100}%`
    : fallback;
}

function styleForText(options = {}) {
  return {
    width: '100%',
    height: '100%',
    flexGrow: 1,
    color: options.fontColor || '#ffffff',
    fontSize: options.fontSizeDp || 16,
    textAlign: options.textAlign || 'center',
    verticalAlign: options.anchorY === 'top' ? 'top' : 'middle',
    paddingLeft: options.paddingX ? options.paddingX * 1000 : 0,
    paddingRight: options.paddingX ? options.paddingX * 1000 : 0,
    paddingTop: options.paddingY ? options.paddingY * 1000 : 0,
    paddingBottom: options.paddingY ? options.paddingY * 1000 : 0,
    whiteSpace: 'pre-line',
  };
}

export class WorkspaceText extends xb.UIText {
  constructor(options = {}) {
    super({text: options.text || '', style: styleForText(options)});
    this.anchorX = options.anchorX || 'center';
    this.maxWidth = options.maxWidth;
  }

  get fontColor() { return this.style.color; }
  set fontColor(value) { this.style.color = value; }
}

export class WorkspaceButton extends xb.UIButton {
  constructor(options = {}) {
    const text = options.text || '';
    super({
      label: text,
      ariaLabel: text || 'Workspace action',
      style: {
        width: fraction(options.width),
        height: fraction(options.height),
        flexGrow: 1,
        backgroundColor: options.backgroundColor || '#374151',
        color: options.fontColor || '#ffffff',
        fontSize: options.fontSizeDp || 16,
        opacity: options.opacity ?? 1,
        borderRadius: 6,
        alignSelf: 'center',
      },
    });
    this._onTriggered = undefined;
  }

  get text() { return this.label || ''; }
  set text(value) {
    this.label = value;
    this.ariaLabel = value || 'Workspace action';
  }
  get onTriggered() { return this._onTriggered; }
  set onTriggered(callback) {
    this._onTriggered = callback;
    this.onClick = () => callback?.();
  }
  get backgroundColor() { return this.style.backgroundColor; }
  set backgroundColor(value) { this.style.backgroundColor = value; }
  get fontColor() { return this.style.color; }
  set fontColor(value) { this.style.color = value; }
  get opacity() { return this.style.opacity; }
  set opacity(value) { this.style.opacity = value; }
  get width() { return Number.parseFloat(this.style.width) / 100; }
  set width(value) { this.style.width = fraction(value); }
  get height() { return Number.parseFloat(this.style.height) / 100; }
  set height(value) { this.style.height = fraction(value); }
  get selectable() { return this.pointerEvents !== 'none'; }
  set selectable(value) { this.pointerEvents = value ? 'auto' : 'none'; }
  get ignoreReticleRaycast() { return this.pointerEvents === 'none'; }
  set ignoreReticleRaycast(value) { this.pointerEvents = value ? 'none' : 'auto'; }
}

export class WorkspaceImage extends xb.UIImage {
  constructor(options = {}) {
    super({
      src: options.src || EMPTY_IMAGE,
      ariaLabel: options.ariaLabel || 'Workspace preview',
      style: {
        width: '100%', height: '100%', objectFit: 'contain', flexGrow: 1,
        alignSelf: 'center',
      },
    });
    this._workspaceSrc = options.src || '';
  }

  get source() { return this._workspaceSrc || ''; }
  get src() { return this._workspaceSrc || EMPTY_IMAGE; }
  set src(src) {
    this._workspaceSrc = src || '';
    super.src = this._workspaceSrc || EMPTY_IMAGE;
  }
  load(src) { this.src = src || ''; }
}

class WorkspaceGrid {
  constructor(parent) {
    this.parent = parent;
    this.currentRow = null;
  }

  addRow({weight = 1} = {}) {
    const row = new WorkspacePanel({
      style: {width: '100%', flexDirection: 'row', flexGrow: weight, alignItems: 'stretch'},
    });
    this.parent.add(row);
    this.currentRow = new WorkspaceRow(row);
    return this.currentRow;
  }

  addText(options) { return this.requireRow().addText(options); }
  addTextButton(options) { return this.requireRow().addTextButton(options); }
  addPanel(options) { return this.requireRow().addPanel(options); }
  addImage(options) { return this.requireRow().addImage(options); }

  requireRow() {
    if (!this.currentRow) throw new Error('Add a grid row before adding content.');
    return this.currentRow;
  }
}

class WorkspaceRow {
  constructor(element) { this.element = element; }

  addCol({weight = 1} = {}) {
    const column = new WorkspacePanel({
      style: {height: '100%', flexDirection: 'column', flexGrow: weight, alignItems: 'stretch'},
    });
    this.element.add(column);
    return new WorkspaceCell(column);
  }

  addText(options) { return this.addCol().addText(options); }
  addTextButton(options) { return this.addCol().addTextButton(options); }
  addPanel(options) { return this.addCol().addPanel(options); }
  addImage(options) { return this.addCol().addImage(options); }
}

class WorkspaceCell {
  constructor(element) { this.element = element; }
  addText(options = {}) {
    const text = new WorkspaceText(options);
    this.element.add(text);
    return text;
  }
  addTextButton(options = {}) {
    const button = new WorkspaceButton(options);
    this.element.add(button);
    return button;
  }
  addPanel(options = {}) {
    const panel = new WorkspacePanel({
      style: {
        width: fraction(options.width),
        height: fraction(options.height),
        flexGrow: 1,
        flexDirection: 'column',
        backgroundColor: options.backgroundColor || 'transparent',
        borderWidth: options.showEdge ? 1 : 0,
        borderColor: '#64748b',
        borderRadius: options.showEdge ? 4 : 0,
        alignSelf: 'center',
      },
    });
    this.element.add(panel);
    return panel;
  }
  addImage(options = {}) {
    const image = new WorkspaceImage(options);
    this.element.add(image);
    return image;
  }
}

export class WorkspacePanel extends xb.UIPanel {
  constructor(options = {}) {
    super(options);
    this.style = {
      width: '100%',
      height: '100%',
      flexDirection: 'column',
      alignItems: 'stretch',
      ...options.style,
    };
  }
  get selectable() { return this.pointerEvents !== 'none'; }
  set selectable(value) { this.pointerEvents = value ? 'auto' : 'none'; }
  get ignoreReticleRaycast() { return this.pointerEvents === 'none'; }
  set ignoreReticleRaycast(value) { this.pointerEvents = value ? 'none' : 'auto'; }
  addGrid() { return new WorkspaceGrid(this); }
  updateLayouts() { /* UI Blocks resolves layout through its renderer. */ }
}

export class WorkspaceCard extends xb.UICard {
  constructor(options = {}) {
    const {width = 0.6, height = 0.8, backgroundColor = '#111827EE', draggable = true} = options;
    super({
      size: {width, height},
      pixelSize: 0.001,
      appearance: 'surface',
      manipulation: draggable ? true : false,
      style: {
        width: '100%',
        height: '100%',
        flexDirection: 'column',
        padding: 12,
        gap: 5,
        backgroundColor,
      },
    });
    this.draggable = draggable;
  }
  get selectable() { return this.pointerEvents !== 'none'; }
  set selectable(value) { this.pointerEvents = value ? 'auto' : 'none'; }
  get ignoreReticleRaycast() { return this.pointerEvents === 'none'; }
  set ignoreReticleRaycast(value) { this.pointerEvents = value ? 'none' : 'auto'; }
  get draggable() { return !!this.manipulation; }
  set draggable(value) { this.manipulation = value ? true : false; }
  addGrid() { return new WorkspaceGrid(this); }
  updateLayouts() { /* UI Blocks resolves layout through its renderer. */ }
}
