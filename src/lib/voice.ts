import { spawn } from "child_process";
import { promises as fs } from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
// Bundled ffmpeg binary (downloaded for the server's platform by `npm ci`).
// eslint-disable-next-line @typescript-eslint/no-var-requires
const ffmpegPath: string | null = require("ffmpeg-static");

/** Mime WhatsApp needs for a voice note (shown as a voice message with waveform, not an audio file). */
export const VOICE_MIME = "audio/ogg; codecs=opus";

/**
 * Turn a browser recording (WebM/Opus from Chrome, MP4/AAC from Safari, OGG from Firefox) into a WhatsApp voice note:
 * mono Opus in an OGG container. Temp files are used because MP4 can't be read from a pipe; both are removed right after.
 */
export async function toVoiceNote(input: Buffer): Promise<Buffer> {
  if (!ffmpegPath) throw new Error("voice_unsupported: ffmpeg is not available on this server");
  const base = path.join(os.tmpdir(), `gs-voice-${crypto.randomBytes(8).toString("hex")}`);
  const src = `${base}.in`, out = `${base}.ogg`;
  await fs.writeFile(src, input);
  try {
    await new Promise<void>((resolve, reject) => {
      const p = spawn(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-y", "-i", src, "-vn", "-ac", "1", "-ar", "48000", "-c:a", "libopus", "-b:a", "32k", "-application", "voip", "-f", "ogg", out]);
      let err = ""; p.stderr.on("data", d => { err += d; });
      const timer = setTimeout(() => { p.kill("SIGKILL"); reject(new Error("voice_convert_failed: took too long")); }, 60_000);
      p.on("error", e => { clearTimeout(timer); reject(e); });
      p.on("close", code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`voice_convert_failed: ${err.trim().slice(0, 200) || `ffmpeg exited ${code}`}`)); });
    });
    return await fs.readFile(out);
  } finally {
    await Promise.all([fs.rm(src, { force: true }), fs.rm(out, { force: true })]);
  }
}
