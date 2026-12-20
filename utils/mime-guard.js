/**
 * Validates file buffers using magic numbers (file signatures)
 * to prevent MIME type spoofing.
 */

/**
 * Normalizes a declared MIME type by stripping optional parameters (e.g. `; charset=utf-8`),
 * trimming surrounding whitespace, and lowercasing.
 * @param {string} declaredMimeType
 * @returns {string}
 */
function normalizeMimeType(declaredMimeType) {
  if (!declaredMimeType) return '';
  return String(declaredMimeType).split(';')[0].trim().toLowerCase();
}

function hasActiveSvgContent(svgText) {
  return (
    /<\s*(?:script|foreignobject|iframe|object|embed)\b/i.test(svgText) ||
    /<[^>]*[\s/]on[a-z]+\s*=/i.test(svgText) ||
    /\b(?:javascript|vbscript)\s*:/i.test(svgText) ||
    /\bdata\s*:\s*text\/html/i.test(svgText)
  );
}

/**
 * Checks whether a buffer begins with a plausible MPEG audio frame sync header
 * while rejecting `0xFF 0xFF` padding and reserved bitrate/samplerate codes.
 * @param {Buffer} buffer
 * @returns {boolean}
 */
function hasMp3FrameSync(buffer) {
  if (buffer.length < 2) return false;
  if (buffer[0] !== 0xff || (buffer[1] & 0xe0) !== 0xe0 || buffer[1] === 0xff) return false;
  if (buffer.length >= 3) {
    const bitrateIndex = (buffer[2] & 0xf0) >> 4;
    const sampleRateIndex = (buffer[2] & 0x0c) >> 2;
    if (bitrateIndex === 0x0f || sampleRateIndex === 0x03) return false;
  }
  return true;
}

/**
 * Validates that the buffer matches the expected file signature.
 * @param {Buffer} buffer The file buffer in memory.
 * @param {string} declaredMimeType The MIME type declared by the client.
 * @returns {boolean} True if the buffer matches the signature, false otherwise.
 */
export function validateBufferMimeType(buffer, declaredMimeType) {
  if (!buffer || !Buffer.isBuffer(buffer)) {
    return false;
  }

  const mime = normalizeMimeType(declaredMimeType);
  if (!mime) {
    return false;
  }

  if (buffer.length === 0) {
    // Empty buffers are signature-valid for any declared type (no bytes to contradict it).
    // Empty files are a legitimate use case (e.g. creating a new empty source file).
    return true;
  }

  const hex = buffer.toString('hex', 0, 8).toUpperCase();
  const isTextLikeMime =
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    mime === 'application/xml' ||
    mime === 'application/javascript' ||
    mime === 'image/svg+xml';

  // S-4 Fix: Regardless of the declared MIME type, block dangerous binary executable signatures
  // (MZ for PE/COFF, ELF) to prevent executing malicious binaries disguised as allowed formats.
  // For text-like MIME types, only treat MZ as executable if the buffer isn't plain valid text
  // (handled below via NUL-byte, UTF-8, and control-character checks) so legitimate text files
  // starting with the letters "MZ" are not falsely rejected.
  const isPE = !isTextLikeMime && hex.startsWith('4D5A'); // MZ header (Windows executable)
  const isELF = hex.startsWith('7F454C46'); // ELF header (Linux executable)
  const isMachO =
    !isTextLikeMime &&
    (hex.startsWith('FEEDFACE') ||
      hex.startsWith('FEEDFACF') ||
      hex.startsWith('CEFAEDFE') ||
      hex.startsWith('CFFAEDFE'));
  if (isPE || isELF || isMachO) {
    return false;
  }

  // Text types: Validate the buffer decodes as UTF-8 (or 7-bit ASCII)
  // and contains no null bytes. This prevents uploading polyglot binaries
  // (e.g. PDF/PE) disguised as text.
  if (isTextLikeMime) {
    if (buffer.includes(0x00)) return false;
    try {
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
      // Reject control characters that are not whitespace (\t \n \r \f \v).
      // eslint-disable-next-line no-control-regex
      if (/[\x00-\x08\x0e-\x1f]/.test(decoded)) return false;
      if (mime === 'image/svg+xml' && hasActiveSvgContent(decoded)) return false;
      return true;
    } catch {
      return false;
    }
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (mime === 'image/png') {
    return hex.startsWith('89504E470D0A1A0A');
  }

  // JPEG / JPG: FF D8 FF
  if (mime === 'image/jpeg' || mime === 'image/jpg') {
    return hex.startsWith('FFD8FF');
  }

  // GIF: GIF87a (47 49 46 38 37 61) or GIF89a (47 49 46 38 39 61)
  if (mime === 'image/gif') {
    return hex.startsWith('474946383761') || hex.startsWith('474946383961');
  }

  // WEBP: RIFF (52 49 46 46) ... WEBP (57 45 42 50) at offset 8
  if (mime === 'image/webp') {
    return hex.startsWith('52494646') && buffer.toString('utf8', 8, 12) === 'WEBP';
  }

  // ICO: 00 00 01 00
  if (mime === 'image/x-icon' || mime === 'image/vnd.microsoft.icon') {
    return hex.startsWith('00000100');
  }

  // BMP: 42 4D ('BM')
  if (mime === 'image/bmp') {
    return hex.startsWith('424D');
  }

  // TIFF: 49 49 2A 00 (little-endian) or 4D 4D 00 2A (big-endian)
  if (mime === 'image/tiff') {
    return hex.startsWith('49492A00') || hex.startsWith('4D4D002A');
  }

  // AVIF: offset 4 ftyp (66 74 79 70) + brand avif/avis/mif1
  if (mime === 'image/avif') {
    if (buffer.length < 12) return false;
    const isFtyp = buffer.toString('hex', 4, 8).toUpperCase() === '66747970';
    const brand = buffer.toString('ascii', 8, 12);
    return isFtyp && (brand === 'avif' || brand === 'avis' || brand === 'mif1');
  }

  // PDF: %PDF (25 50 44 46)
  if (mime === 'application/pdf') {
    return hex.startsWith('25504446');
  }

  // ZIP / OOXML: PK\x03\x04 (50 4B 03 04)
  if (
    mime === 'application/zip' ||
    mime === 'application/x-zip-compressed' ||
    mime.startsWith('application/vnd.openxmlformats-officedocument.')
  ) {
    return hex.startsWith('504B0304');
  }

  // Legacy MS Word (.doc): OLE2 Compound File (D0 CF 11 E0 A1 B1 1A E1)
  if (mime === 'application/msword') {
    return hex.startsWith('D0CF11E0A1B11AE1');
  }

  // MP4 / M4A: offset 4 ftyp (66 74 79 70)
  if (mime === 'video/mp4' || mime === 'audio/mp4' || mime === 'audio/x-m4a') {
    if (buffer.length < 8) return false;
    return buffer.toString('hex', 4, 8).toUpperCase() === '66747970';
  }

  // QuickTime MOV: offset 4 ftyp / moov / mdat / wide / free
  if (mime === 'video/quicktime') {
    if (buffer.length < 8) return false;
    const atom = buffer.toString('ascii', 4, 8);
    return atom === 'ftyp' || atom === 'moov' || atom === 'mdat' || atom === 'wide' || atom === 'free';
  }

  // WebM / Matroska: EBML header (1A 45 DF A3)
  if (mime === 'video/webm' || mime === 'audio/webm' || mime === 'video/x-matroska') {
    return hex.startsWith('1A45DFA3');
  }

  // AVI: RIFF ... AVI
  if (mime === 'video/x-msvideo') {
    if (buffer.length < 12) return false;
    return hex.startsWith('52494646') && buffer.toString('ascii', 8, 12) === 'AVI ';
  }

  // Ogg: OggS (4F 67 67 53)
  if (mime === 'audio/ogg' || mime === 'video/ogg') {
    return hex.startsWith('4F676753');
  }

  // FLAC: fLaC (66 4C 61 43)
  if (mime === 'audio/flac') {
    return hex.startsWith('664C6143');
  }

  // AAC: ADTS sync (FF F1 / FF F9) or ADIF (41 44 49 46)
  if (mime === 'audio/aac') {
    return hex.startsWith('FFF1') || hex.startsWith('FFF9') || hex.startsWith('41444946');
  }

  // MP3: ID3 (49 44 33) or an MPEG audio frame sync (11 set bits: FF Ex/Fx, excluding FF FF padding).
  if (mime === 'audio/mpeg' || mime === 'audio/mp3') {
    if (hex.startsWith('494433')) return true;
    return hasMp3FrameSync(buffer);
  }

  // WAV: RIFF (52 49 46 46) ... WAVE (57 41 56 45) at offset 8
  if (mime === 'audio/wav' || mime === 'audio/x-wav') {
    return hex.startsWith('52494646') && buffer.toString('utf8', 8, 12) === 'WAVE';
  }

  return true;
}

/**
 * Strict UTF-8 validity check for whole buffers that are about to be decoded
 * as text. The 8KB head probe in `detectBinaryContent` cannot see binary or
 * Latin-1 tails; decoding those lossily would mangle bytes, and a later save
 * would permanently overwrite the tail with U+FFFD replacement characters.
 * Callers that already hold a size-bounded buffer must pass this check
 * before serving/editing the content as text.
 * @param {Buffer} buffer
 * @returns {boolean}
 */
export function isValidUtf8(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return buffer?.length === 0;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    return true;
  } catch {
    return false;
  }
}

/**
 * Heuristic content-based binary detection for `/api/fs/read`. Unlike the
 * extension-based BINARY_EXTENSIONS list, this catches files renamed to a
 * text-like extension (.txt, .md, .json) but containing actual binary data.
 * Returns true if the buffer is likely binary and should not be served to the
 * text editor.
 */
export function detectBinaryContent(buffer) {
  if (!buffer || buffer.length === 0) return false;

  const headHex = buffer.toString('hex', 0, Math.min(buffer.length, 16)).toUpperCase();
  const headAscii = buffer.toString('latin1', 0, Math.min(buffer.length, 16));

  const hasKnownBinarySignature =
    headHex.startsWith('89504E470D0A1A0A') || // PNG
    headHex.startsWith('FFD8FF') || // JPEG
    headHex.startsWith('474946383761') || // GIF87a
    headHex.startsWith('474946383961') || // GIF89a
    (headHex.startsWith('52494646') && buffer.toString('latin1', 8, 12) === 'WEBP') || // WEBP
    headHex.startsWith('00000100') || // ICO
    headHex.startsWith('25504446') || // PDF
    headHex.startsWith('504B0304') || // ZIP/docx/xlsx/jar
    (buffer.length >= 8 &&
      buffer.toString('latin1', 4, 8) === 'ftyp' &&
      (() => {
        const boxSize = buffer.readUInt32BE(0);
        return boxSize === 0 || boxSize === 1 || (boxSize >= 8 && boxSize <= 1024);
      })()) || // MP4/MOV family
    headHex.startsWith('1A45DFA3') || // EBML (WebM/Matroska)
    headHex.startsWith('494433') || // MP3 ID3
    headHex.startsWith('FFFB') ||
    headHex.startsWith('FFFA') ||
    headHex.startsWith('FFF3') ||
    headHex.startsWith('FFF2') ||
    headHex.startsWith('FFE3') ||
    headHex.startsWith('FFE2') || // MP3 frame sync variants
    (headHex.startsWith('52494646') && buffer.toString('latin1', 8, 12) === 'WAVE') || // WAV
    (headHex.startsWith('4D5A') &&
      (buffer.length <= 2 ||
        buffer
          .subarray(0, Math.min(buffer.length, 64))
          .some((b) => b < 0x09 || (b > 0x0d && b < 0x20) || b === 0x7f))) || // PE executable
    headHex.startsWith('7F454C46') || // ELF executable
    headAscii.startsWith('%PDF-');

  if (hasKnownBinarySignature) return true;

  // Fallback heuristic: presence of NUL byte in the first 8KB is a strong
  // indicator of binary content (text files virtually never contain NUL).
  const probe = buffer.subarray(0, Math.min(buffer.length, 8192));
  return probe.includes(0x00);
}

const MIME_TO_EXTENSION = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/avif': '.avif',
  'image/bmp': '.bmp',
  'image/tiff': '.tiff',
  'image/svg+xml': '.svg',
  'image/x-icon': '.ico',
  'image/vnd.microsoft.icon': '.ico',
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'application/x-zip-compressed': '.zip',
  'application/msword': '.doc',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'video/x-msvideo': '.avi',
  'video/x-matroska': '.mkv',
  'video/ogg': '.ogv',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/ogg': '.ogg',
  'audio/flac': '.flac',
  'audio/aac': '.aac',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/webm': '.weba',
  'application/json': '.json',
  'application/xml': '.xml',
  'text/html': '.html',
  'text/plain': '.txt',
  'text/css': '.css',
  'text/javascript': '.js',
  'application/javascript': '.js',
  'text/markdown': '.md',
};

/**
 * Maps standard MIME types to their typical file extensions.
 * @param {string} declaredMimeType
 * @returns {string} The matching extension starting with a dot, or '.bin' fallback.
 */
export function getExtensionFromMimeType(declaredMimeType) {
  const mime = normalizeMimeType(declaredMimeType);
  if (!mime) return '.bin';
  if (Object.hasOwn(MIME_TO_EXTENSION, mime)) {
    return MIME_TO_EXTENSION[mime];
  }
  if (mime.startsWith('text/')) {
    const sub = mime.substring(5);
    if (/^[a-z0-9-]+$/.test(sub)) {
      return sub === 'plain' ? '.txt' : `.${sub}`;
    }
  }
  return '.bin';
}
