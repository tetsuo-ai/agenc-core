import { Writable, type Readable } from "node:stream";
import type { AgenCDaemonCliIo } from "../daemon-control.js";

export interface ForegroundStdio {
  readonly input: Readable;
  readonly output: Writable;
  readonly ready?: () => void;
  readonly boundShutdown?: () => void;
}

/** Reserve stdout for frames, even if a library logs directly to process.stdout. */
export async function withForegroundStdio(
  io: AgenCDaemonCliIo,
  serve: (stdio: ForegroundStdio, log: AgenCDaemonCliIo) => Promise<number>,
): Promise<number> {
  const { stdin, stdout, stderr } = process;
  if (stdin.isTTY || stdout.isTTY) {
    io.stderr.write("agenc: --stdio needs pipes for both input and output.\n");
    return 1;
  }
  const original = stdout.write;
  const output = new Writable({
    write(chunk, _encoding, done) { original.call(stdout, chunk, "utf8", done); },
  });
  const errors: string[] = [];
  let started = false;
  const log = {
    write(text: string) {
      const line = text.replace(/^(agenc: )?daemon /i, "$1Core ");
      if (started) return io.stderr.write(line);
      errors.push(line);
      return true;
    },
  };
  const ready = () => {
    started = true;
    for (const line of errors) io.stderr.write(line);
    errors.length = 0;
  };
  const disconnect = () => stdin.destroy();
  // Fence a stuck cleanup or a peer which stopped reading stdout. Unlike
  // the resident exit watchdog, this never leaves a detached helper.
  let deadline: NodeJS.Timeout | undefined;
  const boundShutdown = () => {
    deadline ??= setTimeout(() => {
      stderr.write("agenc: Core did not finish cleanup in time.\n");
      process.exit(1);
    }, 9_000).unref();
  };
  stdout.write = stderr.write.bind(stderr);
  stdout.on("error", disconnect);
  output.on("error", disconnect);
  stdin.once("end", boundShutdown);
  stdin.once("close", boundShutdown);
  try {
    let code: number;
    try {
      code = await serve({ input: stdin, output, ready, boundShutdown }, { stdout: log, stderr: log });
    } catch (error) {
      log.write(`agenc: ${error instanceof Error ? error.message : String(error)}\n`);
      code = 1;
    }
    if (!started && code !== 0) {
      const detail = errors.at(-1)?.trim().replace(/^(agenc: )+/, "").replace(/[\r\n]+/g, " ");
      io.stderr.write(`agenc: ${detail || "Core could not start."}\n`);
    }
    return code;
  } finally {
    // The CLI flushes stdout and stderr once more before exiting. Keep the
    // unref'ed deadline if an app stopped reading either output.
    if (!stdout.writableLength && !stderr.writableLength) clearTimeout(deadline);
    stdout.write = original;
    stdout.off("error", disconnect);
    stdin.off("end", boundShutdown);
    stdin.off("close", boundShutdown);
  }
}
