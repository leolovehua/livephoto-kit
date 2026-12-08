/**
 * livephoto-kit — read and write the pairing metadata of an Apple Live Photo.
 *
 * A Live Photo is two files that agree on one UUID:
 *
 *   IMG_0001.JPG  ─┐
 *                  ├─ com.apple.quicktime.content.identifier = 5ABD3BCE-...
 *   IMG_0001.MOV  ─┘
 *
 * iOS only treats them as one asset while both sides carry the same string.
 */

import { randomUUID } from "node:crypto";
import * as jpeg from "./jpeg.js";
import * as mov from "./mov.js";
import { metadataPlist } from "./plist.js";

export { jpeg, mov, metadataPlist };

/** A fresh 36-character identifier, uppercase like Apple's. */
export function newIdentifier() {
  return randomUUID().toUpperCase();
}

/**
 * Check whether a JPEG/MOV pair would be recognised as one Live Photo.
 *
 * @param {{image:Buffer, video:Buffer}} input
 * @returns {{
 *   paired:boolean,
 *   image:{identifier:string|null, hasExif:boolean, hasAppleMakerNote:boolean},
 *   video:{identifier:string|null, hasMeta:boolean, duration:number|null},
 *   problems:string[]
 * }}
 */
export function inspectPair({ image, video }) {
  const img = jpeg.describe(image);
  const vid = mov.describe(video);
  const problems = [];

  if (!img.identifier) {
    problems.push(
      "JPEG has no asset identifier: Photos will import it as a still photo."
    );
  }
  if (!img.hasExif) {
    problems.push("JPEG has no Exif APP1 segment.");
  } else if (img.identifier && !img.hasAppleMakerNote) {
    problems.push(
      "JPEG identifier is not inside an Apple maker note — iOS may ignore it."
    );
  }
  if (!vid.hasMeta) {
    problems.push(
      "MOV has no com.apple.quicktime.content.identifier: the video is not linked to the photo."
    );
  }
  if (img.identifier && vid.identifier && img.identifier.toUpperCase() !== vid.identifier.toUpperCase()) {
    problems.push(
      `Identifiers differ (photo ${img.identifier} vs video ${vid.identifier}) — they will import as two separate assets.`
    );
  }
  if (!vid.boxes.some((b) => b.type === "moov")) {
    problems.push("MOV has no moov box: not a valid QuickTime file.");
  }
  if (vid.duration !== null && vid.duration > 6) {
    problems.push(
      `Clip is ${vid.duration.toFixed(1)}s; iOS expects roughly 3s and may trim or refuse the pair.`
    );
  }

  return {
    paired: problems.length === 0,
    image: {
      identifier: img.identifier,
      hasExif: img.hasExif,
      hasAppleMakerNote: img.hasAppleMakerNote,
    },
    video: {
      identifier: vid.identifier,
      hasMeta: vid.hasMeta,
      duration: vid.duration,
    },
    problems,
  };
}

/**
 * Replace a JPEG's Exif APP1 segment with the one from a reference Live Photo
 * still. Needed for ordinary photos that have no Apple maker note at all.
 *
 * @param {Buffer} image
 * @param {Buffer} template a still exported from a real Live Photo
 * @returns {Buffer}
 */
export function adoptExif(image, template) {
  const from = jpeg
    .scanJpeg(template)
    .find(
      (s) => s.marker === 0xe1 && template.toString("latin1", s.start, s.start + 4) === "Exif"
    );
  if (!from) throw new Error("template has no Exif APP1 segment");
  const app1 = template.subarray(from.start - 4, from.end);
  if (!app1.includes("Apple iOS", 0, "latin1")) {
    throw new Error("template Exif has no Apple maker note — pick a real Live Photo still");
  }

  const own = jpeg
    .scanJpeg(image)
    .find(
      (s) => s.marker === 0xe1 && image.toString("latin1", s.start, s.start + 4) === "Exif"
    );

  const parts = [image.subarray(0, 2), app1];
  if (own) {
    parts.push(image.subarray(2, own.start - 4), image.subarray(own.end));
  } else {
    parts.push(image.subarray(2));
  }
  return Buffer.concat(parts);
}

/**
 * Build a matched pair: same identifier on both sides.
 *
 * @param {{
 *   image:Buffer,
 *   video:Buffer,
 *   template?:Buffer,
 *   id?:string
 * }} input
 * @returns {{image:Buffer, video:Buffer, plist:string, id:string, patched:number}}
 */
export function buildPair({ image, video, template, id = newIdentifier() }) {
  const upper = id.toUpperCase();
  let still = image;

  if (!jpeg.readIdentifier(still)) {
    if (!template) {
      throw new Error(
        "this JPEG has no asset identifier; pass a `template` still from an existing Live Photo"
      );
    }
    still = adoptExif(still, template);
  }

  const stamped = jpeg.writeIdentifier(still, upper);
  const injected = mov.injectIdentifier(video, upper);

  return {
    image: stamped.buffer,
    video: injected.buffer,
    plist: metadataPlist(),
    id: upper,
    patched: injected.patched,
  };
}
