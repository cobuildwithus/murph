import { AsyncLocalStorage } from "node:async_hooks";
import { createSocket, type Socket } from "node:dgram";
import { writeSync } from "node:fs";
import { types } from "node:util";
import {
  CLI_TIMING_CPU_PHASES, CLI_TIMING_ENDPOINT_ENV, addCliPhaseSample, cliTimingCommand, CLI_TIMING_MAX_REPORT_BYTES, CLI_TIMING_MAX_SPANS,
  emptyCliTiming, incrementCliTimingDrop, isCliTimingProducerPhase, mergeCliTiming, normalizeCliTiming,
  cliTimingFailureCode, cliTimingFailureStage, cliTimingRejectionFailure, cliTimingValidationFailure, cliTimingSourceCauseFailure,
  readCliTimingOwnData, type CliFailureTiming,
  type CliPhaseTiming, type CliTiming, type CliTimingOutcome, type CliTimingProducerPhase,
} from "../cli-timing.ts";

export { CLI_TIMING_ENDPOINT_ENV } from "../cli-timing.ts";
interface Collection {
  report: CliTiming;
  publish: (report: CliTiming) => void;
  closed: boolean;
  openInvocations: number;
}
interface Invocation {
  command: string;
  phases: CliPhaseTiming[];
  started: bigint;
  dispatchEnded: bigint | null;
  dispatchStarted: boolean;
  outcome: CliTimingOutcome;
  failure: CliFailureTiming | null;
  closed: boolean;
  actionEnded: boolean;
  spans: number;
  activeSpans: number;
  collection: Collection;
}
const invocations = new AsyncLocalStorage<Invocation>();
const noop = () => {};
// Original errors are live objects, unlike JSON transport input. Native proxy
// detection rejects even revoked proxies without invoking their descriptor traps.
function ownData(value: unknown, key: string): unknown {
  return types.isProxy(value) ? undefined : readCliTimingOwnData(value, key);
}
const elapsedUs = (start: bigint) => Number((process.hrtime.bigint() - start) / 1_000n);
function readProcessCpu(previous?: NodeJS.CpuUsage): NodeJS.CpuUsage | undefined {
  try { return process.cpuUsage(previous); } catch { return undefined; }
}

/** Inclusive spans, summed per fixed name. Overlapping/nested spans are NOT additive.
 * No samples from another invocation, completed scope, or unawaited late work escape.
 */
export function startCliPhase(phase: CliTimingProducerPhase): () => void {
  const invocation = invocations.getStore();
  if (!invocation || invocation.closed || invocation.collection.closed) return noop;
  if (!isCliTimingProducerPhase(phase) || invocation.spans >= CLI_TIMING_MAX_SPANS) {
    invocation.collection.report.droppedSpans = incrementCliTimingDrop(invocation.collection.report.droppedSpans);
    return noop;
  }
  invocation.spans += 1;
  invocation.activeSpans += 1;
  const started = process.hrtime.bigint();
  const startedCpu = CLI_TIMING_CPU_PHASES.includes(phase) ? readProcessCpu() : undefined;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    invocation.activeSpans -= 1;
    if (invocation.closed || invocation.collection.closed) return;
    const us = elapsedUs(started);
    const cpu = startedCpu ? readProcessCpu(startedCpu) : undefined;
    if (!addCliPhaseSample(invocation.phases, phase, us, cpu ? cpu.user + cpu.system : undefined)) {
      invocation.collection.report.droppedSpans = incrementCliTimingDrop(invocation.collection.report.droppedSpans);
    }
  };
}

/** Publish one accumulated wall sample for work already awaited in this scope.
 * The caller owns its fixed operation boundary; no work count or CPU is inferred.
 */
export function recordCliPhase(phase: CliTimingProducerPhase, durationUs: number): void {
  const invocation = invocations.getStore();
  if (!invocation || invocation.closed || invocation.collection.closed) return;
  if (!isCliTimingProducerPhase(phase) || invocation.spans >= CLI_TIMING_MAX_SPANS) {
    invocation.collection.report.droppedSpans = incrementCliTimingDrop(invocation.collection.report.droppedSpans);
    return;
  }
  invocation.spans += 1;
  if (!addCliPhaseSample(invocation.phases, phase, durationUs)) {
    invocation.collection.report.droppedSpans = incrementCliTimingDrop(invocation.collection.report.droppedSpans);
  }
}

export async function timeCliPhase<T>(phase: CliTimingProducerPhase, run: () => Promise<T>): Promise<T> {
  const end = startCliPhase(phase);
  try { return await run(); } finally { end(); }
}

/** Time synchronous query work without inserting an asynchronous boundary. */
export function timeCliPhaseSync<T>(phase: CliTimingProducerPhase, run: () => T): T {
  const end = startCliPhase(phase);
  try { return run(); } finally { end(); }
}

/** Called only with Incur's resolved registered path, never argv/display text. */
export async function timeCliDispatch(command: string, next: () => Promise<void>): Promise<void> {
  const invocation = invocations.getStore();
  if (!invocation || invocation.closed || invocation.collection.closed) { await next(); return; }
  const first = !invocation.dispatchStarted;
  invocation.command = first ? cliTimingCommand(command) : "other";
  invocation.dispatchStarted = true;
  if (first) addCliPhaseSample(invocation.phases, "setup", elapsedUs(invocation.started));
  const end = startCliPhase("dispatch");
  try { await next(); }
  catch (error) { noteCliTimingFailure(error); invocation.outcome = "error"; throw error; }
  finally { end(); invocation.dispatchEnded = process.hrtime.bigint(); }
}

/** Exported entrypoints own scopes; batch's existing recursive action calls get
 * separate scopes but share one bounded subprocess report. No authority is moved
 * from the CLI's vault-context AsyncLocalStorage into this diagnostic context.
 */
export async function withCliTiming<T>(
  run: () => Promise<T>,
  publish?: (report: CliTiming) => void,
): Promise<T> {
  const parent = invocations.getStore();
  const inherited = parent && !parent.closed && !parent.collection.closed ? parent.collection : null;
  const sender = inherited?.publish ?? publish ?? createCliTimingSender();
  if (!sender) return await run();
  const collection = inherited ?? { report: emptyCliTiming(), publish: sender,
    closed: false, openInvocations: 0 };
  collection.openInvocations += 1;
  const invocation: Invocation = { command: "other", phases: [], started: process.hrtime.bigint(),
    dispatchEnded: null, dispatchStarted: false, outcome: "unknown", failure: null, closed: false, actionEnded: false,
    spans: 0, activeSpans: 0, collection };
  return await invocations.run(invocation, async () => {
    try {
      const result = await run();
      if (invocation.outcome !== "error") invocation.outcome = "ok";
      return result;
    } catch (error) {
      noteCliTimingFailure(error);
      // bin.ts treats broken pipes specially; do not reinterpret them here.
      invocation.outcome = isBrokenPipe(error) ? "unknown" : "error";
      throw error;
    } finally {
      finishInvocation(invocation);
      if (!inherited) publishCollection(collection);
    }
  });
}

/** The bridge observes original typed errors before Incur projection. Later
 * dispatch/exit catches only provide a fallback; one invocation contributes at
 * most one observation, regardless of rethrows, wrapping or object reuse.
 */
export function noteCliTimingFailure(error: unknown): void {
  const invocation = invocations.getStore();
  if (!invocation || invocation.closed || invocation.collection.closed || invocation.failure) return;
  const rawCode = ownData(error, "code");
  const name = rawCode === undefined ? ownData(error, "name") : undefined;
  const incurValidation = name === "Incur.ValidationError" || name === "Incur.ParseError";
  const validation = incurValidation || name === "ZodError";
  // Murph's pinned Incur error-envelope patch maps both exact types to this
  // code (incur-smoke.test.ts), unlike unpatched upstream ParseError handling.
  const code = rawCode ?? (incurValidation ? "VALIDATION_ERROR" :
    name === "ZodError" ? "invalid_payload" : undefined);
  const context = ownData(error, "context");
  const stage = ownData(context, "stage") ?? ownData(error, "stage") ??
    (validation ? "validation" : undefined);
  const failureCode = cliTimingFailureCode(code, invocation.command);
  // Pass only a detached own-data value to the portable finite selector. No
  // original object or nested proxy reaches its descriptor reads.
  const sourceCause = cliTimingSourceCauseFailure(invocation.command, code,
    { context: { vaultCode: ownData(context, "vaultCode") } }, "context");
  if (failureCode === "unknown" && !sourceCause.sourceCause &&
      (invocation.command === "meal edit" || invocation.command === "meal remove-photo")) {
    sourceCause.sourceCause = { code: rawCode === undefined ? "missing_code" : "unrecognized_code" };
  }
  // Domain validation uses fieldErrors; schema-owned publicIssues take precedence.
  invocation.failure = { code: failureCode, stage: cliTimingFailureStage(stage), count: 1,
    ...cliTimingValidationFailure(invocation.command, code, error, "fieldErrors"),
    ...cliTimingValidationFailure(invocation.command, code, error, "publicIssues"),
    ...cliTimingRejectionFailure(invocation.command, code, error, "cliTimingRejection"),
    ...sourceCause };
}

// Incur may call process.exit before an outer finally executes. Observe the
// authoritative code, then delegate unchanged; transport remains best-effort.
export function isCliTimingActive(): boolean {
  const invocation = invocations.getStore();
  return !!invocation && !invocation.closed && !invocation.collection.closed;
}
export function noteCliTimingExit(code: number, terminating: boolean): void {
  const invocation = invocations.getStore();
  if (!invocation || invocation.closed || invocation.collection.closed) return;
  invocation.outcome = code === 0 ? "ok" : "error";
  if (!terminating) return;
  finishInvocation(invocation);
  publishCollection(invocation.collection);
}
function publishCollection(collection: Collection): void {
  if (collection.closed) return;
  collection.closed = true;
  collection.report.droppedCalls = incrementCliTimingDrop(
    collection.report.droppedCalls, collection.openInvocations);
  collection.report.reportCount = 1;
  try { collection.publish(collection.report); } catch { /* Diagnostic-only sink. */ }
}
/** End the action separately from entrypoint teardown; not pure serialization. */
export function finishCliTimingAction(): void {
  const invocation = invocations.getStore();
  if (invocation && !invocation.closed && !invocation.collection.closed) finishAction(invocation);
}
function finishAction(invocation: Invocation): void {
  if (invocation.actionEnded) return;
  invocation.actionEnded = true;
  if (invocation.dispatchEnded !== null) {
    addCliPhaseSample(invocation.phases, "post-dispatch", elapsedUs(invocation.dispatchEnded));
  } else if (!invocation.dispatchStarted) {
    addCliPhaseSample(invocation.phases, "unattributed", elapsedUs(invocation.started));
  }
}
function isBrokenPipe(error: unknown): boolean {
  return ownData(error, "code") === "EPIPE";
}
function finishInvocation(invocation: Invocation): void {
  if (invocation.closed) return;
  invocation.collection.openInvocations -= 1;
  if (invocation.collection.closed) { invocation.closed = true; return; }
  finishAction(invocation);
  addCliPhaseSample(invocation.phases, "total", elapsedUs(invocation.started));
  invocation.closed = true;
  invocation.collection.report.droppedSpans = incrementCliTimingDrop(
    invocation.collection.report.droppedSpans, invocation.activeSpans);
  if (invocation.command === "batch") {
    // Inclusive parent time is deliberately NOT a second set of child samples.
    invocation.collection.report.batchContainers = incrementCliTimingDrop(invocation.collection.report.batchContainers);
    return;
  }
  mergeCliTiming(invocation.collection.report, { ...emptyCliTiming(), commands: [{
    command: invocation.command, outcome: invocation.outcome, calls: 1,
    phases: invocation.phases,
    ...(invocation.outcome === "ok" ? {} : {
      failures: [invocation.failure ?? { code: "unknown", stage: "unknown", count: 1 }],
    }),
  }] });
}

function localSummary({ command, outcome, phases }: Pick<Invocation, "command" | "outcome" | "phases">) {
  const total = phases.find(entry => entry.phase === "total")!;
  return { command, outcome, totalMs: total.sumUs / 1_000,
    phases: Object.fromEntries(phases.filter(entry => entry !== total)
      .map(({ phase, sumUs, count }) => [phase, { ms: sumUs / 1_000, count }] as const)) };
}

function formatLocalSummary(summary: ReturnType<typeof localSummary>): string {
  const phases = Object.entries(summary.phases).map(([phase, { ms, count }]) =>
    `${phase}=${ms}ms(${count})`);
  return [summary.command, summary.outcome, `total=${summary.totalMs}ms`, ...phases].join(" ");
}

function writeStderrLine(line: string): void {
  const buffer = Buffer.from(`${line}\n`, "utf8");
  let offset = 0;
  let retries = 0;
  while (offset < buffer.length) {
    try {
      const written = writeSync(2, buffer, offset, buffer.length - offset);
      if (written <= 0) return;
      offset += written;
      retries = 0;
    } catch (error) {
      if (ownData(error, "code") === "EAGAIN" && retries < 8) {
        retries += 1;
        continue;
      }
      return;
    }
  }
}

function createCliTimingSender(): Collection["publish"] | null {
  const send = createUdpSender();
  const stderr = process.env.MURPH_CLI_TIMING_STDERR;
  if (stderr !== "1" && stderr !== "json") return send;
  return report => {
    send?.(report);
    const invocation = invocations.getStore()!;
    const summary = localSummary(invocation);
    const children = invocation.command === "batch" ? report.commands.map(localSummary) : undefined;
    // A terminating Incur exit can follow immediately. Write the one local
    // line synchronously, projecting only command, outcome and wall timings.
    const line = stderr === "json" ? JSON.stringify({ ...summary, children })
      : [summary, ...(children ?? [])].map(formatLocalSummary).join(" | ");
    writeStderrLine(line);
  };
}

/** One loopback datagram per subprocess; no await, filesystem, result-channel
 * output, retry or keepalive. Fixed synchronous lookup lets native bind/send
 * reach the kernel even immediately before process.exit. Delivery is still
 * best-effort (including native send-buffer pressure); exits never wait on it.
 */
function createUdpSender(): ((report: CliTiming) => void) | null {
  const endpoint = process.env[CLI_TIMING_ENDPOINT_ENV];
  const match = endpoint?.match(/^(\d{1,5}):([a-f0-9]{32})$/u);
  if (!match || Number(match[1]) < 49_152 || Number(match[1]) > 65_535) return null;
  const startedUs = Number(process.hrtime.bigint() / 1_000n);
  let socket: Socket;
  try {
    socket = createSocket({ type: "udp4",
      // Even numeric addresses use asynchronous dns.lookup by default. Both
      // endpoints are source-owned IPv4 loopback; no DNS work is necessary.
      lookup: (_hostname, _options, callback) => callback(null, "127.0.0.1", 4),
    });
    socket.unref();
    socket.on("error", () => { try { socket.close(); } catch {} });
    // Avoid cluster's asynchronous shared-handle bind as well.
    socket.bind({ port: 0, address: "127.0.0.1", exclusive: true });
  } catch { return null; }
  let sent = false;
  return (source) => {
    if (sent) return;
    sent = true;
    try {
      const timing = normalizeCliTiming(source);
      if (!timing) { socket.close(); return; }
      const endedUs = Number(process.hrtime.bigint() / 1_000n);
      const encode = () => JSON.stringify({ key: match[2], startedUs, endedUs, timing });
      let data = encode();
      while (Buffer.byteLength(data) > CLI_TIMING_MAX_REPORT_BYTES && timing.commands.length > 0) {
        timing.droppedCalls = incrementCliTimingDrop(timing.droppedCalls, timing.commands.pop()!.calls);
        data = encode();
      }
      socket.send(data, Number(match[1]), "127.0.0.1", () => {
        try { socket.close(); } catch {}
      });
    } catch { try { socket.close(); } catch {} }
  };
}
