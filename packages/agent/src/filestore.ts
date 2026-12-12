// A SecretStore in one JSON file, for an agent running on a server or a laptop. The file
// holds the keys that open every deliverable the agent has paid for, so it is written
// owner-only (0600) and replaced atomically: a crash mid-write leaves the old file.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { SecretStore } from "../../client/src/store.ts";

export class FileStore implements SecretStore {
  readonly file: string;
  private data: Record<string, unknown>;

  constructor(file: string) {
    this.file = file;
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.data = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  }

  async get<T>(key: string) {
    const v = this.data[key];
    return v === undefined ? undefined : (structuredClone(v) as T);
  }

  async set<T>(key: string, value: T) {
    this.data[key] = structuredClone(value);
    this.flush();
  }

  async delete(key: string) {
    delete this.data[key];
    this.flush();
  }

  async keys(prefix: string) {
    return Object.keys(this.data).filter((k) => k.startsWith(prefix)).sort();
  }

  private flush() {
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 1), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
  }
}
