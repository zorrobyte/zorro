export const BACKGROUND = "#111214";
const RETRY_SECONDS = 10;

const escape = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** What the window shows while Zorro can't be reached. It has no script, and tries again by itself. */
export function noticePage(target: string, reason: string): string {
  const url = escape(target);
  const html = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta http-equiv="content-security-policy" content="default-src 'none'; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="${RETRY_SECONDS};url=${url}">
<title>Zorro is not reachable</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: ${BACKGROUND}; color: #eceef1; font: 16px/1.5 system-ui; }
  main { box-sizing: border-box; width: min(420px, 100vw - 32px); padding: 28px; border: 1px solid #2d3035; border-radius: 18px; background: #1b1d20; }
  h1 { margin: 0 0 8px; font-size: 20px; }
  p { margin: 0 0 12px; color: #9aa0a8; overflow-wrap: anywhere; }
  a { display: inline-block; margin-top: 8px; padding: 10px 18px; border-radius: 12px; background: #2563eb; color: #fff; text-decoration: none; }
  a:focus-visible { outline: 2px solid #8ab8ff; outline-offset: 2px; }
</style>
<main><h1>Zorro is not reachable</h1>
<p>${escape(new URL(target).origin)}</p>
<p>${escape(reason)}. Check that Zorro is running. This window tries again every ${RETRY_SECONDS} seconds.</p>
<a href="${url}">Try again</a></main></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}
