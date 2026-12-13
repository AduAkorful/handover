// The one public port: API calls are answered, WebSocket connections go to the node's peer port.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { after, before, test } from "node:test";
import { openNodeDoor } from "../src/node-door.ts";

const listen = async (s: Server) => { s.listen(0, "127.0.0.1"); await once(s, "listening"); return (s.address() as AddressInfo).port; };
const until = async (ok: () => boolean) => { for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(ok()); };
let node: Server, api: Server, port: number, nodeSockets = 0;

before(async () => {
  // A stand-in for the node: accepts the handshake, then sends back whatever it's sent.
  node = createServer();
  node.on("upgrade", (req, s) => {
    nodeSockets++;
    s.on("close", () => nodeSockets--);
    s.on("error", () => {});
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    s.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`);
    s.pipe(s);
  });
  const at = await listen(node);
  api = createServer((_q, r) => r.end("api"));
  openNodeDoor(api, `ws://127.0.0.1:${at}`, 2);
  port = await listen(api);
});
after(() => { api.close(); node.close(); api.closeAllConnections(); node.closeAllConnections(); });

async function dial() {
  const s = connect(port, "127.0.0.1");
  let got = "";
  s.on("data", (d) => (got += d));
  s.on("error", () => {});
  await once(s, "connect");
  s.write("GET / HTTP/1.1\r\nhost: x\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-version: 13\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n");
  await until(() => got.includes("\r\n\r\n"));
  return { s, said: () => got };
}

test("connections reach the node, the API still answers, and places free up when wallets leave", async () => {
  const a = await dial(), b = await dial();
  assert.match(a.said(), /^HTTP\/1\.1 101/);
  assert.match(a.said(), /s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/, "the node saw the wallet's own handshake");
  a.s.write("hello node");
  await until(() => a.said().endsWith("hello node"));
  assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), "api");

  assert.match((await dial()).said(), /^HTTP\/1\.1 503/, "full");
  a.s.destroy();
  await until(() => nodeSockets === 1);
  const c = await dial();
  assert.match(c.said(), /^HTTP\/1\.1 101/);
  b.s.destroy(); c.s.destroy();
  await until(() => nodeSockets === 0);
});
