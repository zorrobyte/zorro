/**
 * Loaded before src/main.ts. Moves Date.now() ahead by ZORRO_TEST_CLOCK_AHEAD milliseconds, as if the backend had been
 * down that long. The scheduler and Pi read the time there. `new Date()` still gives the real one.
 */
const ahead = Number(process.env.ZORRO_TEST_CLOCK_AHEAD);
if (!Number.isSafeInteger(ahead) || ahead <= 0) throw new Error("ZORRO_TEST_CLOCK_AHEAD is missing");

const now = Date.now;
Date.now = () => now() + ahead;

export {};
