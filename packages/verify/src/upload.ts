import { readFile, stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { VerifyError } from './errors.js';

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

// The Python and Go SDKs send the same types.
const MEDIA_TYPES: Record<string, string> = {
  '.csv': 'text/csv',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.gif': 'image/gif',
  '.html': 'text/html',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.json': 'application/json',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain',
  '.webp': 'image/webp',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xml': 'application/xml',
  '.zip': 'application/zip',
};

export interface UploadFile {
  name: string;
  media_type: string;
  content_base64: string;
}

export async function readUploadFile(path: string): Promise<UploadFile> {
  if (typeof path !== 'string' || path === '') throw new VerifyError('INVALID_ARGUMENT', 'uploadFile() takes the path of a local file.');
  const tooLarge = () => new VerifyError('INVALID_ARGUMENT', `uploadFile() takes a file of at most 10 MiB, and ${path} is larger.`);
  let content: Uint8Array;
  try {
    const info = await stat(path);
    if (!info.isFile()) throw new VerifyError('INVALID_ARGUMENT', `uploadFile() takes a file, and ${path} isn't one.`);
    if (info.size > MAX_UPLOAD_BYTES) throw tooLarge();
    content = await readFile(path);
  } catch (error) {
    if (error instanceof VerifyError) throw error;
    throw new VerifyError('INVALID_ARGUMENT', `uploadFile() can't read ${path}.`, { cause: error });
  }
  if (content.length > MAX_UPLOAD_BYTES) throw tooLarge();
  return {
    name: basename(path),
    media_type: MEDIA_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream',
    content_base64: Buffer.from(content).toString('base64'),
  };
}
