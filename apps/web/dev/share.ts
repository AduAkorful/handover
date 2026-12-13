// Gives the dev server's app a public https address for as long as this runs, so an invite link
// opens on a phone or a friend's computer. Anyone with the address can use the app; the test
// nodes, test money and test clock are not behind it (see the second server in server.ts).
//
// It borrows the address from localhost.run over ssh: no account and nothing to install. Their
// server sees the traffic, so this is for trying things out, not for hosting.
//
//   node apps/web/dev/share.ts       with the dev server running; Ctrl+C takes the address down
import { spawn } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const PORT = Number(process.env.PORT ?? 8500);
const dir = path.join(tmpdir(), `handover-web-${PORT}`);
const SITE = path.join(dir, "site");
if (!existsSync(dir) || !(await fetch(`http://127.0.0.1:${PORT + 1}/api/health`).then((r) => r.ok, () => false)))
  throw new Error("Start the dev server first: node apps/web/dev/server.ts");

const ssh = spawn("ssh", [
  "-T", "-o", "StrictHostKeyChecking=accept-new", "-o", "ServerAliveInterval=30", "-o", "ExitOnForwardFailure=yes",
  "-R", `80:127.0.0.1:${PORT + 1}`, "nokey@localhost.run",
], { stdio: ["ignore", "pipe", "pipe"] });

let said = "";
const read = (b: Buffer) => {
  said += b;
  const found = [...said.matchAll(/https:\/\/[a-z0-9-]+\.lhr\.life/g)].at(-1)?.[0];
  said = said.slice(-400);
  if (!found) return;
  const address = `${found}/apps/web/index.html`;
  writeFileSync(SITE, address);
  console.log(`Invite links now start with ${address}\nCtrl+C takes it down.`);
};
ssh.stdout.on("data", read);
ssh.stderr.on("data", read);
const stop = () => { rmSync(SITE, { force: true }); ssh.kill(); };
for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, stop);
ssh.on("exit", (code) => { stop(); console.log(`The address is down (${code ?? "stopped"}).`); process.exit(0); });
