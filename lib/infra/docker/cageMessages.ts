// How the app talks with a program inside a cage: one JSON message per line on stdin and stdout. Untrusted code
// shares that stdout, so a line is bounded and anything that is not a message is dropped.
export const MESSAGE_PREFIX = "@paodo ";

/** Splits a stream into lines, as bytes so a character cut between two chunks survives. */
export class LineReader {
  private pieces: Buffer[] = [];
  private bytes = 0;

  constructor(
    private readonly maxBytes: number,
    private readonly onLine: (line: string) => void,
    /** Called for each piece past the ceiling; the line is dropped. */
    private readonly onOverflow: () => void,
  ) {}

  push(chunk: Buffer): void {
    let start = 0;
    for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
      this.append(chunk.subarray(start, end));
      const line = Buffer.concat(this.pieces).toString("utf-8");
      this.pieces = [];
      this.bytes = 0;
      this.onLine(line);
      start = end + 1;
    }
    this.append(chunk.subarray(start));
  }

  private append(piece: Buffer): void {
    this.bytes += piece.length;
    if (this.bytes <= this.maxBytes) {
      this.pieces.push(piece);
      return;
    }
    this.pieces = [];
    this.onOverflow();
  }
}

/** The line that carries a message into a cage. Node's readline also ends a line at U+2028 and U+2029. */
export const messageLine = (message: object): string =>
  `${JSON.stringify(message).replace(/[\u2028\u2029]/g, (c) => (c === "\u2028" ? "\\u2028" : "\\u2029"))}\n`;

/** The message a line holds, or null. Its fields are still to be checked: code in the cage can forge them. */
export function parseCageMessage(line: string): Record<string, unknown> | null {
  if (!line.startsWith(MESSAGE_PREFIX)) return null;
  try {
    const message: unknown = JSON.parse(line.slice(MESSAGE_PREFIX.length));
    return typeof message === "object" && message !== null ? (message as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
