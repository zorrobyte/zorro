/** What may be asked for. There is no field for a path or an address, and an unknown one is refused. */
import { MAX_SIDE, MIN_SIDE, SIDE_STEP, type Size } from "./pictures.ts";

export type Wanted = {
  prompt: string;
  title: string;
  seed?: number;
  size?: Size;
  /** Id of the library image to edit. */
  image?: string;
  requestId?: string;
};

/** Something the owner or the model can put right; its message is shown to them. */
export class Refusal extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const FIELDS = ["prompt", "title", "width", "height", "seed", "image", "requestId"];
export const MAX_PROMPT = 4_000;
export const MAX_SEED = 999_999_999;
const MAX_TITLE = 80;

const oneLine = (text: string) =>
  text
    .toWellFormed()
    .replace(/[\p{Cc}\u2028-\u202e\u2066-\u2069]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

const whole = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;

export function parseWanted(input: Record<string, unknown>): Wanted {
  const unknown = Object.keys(input).find((name) => !FIELDS.includes(name));
  if (unknown !== undefined) throw new Refusal(`${JSON.stringify(unknown.slice(0, 40))} cannot be set.`);
  const { prompt, title, width, height, seed, image, requestId } = input;

  if (typeof prompt !== "string" || !prompt.trim()) throw new Refusal("Describe the image.");
  if (prompt.length > MAX_PROMPT) throw new Refusal(`Keep the description under ${MAX_PROMPT} characters.`);
  if (title !== undefined && typeof title !== "string") throw new Refusal("The title must be text.");
  if ((width === undefined) !== (height === undefined)) throw new Refusal("Give both width and height.");
  const side = (value: unknown): value is number =>
    whole(value, MIN_SIDE, MAX_SIDE) && value % SIDE_STEP === 0;
  if (width !== undefined && !(side(width) && side(height)))
    throw new Refusal(`Width and height must be multiples of ${SIDE_STEP} from ${MIN_SIDE} to ${MAX_SIDE}.`);
  if (seed !== undefined && !whole(seed, 0, MAX_SEED))
    throw new Refusal(`The seed must be a whole number from 0 to ${MAX_SEED}.`);
  if (image !== undefined && (typeof image !== "string" || !/^[0-9a-f]{12}$/.test(image)))
    throw new Refusal("Name the image to edit by its library id.");
  if (requestId !== undefined && (typeof requestId !== "string" || !requestId || requestId.length > 100))
    throw new Refusal("Invalid request id.");

  const name = [...(oneLine(title ?? "") || oneLine(prompt))].slice(0, MAX_TITLE).join("").trim();
  return {
    prompt: prompt.toWellFormed().trim(),
    title: name || "Image",
    ...(seed === undefined ? {} : { seed }),
    ...(width === undefined ? {} : { size: { width: width as number, height: height as number } }),
    ...(image === undefined ? {} : { image }),
    ...(requestId === undefined ? {} : { requestId }),
  };
}
