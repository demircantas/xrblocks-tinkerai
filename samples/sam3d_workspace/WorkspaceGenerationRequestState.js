// Generation drafts and submitted requests have separate lifetimes. This class
// owns only frontend state and never starts or cancels a backend job.
export class WorkspaceGenerationRequestState {
  #draft;
  #request = null;
  #nextId = 1;
  #disposed = false;

  constructor({prompt = '', image = ''} = {}) {
    this.#draft = Object.freeze({prompt, image});
  }

  get draft() { return this.#draft; }
  get request() { return this.#request; }

  get isBusy() {
    return ['submitting', 'waiting', 'loading'].includes(this.#request?.phase);
  }

  get canSubmit() {
    return !this.#disposed && !this.isBusy &&
      Boolean(this.#draft.image.trim() && this.#draft.prompt.trim());
  }

  get draftMatchesRequest() {
    const snapshot = this.#request?.snapshot;
    return !!snapshot && snapshot.prompt === this.#draft.prompt.trim() && snapshot.image === this.#draft.image;
  }

  get phase() {
    return this.#request?.phase || (this.canSubmit ? 'ready' : 'preparing');
  }

  updateDraft({prompt = this.#draft.prompt, image = this.#draft.image} = {}) {
    if (this.#disposed) return false;
    if (typeof prompt !== 'string' || typeof image !== 'string') {
      throw new TypeError('Generation prompt and image must be strings.');
    }
    if (prompt === this.#draft.prompt && image === this.#draft.image) return false;
    this.#draft = Object.freeze({prompt, image});
    return true;
  }

  // The lock is acquired synchronously, before the caller starts any async work.
  beginSubmission() {
    if (!this.canSubmit) return null;
    return this.#begin(this.#draft);
  }

  retrySubmission() {
    if (this.#disposed || this.isBusy || this.#request?.phase !== 'failed' ||
        !['submitting', 'waiting'].includes(this.#request.failureStage) || !this.draftMatchesRequest) return null;
    return this.#begin(this.#request.snapshot);
  }

  #begin(draft) {
    const snapshot = Object.freeze({prompt: draft.prompt.trim(), image: draft.image});
    const id = this.#nextId++;
    this.#request = Object.freeze({id, phase: 'submitting', snapshot, waitingStopped: false});
    return this.#request;
  }

  isCurrent(id) { return !this.#disposed && !!this.#request && this.#request.id === id; }

  markWaiting(id, jobId) {
    if (!this.isCurrent(id) || this.#request.phase !== 'submitting' ||
        typeof jobId !== 'string' || !jobId) return false;
    return this.#transition({phase: 'waiting', jobId, jobStatus: 'queued'});
  }

  markJobStatus(id, jobStatus) {
    if (!this.isCurrent(id) || this.#request.phase !== 'waiting' ||
        !['queued', 'running'].includes(jobStatus) || this.#request.jobStatus === jobStatus) return false;
    return this.#transition({jobStatus});
  }

  markLoading(id, resultAsset = null) {
    if (!this.isCurrent(id) || this.#request.phase !== 'waiting') return false;
    return this.#transition({phase: 'loading', resultAsset});
  }

  complete(id, assetId) {
    if (!this.isCurrent(id) || this.#request.phase !== 'loading') return false;
    return this.#transition({phase: 'complete', assetId});
  }

  fail(id, failureStage, message) {
    if (!this.isCurrent(id) || !this.isBusy) return false;
    return this.#transition({phase: 'failed', failureStage, message});
  }

  stopWaiting(id) {
    if (!this.isCurrent(id) || this.#request.phase !== 'waiting') return false;
    return this.#transition({phase: 'stopped', waitingStopped: true});
  }

  resumeWaiting(id) {
    if (!this.isCurrent(id) || !this.#request.jobId ||
        !(this.#request.phase === 'stopped' ||
          (this.#request.phase === 'failed' && this.#request.failureStage === 'polling'))) return false;
    return this.#transition({phase: 'waiting', waitingStopped: false, failureStage: null, message: null});
  }

  retryLoading(id) {
    if (!this.isCurrent(id) || this.#request.phase !== 'failed' ||
        this.#request.failureStage !== 'loading' || !this.#request.resultAsset) return false;
    return this.#transition({phase: 'loading', failureStage: null, message: null});
  }

  #transition(changes) {
    this.#request = Object.freeze({...this.#request, ...changes});
    return true;
  }

  // Invalidate callbacks from the previous workspace while retaining the draft.
  invalidate() { this.#request = null; }

  dispose() {
    this.invalidate();
    this.#disposed = true;
    this.#draft = Object.freeze({prompt: '', image: ''});
  }
}
