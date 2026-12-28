import { serve } from "../src/server.ts";
import { gateway } from "./gateway.ts";

const port = Number(process.env.ZORRO_APP_PORT ?? 7802);
const backend = Number(process.env.ZORRO_BACKEND_PORT ?? 7800);
if (port === backend) throw Error("App and backend need separate ports");
const origin = process.env.ZORRO_ORIGIN || undefined; // An empty setting means local mode.
const server = await serve(port, gateway(backend, origin, process.env.ZORRO_ACCESS_KEY), origin);
console.log("Zorro app listening on loopback port", port);
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.once(signal, () => {
    server.close();
    server.closeAllConnections();
  });
