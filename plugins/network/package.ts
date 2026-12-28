/**
 * The packages two owners hand each other, and the cryptography around them. All of it is node:crypto, and nothing
 * here stores or sends anything.
 *
 * A package is text: `zorro1.<type>.<payload>.<signature>`. The payload is JSON in base64url. The Ed25519 signature
 * covers everything before it, so a package of one type cannot pass for another. Shares and notices carry a payload
 * encrypted for one connection: X25519 with a fresh key per package, HKDF-SHA-256 and AES-256-GCM.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  type KeyObject,
  randomBytes,
  sign,
  timingSafeEqual,
  verify,
} from "node:crypto";
import { line, Refusal } from "./text.ts";

const PREFIX = "zorro1";
export const MAX_PACKAGE = 80_000;
export const MAX_NAME = 60;

const TYPES = ["invite", "reply", "share", "notice"] as const;
export type PackageType = (typeof TYPES)[number];
type SealedType = Extract<PackageType, "share" | "notice">;

/** The public half of one side of a connection. Every connection has keys of its own. */
export type Peer = { sign: string; box: string };
export type Keys = Peer & { signSecret: string; boxSecret: string };

export interface Package {
  type: PackageType;
  /** The connection it belongs to. */
  id: string;
  payload: Record<string, unknown>;
  /** The package without the line breaks and spaces that sending it may have added. */
  text: string;
}

const damaged = () => new Refusal("This is not a complete Zorro package. Copy all of it and try again.");

// ---- Keys and ids ----

export const newId = () => randomBytes(16).toString("base64url");
export const isId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{22}$/.test(value);

const publicText = (key: KeyObject) => key.export({ format: "jwk" }).x!;
const secretText = (key: KeyObject) => key.export({ format: "der", type: "pkcs8" }).toString("base64url");
const publicKey = (crv: "Ed25519" | "X25519", x: string) =>
  createPublicKey({ key: { kty: "OKP", crv, x }, format: "jwk" });
const secretKey = (text: string) =>
  createPrivateKey({ key: Buffer.from(text, "base64url"), format: "der", type: "pkcs8" });

export function newKeys(): Keys {
  const signing = generateKeyPairSync("ed25519");
  const box = generateKeyPairSync("x25519");
  return {
    sign: publicText(signing.publicKey),
    signSecret: secretText(signing.privateKey),
    box: publicText(box.publicKey),
    boxSecret: secretText(box.privateKey),
  };
}

/** The shared secret of two keys. A key made to give a predictable secret is refused by node:crypto. */
function agree(secret: KeyObject, box: string): Buffer {
  try {
    return diffieHellman({ privateKey: secret, publicKey: publicKey("X25519", box) });
  } catch {
    throw damaged();
  }
}

// ---- Packing ----

export function pack(
  type: PackageType,
  payload: { id: string } & Record<string, unknown>,
  keys: Keys,
): string {
  const signed = `${PREFIX}.${type}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
  return `${signed}.${sign(null, Buffer.from(signed), secretKey(keys.signSecret)).toString("base64url")}`;
}

/** Reads a package without trusting it yet: `signedBy` or `open` says who made it. */
export function unpack(value: unknown): Package {
  if (typeof value !== "string" || !value.trim()) throw new Refusal("Paste a package.");
  if (value.length > MAX_PACKAGE) throw new Refusal("This package is too large.");
  const text = value.replace(/\s+/g, "");
  const [prefix, name, body, signature, ...rest] = text.split(".");
  const type = TYPES.find((each) => each === name);
  if (prefix !== PREFIX || !type || !body || !signature || rest.length) throw damaged();
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    throw damaged();
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw damaged();
  const { id } = payload as Record<string, unknown>;
  if (!isId(id)) throw damaged();
  return { type, id, payload: payload as Record<string, unknown>, text };
}

export function signedBy(key: string, { text }: Package): boolean {
  const end = text.lastIndexOf(".");
  try {
    return verify(
      null,
      Buffer.from(text.slice(0, end)),
      publicKey("Ed25519", key),
      Buffer.from(text.slice(end + 1), "base64url"),
    );
  } catch {
    return false;
  }
}

/**
 * The name and keys in an invitation or reply. The signature only proves that the sender holds these keys. Whose they
 * are is what the spoken codes are for.
 */
export function introduction(found: Package): { name: string; peer: Peer } {
  const { name, sign: signing, box } = found.payload;
  const isKey = (value: unknown): value is string =>
    typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
  if (!isKey(signing) || !isKey(box) || !signedBy(signing, found)) throw damaged();
  return { name: line(name, "a name", MAX_NAME), peer: { sign: signing, box } };
}

export const fingerprint = (text: string) => createHash("sha256").update(text).digest("base64url");

// ---- Codes ----

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** Twelve characters hold 60 bits, too many to find other keys that give the same code. */
const CODE_LENGTH = 12;

function codeFrom(bytes: Buffer): string {
  let bits = bytes.readBigUInt64BE() >> 4n;
  let code = "";
  for (let left = CODE_LENGTH; left > 0; left--) {
    code = ALPHABET[Number(bits & 31n)] + code;
    bits >>= 5n;
  }
  return code.replace(/(.{4})(?=.)/g, "$1-");
}

/**
 * The three codes of a connection, in the order they are read out. They depend on both packages and on a secret that
 * only the holders of both keys share, so they differ as soon as anyone in between changed or replaced a package.
 */
export function codesFor(keys: Keys, peer: Peer, invite: string, reply: string): string[] {
  const salt = createHash("sha256").update(`${invite}\n${reply}`).digest();
  const secret = agree(secretKey(keys.boxSecret), peer.box);
  const bytes = Buffer.from(hkdfSync("sha256", secret, salt, `${PREFIX} codes`, 24));
  return [0, 8, 16].map((at) => codeFrom(bytes.subarray(at, at + 8)));
}

/** Compares a typed code, forgiving case, spacing and letters that look like digits. */
export function sameCode(typed: unknown, code: string): boolean {
  const plain = (text: string) =>
    Buffer.from(text.toUpperCase().replace(/[\s-]/g, "").replaceAll("O", "0").replace(/[IL]/g, "1"));
  if (typeof typed !== "string" || typed.length > 100) return false;
  const [given, expected] = [plain(typed), plain(code)];
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// ---- Encryption ----

const IV = 12;
const TAG = 16;
const context = (type: SealedType, id: string) => Buffer.from(`${PREFIX}.${type}.${id}`);
const sealKey = (secret: Buffer, once: string, box: string, id: string) =>
  Buffer.from(hkdfSync("sha256", secret, `${once}.${box}`, `${PREFIX} seal ${id}`, 32));

/** A package only the other side of the connection can read. */
export function seal(type: SealedType, id: string, keys: Keys, peer: Peer, content: object): string {
  const once = generateKeyPairSync("x25519");
  const key = publicText(once.publicKey);
  const iv = randomBytes(IV);
  const secret = sealKey(agree(once.privateKey, peer.box), key, peer.box, id);
  const cipher = createCipheriv("aes-256-gcm", secret, iv, { authTagLength: TAG });
  cipher.setAAD(context(type, id));
  const data = Buffer.concat([
    cipher.update(JSON.stringify(content), "utf8"),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return pack(type, { id, key, iv: iv.toString("base64url"), data: data.toString("base64url") }, keys);
}

/** The content of a sealed package, once it is certain that the other side of the connection made it. */
export function open(found: Package, keys: Keys, peer: Peer): Record<string, unknown> {
  if (found.type !== "share" && found.type !== "notice") throw damaged();
  if (!signedBy(peer.sign, found)) throw new Refusal("This package was not made by that contact.");
  const { key, iv, data } = found.payload;
  if (typeof key !== "string" || typeof iv !== "string" || typeof data !== "string") throw damaged();
  const secret = sealKey(agree(secretKey(keys.boxSecret), key), key, keys.box, found.id);
  const bytes = Buffer.from(data, "base64url");
  let content: unknown;
  try {
    const decipher = createDecipheriv("aes-256-gcm", secret, Buffer.from(iv, "base64url"), {
      authTagLength: TAG,
    });
    decipher.setAAD(context(found.type, found.id));
    decipher.setAuthTag(bytes.subarray(-TAG));
    const plain = Buffer.concat([decipher.update(bytes.subarray(0, -TAG)), decipher.final()]);
    content = JSON.parse(plain.toString("utf8"));
  } catch {
    throw damaged();
  }
  if (!content || typeof content !== "object" || Array.isArray(content)) throw damaged();
  return content as Record<string, unknown>;
}
