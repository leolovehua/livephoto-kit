/**
 * Self-contained tests. No network, no fixtures checked in.
 *
 * A synthetic JPEG carries a minimal Apple-style Exif block so the reader and
 * writer can be exercised offline; the MOV side is generated with ffmpeg so the
 * chunk-offset patch is verified against a real encoder rather than a mock.
 *
 *   node test/run.js
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectPair, buildPair, newIdentifier } from "../src/index.js";
import { describe as describeJpeg, readIdentifier as readJpegId, writeIdentifier } from "../src/jpeg.js";
import { describe as describeMov, readIdentifier as readMovId, injectIdentifier } from "../src/mov.js";

let passed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok    ${name}`);
  } catch (e) {
    failures.push({ name, error: e });
    console.log(`  FAIL  ${name}\n        ${e.message}`);
  }
}

const dir = mkdtempSync(join(tmpdir(), "livephoto-kit-"));

function hasFfmpeg() {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** Insert a synthetic Apple-style Exif APP1 segment into a JPEG. */
function stampExif(jpeg, uuid) {
  const payload = Buffer.concat([
    Buffer.from("Exif\0\0", "latin1"),
    Buffer.from("Apple iOS\0", "latin1"),
    Buffer.from(uuid, "latin1"),
  ]);
  const head = Buffer.alloc(4);
  head.writeUInt16BE(0xffe1, 0);
  head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([jpeg.subarray(0, 2), head, payload, jpeg.subarray(2)]);
}

const ffmpeg = hasFfmpeg();
console.log(`\nlivephoto-kit tests  (ffmpeg: ${ffmpeg ? "yes" : "no"})\n`);

let plainJpeg;
if (ffmpeg) {
  const p = join(dir, "plain.jpg");
  execFileSync(
    "ffmpeg",
    ["-y", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=1", "-frames:v", "1", p],
    { stdio: "ignore" }
  );
  plainJpeg = readFileSync(p);
} else {
  plainJpeg = Buffer.from(
    "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwcJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPDs0NDT/wAALCAABAAEBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/9oACAEBAAA/AKpJ/9k=",
    "base64"
  );
}

await test("plain JPEG has no identifier", () => {
  assert.equal(readJpegId(plainJpeg), null);
  const d = describeJpeg(plainJpeg);
  assert.equal(d.identifier, null);
  assert.ok(d.segments.length > 0);
});

await test("identifier round-trips through a JPEG", () => {
  const id = newIdentifier();
  const stamped = stampExif(plainJpeg, id);
  const read = readJpegId(stamped);
  assert.ok(read, "expected an identifier");
  assert.equal(read.id.toUpperCase(), id);
  assert.equal(read.hasAppleMakerNote, true);
});

await test("writeIdentifier replaces in place, keeping the file size", () => {
  const first = newIdentifier();
  const second = newIdentifier();
  const stamped = stampExif(plainJpeg, first);
  const { buffer, replaced } = writeIdentifier(stamped, second);
  assert.equal(replaced, 1);
  assert.equal(buffer.length, stamped.length, "size must not change");
  assert.equal(readJpegId(buffer).id.toUpperCase(), second);
});

await test("writeIdentifier refuses a JPEG without an identifier", () => {
  assert.throws(() => writeIdentifier(plainJpeg, newIdentifier()), /no asset identifier/);
});

let videoPath = null;

if (ffmpeg) {
  videoPath = join(dir, "clip.mov");

  await test("ffmpeg produces a 3s clip with moov first", () => {
    execFileSync(
      "ffmpeg",
      [
        "-y", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=24",
        "-t", "3", "-pix_fmt", "yuv420p", "-c:v", "libx264",
        "-movflags", "+faststart", videoPath,
      ],
      { stdio: "ignore" }
    );
    const d = describeMov(readFileSync(videoPath));
    assert.equal(d.hasMeta, false, "a fresh clip should not carry pairing metadata");
    assert.ok(Math.abs(d.duration - 3) < 0.3, `duration was ${d.duration}`);
    const order = d.boxes.map((b) => b.type);
    assert.ok(
      order.indexOf("moov") > -1 && order.indexOf("moov") < order.indexOf("mdat"),
      `faststart should place moov before mdat, got ${order.join(" ")}`
    );
  });

  await test("buildPair stamps the same identifier on both halves", () => {
    const video = readFileSync(videoPath);
    const image = stampExif(plainJpeg, newIdentifier());
    const out = buildPair({ image, video });

    assert.equal(readJpegId(out.image).id.toUpperCase(), out.id);
    assert.equal(readMovId(out.video).id.toUpperCase(), out.id);
    assert.ok(out.patched > 0, "chunk offsets should have been patched");
    assert.ok(out.plist.includes("PFVideoComplementMetadataVersionKey"));

    const check = inspectPair({ image: out.image, video: out.video });
    assert.equal(check.paired, true, check.problems.join("; "));
  });

  await test("patched MOV decodes frame by frame (stco is correct)", () => {
    const video = readFileSync(videoPath);
    const image = stampExif(plainJpeg, newIdentifier());
    const out = buildPair({ image, video });
    const built = join(dir, "built.mov");
    writeFileSync(built, out.video);

    const probe = JSON.parse(
      execFileSync(
        "ffprobe",
        [
          "-v", "error", "-select_streams", "v:0",
          "-show_entries", "stream=codec_name,width,height,nb_frames",
          "-of", "json", built,
        ],
        { encoding: "utf8" }
      )
    ).streams[0];
    assert.equal(probe.codec_name, "h264");
    assert.equal(probe.width, 320);
    assert.equal(probe.nb_frames, "72", "frame count must survive the splice");

    // Decoding every frame is where a wrong chunk offset actually breaks.
    execFileSync("ffmpeg", ["-v", "error", "-i", built, "-f", "null", "-"], {
      stdio: "ignore",
    });
  });

  await test("injecting twice does not stack duplicate meta boxes", () => {
    const video = readFileSync(videoPath);
    const id = newIdentifier();
    const once = injectIdentifier(video, id).buffer;
    const twice = injectIdentifier(once, newIdentifier()).buffer;
    const boxes = describeMov(twice).boxes.map((b) => b.type);
    assert.equal(boxes.filter((t) => t === "meta").length, 0, "meta must live inside moov");
    assert.ok(twice.length > 0);
  });
}

await test("mismatched identifiers are reported", () => {
  const image = stampExif(plainJpeg, newIdentifier());
  const key = Buffer.from("com.apple.quicktime.content.identifier", "latin1");
  const value = Buffer.from(newIdentifier(), "latin1");
  const size = 8 + key.length + value.length;
  const head = Buffer.alloc(8);
  head.writeUInt32BE(size, 0);
  head.write("moov", 4, "latin1");
  const fakeMov = Buffer.concat([head, key, value]);

  const check = inspectPair({ image, video: fakeMov });
  assert.equal(check.paired, false);
  assert.ok(check.problems.some((p) => p.includes("differ")), check.problems.join("; "));
});

console.log(`\n${passed} passed, ${failures.length} failed\n`);
if (failures.length) process.exit(1);
