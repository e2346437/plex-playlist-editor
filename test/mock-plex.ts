import { createServer, type Server } from "node:http";

export type MockFetchHandler = (input: RequestInfo | URL, init?: RequestInit) => Response | Promise<Response>;

export class MockPlexServer {
  readonly url: string;
  private closed = false;
  private constructor(private server: Server, url: string) { this.url = url; }

  static async start(handler: MockFetchHandler): Promise<MockPlexServer> {
    const server = createServer(async (request, reply) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks).toString("utf8");
      const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const init: RequestInit = {
        method: request.method,
        headers: request.headers as HeadersInit,
        ...(body ? { body } : {}),
      };
      try {
        const response = await handler(new URL(request.url ?? "/", origin), init);
        reply.statusCode = response.status;
        response.headers.forEach((value, key) => reply.setHeader(key, value));
        reply.end(await response.text());
      } catch {
        reply.statusCode = 500;
        reply.end("synthetic mock failure");
      }
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Mock Plex HTTP server did not bind");
    return new MockPlexServer(server, `http://127.0.0.1:${address.port}`);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await new Promise<void>((resolve, reject) => this.server.close((error) => error ? reject(error) : resolve()));
  }
}
