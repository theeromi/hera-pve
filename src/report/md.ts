// Markdown output carries text from scans: guest-agent OS names come from inside the
// guest, connection names are typed into HERA-PVE, error text is relayed from hosts.
// In a viewer that renders links, images or HTML, that text must stay text.

/** Inert text for prose and table cells: no links, images, HTML, tables or line breaks. Code spans (`…`) stay. */
export function mdSafe(text: string): string {
  return text.replace(/[\\[\]<>|]/g, "\\$&").replace(/\r?\n/g, " ");
}

/** Fully inert text, for values (names, OS strings) that should never format at all. */
export function mdText(text: string): string {
  return mdSafe(text).replace(/[`*_]/g, "\\$&");
}

/** A fenced code block longer than any backtick run inside it, so no line can close it. */
export function fence(lang: string, lines: string[]): string[] {
  const longest = Math.max(2, ...lines.map((line) => Math.max(0, ...(line.match(/`+/g) ?? []).map((run) => run.length))));
  const mark = "`".repeat(longest + 1);
  return [`${mark}${lang}`, ...lines, mark];
}

/** An inline code span that a backtick inside can't end early. */
export function codeSpan(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const mark = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${mark}${pad}${text}${pad}${mark}`;
}
