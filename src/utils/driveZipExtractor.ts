import { fetchDriveByteRange, type DriveStreamSource } from './driveRange';

export interface DriveZipEntry {
  name: string;
  compressedSize: number;
  uncompressedSize: number;
  compressionMethod: number;
  flags: number;
  crc32: number;
  localHeaderOffset: number;
  isDirectory: boolean;
  encrypted: boolean;
}

const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_CENTRAL_FILE = 0x02014b50;
const SIG_LOCAL_FILE = 0x04034b50;

function readUint64LE(view: DataView, offset: number): number {
  const lo = view.getUint32(offset, true);
  const hi = view.getUint32(offset + 4, true);
  return hi * 0x100000000 + lo;
}

/**
 * Reads only the ZIP tail + Central Directory from Google Drive via HTTP Range requests,
 * allowing instant browsing and selective extraction even inside multi-GB archives.
 */
export async function readDriveZipDirectory(
  source: DriveStreamSource,
  signal?: AbortSignal
): Promise<DriveZipEntry[]> {
  if (source.fileSize < 22) {
    throw new Error('File is too small to be a valid ZIP archive.');
  }

  const tailSize = Math.min(source.fileSize, 65_557);
  const tailStart = source.fileSize - tailSize;
  const tailBuf = await fetchDriveByteRange(source, tailStart, source.fileSize, signal);
  const tailView = new DataView(tailBuf);

  let eocdOffset = -1;
  for (let i = tailBuf.byteLength - 22; i >= 0; i--) {
    if (tailView.getUint32(i, true) === SIG_EOCD) {
      const commentLen = tailView.getUint16(i + 20, true);
      if (i + 22 + commentLen === tailBuf.byteLength) {
        eocdOffset = i;
        break;
      }
    }
  }

  if (eocdOffset === -1) {
    throw new Error('ZIP End-of-Central-Directory header not found.');
  }

  let totalEntries = tailView.getUint16(eocdOffset + 10, true);
  let cdSize = tailView.getUint32(eocdOffset + 12, true);
  let cdOffset = tailView.getUint32(eocdOffset + 16, true);

  // Check for ZIP64 End-of-Central-Directory Locator right before EOCD
  if (
    (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) &&
    eocdOffset >= 20 &&
    tailView.getUint32(eocdOffset - 20, true) === SIG_ZIP64_LOCATOR
  ) {
    const zip64EocdOffset = readUint64LE(tailView, eocdOffset - 12);
    const z64Buf = await fetchDriveByteRange(source, zip64EocdOffset, zip64EocdOffset + 56, signal);
    const z64View = new DataView(z64Buf);
    if (z64View.getUint32(0, true) !== SIG_ZIP64_EOCD) {
      throw new Error('Invalid ZIP64 Central Directory header.');
    }
    totalEntries = readUint64LE(z64View, 32);
    cdSize = readUint64LE(z64View, 40);
    cdOffset = readUint64LE(z64View, 48);
  }

  if (cdSize === 0 || cdOffset + cdSize > source.fileSize) {
    throw new Error('Corrupted or truncated ZIP Central Directory.');
  }
  if (cdSize > 64 * 1024 * 1024) {
    throw new Error('ZIP Central Directory exceeds 64 MB browser inspection limit.');
  }

  const cdBuf = await fetchDriveByteRange(source, cdOffset, cdOffset + cdSize, signal);
  const cdView = new DataView(cdBuf);
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const entries: DriveZipEntry[] = [];

  let pos = 0;
  while (pos + 46 <= cdBuf.byteLength && entries.length < totalEntries) {
    if (cdView.getUint32(pos, true) !== SIG_CENTRAL_FILE) break;

    const flags = cdView.getUint16(pos + 8, true);
    const method = cdView.getUint16(pos + 10, true);
    const crc32 = cdView.getUint32(pos + 16, true);
    let compSize = cdView.getUint32(pos + 20, true);
    let uncompSize = cdView.getUint32(pos + 24, true);
    const nameLen = cdView.getUint16(pos + 28, true);
    const extraLen = cdView.getUint16(pos + 30, true);
    const commentLen = cdView.getUint16(pos + 32, true);
    let localOffset = cdView.getUint32(pos + 42, true);

    const nameStart = pos + 46;
    const nameBytes = new Uint8Array(cdBuf, nameStart, Math.min(nameLen, cdBuf.byteLength - nameStart));
    const name = decoder.decode(nameBytes);

    // Parse ZIP64 extra field if any 32-bit field is sentinel 0xffffffff
    const extraStart = nameStart + nameLen;
    let exPos = extraStart;
    const extraEnd = Math.min(cdBuf.byteLength, extraStart + extraLen);
    while (exPos + 4 <= extraEnd) {
      const headerId = cdView.getUint16(exPos, true);
      const dataSize = cdView.getUint16(exPos + 2, true);
      if (headerId === 0x0001) {
        let fPos = exPos + 4;
        if (uncompSize === 0xffffffff && fPos + 8 <= exPos + 4 + dataSize) {
          uncompSize = readUint64LE(cdView, fPos);
          fPos += 8;
        }
        if (compSize === 0xffffffff && fPos + 8 <= exPos + 4 + dataSize) {
          compSize = readUint64LE(cdView, fPos);
          fPos += 8;
        }
        if (localOffset === 0xffffffff && fPos + 8 <= exPos + 4 + dataSize) {
          localOffset = readUint64LE(cdView, fPos);
        }
        break;
      }
      exPos += 4 + dataSize;
    }

    entries.push({
      name,
      compressedSize: compSize,
      uncompressedSize: uncompSize,
      compressionMethod: method,
      flags,
      crc32,
      localHeaderOffset: localOffset,
      isDirectory: name.endsWith('/'),
      encrypted: (flags & 0x01) !== 0,
    });

    pos = nameStart + nameLen + extraLen + commentLen;
  }

  return entries;
}

const MAX_IN_MEMORY_EXTRACT_BYTES = 512 * 1024 * 1024; // 512 MB per individual extracted ZIP entry

/**
 * Extracts a single file from a ZIP stored in Google Drive using a single Range read
 * plus native browser DecompressionStream('deflate-raw').
 */
export async function extractDriveZipEntry(
  source: DriveStreamSource,
  entry: DriveZipEntry,
  signal?: AbortSignal
): Promise<File> {
  if (entry.isDirectory) {
    throw new Error('Cannot extract a folder entry directly.');
  }
  if (entry.encrypted) {
    throw new Error(`"${entry.name}" is encrypted and requires a desktop archive tool.`);
  }
  if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
    throw new Error(
      `"${entry.name}" uses unsupported compression method #${entry.compressionMethod} (only Store and Deflate are supported).`
    );
  }
  if (
    entry.compressedSize > MAX_IN_MEMORY_EXTRACT_BYTES ||
    entry.uncompressedSize > MAX_IN_MEMORY_EXTRACT_BYTES
  ) {
    throw new Error(
      `"${entry.name}" exceeds the 512 MB in-browser archive entry extraction limit. Extract the archive container directly instead.`
    );
  }

  const headerEnd = Math.min(source.fileSize, entry.localHeaderOffset + 30);
  const localHdrBuf = await fetchDriveByteRange(source, entry.localHeaderOffset, headerEnd, signal);
  const localView = new DataView(localHdrBuf);
  if (localView.byteLength < 30 || localView.getUint32(0, true) !== SIG_LOCAL_FILE) {
    throw new Error(`Invalid local ZIP header for "${entry.name}".`);
  }

  const localNameLen = localView.getUint16(26, true);
  const localExtraLen = localView.getUint16(28, true);
  const payloadStart = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;
  const payloadEnd = payloadStart + entry.compressedSize;

  if (payloadEnd > source.fileSize) {
    throw new Error(`Entry "${entry.name}" extends past archive end.`);
  }

  const compressedBuf =
    entry.compressedSize > 0
      ? await fetchDriveByteRange(source, payloadStart, payloadEnd, signal)
      : new ArrayBuffer(0);

  const fileName = entry.name.split('/').pop() || 'extracted-file';
  if (entry.compressionMethod === 0) {
    return new File([compressedBuf], fileName, { type: 'application/octet-stream' });
  }

  if (typeof DecompressionStream === 'undefined') {
    throw new Error('Browser DecompressionStream API is required to inflate ZIP entries.');
  }

  const ds = new DecompressionStream('deflate-raw');
  const stream = new Blob([compressedBuf]).stream().pipeThrough(ds);
  const inflatedBlob = await new Response(stream).blob();
  return new File([inflatedBlob], fileName, { type: 'application/octet-stream' });
}
