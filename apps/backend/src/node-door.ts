// Wallets inside web pages reach the hub's Fiber node over a WebSocket. A host with one public
// port (Render) has the API on it, so the API's server passes WebSocket connections on to the node.
// Only the node's peer port is reachable this way; its RPC, which moves money, never is.
import type { IncomingMessage, Server } from "node:http";
import { connect } from "node:net";

/** Plenty for the hub's size; past it new wallets are told to try later rather than starving the node. */
const MAX_OPEN = 500;

/** `ws`: the node's own peer port, like ws://127.0.0.1:8228. */
export function openNodeDoor(server: Server, ws: string, maxOpen = MAX_OPEN) {
  const { hostname, port } = new URL(ws);
  if (!port) throw new Error(`${ws} needs a port`);
  let open = 0;
  server.on("upgrade", (req: IncomingMessage, socket, head) => {
    socket.on("error", () => socket.destroy());
    if (open >= maxOpen) return void socket.end("HTTP/1.1 503 Service Unavailable\r\nconnection: close\r\n\r\n");
    open++;
    const up = connect(Number(port), hostname, () => {
      const lines = ["GET / HTTP/1.1"];
      for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      up.write(`${lines.join("\r\n")}\r\n\r\n`);
      up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on("error", () => socket.destroy());
    socket.once("close", () => { open--; up.destroy(); });
    up.once("close", () => socket.destroy());
  });
}
