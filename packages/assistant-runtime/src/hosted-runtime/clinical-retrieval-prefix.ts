import { randomUUID } from "node:crypto";
import { mkdir, open, unlink, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";

import { resolveRuntimePaths } from "@murphai/runtime-state/node";
import type { ClinicalFhirRetrievalCheckpoint } from "@murphai/vault-usecases/clinical-records";

/** Only the active invocation can read this prefix. The portable checkpoint stays on its first page. */
export class ClinicalRetrievalPrefix {
  private file?: FileHandle;

  constructor(private readonly vaultRoot: string) {}

  get pending() { return this.file !== undefined; }

  async append(checkpoint: ClinicalFhirRetrievalCheckpoint) {
    if (!this.file) {
      const root = resolveRuntimePaths(this.vaultRoot).tempRoot;
      await mkdir(root, { recursive: true, mode: 0o700 });
      const name = path.join(root, `clinical-prefix-${randomUUID()}`);
      this.file = await open(name, "wx+", 0o600);
      // POSIX keeps the handle readable and releases all bytes even on process death.
      await unlink(name);
    }
    await this.file.appendFile(JSON.stringify(checkpoint) + "\n");
  }

  async *pages(): AsyncGenerator<ClinicalFhirRetrievalCheckpoint> {
    if (!this.file) return;
    const stream = this.file.createReadStream({ start: 0, autoClose: false });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of lines) yield JSON.parse(line);
    } finally {
      lines.close();
      stream.destroy();
    }
  }

  async clear() {
    await this.file?.close();
    this.file = undefined;
  }
}
