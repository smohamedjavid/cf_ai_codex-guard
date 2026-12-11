/**
 * Parse GitHub's per-file unified diff (`patch`) into hunks with the line
 * numbers of the new file. Only added lines are ever checked: a rule judges
 * what this PR introduces, never code it merely sits next to.
 */

export interface AddedLine {
  line: number;
  /** Display copy, capped at MAX_LINE_LENGTH. */
  text: string;
  /** The whole line, set only when text was capped. Rules match against this, never the capped copy. */
  full?: string;
}

export interface Hunk {
  /** First line of the hunk in the new file. */
  newStart: number;
  header: string;
  added: AddedLine[];
  /** The hunk as text (context + added, no removed lines), for the judge. */
  text: string;
}

/** Lines longer than this are shown capped; rules match the full line (RE2 is linear, so length is safe). */
export const MAX_LINE_LENGTH = 2000;

const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/;

export function parsePatch(patch: string | undefined): Hunk[] {
  if (!patch) return [];
  const hunks: Hunk[] = [];
  let current: Hunk | null = null;
  let newLine = 0;
  const textLines: string[] = [];

  const close = () => {
    if (current) {
      current.text = textLines.join("\n");
      hunks.push(current);
    }
    textLines.length = 0;
  };

  for (const raw of patch.split("\n")) {
    const header = HUNK_HEADER.exec(raw);
    if (header) {
      close();
      newLine = Number(header[1]);
      current = { newStart: newLine, header: header[2].trim(), added: [], text: "" };
      continue;
    }
    if (!current) continue;
    if (raw.startsWith("\\")) continue; // "\ No newline at end of file"
    const marker = raw[0];
    const whole = raw.slice(1);
    const body = whole.slice(0, MAX_LINE_LENGTH);
    if (marker === "+") {
      current.added.push(whole.length > MAX_LINE_LENGTH ? { line: newLine, text: body, full: whole } : { line: newLine, text: body });
      textLines.push(`${String(newLine).padStart(5)} + ${body}`);
      newLine++;
    } else if (marker === "-") {
      // removed lines do not exist in the new file
    } else {
      textLines.push(`${String(newLine).padStart(5)}   ${body}`);
      newLine++;
    }
  }
  close();
  return hunks;
}

export function addedLines(patch: string | undefined): AddedLine[] {
  return parsePatch(patch).flatMap((h) => h.added);
}
