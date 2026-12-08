/**
 * `metadata.plist` — the third file inside a `.pvt` package.
 *
 * It is not where the pairing lives (that is the UUID shared by the JPEG and
 * the MOV); it just tells Photos which iteration of the complement format this
 * package is written for. Version 1 is what iOS has shipped for years.
 */

export const COMPLEMENT_VERSION = 1;

export const METADATA_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTDs/ PropertyList-1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>PFVideoComplementMetadataVersionKey</key><string>1</string></dict></plist>
`;

/**
 * @param {number} [version]
 * @returns {string}
 */
export function metadataPlist(version = COMPLEMENT_VERSION) {
  if (version === COMPLEMENT_VERSION) return METADATA_PLIST;
  return METADATA_PLIST.replace(
    "<string>1</string>",
    `<string>${version}</string>`
  );
}
