// Older edge functions start with `serve` from the old std http
// server module rather than `Deno.serve`. The recorder's preload patches
// `Deno.serve` only, so under the recorder those functions were served but
// never recorded. This shim, mapped over that module by import-map.json for
// recording runs only, routes `serve(handler, init)` through `Deno.serve`,
// which the preload has already patched. Production is untouched: the import
// map is passed only on recording runs.
type Handler = (req: Request, info?: unknown) => Response | Promise<Response>;
interface ServeInit {
  port?: number;
  hostname?: string;
  signal?: AbortSignal;
  onListen?: (params: { hostname: string; port: number }) => void;
  onError?: (error: unknown) => Response | Promise<Response>;
}
export async function serve(handler: Handler, init: ServeInit = {}): Promise<void> {
  const server = Deno.serve({ port: init.port ?? 8000, hostname: init.hostname, signal: init.signal, onListen: init.onListen, onError: init.onError }, handler as Deno.ServeHandler);
  await server.finished;
}
