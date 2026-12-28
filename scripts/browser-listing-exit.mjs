/**
 * Observe the installed Vitest listing on a separate event loop (#5808, #4241).
 * The planner can be busy building its import graph and then wait synchronously.
 * Drain both pipes here so neither a large warning nor a blocked planner can
 * stall the listing. Only this process can report the listing's own exit.
 */
import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";

const [status, ...args] = process.argv.slice(2);
if (!status) throw new Error("Missing browser listing status path");
const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
const stdout = { bytes: 0, tail: "" };
const stderr = { bytes: 0, tail: "" };

/** @param {object} result */
function publish(result) {
  writeFileSync(`${status}.tmp`, JSON.stringify({ stdout, stderr, ...result }));
  renameSync(`${status}.tmp`, status);
}

/** @param {NodeJS.ReadableStream} stream @param {typeof stdout} output */
function drain(stream, output) {
  let tail = Buffer.alloc(0);
  stream.on("data", (chunk) => {
    output.bytes += chunk.length;
    tail = Buffer.concat([tail, chunk.subarray(-1000)]).subarray(-1000);
    output.tail = tail.toString("utf8");
    // Make the last output available even if the listing never terminates.
    publish({ complete: false });
  });
}
drain(child.stdout, stdout);
drain(child.stderr, stderr);
/** @type {string | undefined} */
let failure;
child.on("error", (error) => {
  failure = error.message.slice(-1000);
});
child.on("close", (exitCode, signal) => {
  publish({ complete: true, exitCode, signal, error: failure });
});
