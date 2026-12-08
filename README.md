# livephoto-kit

[![test](https://github.com/leolovehua/livephoto-kit/actions/workflows/test.yml/badge.svg)](https://github.com/leolovehua/livephoto-kit/actions/workflows/test.yml)

Read and write the metadata that makes a JPEG and a MOV behave as **one Apple Live Photo**.

Zero dependencies. Works in Node 18+, no native modules, no network.

Not on the npm registry yet — install it from this repo:

```bash
npx github:leolovehua/livephoto-kit inspect IMG_0001.JPG IMG_0001.MOV
```

No npx? Clone it:

```bash
git clone https://github.com/leolovehua/livephoto-kit
cd livephoto-kit
node bin/livephoto.js inspect IMG_0001.JPG IMG_0001.MOV
```

```
  photo  IMG_0001.JPG
    identifier        5ABD3BCE-7168-496C-BB0F-54A1C65164EE   ok
    Exif / maker note yes / yes
  video  IMG_0001.MOV
    identifier        5ABD3BCE-7168-496C-BB0F-54A1C65164EE   ok
    duration          3.00s

  paired: yes — Photos will treat these as one Live Photo.
```

---

## What a Live Photo actually is

Not a GIF, not a video, not a container format. It is **two independent files that agree on one string**:

```
IMG_0001.JPG   a normal JPEG, plus an asset identifier in Exif
IMG_0001.MOV   a normal QuickTime movie, plus the same identifier in moov/meta
```

When iOS imports a photo, it looks for a video whose identifier matches the photo's. Equal → one asset that plays on long-press. Different or missing → a still photo and a stray 3-second video, which is the "why won't my Live Photo move" that fills support forums.

### Where the string lives in the JPEG

Inside the **Exif APP1** segment, in Apple's maker note (`Apple iOS`), as **IFD tag `0x0011`**, type ASCII, count 37 — 36 characters plus a trailing NUL:

```
FF D8                                   SOI
  FF E1 <len>  "Exif\0\0" MM ...        Exif APP1
                 ... "Apple iOS\0" ...
                 00 11  00 02  00 00 00 25   tag 0x0011, ASCII, 37 bytes
                 5ABD3BCE-7168-496C-BB0F-54A1C65164EE 00
```

Because the identifier is fixed-width inside a segment whose internal offsets are all absolute, **replacing it must be length-preserving**. A 38-character string does not "just work" — it shifts every following offset and silently corrupts the Exif block.

### Where the string lives in the MOV

`moov` → `meta` → `keys` / `ilst`, under the key:

```
com.apple.quicktime.content.identifier
```

The value is the same 36-character ASCII string.

Writing that box is the hard part: inserting bytes into `moov` moves every chunk in the file, so **every offset in `stco` (32-bit) and `co64` (64-bit) has to be shifted by the same delta**. Skip that step and the file still has a valid header, still opens, and still fails the moment a player seeks — or fails to import at all. `injectIdentifier()` patches both, recursively through `moov / trak / mdia / minf / stbl`.

### The third file: `metadata.plist`

A `.pvt` package exported by Photos holds three files:

```
IMG_0001.pvt/
├── IMG_0001.jpg
├── IMG_0001.mov
└── metadata.plist     <key>PFVideoComplementMetadataVersionKey</key><string>1</string>
```

The plist does not carry the pairing — it only states which version of the complement format the package uses. `metadataPlist()` returns the version 1 document.

---

## Install

Install straight from the repo — the package resolves as `livephoto-kit`, so imports look exactly like a registry install:

```bash
npm install github:leolovehua/livephoto-kit
```

```js
import { inspectPair } from "livephoto-kit";
```

Because it is plain ESM with no dependencies, you can also skip `node_modules` entirely and import the source files from a clone:

```js
import { inspectPair } from "./livephoto-kit/src/index.js";
```

## CLI

```bash
npx livephoto inspect photo.jpg              # after `npm install github:...`
npx livephoto inspect photo.jpg video.mov    # both: do they pair?
npx livephoto id                             # fresh identifier
npx livephoto build --image cover.jpg --video clip.mov -o out
```

Without installing anything, prefix with the GitHub spec:

```bash
npx github:leolovehua/livephoto-kit inspect IMG_0001.JPG IMG_0001.MOV
```

`build` writes a three-file package:

```
out/cover.pvt/
├── cover.jpg
├── cover.mov
└── metadata.plist
```

`inspect` exits non-zero when a pair would not be recognised, so it is usable as a CI check or a pre-import gate.

### Options for `build`

| Flag | Meaning |
|---|---|
| `--image` | the still (required) |
| `--video` | the clip (required) |
| `--template` | a still exported from an existing Live Photo; needed when the target JPEG has no Apple maker note |
| `--id` | reuse an existing identifier instead of generating one |
| `-o, --out` | output directory (default `./out`) |
| `--name` | output filename stem (default: the image's basename) |

## API

```js
import { inspectPair, buildPair, newIdentifier } from "livephoto-kit";
import { readFileSync, writeFileSync } from "node:fs";

const image = readFileSync("cover.jpg");
const video = readFileSync("clip.mov");

// Is this pair going to work?
const check = inspectPair({ image, video });
if (!check.paired) console.log(check.problems);
// [ "MOV has no com.apple.quicktime.content.identifier: the video is not linked to the photo." ]

// Make it work. `template` is only needed if the JPEG has no Apple maker note.
const out = buildPair({ image, video, template: readFileSync("live.jpg") });
writeFileSync("out.jpg", out.image);
writeFileSync("out.mov", out.video);
```

Lower-level pieces are exported too:

```js
import { readIdentifier, writeIdentifier } from "livephoto-kit/jpeg";
import { injectIdentifier, readDuration, topBoxes } from "livephoto-kit/mov";
```

---

## Why a pair still fails after the identifiers match

Ordered by how often it is the actual cause:

1. **The MOV lost its `meta` box.** Trimming a clip with `ffmpeg -c copy` or re-muxing it into MP4 drops the key, so the identifiers no longer "exist" on the video side. Re-inject, don't re-export.
2. **Chunk offsets were not patched.** The file plays in QuickTime, the identifier reads back fine, and Photos still refuses. Check `stco`/`co64` against the new `moov` size.
3. **The identifier is a different case or has a trailing character.** 36 characters, ASCII, no NUL inside the value field.
4. **Duration.** iOS expects roughly 3 seconds. Long clips get trimmed or the pair is treated as a video with a poster frame.
5. **Wrong still.** A JPEG re-saved by an image editor loses the maker note; you get an identifier in the wrong place. Re-export the still from the original Live Photo.
6. **Two files, not a package.** Dropping a `.jpg` + `.mov` into Files is fine, but the pair must land in Photos together — a `.pvt` folder with `metadata.plist` is the reliable shape.

## What this library does not do

Honest scope, so you don't find out the hard way:

- **No HEIC.** Reading identifiers out of HEIC/HEIF needs a full ISOBMFF parser plus Apple's maker note in `meta/iinf`. This release is JPEG only.
- **No Android.** Huawei/Honor motion photos use a 60-byte trailer; Samsung uses XMP `GCamera:MicroVideoOffset`. Different formats, different libraries.
- **No video encoding.** You bring a MOV that is already ~3s and H.264; this library only rewrites metadata.
- **No Exif synthesis from scratch.** Building a valid Apple maker note means rebuilding the whole IFD chain. If your still has none, pass `--template` from a real Live Photo — that is what the flag is for.

## Tests

Clone the repo first (the published file list excludes `test/`), then:

```bash
git clone https://github.com/leolovehua/livephoto-kit
cd livephoto-kit
npm test
```

The suite generates its own MOV with ffmpeg, splices an identifier into it, then **decodes every frame** with ffmpeg to prove the chunk offsets are correct. A wrong `stco` value does not show up in a header check; it shows up here.

## Try it without code

The same logic runs in the browser at **[getlivephoto.com](https://getlivephoto.com/video-to-live-photo)** — nothing is uploaded, the file never leaves the device.

## License

MIT
