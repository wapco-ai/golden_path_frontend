// One owner for requests that may replace route or position. Cancellation
// alone is insufficient: a transport can resolve after ignoring AbortSignal.
export class RouteRequestOwner {
  constructor(readContext) {
    this.readContext = readContext;
    this.current = null;
  }

  begin(kind, { controller = new AbortController(), signal } = {}) {
    if (this.current || controller.signal.aborted || signal?.aborted) return null;
    const ticket = { kind, controller, context: this.readContext(kind) };
    const externalAbort = () => controller.abort();
    const onAbort = () => this.release(ticket);
    ticket.detach = () => {
      controller.signal.removeEventListener('abort', onAbort);
      signal?.removeEventListener('abort', externalAbort);
    };
    this.current = ticket;
    controller.signal.addEventListener('abort', onAbort, { once: true });
    signal?.addEventListener('abort', externalAbort, { once: true });
    return ticket;
  }

  valid(ticket) {
    if (!ticket || this.current !== ticket || ticket.controller.signal.aborted) return false;
    const current = this.readContext(ticket.kind);
    return Object.keys(ticket.context).every(key => Object.is(current[key], ticket.context[key]));
  }

  // A stale finally cannot release the next owner's request.
  release(ticket) {
    if (!ticket || this.current !== ticket) return false;
    this.current = null;
    ticket.detach();
    return true;
  }

  // Consume the ticket immediately before a synchronous state commit.
  commit(ticket) {
    return this.valid(ticket) && this.release(ticket);
  }

  cancel(kind) {
    const ticket = this.current;
    if (!ticket || (kind && ticket.kind !== kind)) return false;
    this.release(ticket);
    ticket.controller.abort();
    return true;
  }

  invalidate() {
    if (this.current && !this.valid(this.current)) this.cancel();
  }
}
