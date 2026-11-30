import { createHash } from 'node:crypto';
import { PNG } from 'pngjs';

/**
 * A digest of the screenshot's interior (the middle 80% each way, so the status bar and home indicator don't count),
 * null when that interior is one flat colour, or undefined when the PNG can't be read.
 */
export function screenFingerprint(bytes: Uint8Array): string | null | undefined {
  if (bytes.length < 24 || bytes.length > 16 * 1024 * 1024) return undefined;
  const header = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = header.readUInt32BE(16);
  const height = header.readUInt32BE(20);
  if (width === 0 || height === 0 || width * height > 16_000_000) return undefined;
  try {
    const { data } = PNG.sync.read(header);
    const left = Math.floor(width / 10);
    const top = Math.floor(height / 10);
    const first = (top * width + left) * 4;
    const digest = createHash('sha256');
    let flat = true;
    for (let y = top; y < Math.ceil(height * 0.9); y += 1) {
      for (let x = left; x < Math.ceil(width * 0.9); x += 1) {
        const offset = (y * width + x) * 4;
        if (data[offset] !== data[first] || data[offset + 1] !== data[first + 1] || data[offset + 2] !== data[first + 2]) flat = false;
      }
      digest.update(data.subarray((y * width + left) * 4, (y * width + Math.ceil(width * 0.9)) * 4));
    }
    return flat ? null : digest.digest('hex');
  } catch {
    return undefined;
  }
}

export function screenHasContent(bytes: Uint8Array): boolean | undefined {
  const fingerprint = screenFingerprint(bytes);
  return fingerprint === undefined ? undefined : fingerprint !== null;
}
