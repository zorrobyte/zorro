/** The library's limits for ZIP archives, which Office files are. The reading itself is in src/documents.ts. */
import { openZip } from "../../src/documents.ts";

const MAX_UNPACKED = 200 * 1024 * 1024;
const MAX_ENTRIES = 10_000;

const open = (zip: Buffer, limit = MAX_UNPACKED) =>
  openZip(zip, { files: MAX_ENTRIES, entry: limit, total: limit });

/** The names of the files inside. Throws when the archive is damaged. */
export const zipNames = (zip: Buffer) => new Set(open(zip).names);

/** Unpacks the wanted files. Throws once the real output passes the limit, whatever the archive declares. */
export const unzip = (zip: Buffer, wanted?: (name: string) => boolean, limit?: number) =>
  open(zip, limit).unpack(wanted);
