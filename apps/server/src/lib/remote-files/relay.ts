import type { ServerResponse } from "node:http";
import type { Readable } from "node:stream";
import { z } from "zod";
import { writeAudit } from "../audit.js";
import { getPublicBaseUrl } from "../app-settings.js";
import { dispatchUntrackedScript } from "../command-agent.js";
import { pool } from "../database.js";
import { createOpaqueToken } from "../security.js";
import { openFile, statPath } from "../storage/operations.js";
import { machineScript, type MachineJob } from "./machine-programs.js";

// Files move between an enrolled machine and an operator without being stored
// here. One side's request body is written straight into the other side's
// response, and the writer waits whenever the reader is behind, so a transfer
// costs cfman its bandwidth and a socket buffer - no disk, no hashing, and the
// same memory for a 10 KB file as for a 10 GB one. Nothing runs while nobody
// is transferring.
//
// Operations live in this process's memory on purpose: they are a pair of open
// sockets, which no database row could bring back after a restart.

export const MAX_LISTED_ENTRIES = 5_000;
const MAX_ACTIVE_OPERATIONS = 24;
const MACHINE_ANSWER_MS = 45_000;
const CLIENT_START_MS = 60_000;
const IDLE_MS = 120_000;
// A final request waits this long for the machine to put the file in place.
// Shorter than Cloudflare's 100-second limit on a silent response.
const FINISH_WAIT_MS = 60_000;
const STATE_WAIT_MS = 20_000;
// A finished operation stays known for a while, so whoever asks next is told
// how it ended rather than that it never existed.
const REMEMBER_MS = 120_000;

export class RemoteFileError extends Error {
  constructor(public statusCode: number, message: string) {
    super(message);
  }
}

type Requester = { userId: string; ipAddress: string };
type RelayKind = "list" | "download" | "upload";
type Outcome = { ok: true; path?: string } | { ok: false; error: string };

export type RelayState = { received: number; size: number | null; done: boolean; clientReady: boolean; path?: string };

const listingReport = z.object({
  ok: z.literal(true),
  path: z.string(),
  parent: z.string().nullable(),
  separator: z.string().length(1),
  truncated: z.boolean(),
  entries: z.array(z.object({
    name: z.string(),
    kind: z.enum(["folder", "file", "other"]),
    hidden: z.boolean(),
    size: z.number().nullable(),
    modifiedMs: z.number().nullable(),
    // As ls prints it, e.g. -rw-r--r--. Windows has no equivalent and omits it.
    mode: z.string().max(16).nullable().default(null)
  })).max(MAX_LISTED_ENTRIES)
});
const failureReport = z.object({ ok: z.literal(false), error: z.string() });
const sendReport = z.object({ ok: z.literal(true), size: z.number().int().min(0), fileSize: z.number().int().min(0), name: z.string().min(1) });
const receiveReport = z.object({ ok: z.literal(true), path: z.string() });

export type RemoteListing = Omit<z.infer<typeof listingReport>, "ok">;

class Relay {
  readonly machineToken = createOpaqueToken();
  readonly clientToken = createOpaqueToken();
  received = 0;
  size: number | null = null;
  // Larger than size when only the start of the file was asked for.
  fileSize: number | null = null;
  name = "";
  clientReady = false;
  listing: RemoteListing | null = null;
  // Set when the bytes come out of the file store instead of a client.
  storagePath: string | null = null;
  outcome: Outcome | null = null;
  private busy = false;
  private answered = false;
  private sink: ServerResponse | null = null;
  private waiters = new Set<() => void>();
  private timer: NodeJS.Timeout;

  constructor(
    readonly kind: RelayKind,
    readonly tunnelId: string,
    readonly remotePath: string,
    readonly requester: Requester
  ) {
    this.timer = this.expireAfter(MACHINE_ANSWER_MS, "The machine did not answer. Check that its tunnel is online and that it can reach cfman.");
  }

  private expireAfter(ms: number, message: string): NodeJS.Timeout {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.finish({ ok: false, error: message }), ms);
    this.timer.unref();
    return this.timer;
  }

  private notify(): void {
    for (const wake of [...this.waiters]) wake();
  }

  // Resolves once the condition holds, or after the time limit either way.
  async until(condition: () => boolean, ms: number): Promise<void> {
    if (condition()) return;
    await new Promise<void>((resolve) => {
      const settle = () => {
        clearTimeout(timer);
        this.waiters.delete(wake);
        resolve();
      };
      const wake = () => { if (condition()) settle(); };
      const timer = setTimeout(settle, ms);
      timer.unref();
      this.waiters.add(wake);
    });
  }

  async answer(): Promise<void> {
    await this.until(() => this.answered || this.outcome !== null, MACHINE_ANSWER_MS + 5_000);
    this.assertOpen(409);
  }

  markAnswered(): void {
    if (this.answered) return;
    this.answered = true;
    this.expireAfter(CLIENT_START_MS, "The transfer was not started in time");
    this.notify();
  }

  assertOpen(statusCode = 410): void {
    if (this.outcome && !this.outcome.ok) throw new RemoteFileError(statusCode, this.outcome.error);
  }

  state(): RelayState {
    this.assertOpen();
    return {
      received: this.received,
      size: this.size,
      done: this.outcome !== null,
      clientReady: this.clientReady,
      ...(this.outcome?.ok && this.outcome.path !== undefined ? { path: this.outcome.path } : {})
    };
  }

  attachSink(response: ServerResponse, headers: Record<string, string>): void {
    if (this.sink || this.outcome) throw new RemoteFileError(409, "This transfer has already been started");
    this.sink = response;
    response.on("close", () => {
      // A reader that has every byte may hang up before this side has seen
      // its own last write complete, so writableFinished cannot be what tells
      // a finished transfer from a broken one. The byte count can.
      if (this.received !== this.size) {
        this.finish({ ok: false, error: this.kind === "download" ? "The download was stopped" : "The machine dropped the connection" });
      } else if (this.kind === "download") {
        this.finish({ ok: true });
      } else if (!this.outcome) {
        // An upload is only over once the machine reports the file in place.
        this.expireAfter(FINISH_WAIT_MS, "The machine did not confirm that it saved the file");
      }
    });
    response.on("error", () => undefined);
    response.writeHead(200, {
      ...headers,
      "Content-Length": String(this.size),
      "Cache-Control": "private, no-store, no-transform",
      "X-Content-Type-Options": "nosniff",
      // Stops an nginx in front from spooling the stream to its own disk.
      "X-Accel-Buffering": "no"
    });
    response.flushHeaders();
    if (this.kind === "download") {
      this.clientReady = true;
      this.expireAfter(IDLE_MS, "The transfer stalled");
    }
    if (this.size === 0) this.endSink();
    this.notify();
  }

  private endSink(): void {
    if (!this.sink || this.sink.writableEnded) return;
    this.expireAfter(IDLE_MS, "The transfer stalled");
    this.sink.end();
  }

  // Passes one request body on. The count of bytes handed over is exact even
  // when the request dies half way, which is what lets its sender resume.
  async pass(body: Readable, offset: number): Promise<void> {
    this.assertOpen();
    const sink = this.sink;
    if (!sink || this.size === null) throw new RemoteFileError(409, "The other side is not connected yet");
    if (this.busy || offset !== this.received) {
      throw new RemoteFileError(409, `Expected offset ${this.received}${this.busy ? " once the previous request has ended" : ""}`);
    }
    this.busy = true;
    this.clientReady = true;
    try {
      for await (const chunk of body as AsyncIterable<Buffer>) {
        this.assertOpen();
        if (this.received + chunk.length > this.size) throw new RemoteFileError(400, "More bytes were sent than the declared size");
        const flushed = sink.write(chunk);
        this.received += chunk.length;
        this.expireAfter(IDLE_MS, "The transfer stalled");
        if (!flushed && !sink.destroyed) {
          await new Promise<void>((resolve) => {
            const settle = () => { sink.off("drain", settle); sink.off("close", settle); resolve(); };
            sink.on("drain", settle);
            sink.on("close", settle);
          });
        }
      }
    } finally {
      this.busy = false;
    }
    this.assertOpen();
    if (this.received === this.size) this.endSink();
  }

  async finished(): Promise<RelayState> {
    if (this.kind === "upload" && this.received === this.size) await this.until(() => this.outcome !== null, FINISH_WAIT_MS);
    this.assertOpen(409);
    return this.state();
  }

  finish(outcome: Outcome): void {
    if (this.outcome) return;
    this.outcome = outcome;
    clearTimeout(this.timer);
    if (!outcome.ok && this.sink && !this.sink.writableFinished) this.sink.destroy();
    this.notify();
    setTimeout(() => {
      byMachineToken.delete(this.machineToken);
      byClientToken.delete(this.clientToken);
    }, REMEMBER_MS).unref();
    if (this.kind === "list") return;
    void writeAudit({
      actorUserId: this.requester.userId,
      action: this.kind === "download" ? "tunnel.remote_file_downloaded" : "tunnel.remote_file_uploaded",
      entityType: "tunnel",
      entityId: this.tunnelId,
      details: {
        path: printable(this.remotePath),
        ...(this.storagePath === null ? {} : { storagePath: this.storagePath }),
        size: this.size,
        ...(this.fileSize === null || this.fileSize === this.size ? {} : { fileSize: this.fileSize }),
        transferred: this.received,
        status: outcome.ok ? "succeeded" : "failed",
        ...(outcome.ok ? {} : { error: printable(outcome.error) })
      },
      ipAddress: this.requester.ipAddress
    }).catch((error) => console.error("Unable to record a file transfer in the audit log", error));
  }
}

const byMachineToken = new Map<string, Relay>();
const byClientToken = new Map<string, Relay>();

// PostgreSQL's jsonb refuses a lone surrogate, which a Unix file name that is
// not valid UTF-8 contains.
export function printable(value: string): string {
  return value.replace(/[\uD800-\uDFFF]/gu, "\uFFFD").replaceAll("\0", "");
}

export function relayForMachine(token: string): Relay {
  const relay = byMachineToken.get(token);
  if (!relay) throw new RemoteFileError(404, "This operation does not exist or is over");
  return relay;
}

export function relayForClient(token: string): Relay {
  const relay = byClientToken.get(token);
  if (!relay) throw new RemoteFileError(404, "This transfer does not exist or is over");
  return relay;
}

async function activePlatform(tunnelId: string): Promise<"windows" | "unix"> {
  const result = await pool.query(
    `SELECT platform FROM enrollments
      WHERE tunnel_id = $1 AND status IN ('ready', 'installed')
        AND unenrolled_at IS NULL AND deleted_at IS NULL
      ORDER BY COALESCE(installed_at, claimed_at, created_at) DESC
      LIMIT 1`,
    [tunnelId]
  );
  if (!result.rows[0]) throw new RemoteFileError(409, "This tunnel has no active enrollment");
  return result.rows[0].platform === "windows" ? "windows" : "unix";
}

async function start(relay: Relay, job: Omit<MachineJob, "base">): Promise<void> {
  const active = [...byMachineToken.values()].filter((entry) => entry.outcome === null).length;
  if (active >= MAX_ACTIVE_OPERATIONS) {
    relay.finish({ ok: false, error: "Too many file operations are running" });
    throw new RemoteFileError(429, "Too many file operations are running. Try again when one of them is done.");
  }
  byMachineToken.set(relay.machineToken, relay);
  byClientToken.set(relay.clientToken, relay);
  try {
    const platform = await activePlatform(relay.tunnelId);
    const base = `${await getPublicBaseUrl()}/api/public/remote-files/machine/${relay.machineToken}`;
    await dispatchUntrackedScript(relay.tunnelId, machineScript(platform, { ...job, base }), MACHINE_ANSWER_MS);
  } catch (error) {
    const message = error instanceof Error ? error.message : "The command agent could not be reached";
    relay.finish({ ok: false, error: message });
    throw error instanceof RemoteFileError ? error : new RemoteFileError(409, message);
  }
  await relay.answer();
}

export async function listRemoteFolder(tunnelId: string, path: string, requester: Requester): Promise<RemoteListing> {
  const relay = new Relay("list", tunnelId, path, requester);
  await start(relay, { kind: "list", path, maxEntries: MAX_LISTED_ENTRIES });
  return relay.listing!;
}

export async function prepareDownload(tunnelId: string, path: string, requester: Requester, limit?: number): Promise<Relay> {
  const relay = new Relay("download", tunnelId, path, requester);
  await start(relay, { kind: "send", path, limit });
  return relay;
}

export async function prepareUpload(
  tunnelId: string,
  input: { folder: string; name: string; size: number; overwrite: boolean },
  requester: Requester,
  storagePath: string | null = null
): Promise<Relay> {
  const relay = new Relay("upload", tunnelId, `${input.folder} -> ${input.name}`, requester);
  relay.storagePath = storagePath;
  relay.size = input.size;
  relay.name = input.name;
  await start(relay, { kind: "receive", ...input });
  return relay;
}

/**
 * Sends a file that is already in the file store. cfman reads it itself, so
 * the bytes never make a detour through the operator's browser. Returns as
 * soon as the machine is ready; progress and outcome are the relay's state.
 */
export async function sendStoredFile(
  tunnelId: string,
  input: { path: string; folder: string; overwrite: boolean },
  requester: Requester
): Promise<Relay> {
  const stored = await statPath(input.path);
  if (!stored) throw new RemoteFileError(404, `${input.path} is not in the file store`);
  if (stored.kind !== "file") throw new RemoteFileError(400, `${input.path} is a folder; only files can be sent`);
  const relay = await prepareUpload(
    tunnelId,
    { folder: input.folder, name: stored.name, size: stored.size, overwrite: input.overwrite },
    requester,
    stored.path
  );
  void passStoredFile(relay, stored.path);
  return relay;
}

async function passStoredFile(relay: Relay, path: string): Promise<void> {
  let stream: Readable | null = null;
  try {
    stream = (await openFile(path)).stream;
    await relay.pass(stream, 0);
    if (relay.received !== relay.size) throw new Error("The stored file changed while it was being sent");
  } catch (error) {
    relay.finish({ ok: false, error: error instanceof Error ? error.message : "Unable to read the stored file" });
  } finally {
    stream?.destroy();
  }
}

export function acceptMachineReport(relay: Relay, body: unknown): void {
  const failure = failureReport.safeParse(body);
  if (failure.success) {
    relay.finish({ ok: false, error: failure.data.error.slice(0, 1_000) });
    return;
  }
  relay.assertOpen();
  if (relay.kind === "list") {
    const { ok: _ok, ...listing } = listingReport.parse(body);
    relay.listing = listing;
    relay.markAnswered();
    relay.finish({ ok: true });
  } else if (relay.kind === "download") {
    const report = sendReport.parse(body);
    if (relay.size !== null) return;
    relay.size = report.size;
    relay.fileSize = report.fileSize;
    relay.name = report.name;
    relay.markAnswered();
  } else {
    const report = receiveReport.parse(body);
    if (relay.received !== relay.size) throw new RemoteFileError(409, "The file is not complete");
    relay.finish({ ok: true, path: report.path });
  }
}

export async function waitForClient(relay: Relay): Promise<void> {
  await relay.until(() => relay.clientReady || relay.outcome !== null, STATE_WAIT_MS);
}
