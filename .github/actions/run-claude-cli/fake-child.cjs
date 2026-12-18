"use strict";

const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");

function fakeChild({ stdout = null } = {}) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdin.resume();
  child.stdout = new PassThrough();
  child.signals = [];
  let closed = false;
  const close = (code, signal) => {
    if (closed) return;
    closed = true;
    child.stdout.end();
    child.stdout.on("end", () => child.emit("close", code, signal));
    child.stdout.resume();
  };
  child.write = (text) => child.stdout.write(text);
  child.lines = (messages) =>
    child.write(messages.map((m) => `${JSON.stringify(m)}\n`).join(""));
  child.exit = (code) => close(code, null);
  child.kill = (signal) => {
    child.signals.push(signal);
    close(null, signal);
    return true;
  };
  if (stdout !== null) {
    process.nextTick(() => {
      child.write(stdout);
      child.exit(0);
    });
  }
  return child;
}

module.exports = { fakeChild };
