/** A small JSON HTTP server and client that the agents use to talk to each other. */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { jsonSafe } from "./log.js";

export type Handler = (body: any) => Promise<unknown>;

export interface Served {
  url: string;
  close(): Promise<void>;
}

/** Keys of routes are "METHOD path", such as "POST /quote" */
export function serve(routes: Record<string, Handler>, port = 0, corsOpen = false): Promise<Served> {
  const server: Server = createServer(async (req, res) => {
    const send = (code: number, payload: unknown) => {
      const headers: Record<string, string> = { "content-type": "application/json; charset=utf-8" };
      if (corsOpen) headers["access-control-allow-origin"] = "*";
      res.writeHead(code, headers);
      res.end(JSON.stringify(payload, jsonSafe));
    };
    try {
      const path = (req.url ?? "/").split("?")[0];
      const handler = routes[`${req.method} ${path}`];
      if (!handler) return send(404, { error: `Unknown route: ${req.method} ${path}` });
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : {};
      send(200, await handler(body));
    } catch (e) {
      send(400, { error: (e as Error).message ?? String(e) });
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const { port: p } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${p}`,
        close: () =>
          new Promise<void>((r) => {
            server.closeAllConnections?.();
            server.close(() => r());
          }),
      });
    });
  });
}

export class RemoteError extends Error {
  constructor(
    message: string,
    readonly url: string,
  ) {
    super(message);
    this.name = "RemoteError";
  }
}

async function parse<T>(url: string, res: Response): Promise<T> {
  const data = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) throw new RemoteError(data?.error ?? `HTTP ${res.status}`, url);
  return data as T;
}

export async function post<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body, jsonSafe),
  });
  return parse<T>(url, res);
}

export async function get<T>(url: string): Promise<T> {
  return parse<T>(url, await fetch(url));
}
