/**
 * Text for one request only. Pi stores what a prompt section says, and sends each earlier text again even after a change
 * or removal. So what has to be current, or must not be stored, goes in from a `beforeRequest` hook instead.
 */
import type { Message } from "@earendil-works/pi-ai";

/**
 * The messages with this as the only text of a prompt section, wherever the transcript has older ones of it. Without a
 * text they are only taken out. `text` comes with its tags: `<key>`, a line break, the text, a line break, `</key>`.
 */
export function withSection(messages: readonly Message[], key: string, text: string | undefined): Message[] {
  const kept = messages.flatMap((message): Message[] => {
    // A section that Pi removed is there as null, which goes as well.
    if (message.role !== "system" || message.sections?.[key] === undefined) return [message];
    const rest = Object.entries(message.sections).filter(([name]) => name !== key);
    const says =
      rest.length || message.content.length || message.toolsAdded?.length || message.toolsRemoved?.length;
    return says ? [{ ...message, sections: Object.fromEntries(rest) }] : [];
  });
  if (text === undefined) return kept;
  const at = kept.findIndex(({ role }) => role === "system");
  const first = kept[at];
  if (first?.role !== "system")
    return [
      { role: "system", content: "", sections: { [key]: text }, timestamp: kept[0]?.timestamp ?? Date.now() },
      ...kept,
    ];
  return kept.with(at, { ...first, sections: { ...first.sections, [key]: text } });
}
