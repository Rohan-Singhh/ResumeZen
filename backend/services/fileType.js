/**
 * File type detection by content.
 *
 * The MIME type on a multipart upload is whatever the client claims. Reading
 * the leading bytes is the only check that says what the file actually is.
 */

const SIGNATURES = [
  { mime: 'application/pdf', ext: 'pdf', bytes: [0x25, 0x50, 0x44, 0x46, 0x2d] }, // %PDF-
  { mime: 'image/png', ext: 'png', bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { mime: 'image/jpeg', ext: 'jpg', bytes: [0xff, 0xd8, 0xff] }
];

// Some PDF writers put a few bytes of junk before the header; readers accept
// the marker anywhere in the first kilobyte, so we do too.
const PDF_HEADER_WINDOW = 1024;

/**
 * @param {Buffer} buffer - File contents
 * @returns {{ mime: string, ext: string } | null} Detected type, or null if unsupported
 */
const sniffFileType = (buffer) => {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;

  for (const { mime, ext, bytes } of SIGNATURES) {
    if (bytes.every((byte, i) => buffer[i] === byte)) return { mime, ext };
  }

  const pdf = SIGNATURES[0];
  const head = buffer.subarray(0, PDF_HEADER_WINDOW);
  if (head.indexOf(Buffer.from(pdf.bytes)) !== -1) return { mime: pdf.mime, ext: pdf.ext };

  return null;
};

module.exports = { sniffFileType };
