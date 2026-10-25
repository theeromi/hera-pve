// Every value that goes into a command someone pastes as root passes through shellArg.
// Most come from Proxmox, which restricts their format, but not all of them do (PBS
// datastore and namespace names in storage config, user names in task ids, names
// typed into HERA-PVE), and a value that breaks out of its word runs as root.

/** Characters that never need quoting in a shell word. */
const PLAIN = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** One shell word: unchanged when it's plainly safe, otherwise single-quoted. */
export function shellArg(value: string | number): string {
  const text = String(value);
  // A leading "-" would read as an option, so it's quoted to stand out (and the plain form never starts with one).
  if (PLAIN.test(text) && !text.startsWith("-")) return text;
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/** A PBS namespace from a display name such as "Lenovo m920q": lenovo-m920q. */
export function namespaceFor(name: string, fallback: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|-+$/g, "")
    .slice(0, 32);
  return slug || fallback;
}
