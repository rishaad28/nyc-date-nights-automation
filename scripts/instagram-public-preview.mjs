import { createWriteStream } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";

const MAX_VIDEO_BYTES = 48 * 1024 * 1024;

function reelPath(shortcode) {
  if (!/^[A-Za-z0-9_-]{8,20}$/.test(shortcode)) throw new Error("Invalid Instagram Reel shortcode.");
  return new RegExp("^/reels?/" + shortcode + "/?$");
}

function publicVideoTrack(url) {
  const track = new URL(url);
  if (track.protocol !== "https:" || !track.hostname.endsWith(".cdninstagram.com")
    || !track.pathname.endsWith(".mp4")) return;
  const start = Number(track.searchParams.get("bytestart"));
  const end = Number(track.searchParams.get("byteend"));
  // Related posts can preload just a short header. Require a real playback
  // segment, and check its advertised duration against the active player.
  if (end - start < 64 * 1024) return;
  let duration;
  try {
    const metadata = JSON.parse(Buffer.from(track.searchParams.get("efg") || "", "base64url").toString());
    if (!/dash.*(?:video|vp9|av1|h264|baseline|main|high)/i.test(metadata.vencode_tag || "")) return;
    duration = Number(metadata.duration_s);
  } catch {
    return;
  }
  if (!Number.isInteger(duration) || duration < 1) return;
  track.searchParams.delete("bytestart");
  track.searchParams.delete("byteend");
  return { key: track.pathname, url: track.href, duration };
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

export async function downloadPublicInstagramReel(shortcode, output, playwrightPath) {
  const expectedPath = reelPath(shortcode);
  const { chromium } = await import(pathToFileURL(playwrightPath).href);
  const browser = await chromium.launch({ channel: "chrome", timeout: 15_000 });
  let source;
  try {
    // An isolated browser plays Instagram's public page with no saved session.
    const page = await browser.newPage();
    const tracks = new Map();
    page.on("response", (response) => {
      if (!response.ok()) return;
      const track = publicVideoTrack(response.url());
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
    const duration = await page.waitForFunction(() => {
      const video = document.querySelector("video");
      return video?.readyState >= 2 && Number.isFinite(video.duration) && video.duration > 0 ? video.duration : false;
    }, null, { timeout: 12_000 }).then((handle) => handle.jsonValue());
    const matches = [...tracks.values()].filter((track) => track.duration === Math.floor(duration));
    if (matches.length !== 1) throw new Error("Instagram did not expose one unambiguous public video track.");
    source = matches[0].url;
  } finally {
    await browser.close();
  }
  await saveTrack(source, output);
  return output;
}
