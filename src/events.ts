export type Update = { type: 'task' | 'model' | 'routing' | 'settings'; id?: string };
export class EventBus {
  private listeners = new Set<(event: Update) => void>();
  emit(event: Update) { for (const listener of this.listeners) { try { listener(event); } catch {} } }
  subscribe(listener: (event: Update) => void) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  stream(signal: AbortSignal): Response {
    let unsubscribe = () => {}; let timer: ReturnType<typeof setInterval>;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start: controller => {
        const write = (text: string) => { try { controller.enqueue(encoder.encode(text)); } catch {} };
        write(': connected\n\n');
        unsubscribe = this.subscribe(event => write(`event: update\ndata: ${JSON.stringify(event)}\n\n`));
        timer = setInterval(() => write(': heartbeat\n\n'), 15000);
        const stop = () => { clearInterval(timer); unsubscribe(); try { controller.close(); } catch {} };
        signal.addEventListener('abort', stop, { once: true });
      },
      cancel() { clearInterval(timer); unsubscribe(); },
    });
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' } });
  }
}
