/**
 * MOV side of a Live Photo.
 *
 * The video half is a normal QuickTime .MOV whose `moov` contains a `meta`
 * box holding one key/value pair:
 *
 *   com.apple.quicktime.content.identifier = <the same UUID as the JPEG>
 *
 * iOS pairs the two files by comparing those strings. If they differ — or if
 * the box is missing entirely — Photos imports the JPEG as a still and the MOV
 * as a stray video, which is the "why won't my Live Photo move" everyone hits.
 *
 * Writing that box by hand means splicing bytes into `moov`, which shifts every
 * chunk offset in `stco`/`co64`. Forgetting that step produces a file that
 * looks fine until a player seeks into it. `injectIdentifier` does both.
 */

const KEY = "com.apple.quicktime.content.identifier";
const UUID_RE =
  /[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}/;

/**
 * A minimal, known-good `meta` box body: hdlr + keys + ilst with a single
 * identifier entry. The UUID is written at byte 128, which is where the template
 * leaves room for it, so the box size never changes.
 */
const META_BODY_B64 =
  "AAAAImhkbHIAAAAAAAAAAG1kdGEAAAAAAAAAAAAAAAAAAAAAAD5rZXlzAAAAAAAAAAEAAAAubWR0YWNvbS5hcHBsZS5xdWlja3RpbWUuY29udGVudC5pZGVudGlmaWVyAAAARGlsc3QAAAA8AAAAAQAAADRkYXRhAAAAAQAAAABGMTMwNjRDNy0wQzE5LTRGMUYtQURGNi1GQkY0MUE0NjU1MDI=";

/** Containers we have to descend into when patching chunk offsets. */
const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl"]);

function readBoxes(buf, from = 0, to = buf.length) {
  const boxes = [];
  let pos = from;
  while (pos + 8 <= to) {
    const size = buf.readUInt32BE(pos);
    const type = buf.toString("latin1", pos + 4, pos + 8);
    if (size < 8 || pos + size > to) break;
    boxes.push({ type, start: pos, size });
    pos += size;
  }
  return boxes;
}

function buildMetaBox(id) {
  const body = Buffer.from(META_BODY_B64, "base64");
  body.write(id.toUpperCase(), 128, 36, "latin1");
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8, 0);
  head.write("meta", 4, "latin1");
  return Buffer.concat([head, body]);
}

/**
 * Read the identifier from a MOV, if present.
 * @param {Buffer} buf
 * @returns {{id:string, offset:number}|null}
 */
export function readIdentifier(buf) {
  const at = buf.indexOf(KEY, 0, "latin1");
  if (at < 0) return null;
  // The key lives in the `keys` box; the value sits in the matching `ilst`
  // entry. Scanning forward a short distance is enough and stays robust across
  // the small layout differences between iOS versions.
  const window = buf.toString("latin1", at, Math.min(buf.length, at + 160));
  const m = window.match(UUID_RE);
  if (!m) return null;
  return { id: m[0], offset: at + m.index };
}

/** Top-level boxes, in file order. `moov` before `mdat` means faststart. */
export function topBoxes(buf) {
  return readBoxes(buf).map((b) => ({
    type: b.type,
    offset: b.start,
    size: b.size,
  }));
}

/** Movie duration in seconds, or null if `mvhd` cannot be read. */
export function readDuration(buf) {
  const moov = readBoxes(buf).find((b) => b.type === "moov");
  if (!moov) return null;
  const mvhd = readBoxes(buf, moov.start + 8, moov.start + moov.size).find(
    (b) => b.type === "mvhd"
  );
  if (!mvhd) return null;
  const p = mvhd.start + 8;
  const version = buf[p];
  const timescale = version === 1 ? buf.readUInt32BE(p + 20) : buf.readUInt32BE(p + 12);
  const duration =
    version === 1 ? Number(buf.readBigUInt64BE(p + 24)) : buf.readUInt32BE(p + 16);
  if (!timescale) return null;
  return duration / timescale;
}

/**
 * Insert (or replace) the content identifier box and fix chunk offsets.
 * @param {Buffer} buf
 * @param {string} id
 * @returns {{buffer:Buffer, delta:number, patched:number}}
 */
export function injectIdentifier(buf, id) {
  if (!UUID_RE.test(id) || id.length !== 36) {
    throw new Error(`identifier must be a 36-character UUID, got "${id}"`);
  }
  const meta = buildMetaBox(id);
  const top = readBoxes(buf);
  const moov = top.find((b) => b.type === "moov");
  if (!moov) throw new Error("moov box not found — is this a valid QuickTime/MP4 file?");

  // Rebuild the file, dropping any existing udta/meta at the top level.
  const parts = [];
  for (const box of top) {
    if (box.type === "moov") {
      parts.push({ box, placeholder: true });
    } else if (box.type === "udta" || box.type === "meta") {
      continue; // stale pairing metadata, replaced below
    } else {
      parts.push({ data: buf.subarray(box.start, box.start + box.size) });
    }
  }

  // Rebuild moov: keep its children except udta/meta, append our meta box.
  const kids = readBoxes(buf, moov.start + 8, moov.start + moov.size).filter(
    (k) => k.type !== "udta" && k.type !== "meta"
  );
  const kidBuffers = kids.map((k) => buf.subarray(k.start, k.start + k.size));
  const newBody = Buffer.concat([...kidBuffers, meta]);
  const newMoov = Buffer.alloc(8 + newBody.length);
  newMoov.writeUInt32BE(newMoov.length, 0);
  newMoov.write("moov", 4, "latin1");
  newBody.copy(newMoov, 8);

  const delta = newMoov.length - moov.size;

  // Every sample offset that pointed into mdat now sits `delta` bytes later.
  let patched = 0;
  (function patch(from, to) {
    for (const box of readBoxes(newMoov, from, to)) {
      if (box.type === "stco" && box.size >= 16) {
        const count = newMoov.readUInt32BE(box.start + 12);
        for (let n = 0; n < count; n++) {
          const at = box.start + 16 + n * 4;
          if (at + 4 > box.start + box.size) break;
          newMoov.writeUInt32BE((newMoov.readUInt32BE(at) + delta) >>> 0, at);
          patched++;
        }
      } else if (box.type === "co64" && box.size >= 16) {
        const count = newMoov.readUInt32BE(box.start + 12);
        for (let n = 0; n < count; n++) {
          const at = box.start + 16 + n * 8;
          if (at + 8 > box.start + box.size) break;
          const v = newMoov.readBigUInt64BE(at) + BigInt(delta);
          newMoov.writeBigUInt64BE(v, at);
          patched++;
        }
      } else if (CONTAINERS.has(box.type)) {
        patch(box.start + 8, box.start + box.size);
      }
    }
  })(8, newMoov.length);

  const out = Buffer.concat(
    parts.map((p) => (p.placeholder ? newMoov : p.data))
  );

  const check = readIdentifier(out);
  if (!check || check.id.toUpperCase() !== id.toUpperCase()) {
    throw new Error("identifier verification failed after injection");
  }
  return { buffer: out, delta, patched };
}

/** Human-readable summary, used by the CLI. */
export function describe(buf) {
  const id = readIdentifier(buf);
  return {
    bytes: buf.length,
    boxes: topBoxes(buf),
    duration: readDuration(buf),
    hasMeta: id !== null,
    identifier: id ? id.id : null,
    identifierAt: id ? id.offset : null,
  };
}
