import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const DEFAULT_OWNER_IDS = ["1454628188717191209", "1442928336329379925"];

/** Discord user IDs allowed to use the PC brain (cérebro 3). */
export const OWNER_IDS = new Set(
  (process.env.HEFESTO_OWNER_IDS?.trim() || DEFAULT_OWNER_IDS.join(","))
    .split(/[\s,;]+/)
    .map((id) => id.trim())
    .filter(Boolean),
);

export function isOwnerId(value: unknown): boolean {
  return typeof value === "string" && OWNER_IDS.has(value.trim());
}

type Release = () => Promise<void>;

/**
 * Writes the per-instance brain grant that the `pc` MCP tools read before
 * executing anything. Prompts run one at a time per instance, so the grant
 * always describes the execution that is currently in flight.
 */
export class BrainGate {
  private readonly root: string;
  private readonly tails = new Map<string, Promise<void>>();

  constructor(root: string) {
    this.root = root;
  }

  private file(instanceId: string): string {
    return join(this.root, instanceId, "brain.json");
  }

  private async writeGrant(instanceId: string, owner: boolean): Promise<void> {
    const file = this.file(instanceId);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ owner, until: Date.now() + 30 * 60_000 }), "utf8");
  }

  private async clearGrant(instanceId: string): Promise<void> {
    try {
      await writeFile(this.file(instanceId), JSON.stringify({ owner: false }), "utf8");
    } catch {
      /* a engine pode ter sido removida */
    }
  }

  /**
   * Waits for the previous prompt of this instance to finish, writes the grant
   * and returns a release function. Callers MUST call release when the turn
   * ends (or fails) so the next prompt can run.
   */
  async acquire(instanceId: string, owner: boolean): Promise<Release> {
    const previous = this.tails.get(instanceId) ?? Promise.resolve();
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const next = previous.then(() => gate);
    this.tails.set(instanceId, next);

    try {
      await previous;
      await this.writeGrant(instanceId, owner);
    } catch (error) {
      releaseGate();
      if (this.tails.get(instanceId) === next) this.tails.delete(instanceId);
      throw error;
    }

    let done = false;
    return async () => {
      if (done) return;
      done = true;
      await this.clearGrant(instanceId);
      releaseGate();
      if (this.tails.get(instanceId) === next) this.tails.delete(instanceId);
    };
  }

  async run<T>(instanceId: string, owner: boolean, task: () => Promise<T>): Promise<T> {
    const release = await this.acquire(instanceId, owner);
    try {
      return await task();
    } finally {
      await release();
    }
  }
}
