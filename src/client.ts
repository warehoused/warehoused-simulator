import { WebSocket } from 'ws';
import { DeviceBootstrap, DeviceCommand, DeviceEventReply, type DeviceEvent, type TelemetryBatch } from '@warehoused/contracts';

export class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** Talks to the public device API and nothing else. */
export class DeviceClient {
  private seq = 0;
  constructor(private readonly base: string, private readonly key: string) {}

  private async call(method: string, path: string, body?: unknown) {
    const res = await fetch(`${this.base}/device/v1/${path}`, {
      method, headers: { authorization: `Bearer ${this.key}`, ...(body !== undefined && { 'content-type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    if (!res.ok) throw new HttpError(res.status, `${method} ${path}: ${res.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) as unknown : null;
  }

  async bootstrap() {
    const state = DeviceBootstrap.parse(await this.call('GET', 'bootstrap'));
    this.seq = Math.max(this.seq, state.telemetrySeq);
    return state;
  }
  async telemetry(batch: Omit<TelemetryBatch, 'seq'>) { await this.call('POST', 'telemetry', { seq: ++this.seq, ...batch }); }
  async events(events: DeviceEvent[]) { return DeviceEventReply.parse(await this.call('POST', 'events', { events })); }

  async commands(after: number) { return DeviceCommand.array().parse(await this.call('GET', `commands?after=${after}`)); }

  /** Commands caused by operators or by the API's own timer, rather than by our events. Reconnects until stopped. */
  listen(onCommand: (c: DeviceCommand) => void, onOpen: () => void, onReconnect: () => void) {
    let stopped = false, socket: WebSocket, opened = false;
    const open = () => {
      socket = new WebSocket(`${this.base.replace(/^http/, 'ws')}/device/ws`, { headers: { authorization: `Bearer ${this.key}` } });
      socket.on('open', () => { if (opened) onReconnect(); else onOpen(); opened = true; });
      socket.on('message', (raw) => { const c = DeviceCommand.safeParse(JSON.parse(String(raw))); if (c.success) onCommand(c.data); });
      socket.on('error', () => undefined);
      socket.on('close', () => { if (!stopped) setTimeout(open, 1500); });
    };
    open();
    return () => { stopped = true; socket.close(); };
  }
}
