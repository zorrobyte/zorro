/**
 * Names an unexpected fault for the log, by its class and code. Its message is left out: it can hold paths, prompts or
 * whatever Friday said.
 */
export function faultOf(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  const { code } = error as NodeJS.ErrnoException;
  const named = typeof code === "string" && /^[A-Z][A-Z0-9_]{0,40}$/.test(code);
  return named ? `${error.constructor.name} ${code}` : error.constructor.name;
}
