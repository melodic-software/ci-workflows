import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";

export const LEAD_FRAMES = 25;
const PADDING_LEVEL = 128;
const TOLERANCE = 6;
const STRIPS = { right: "crop=4:in_h:in_w-4:0", bottom: "crop=in_w:4:0:in_h-4" };
const ENCODING =
  "-an -c:v libvpx-vp9 -crf 18 -b:v 0 -deadline realtime -cpu-used 8 -row-mt 1 -avoid_negative_ts make_zero";

export function findFfmpeg(browsersPath) {
  if (!browsersPath) return undefined;
  return fs
    .globSync("ffmpeg-*/ffmpeg-*", { cwd: browsersPath })
    .sort()
    .map((found) => path.join(browsersPath, found))
    .at(-1);
}

function runFfmpeg(ffmpeg, source, args) {
  const input = ["-nostdin", "-loglevel", "error", "-f", "matroska", "-i", `file:${source}`];
  const { status, stderr, error } = spawnSync(ffmpeg, [...input, ...args], {
    encoding: "utf8",
    timeout: 300_000,
  });
  if (status !== 0) throw new Error(error?.message ?? stderr.trim());
}

function isPadding(png) {
  const data = [];
  let width = 0;
  for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at)) {
    const chunk = png.subarray(at + 8, at + 8 + png.readUInt32BE(at));
    const type = png.toString("latin1", at + 4, at + 8);
    if (type === "IHDR") width = chunk.readUInt32BE(0);
    if (type === "IDAT") data.push(chunk);
  }
  const rowLength = width * 3 + 1;
  return zlib
    .inflateSync(Buffer.concat(data))
    .every((value, at) => at % rowLength === 0 || Math.abs(value - PADDING_LEVEL) <= TOLERANCE);
}

function readStrip(ffmpeg, video, strip) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "recording-strip-"));
  try {
    const output = ["-pix_fmt", "rgb24", "-pred", "none", path.join(folder, "%03d.png")];
    const frames = ["-fps_mode", "passthrough", "-frames:v", String(LEAD_FRAMES + 1)];
    runFfmpeg(ffmpeg, video, ["-vf", strip, ...frames, ...output]);
    return fs
      .readdirSync(folder)
      .sort()
      .map((name) => isPadding(fs.readFileSync(path.join(folder, name))));
  } finally {
    fs.rmSync(folder, { recursive: true });
  }
}

export function readEdges(ffmpeg, video) {
  const bottom = readStrip(ffmpeg, video, STRIPS.bottom);
  return readStrip(ffmpeg, video, STRIPS.right).map((right, at) => ({ right, bottom: bottom[at] }));
}

export function paddedStart(edges) {
  return Math.max(
    0,
    edges.findIndex(({ right, bottom }) => !(right && bottom)),
  );
}

function dropPaddedStart(ffmpeg, video) {
  const count = paddedStart(readEdges(ffmpeg, video));
  if (count === 0) return;
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "recording-"));
  try {
    const shortened = path.join(folder, "video.webm");
    runFfmpeg(ffmpeg, video, [
      "-vf",
      `trim=start_frame=${count}`,
      ...ENCODING.split(" "),
      shortened,
    ]);
    fs.copyFileSync(shortened, video);
  } finally {
    fs.rmSync(folder, { recursive: true });
  }
}

function main(videos) {
  const ffmpeg = findFfmpeg(process.env.PLAYWRIGHT_BROWSERS_PATH);
  const failures = [];
  for (const video of videos) {
    try {
      if (ffmpeg === undefined) throw new Error("Playwright's ffmpeg is missing");
      dropPaddedStart(ffmpeg, video);
    } catch (error) {
      failures.push(String(error.message).replaceAll(/\s+/gu, " "));
    }
  }
  if (failures.length > 0) {
    const recordings = failures.length === 1 ? "recording" : "recordings";
    process.stderr.write(
      `::warning::The start of ${failures.length} ${recordings} could not be checked, so the preview can show a page that is too small: ${failures[0].replaceAll("%", "%25")}\n`,
    );
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main(process.argv.slice(2));
