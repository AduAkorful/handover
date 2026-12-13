// The backend as its own process. It is started with the circle's public lock, never its key.
import { createServer } from "node:http";
import { Hub, Refused } from "./hub.ts";
const [cid, circlePub] = process.argv.slice(2), hub = new Hub(cid, circlePub);
createServer(async (q, r) => {
  const send = (n: number, b: unknown) => { r.writeHead(n, { "content-type": "application/json" }); r.end(JSON.stringify(b ?? {})); };
  try {
    let t = ""; for await (const x of q) t += x;
    const b = t ? JSON.parse(t) : {};
    switch (q.url) {
      case "/view": return send(200, await hub.view());
      case "/audit": return send(200, hub.audit());
      case "/join": return send(200, await hub.join(b));
      case "/leave": return send(200, await hub.leave(b.id, b.seat, b.r1, b.sig));
      case "/seats": return send(200, await hub.postSeats(b.shares, b.proof));
      case "/missed": return send(200, await hub.postMissed(b.id, b.share, b.proof));
      // the clock: in the app the backend's own timers do these
      case "/close": return send(200, await hub.close());
      case "/miss": return send(200, hub.miss(b.id));
    }
    send(404, { error: "no such page" });
  } catch (e: any) { send(e instanceof Refused ? e.status : 400, { error: e.message }); }
}).listen(0, "127.0.0.1", function (this: any) { console.log(this.address().port); });
