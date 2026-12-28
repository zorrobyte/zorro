import { serve } from "../src/server.ts";
import { gateway } from "./gateway.ts";
import { appBind } from "./listen-settings.ts";
import { pagesSettings, servePages } from "./public-pages.ts";

const port = Number(process.env.ZORRO_APP_PORT ?? 7802);
const backend = Number(process.env.ZORRO_BACKEND_PORT ?? 7800);
if (port === backend) throw Error("App and backend need separate ports");
const origin = process.env.ZORRO_ORIGIN || undefined; // An empty setting means local mode.
// All settings are checked before anything listens.
const app = gateway(backend, origin, process.env.ZORRO_ACCESS_KEY);
const bind = appBind(process.env);
const pages = pagesSettings(process.env, { origin, ports: [port, backend] });
const servers = [await serve(port, app, origin, {}, bind)];
if (pages) {
  servers.push(await servePages({ ...pages, backend }));
  console.log("Zorro public pages on loopback port", pages.port);
}
console.log("Zorro app listening on", bind === "127.0.0.1" ? "loopback" : bind, "port", port);
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.once(signal, () => {
    for (const server of servers) {
      server.close();
      server.closeAllConnections();
    }
  });
