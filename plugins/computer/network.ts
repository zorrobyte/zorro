/**
 * The browser's only way out: a proxy on loopback that connects to public websites and nothing else.
 *
 * Checking URLs in the browser would miss redirects, sockets, workers and names that resolve to a private address.
 * Here every connection is resolved, checked and then made to exactly the address that was checked.
 */
import { resolve4 } from "node:dns/promises";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from "node:http";
import { type AddressInfo, connect, isIP, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import type { Duplex } from "node:stream";
import { local } from "../../src/addresses.ts";

export interface NetworkOptions {
  /** Hosts that stay out of reach, with their subdomains, such as Zorro's own public address. */
  blockedHosts?: readonly string[];
  /** Tests bring their own, so they never leave the machine. */
  resolve?: (host: string) => Promise<string[]>;
  dial?: (address: string, port: number) => Socket;
}

export interface Network {
  readonly url: string;
  close(): Promise<void>;
}

const DIAL_TIMEOUT = 20_000;
const PRIVATE_NAME = /\.(localhost|local|internal|intranet|lan|home|corp|home\.arpa)$/;
/** Headers about one connection, which a proxy must not pass on. */
const HOP = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

/** Why the browser may not reach a host by this name; undefined when it may. */
export function hostProblem(host: string, blocked: readonly string[] = []): string | undefined {
  const name = host.toLowerCase().replace(/\.$/, "");
  if (!name.includes(".") || name.includes(":") || isIP(name) || /\.(\d+|0x[\da-f]*)$/.test(name))
    return "The browser only opens public websites with a domain name.";
  if (PRIVATE_NAME.test(name)) return "The browser cannot reach private networks.";
  if (blocked.some((entry) => name === entry || name.endsWith(`.${entry}`)))
    return "That site is blocked in the configuration.";
  return undefined;
}

/** A web address the browser may open. Throws a message meant for the reader. */
export function publicUrl(value: string, blocked: readonly string[] = []): URL {
  if (!URL.canParse(value)) throw new Error("That is not a complete web address.");
  const url = new URL(value);
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new Error("The browser only opens HTTP and HTTPS addresses.");
  if (url.username || url.password)
    throw new Error("Web addresses must not contain a user name or password.");
  if (url.port && url.port !== "80" && url.port !== "443")
    throw new Error("The browser only uses the standard web ports.");
  const problem = hostProblem(url.hostname, blocked);
  if (problem) throw new Error(problem);
  return url;
}

export async function openNetwork(options: NetworkOptions = {}): Promise<Network> {
  const { blockedHosts = [], resolve = resolve4 } = options;
  const dial = options.dial ?? ((address, port) => connect({ host: address, port }));
  const open = new Set<Duplex>();
  const track = (socket: Duplex) => {
    open.add(socket);
    socket.once("close", () => open.delete(socket));
  };

  const reach = async (host: string, port: number): Promise<Socket> => {
    if (port !== 80 && port !== 443) throw new Error("Not a web port.");
    const problem = hostProblem(host, blockedHosts);
    if (problem) throw new Error(problem);
    const own = Object.values(networkInterfaces()).flatMap((list) =>
      (list ?? []).map((item) => item.address),
    );
    const address = (await resolve(host)).find(
      (ip) => isIP(ip) === 4 && !local.check(ip) && !own.includes(ip),
    );
    if (!address) throw new Error("No public address.");
    const socket = dial(address, port);
    track(socket);
    socket.setTimeout(DIAL_TIMEOUT, () => socket.destroy(new Error("The site did not answer.")));
    socket.once("connect", () => socket.setTimeout(0));
    return socket;
  };

  /** Unencrypted pages arrive as ordinary requests for a complete address. */
  const forward = async (incoming: IncomingMessage, outgoing: ServerResponse) => {
    const url = URL.canParse(incoming.url ?? "") ? new URL(incoming.url!) : undefined;
    if (url?.protocol !== "http:") throw new Error("Expected a complete HTTP address.");
    const socket = await reach(url.hostname, Number(url.port || 80));
    const headers: OutgoingHttpHeaders = { ...incoming.headers, host: url.host };
    for (const name of HOP) delete headers[name];
    const upstream = httpRequest({
      createConnection: () => socket,
      method: incoming.method,
      path: `${url.pathname}${url.search}`,
      headers,
    });
    const fail = () => {
      if (outgoing.headersSent) outgoing.destroy();
      else outgoing.writeHead(502).end();
    };
    upstream.on("error", fail);
    upstream.on("response", (answer) => {
      const received = { ...answer.headers };
      for (const name of HOP) delete received[name];
      try {
        outgoing.writeHead(answer.statusCode ?? 502, received);
      } catch {
        socket.destroy();
        fail();
        return;
      }
      answer.on("error", fail);
      answer.pipe(outgoing);
    });
    outgoing.once("close", () => socket.destroy());
    incoming.pipe(upstream);
  };

  const server = createServer((incoming, outgoing) => {
    forward(incoming, outgoing).catch(() => {
      if (!outgoing.headersSent) outgoing.writeHead(403);
      outgoing.end();
    });
  });

  /** HTTPS and web sockets ask for a tunnel, whose contents stay between the browser and the site. */
  server.on("connect", (incoming, client, head) => {
    track(client);
    client.on("error", () => client.destroy());
    const refuse = () =>
      client.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
    const target = URL.canParse(`http://${incoming.url}`) ? new URL(`http://${incoming.url}`) : undefined;
    if (!target) {
      refuse();
      return;
    }
    reach(target.hostname, Number(target.port || 80)).then((socket) => {
      let connected = false;
      socket.on("error", () => {
        if (connected) client.destroy();
        else refuse();
      });
      client.once("close", () => socket.destroy());
      if (client.destroyed) socket.destroy();
      socket.once("connect", () => {
        connected = true;
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) socket.write(head);
        socket.pipe(client);
        client.pipe(socket);
      });
    }, refuse);
  });

  await new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", done);
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise((done) => {
        server.close(() => done());
        for (const socket of open) socket.destroy();
        server.closeAllConnections();
      }),
  };
}
