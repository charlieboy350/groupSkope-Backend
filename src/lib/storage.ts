import { Readable } from "stream";
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";

/**
 * File storage for WhatsApp media (images, voice notes, videos, documents) — Amazon S3 ONLY.
 * Nothing is ever written to the server's disk: without S3_BUCKET, storing media fails with a clear error.
 *   S3_BUCKET   bucket name (e.g. groupskope-media)
 *   S3_REGION   defaults to AWS_REGION (ap-southeast-2)
 *   Credentials: AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY in .env, or the EC2 instance role.
 * Objects stay private: the API checks who is logged in and streams each file to them.
 * A stored file is referenced as `s3://bucket/key` (kept in messages.media_path).
 */
const bucket = () => process.env.S3_BUCKET || "";
export const s3Enabled = () => !!bucket();
let client: S3Client | null = null;
const s3 = () => (client ??= new S3Client({ region: process.env.S3_REGION || process.env.AWS_REGION || "ap-southeast-2" }));
const parseS3 = (ref: string) => { const m = /^s3:\/\/([^/]+)\/(.+)$/.exec(ref); return m ? { Bucket: m[1], Key: m[2] } : null; };
const mustParse = (ref: string) => { const s = parseS3(ref); if (!s) throw new Error("no_media: file is not in S3"); return s; };

/** Save a file under `key` (e.g. media/<orgId>/<messageId>.jpg). Returns its ref. */
export async function putFile(key: string, body: Buffer, contentType: string): Promise<string> {
  if (!s3Enabled()) throw new Error("storage_not_configured: set S3_BUCKET (and AWS credentials) in the backend .env — media is only stored in S3");
  await s3().send(new PutObjectCommand({ Bucket: bucket(), Key: key, Body: body, ContentType: contentType || "application/octet-stream" }));
  return `s3://${bucket()}/${key}`;
}

/** Whether a ref points at a stored S3 file (a missing object surfaces as an error when read). */
export const fileExists = (ref?: string | null) => !!ref && !!parseS3(ref);

/** Stream a stored file (for HTTP responses). */
export async function openFile(ref: string): Promise<Readable> {
  const r = await s3().send(new GetObjectCommand(mustParse(ref)));
  return r.Body as Readable;
}

/** Whole file in memory (small files only — e.g. voice notes for transcription). */
export async function readFile(ref: string): Promise<Buffer> {
  const r = await s3().send(new GetObjectCommand(mustParse(ref)));
  return Buffer.from(await (r.Body as any).transformToByteArray());
}

export async function deleteFile(ref: string): Promise<void> {
  await s3().send(new DeleteObjectCommand(mustParse(ref)));
}
