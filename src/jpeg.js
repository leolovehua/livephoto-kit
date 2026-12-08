/**
 * JPEG side of a Live Photo.
 *
 * A Live Photo still is an ordinary JPEG that carries one extra piece of
 * metadata: an ASCII UUID stored in Exif. On real Apple files it lives inside
 * the Exif APP1 segment, in the "Apple iOS" maker note, under IFD tag 0x0011
 * (type ASCII, count 37 — 36 characters plus a NUL terminator).
 *
 * This module is not a full Exif implementation. It walks the JPEG marker chain
 * to find the APP1/APP2 segments and locates the UUID inside them. That is
 * deliberately conservative: image data is never scanned, so a photo cannot
 * accidentally appear to "contain" an identifier.
 */

/** 36-character UUID, the shape Apple uses for asset identifiers. */
export const UUID_RE =
  /[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}/;

const SOI = 0xffd8;

/**
 * Walk the JPEG marker chain and return every segment before the scan data.
 * @param {Buffer} buf
 * @returns {{marker:number,start:number,end:number,length:number}[]}
 */
export function scanJpeg(buf) {
  if (buf.length < 4 || buf.readUInt16BE(0) !== SOI) {
    throw new Error("not a JPEG: missing SOI (ff d8)");
  }
  const segments = [];
  let i = 2;
  while (i + 4 <= buf.length) {
    if (buf[i] !== 0xff) {
      // Tolerate stray bytes between segments rather than throwing.
      i++;
      continue;
    }
    const marker = buf[i + 1];
    // Standalone markers carry no length field.
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    // SOS starts entropy-coded data, EOI ends the image: stop here.
    if (marker === 0xda || marker === 0xd9) break;
    const length = buf.readUInt16BE(i + 2);
    if (length < 2 || i + 2 + length > buf.length) break;
    segments.push({ marker, start: i + 4, end: i + 2 + length, length });
    i += 2 + length;
  }
  return segments;
}

/** Segments that can legitimately carry the identifier. */
function metadataSegments(buf) {
  return scanJpeg(buf).filter((s) => s.marker === 0xe1 || s.marker === 0xe2);
}

/**
 * Find the asset identifier in a JPEG.
 * @param {Buffer} buf
 * @returns {{id:string, segment:string, offset:number, hasExif:boolean, hasAppleMakerNote:boolean}|null}
 */
export function readIdentifier(buf) {
  const segments = scanJpeg(buf);
  const hasExif = segments.some(
    (s) => s.marker === 0xe1 && buf.toString("latin1", s.start, s.start + 4) === "Exif"
  );

  for (const seg of metadataSegments(buf)) {
    const text = buf.toString("latin1", seg.start, seg.end);
    const m = text.match(UUID_RE);
    if (!m) continue;
    return {
      id: m[0],
      segment: "APP" + (seg.marker - 0xe0),
      // Where the UUID sits inside the file, handy when diffing two revisions.
      offset: seg.start + m.index,
      hasExif,
      hasAppleMakerNote: text.includes("Apple iOS"),
    };
  }
  return null;
}

/**
 * Replace the asset identifier in place.
 *
 * The replacement is the same length as the original (36 characters), so no
 * Exif offset is disturbed — which is exactly why this is safe, and why a
 * longer string would silently corrupt the segment.
 *
 * @param {Buffer} buf
 * @param {string} id new 36-character identifier
 * @returns {{buffer:Buffer, replaced:number}}
 */
export function writeIdentifier(buf, id) {
  if (!UUID_RE.test(id) || id.length !== 36) {
    throw new Error(`identifier must be a 36-character UUID, got "${id}"`);
  }
  const upper = id.toUpperCase();
  const out = Buffer.from(buf);
  const re = new RegExp(UUID_RE.source, "g");
  let replaced = 0;

  for (const seg of metadataSegments(out)) {
    const text = out.toString("latin1", seg.start, seg.end);
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      out.write(upper, seg.start + m.index, 36, "latin1");
      replaced++;
    }
  }

  if (!replaced) {
    throw new Error(
      "no asset identifier found in this JPEG — export a still from an existing Live Photo, or pass --template"
    );
  }
  return { buffer: out, replaced };
}

/**
 * Human-readable summary, used by the CLI.
 * @param {Buffer} buf
 */
export function describe(buf) {
  const segments = scanJpeg(buf);
  const id = readIdentifier(buf);
  return {
    bytes: buf.length,
    segments: segments.map((s) => ({
      marker: "0x" + s.marker.toString(16).toUpperCase(),
      offset: s.start - 4,
      length: s.length,
    })),
    hasExif: segments.some(
      (s) => s.marker === 0xe1 && buf.toString("latin1", s.start, s.start + 5) === "Exif\0"
    ),
    hasAppleMakerNote: id ? id.hasAppleMakerNote : false,
    identifier: id ? id.id : null,
    identifierAt: id ? id.offset : null,
  };
}
