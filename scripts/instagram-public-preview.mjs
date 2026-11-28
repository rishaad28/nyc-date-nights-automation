import { execFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const MAX_VIDEO_BYTES = 48 * 1024 * 1024;
const MAX_CANDIDATES = 5;
const FRAME_WIDTH = 24;
const FRAME_HEIGHT = 40;
const MAX_FRAME_ERROR = 18;

function reelPath(shortcode) {
  if (!/^[A-Za-z0-9_-]{8,20}$/.test(shortcode)) throw new Error("Invalid Instagram Reel shortcode.");
  return new RegExp("^/reels?/" + shortcode + "/?$");
}

function publicVideoTrack(url, contentType) {
  const track = new URL(url);
  if (track.protocol !== "https:" || !track.hostname.endsWith(".cdninstagram.com")
    || !track.pathname.endsWith(".mp4")) return;
  const start = track.searchParams.get("bytestart");
  const end = track.searchParams.get("byteend");
  // Related posts can preload just a short header. Require a real playback
  // segment, and check its advertised duration against the active player.
  if (end !== null && Number(end) - Number(start) < 24 * 1024) return;
  if (end === null && !/^video\/mp4\b/i.test(contentType)) return;
  let metadata = {};
  try {
    metadata = JSON.parse(Buffer.from(track.searchParams.get("efg") || "", "base64url").toString()) || {};
  } catch { /* Some public video URLs have no encoding metadata. */ }
  if (/audio/i.test(metadata.vencode_tag || "")) return;
  track.searchParams.delete("bytestart");
  track.searchParams.delete("byteend");
  return {
    key: track.pathname,
    url: track.href,
    duration: Number(metadata.duration_s) || undefined,
    resolution: Number(String(metadata.vencode_tag || "").match(/(\d+)p\b/)?.[1]) || 0,
  };
}

async function saveTrack(url, output) {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(25_000) });
  if (!response.ok || !response.body || !/^video\/mp4\b/i.test(response.headers.get("content-type") || "")
    || Number(response.headers.get("content-length")) > MAX_VIDEO_BYTES) {
    await response.body?.cancel();
    throw new Error("Instagram did not return a usable public video file.");
  }
  let bytes = 0;
  const limit = new Transform({
    transform(chunk, _encoding, done) {
      bytes += chunk.length;
      if (bytes > MAX_VIDEO_BYTES) return done(new Error("Instagram video exceeded the recovery size limit."));
      done(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(response.body), limit, createWriteStream(output, { mode: 0o600 }));
}

async function samplePlayer(player) {
  return player.evaluate(async (video, { width, height }) => {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("The player canvas is unavailable.");
    video.pause();
    const frames = [];
    for (const fraction of [0.2, 0.48, 0.75]) {
      const time = Math.min(video.duration, 5.5) * fraction;
      await new Promise((resolve, reject) => {
        const finish = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          video.removeEventListener("seeked", finish);
          reject(new Error("The public player could not seek to a verification frame."));
        }, 4500);
        video.addEventListener("seeked", finish, { once: true });
        video.currentTime = time;
      });
      context.drawImage(video, 0, 0, width, height);
      const rgb = context.getImageData(0, 0, width, height).data;
      const gray = Array.from({ length: width * height }, (_, i) =>
        Math.round(0.299 * rgb[4 * i] + 0.587 * rgb[4 * i + 1] + 0.114 * rgb[4 * i + 2]));
      // A blank or nearly flat frame cannot establish the identity of a Reel.
      const average = gray.reduce((sum, pixel) => sum + pixel, 0) / gray.length;
      const contrast = gray.reduce((sum, pixel) => sum + Math.abs(pixel - average), 0) / gray.length;
      if (contrast >= 8) frames.push({ time, gray });
    }
    return frames;
  }, { width: FRAME_WIDTH, height: FRAME_HEIGHT });
}

export function frameError(reference, candidate) {
  if (reference.length !== FRAME_WIDTH * FRAME_HEIGHT || candidate.length !== reference.length) return Infinity;
  return reference.reduce((sum, pixel, index) => sum + Math.abs(pixel - candidate[index]), 0) / reference.length;
}

async function matchesPlayer(file, frames, ffmpegPath) {
  for (const { time, gray } of frames) {
    const { stdout } = await exec(ffmpegPath, [
      "-nostdin", "-v", "error", "-ss", String(Math.max(0, time - 0.10)), "-i", file,
      "-map", "0:v:0", "-vf", "scale=24:40:flags=area,format=gray",
      "-frames:v", "7", "-f", "rawvideo", "pipe:1",
    ], { encoding: "buffer", timeout: 8_000, maxBuffer: 128 * 1024 });
    const pixels = gray.length;
    let best = Infinity;
    for (let i = 0; i + pixels <= stdout.length; i += pixels) {
      best = Math.min(best, frameError(gray, stdout.subarray(i, i + pixels)));
    }
    if (best > MAX_FRAME_ERROR) return false;
  }
  return true;
}

export async function downloadPublicInstagramReel(shortcode, output, playwrightPath, ffmpegPath) {
  const expectedPath = reelPath(shortcode);
  const { chromium } = await import(pathToFileURL(playwrightPath).href);
  const browser = await chromium.launch({ channel: "chrome", timeout: 15_000 });
  let duration;
  let frames;
  const tracks = new Map();
  try {
    // An isolated browser plays Instagram's public page with no saved session.
    const page = await browser.newPage();
    page.on("response", (response) => {
      if (!response.ok()) return;
      const track = publicVideoTrack(response.url(), response.headers()["content-type"] || "");
      if (track) tracks.set(track.key, track);
    });
    await page.goto("https://www.instagram.com/reel/" + shortcode + "/", {
      waitUntil: "domcontentloaded", timeout: 20_000,
    });
    const served = new URL(page.url());
    if (served.hostname !== "www.instagram.com" || !expectedPath.test(served.pathname)) {
      throw new Error("Instagram did not open the requested public Reel.");
    }
    const player = page.locator("video:visible");
    await player.first().waitFor({ timeout: 12_000 });
    if (await player.count() !== 1) throw new Error("Instagram did not show one identifiable public player.");
    await player.evaluate((video) => {
      video.muted = true;
      void video.play().catch(() => undefined);
    });
    duration = await page.waitForFunction(() => {
      const playing = [...document.querySelectorAll("video")].filter((video) => video.getBoundingClientRect().width > 0);
      const video = playing.length === 1 ? playing[0] : undefined;
      return video?.readyState >= 2 && Number.isFinite(video.duration) && video.duration > 0 ? video.duration : false;
    }, null, { timeout: 12_000 }).then((handle) => handle.jsonValue());
    frames = await samplePlayer(player);
  } finally {
    await browser.close();
  }
  if (frames.length < 2) throw new Error("The public player did not provide two distinct verification frames.");
  const difference = (track) => track.duration ? Math.abs(track.duration - duration) : 2;
  const candidates = [...tracks.values()]
    .sort((left, right) => difference(left) - difference(right) || right.resolution - left.resolution)
    .slice(0, MAX_CANDIDATES);
  for (const [index, candidate] of candidates.entries()) {
    const staged = output + ".candidate-" + index;
    try {
      await saveTrack(candidate.url, staged);
      if (!await matchesPlayer(staged, frames, ffmpegPath)) continue;
      await rename(staged, output);
      return output;
    } catch { /* Try another stream without publishing an unverified candidate. */ }
    finally {
      await rm(staged, { force: true });
    }
  }
  throw new Error("None of the public video tracks matched the Reel player (" + candidates.length + " checked).");
}
