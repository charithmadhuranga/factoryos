// Realtime updates over Server-Sent Events. Missed events are not replayed:
// every (re)connect emits "resync" so pages refetch their state over HTTP.
const TYPES = ["hello", "telemetry", "machine", "alarm", "command", "notification", "health", "automation_execution", "automation_rule", "session_ended", "permissions_changed"];

export class Stream {
  constructor(url) {
    this.url = url;
    this.handlers = new Map();
    this.status = "connecting";
    this.source = null;
    this.retry = 1000;
    this.timer = null;
    this.lastEventAt = null;
    this.stopped = false;
  }

  on(type, handler) {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type).add(handler);
    return () => this.handlers.get(type).delete(handler);
  }

  emit(type, data) {
    for (const handler of this.handlers.get(type) || []) {
      try { handler(data); } catch (error) { console.error("stream handler failed", type, error); }
    }
  }

  setStatus(status) {
    if (this.status === status) return;
    this.status = status;
    this.emit("status", status);
  }

  start() {
    this.stopped = false;
    this.connect();
  }

  connect() {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.setStatus(this.source ? "reconnecting" : "connecting");
    const source = new EventSource(this.url, { withCredentials: true });
    this.source = source;
    for (const type of TYPES) {
      source.addEventListener(type, (event) => {
        this.lastEventAt = Date.now();
        let data = null;
        try { data = JSON.parse(event.data); } catch { return; }
        if (type === "hello") {
          this.retry = 1000;
          this.setStatus("live");
          this.emit("resync", data);
        }
        if (type === "session_ended" || type === "permissions_changed") this.stop();
        this.emit(type, data);
      });
    }
    source.onerror = () => {
      source.close();
      if (this.stopped) return;
      this.setStatus("reconnecting");
      this.timer = setTimeout(() => this.connect(), this.retry);
      this.retry = Math.min(this.retry * 2, 30000);
    };
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    if (this.source) this.source.close();
    this.setStatus("offline");
  }
}
