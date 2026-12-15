// deploy-from-source.sh first asks the running process to reserve an idle
// instant. A journal poll alone races the next incoming request. Keep the
// check and admission change synchronous in the same Bun fetch callback.
export class RestartGate {
  private until = 0
  constructor(private now = () => performance.now()) {}
  get held() { return this.now() < this.until }
  prepare(pid: string | null, pending: number, handlers: number) {
    if (pid !== String(process.pid)) return new Response('wrong process', {status:409})
    // Bun includes this POST. pendingRequests counts streamed bodies even
    // after the route handler has returned. A handler can also outlive a client.
    if (this.held || pending !== 1 || handlers !== 0)
      return Response.json({pending,handlers}, {status:423})
    // Never strand admission if the deploy process disappears before SIGTERM.
    this.until = this.now() + 15_000
    return Response.json({pid:process.pid, idle:true})
  }
}
