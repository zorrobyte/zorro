/** What may be asked for. There is no field for a path, an address or an ffmpeg option, and an unknown one is refused. */
import { cleanTitle, ID } from "../library/records.ts";
import { Refusal } from "../render/request.ts";
import { FPS } from "./ffmpeg.ts";

export const SHAPES = {
  landscape: { width: 1280, height: 720 },
  portrait: { width: 720, height: 1280 },
  square: { width: 1080, height: 1080 },
} as const;
export const STYLES = ["cards", "motion"] as const;
export const FITS = ["pad", "crop"] as const;

export const MAX_IMAGES = 24;
/** Short enough for a sequence of pictures to look like movement. */
export const MIN_SECONDS = 0.2;
export const MAX_SECONDS = 30;
export const MAX_TOTAL = 300;

/** Everything that decides what a clip looks like, apart from the versions of what it is made from. */
export type Spec = {
  title: string;
  /** Still pictures, or a slow zoom over each. */
  style: (typeof STYLES)[number];
  shape: keyof typeof SHAPES;
  /** The whole picture with black bars, or cut to fill the frame. */
  fit: (typeof FITS)[number];
  /** Library ids in the order they are shown, and for how many frames each. */
  cards: { image: string; frames: number }[];
  /** Library id of a sound file. */
  narration?: string;
};
export type Wanted = Spec & { requestId?: string };

const FIELDS = ["images", "seconds", "title", "style", "shape", "fit", "narration", "requestId"];

const oneOf = <T extends string>(name: string, value: unknown, choices: readonly T[], usual: T): T => {
  if (value === undefined) return usual;
  const found = choices.find((choice) => choice === value);
  if (found === undefined) throw new Refusal(`The ${name} must be one of ${choices.join(", ")}.`);
  return found;
};

export function parseWanted(input: Record<string, unknown>): Wanted {
  const unknown = Object.keys(input).find((name) => !FIELDS.includes(name));
  if (unknown !== undefined) throw new Refusal(`${JSON.stringify(unknown.slice(0, 40))} cannot be set.`);
  const { images, seconds = 3, narration, requestId } = input;

  const isId = (value: unknown): value is string => typeof value === "string" && ID.test(value);
  if (!Array.isArray(images) || !images.length || images.length > MAX_IMAGES || !images.every(isId))
    throw new Refusal(`Choose 1 to ${MAX_IMAGES} images by their library ids.`);
  const times: unknown[] = Array.isArray(seconds) ? seconds : images.map(() => seconds);
  if (times.length !== images.length) throw new Refusal("Give one time for all images, or one for each.");
  const cards = images.map((image, index) => {
    const time = times[index];
    if (typeof time !== "number" || !(time >= MIN_SECONDS && time <= MAX_SECONDS))
      throw new Refusal(`Show each image for ${MIN_SECONDS} to ${MAX_SECONDS} seconds.`);
    return { image, frames: Math.round(time * FPS) };
  });
  if (framesOf({ cards }) > MAX_TOTAL * FPS)
    throw new Refusal(`A clip can be at most ${MAX_TOTAL} seconds long.`);

  if (narration !== undefined && !isId(narration)) throw new Refusal("Name the narration by its library id.");
  if (requestId !== undefined && (typeof requestId !== "string" || !requestId || requestId.length > 100))
    throw new Refusal("Invalid request id.");
  const title = cleanTitle(input.title ?? "Clip");
  if (typeof title !== "string") throw new Refusal(title.error);

  return {
    title,
    style: oneOf("style", input.style, STYLES, "cards"),
    shape: oneOf("shape", input.shape, Object.keys(SHAPES) as Spec["shape"][], "landscape"),
    fit: oneOf("fit", input.fit, FITS, "pad"),
    cards,
    ...(narration === undefined ? {} : { narration }),
    ...(requestId === undefined ? {} : { requestId }),
  };
}

export const framesOf = ({ cards }: Pick<Spec, "cards">) =>
  cards.reduce((sum, { frames }) => sum + frames, 0);
