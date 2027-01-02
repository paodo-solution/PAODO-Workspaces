// What an agent reads of a throwaway container's output: drive_terminal's and mcp_terminal's.
import { formatOutputBytes } from "@/lib/infra/limits";

/** The first bytes of each stream; the counts say how much there was in all. */
export interface CageOutput {
  stdout: Buffer;
  stdoutBytes: number;
  stderr: Buffer;
  stderrBytes: number;
}

/** Shows the few NUL bytes of mostly-text output as line breaks: find -print0 then lists one name per line. */
function nulAsNewline(buf: Buffer): { text: string; replaced: number } {
  let replaced = 0;
  const text = buf.toString("utf8").replace(/\0/g, () => {
    replaced += 1;
    return "\n";
  });
  return { text, replaced };
}

// Bytes sampled, and the share of them that must be control or invalid UTF-8, for output to count as binary.
const BINARY_SAMPLE_BYTES = 8_000;
const BINARY_SHARE = 0.3;

/** A share rather than any NUL, so mostly-text output with a few NULs (find -print0) still reads as text. */
function looksBinary(buf: Buffer): boolean {
  const chars = [...buf.subarray(0, BINARY_SAMPLE_BYTES).toString("utf8")];
  if (!chars.length) return false;
  const odd = chars.filter((ch) => {
    const code = ch.codePointAt(0)!;
    return code === 0xfffd || (code < 32 && code !== 9 && code !== 10 && code !== 13);
  }).length;
  return odd / chars.length > BINARY_SHARE;
}

export const shownText = (buf: Buffer): string => nulAsNewline(buf).text;

// A stopped script's full size is unknown, so the total is left out when it would read the same as what is shown.
function shownOf(shown: number, total: number): string {
  const [part, whole] = [formatOutputBytes(shown), formatOutputBytes(total)];
  return part === whole ? part : `${part} of ${whole}`;
}

/** The output, with a note wherever it is not shown whole. */
export function cageOutputLines(result: CageOutput): string[] {
  const lines: string[] = [];
  // Binary output is dropped whole: it is noise in the agent's context, and it knows what to do instead.
  if (looksBinary(result.stdout)) {
    lines.push(`[binary output not shown (${formatOutputBytes(result.stdoutBytes)})]`);
  } else {
    const out = nulAsNewline(result.stdout);
    if (out.text) lines.push(out.text.replace(/\n$/, ""));
    if (result.stdoutBytes > result.stdout.length) {
      lines.push(`[output truncated: first ${shownOf(result.stdout.length, result.stdoutBytes)} shown]`);
    }
    if (out.replaced > 0) lines.push(`[${out.replaced} null bytes shown as line breaks]`);
  }
  if (result.stderrBytes > 0) {
    const cut =
      result.stderrBytes > result.stderr.length
        ? ` … (first ${shownOf(result.stderr.length, result.stderrBytes)} shown)`
        : "";
    lines.push(`[stderr]: ${shownText(result.stderr).trim()}${cut}`);
  }
  return lines;
}
