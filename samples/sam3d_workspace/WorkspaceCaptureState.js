// Keep capture metadata separate from the image held by the generation draft.
export class WorkspaceCaptureState {
  #nextId = 1;
  #pendingId = null;
  #disposed = false;
  source = null;
  error = '';
  cameraUnavailable = false;

  get isCapturing() { return this.#pendingId !== null; }
  get isDisposed() { return this.#disposed; }

  begin() {
    if (this.#disposed || this.isCapturing) return null;
    this.error = '';
    this.#pendingId = this.#nextId++;
    return this.#pendingId;
  }

  succeed(id, source) {
    if (this.#disposed || this.#pendingId === null || this.#pendingId !== id) return false;
    this.source = source;
    if (source === 'device-camera') this.cameraUnavailable = false;
    this.#pendingId = null;
    return true;
  }

  fail(id, message, source = null) {
    if (this.#disposed || this.#pendingId === null || this.#pendingId !== id) return false;
    this.error = message;
    if (source === 'camera') this.cameraUnavailable = true;
    this.#pendingId = null;
    return true;
  }

  // A restored image has no recorded capture source in the workspace format.
  invalidate(source = null) {
    this.#pendingId = null;
    this.source = source;
    this.error = '';
    this.cameraUnavailable = false;
  }

  dispose() {
    this.invalidate();
    this.#disposed = true;
  }
}
