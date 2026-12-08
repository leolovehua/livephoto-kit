#!/usr/bin/env node
/**
 * livephoto — inspect or build a matched JPEG + MOV Live Photo pair.
 *
 *   livephoto inspect IMG_0001.JPG IMG_0001.MOV
 *   livephoto build --image cover.jpg --video clip.mov --template live.jpg -o out
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { inspectPair, buildPair, newIdentifier } from "../src/index.js";
import { describe as describeJpeg } from "../src/jpeg.js";
import { describe as describeMov } from "../src/mov.js";

const argv = process.argv.slice(2);
const json = argv.includes("--json");

function flag(name, fallback = null) {
  const i = argv.indexOf(name);
  if (i < 0) return fallback;
  const v = argv[i + 1];
  return v && !v.startsWith("--") ? v : true;
}

function fail(message) {
  console.error(json ? JSON.stringify({ error: message }) : `error: ${message}`);
  process.exit(1);
}

function human(bytes) {
  return bytes > 1024 * 1024
    ? (bytes / 1024 / 1024).toFixed(2) + " MB"
    : (bytes / 1024).toFixed(1) + " KB";
}

function looksLikeJpeg(buf) {
  return buf.length > 2 && buf[0] === 0xff && buf[1] === 0xd8;
}

const HELP = `
livephoto-kit

  livephoto inspect <image.jpg> [video.mov] [--json]
      Read the asset identifier from either half and say whether they pair.

  livephoto build --image a.jpg --video a.mov [options]
      Write the same identifier into both files.
        --template <live.jpg>  required when the image has no Apple maker note
        --id <UUID>            reuse an existing identifier
        -o, --out <dir>        output directory (default: ./out)
        --name <stem>          output filename stem (default: image basename)

  livephoto id
      Print a fresh identifier.
`;

function printInspection(result, labels) {
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const mark = (ok) => (ok ? "ok" : "MISS");
  console.log("");
  console.log(`  photo  ${labels.image}`);
  console.log(
    `    identifier        ${result.image.identifier || "(none)"}   ${mark(result.image.identifier)}`
  );
  console.log(
    `    Exif / maker note ${result.image.hasExif ? "yes" : "no"} / ${result.image.hasAppleMakerNote ? "yes" : "no"}`
  );
  console.log(`  video  ${labels.video}`);
  console.log(
    `    identifier        ${result.video.identifier || "(none)"}   ${mark(result.video.identifier)}`
  );
  console.log(
    `    duration          ${result.video.duration === null ? "unknown" : result.video.duration.toFixed(2) + "s"}`
  );
  console.log("");
  if (result.paired) {
    console.log("  paired: yes — Photos will treat these as one Live Photo.");
  } else {
    console.log("  paired: no");
    for (const p of result.problems) console.log(`    - ${p}`);
  }
  console.log("");
}

function runInspect(files) {
  if (!files.length) fail("inspect needs at least one file");
  if (files.length > 2) fail("inspect takes a JPEG and a MOV");
  const buffers = files.map((f) => readFileSync(f));

  if (buffers.length === 1) {
    const buf = buffers[0];
    if (looksLikeJpeg(buf)) {
      const d = describeJpeg(buf);
      if (json) return console.log(JSON.stringify(d, null, 2));
      console.log("");
      console.log(`  ${files[0]}  (${human(d.bytes)})`);
      console.log(`    segments   ${d.segments.map((s) => s.marker).join(" ")}`);
      console.log(`    identifier ${d.identifier || "(none)"}`);
      console.log(`    Exif       ${d.hasExif ? "yes" : "no"}`);
      console.log(`    maker note ${d.hasAppleMakerNote ? "yes" : "no"}`);
      console.log("");
      return;
    }
    const d = describeMov(buf);
    if (json) return console.log(JSON.stringify(d, null, 2));
    console.log("");
    console.log(`  ${files[0]}  (${human(d.bytes)})`);
    console.log(`    boxes      ${d.boxes.map((b) => b.type).join(" ")}`);
    console.log(
      `    duration   ${d.duration === null ? "unknown" : d.duration.toFixed(2) + "s"}`
    );
    console.log(`    identifier ${d.identifier || "(none)"}`);
    console.log("");
    return;
  }

  const firstIsJpeg = looksLikeJpeg(buffers[0]);
  const image = firstIsJpeg ? buffers[0] : buffers[1];
  const video = firstIsJpeg ? buffers[1] : buffers[0];
  const labels = firstIsJpeg
    ? { image: files[0], video: files[1] }
    : { image: files[1], video: files[0] };
  printInspection(inspectPair({ image, video }), labels);
}

function runBuild() {
  const imagePath = flag("--image");
  const videoPath = flag("--video");
  if (!imagePath || !videoPath) fail("build needs --image and --video");

  const outDir = resolve(flag("-o") || flag("--out") || "out");
  const templatePath = flag("--template");
  const stem = flag("--name") || basename(imagePath, extname(imagePath));

  const result = buildPair({
    image: readFileSync(imagePath),
    video: readFileSync(videoPath),
    template: templatePath ? readFileSync(templatePath) : undefined,
    id: flag("--id") || newIdentifier(),
  });

  const dir = join(outDir, stem + ".pvt");
  mkdirSync(dir, { recursive: true });
  const outImage = join(dir, stem + ".jpg");
  const outVideo = join(dir, stem + ".mov");
  const outPlist = join(dir, "metadata.plist");
  writeFileSync(outImage, result.image);
  writeFileSync(outVideo, result.video);
  writeFileSync(outPlist, result.plist);

  const check = inspectPair({ image: result.image, video: result.video });

  if (json) {
    console.log(
      JSON.stringify(
        {
          identifier: result.id,
          directory: dir,
          patchedOffsets: result.patched,
          paired: check.paired,
          files: [outImage, outVideo, outPlist],
        },
        null,
        2
      )
    );
    process.exit(check.paired ? 0 : 2);
  }

  console.log("");
  console.log(`  identifier  ${result.id}`);
  console.log(`  patched     ${result.patched} chunk offset(s)`);
  console.log(`  wrote       ${dir}`);
  for (const f of [outImage, outVideo, outPlist]) {
    console.log(`                ${basename(f)}`);
  }
  console.log(
    `  paired      ${check.paired ? "yes — ready to import" : "no: " + check.problems.join("; ")}`
  );
  console.log("");
  process.exit(check.paired ? 0 : 2);
}

const command = argv[0];

if (!command || command === "--help" || command === "-h") {
  console.log(HELP);
} else if (command === "id") {
  console.log(newIdentifier());
} else if (command === "inspect") {
  runInspect(argv.slice(1).filter((a) => a !== "--json"));
} else if (command === "build") {
  runBuild();
} else {
  fail(`unknown command "${command}" (try --help)`);
}
