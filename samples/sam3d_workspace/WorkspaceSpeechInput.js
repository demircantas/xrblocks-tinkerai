// One recognition session at a time. Interim text stays separate from the draft.
export class WorkspaceSpeechInput {
  #recognizer;
  #callbacks;
  #session = null;
  #disposed = false;

  constructor(recognizer, callbacks = {}) {
    this.#recognizer = recognizer;
    this.#callbacks = callbacks;
  }

  get phase() { return this.#session?.phase || 'idle'; }
  get interim() { return this.#session?.interim || ''; }
  get busy() { return !!this.#session; }

  start(prefix = '') {
    const recognizer = this.#recognizer;
    if (this.#disposed || this.busy) return false;
    if (!recognizer?.recognition) {
      this.#callbacks.onStatus?.('Speech is unavailable. Use Edit prompt to type.');
      return false;
    }
    const session = {phase: 'starting', interim: '', finals: new Map(), prefix, listeners: []};
    this.#session = session;
    const listen = (type, handler) => {
      const listener = (event) => { if (this.#session === session) handler(event); };
      session.listeners.push([type, listener]);
      recognizer.addEventListener(type, listener);
    };
    listen('start', () => {
      if (session.phase === 'starting') session.phase = 'listening';
      this.#notify();
    });
    listen('result', (event) => {
      if (session.phase === 'cancelling' || session.error) return;
      const text = (event.transcript || '').trim();
      if (event.isFinal && text) {
        session.finals.set(event.originalEvent?.resultIndex ?? session.finals.size, text);
        session.interim = '';
      } else if (!event.isFinal) {
        session.interim = text;
      }
      this.#notify();
    });
    listen('error', (event) => {
      session.error = event.error || 'Recognition failed';
      session.interim = '';
      if (session.phase !== 'cancelling') session.phase = 'stopping';
      this.#notify();
    });
    listen('end', () => this.#finish(session));
    this.#notify();
    try {
      recognizer.start();
      // XR Blocks reports synchronous start failures through its error event.
      if (!recognizer.isListening && this.#session === session) this.#finish(session);
    } catch (error) {
      session.error = error instanceof Error ? error.message : String(error);
      this.#finish(session);
    }
    return true;
  }

  stop() {
    const session = this.#session;
    if (!session || session.phase === 'stopping' || session.phase === 'cancelling') return false;
    session.phase = 'stopping';
    this.#notify();
    this.#recognizer.stop();
    if (!this.#recognizer.isListening && this.#session === session) this.#finish(session);
    return true;
  }

  cancel() {
    const session = this.#session;
    if (!session) return;
    session.phase = 'cancelling';
    this.#recognizer.stop();
    // Wait for end before accepting another session from the shared recognizer.
    if (!this.#recognizer.isListening && this.#session === session) this.#detach(session);
    this.#notify();
  }

  #finish(session) {
    if (this.#session !== session) return;
    this.#detach(session);
    if (session.phase === 'cancelling') {
      this.#notify();
      return;
    }
    if (session.error) {
      const messages = {
        'not-allowed': 'Microphone permission was denied.',
        'service-not-allowed': 'Speech service permission was denied.',
        'audio-capture': 'No microphone was available.',
        network: 'The speech service could not connect.',
      };
      if (session.error === 'no-speech') {
        this.#callbacks.onNoSpeech?.();
        this.#callbacks.onStatus?.('No speech was detected. Review the prompt before generating.');
      } else {
        this.#callbacks.onStatus?.(`${messages[session.error] || `Speech failed: ${session.error}.`} Use Edit prompt or try again.`);
      }
    } else if (session.phase !== 'cancelling') {
      const text = [...session.finals.values()].join(' ').trim();
      if (text) {
        this.#callbacks.onCommit?.([session.prefix.trim(), text].filter(Boolean).join(' '));
        this.#callbacks.onStatus?.('Prompt ready. Review it before generating.');
      } else {
        this.#callbacks.onNoSpeech?.();
        this.#callbacks.onStatus?.('No speech was recognized. Review the prompt before generating.');
      }
    }
    this.#notify();
  }

  #detach(session) {
    for (const [type, listener] of session.listeners) this.#recognizer.removeEventListener(type, listener);
    this.#session = null;
  }

  #notify() { this.#callbacks.onChange?.(); }

  dispose() {
    this.cancel();
    if (this.#session) this.#detach(this.#session);
    this.#disposed = true;
    this.#callbacks = {};
  }
}
