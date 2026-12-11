/**
 * A judge's explanation is shaped by the diff it read, so it is posted as plain text, never Markdown:
 * one line, every Markdown metacharacter escaped (no links, images, headings or HTML), no @mentions.
 */
export function untrusted(s: string): string {
  return s
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500)
    .replace(/[\\`*_{}[\]()#+\-.!|~>]/g, (c) => `\\${c}`)
    .replace(/</g, "&lt;")
    .replace(/@/g, "@\u200b");
}
