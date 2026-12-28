/**
 * Opens an uploaded export: a ZIP archive, JSON or text, told apart by its content. It stays in memory, and nothing in
 * it is run, followed or written anywhere.
 */
import { openZip, type ZipLimits } from "../../src/documents.ts";
import { type Chats, chatsIn, transcriptIn } from "./chats.ts";

const MiB = 1024 * 1024;
export const MAX_FILE = 100 * MiB;

/** Measured on what really comes out, whatever sizes an archive declares. */
export const ZIP_LIMITS: ZipLimits = { files: 20_000, entry: 100 * MiB, total: 150 * MiB };

/** Why a file is refused, in a sentence the owner may read. */
export class FileError extends Error {
  readonly status: 413 | 422;
  constructor(message: string, status: 413 | 422 = 422) {
    super(message);
    this.status = status;
  }
}

const UNKNOWN =
  "No chats of yours were found in this file. It can be an export from ChatGPT, Claude, Gemini or Meta AI, or a copied chat with labels such as “You:” and “ChatGPT:”.";

/** The files with chats in the exports that are known. Everything else in an archive stays packed. */
const CHATS = [
  // ChatGPT, which splits a long history into numbered files, and Claude.
  /(?:^|\/)conversations(?:-\d+)?\.json$/i,
  // Google Takeout, whose folders are named in the owner's language.
  /(?:^|\/)gemini[^/]*\/[^/]+\.json$/i,
  /(?:^|\/)(?:ai_conversations|meta_ai)\/(?:[^/]+\/)*[^/]+\.json$/i,
];
const isChats = (name: string) => !name.startsWith("__MACOSX/") && CHATS.some((known) => known.test(name));
const GEMINI_PAGE = /(?:^|\/)gemini[^/]*\/[^/]+\.html$/i;
const PACKED = /\.(?:zip|7z|rar|jar|tar|zst|t?gz|t?bz2|t?xz)$/i;

const isUnsafe = (name: string) =>
  !name || /^\/|^[a-z]:|\\|(?:^|\/)\.\.(?:\/|$)/i.test(name) || name.includes("\0");

const SIGNATURES = [0x04034b50, 0x06054b50];
const isZip = (bytes: Buffer) => bytes.length >= 4 && SIGNATURES.includes(bytes.readUInt32LE(0));

const decode = (bytes: Buffer) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);

/** Runs a step of unpacking, whose own errors are of no use to the owner. */
function unpacking<T>(step: () => T): T {
  try {
    return step();
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    if (code === "ERR_BUFFER_TOO_LARGE" || /too (?:many|much)/.test(message))
      throw new FileError("This archive holds too much. Upload only the file with your chats from it.", 413);
    throw new FileError("This archive is damaged, locked or packed in a way that cannot be read.");
  }
}

function fromZip(bytes: Buffer, limits: ZipLimits): Chats {
  const archive = unpacking(() => openZip(bytes, limits));
  if (archive.names.some(isUnsafe))
    throw new FileError("This archive has files with unsafe paths, so it was not read.");
  if (archive.names.some((name) => PACKED.test(name)))
    throw new FileError(
      "This archive has another archive inside, so it was not read. Upload only the file with your chats from it.",
    );
  const files = unpacking(() => archive.unpack(isChats));
  if (!files.size)
    throw new FileError(
      archive.names.some((name) => GEMINI_PAGE.test(name))
        ? "This Google export has your activity as a web page. Export it again and choose JSON as its format."
        : UNKNOWN,
    );
  const all: Chats = { chats: [], unread: 0 };
  for (const content of files.values()) {
    if (isZip(content)) throw new FileError("This archive has another archive inside, so it was not read.");
    try {
      const { chats, unread } = chatsIn(JSON.parse(decode(content)));
      for (const chat of chats) all.chats.push(chat);
      all.unread += unread;
    } catch {
      all.unread++;
    }
  }
  return all;
}

const written = ({ chats }: Chats) =>
  chats.some(({ messages }) => messages.some(({ speaker }) => speaker === "owner"));

/** The chats in a file. Text that is no chat comes back as it is: it can be the answer to the prompt. */
export function openExport(bytes: Buffer, limits = ZIP_LIMITS): Chats | string {
  let read: Chats;
  if (isZip(bytes)) read = fromZip(bytes, limits);
  else {
    let text: string;
    try {
      text = decode(bytes);
    } catch {
      throw new FileError("This is not a ZIP, JSON or text file.");
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      const chat = transcriptIn(text);
      if (!chat) return text;
      return { chats: [chat], unread: 0 };
    }
    read = chatsIn(value);
  }
  if (!written(read)) throw new FileError(UNKNOWN);
  return read;
}
