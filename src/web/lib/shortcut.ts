// The key that opens the command palette. Apart from the palette, which is loaded only once it is opened.

/** What it reads of a KeyboardEvent. */
interface Keys {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat: boolean;
  isComposing: boolean;
}

/**
 * Is this ⌘K, or Ctrl+K? Not while a key is held or a word is being composed. On a Mac, Ctrl+K in a
 * field deletes to the end of the line, and stays doing that.
 */
export function isPaletteShortcut(e: Keys, where: { mac: boolean; editing: boolean }): boolean {
  if (e.key.toLowerCase() !== 'k' || e.altKey || e.shiftKey || e.repeat || e.isComposing) return false;
  if (e.metaKey === e.ctrlKey) return false;
  return e.metaKey || !(where.mac && where.editing);
}
