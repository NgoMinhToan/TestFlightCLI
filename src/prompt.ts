import readline from "node:readline";
import { CliError } from "./errors.js";

export function isInteractive(): boolean {
  return process.stdin.isTTY === true && process.stdout.isTTY === true;
}

/**
 * Reads a secret line in raw mode: the terminal has already echoed nothing,
 * the label stays visible, and backspace/Ctrl+C keep working. Readline is not
 * used here because its line redraw erases the label we print.
 */
function readHidden(text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw === true;
    process.stdout.write(text);
    stdin.setRawMode(true);
    stdin.resume();

    let value = "";
    let settled = false;
    let inEscapeSequence = false;

    const cleanup = (): void => {
      if (settled) return;
      settled = true;
      stdin.off("data", onData);
      stdin.setRawMode(wasRaw);
      stdin.pause();
    };

    const finish = (answer: string): void => {
      cleanup();
      process.stdout.write("\n");
      resolve(answer.trim());
    };

    const onData = (chunk: Buffer | string): void => {
      const typed = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (const character of typed) {
        if (inEscapeSequence) {
          // Skip arrow keys and other CSI sequences so they cannot end up in
          // the password.
          if (character === "~" || (character >= "A" && character <= "Z")) {
            inEscapeSequence = false;
          }
          continue;
        }
        if (character === "\u001b") {
          inEscapeSequence = true;
          continue;
        }
        if (character === "\u0003") {
          cleanup();
          process.stdout.write("\n");
          reject(new CliError("Cancelled.", { exitCode: 130 }));
          return;
        }
        if (character === "\r" || character === "\n") {
          finish(value);
          return;
        }
        if (character === "\u007f" || character === "\b") {
          value = value.slice(0, -1);
          continue;
        }
        if (character >= " ") value += character;
      }
    };

    stdin.on("data", onData);
  });
}

function question(text: string, hidden: boolean): Promise<string> {
  if (hidden && process.stdin.isTTY === true && process.stdout.isTTY === true) {
    return readHidden(text);
  }

  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: process.stdin.isTTY === true,
    });

    let settled = false;
    rl.on("SIGINT", () => {
      if (settled) return;
      settled = true;
      rl.close();
      process.stdout.write("\n");
      reject(new CliError("Cancelled.", { exitCode: 130 }));
    });
    rl.on("error", (error) => {
      if (settled) return;
      settled = true;
      rl.close();
      reject(error);
    });

    rl.question(text, (answer) => {
      if (settled) return;
      settled = true;
      rl.close();
      resolve(answer.trim());
    });
  });
}

/** Prompts for a line of text. Only call this when stdin/stdout are a TTY. */
export function promptText(
  text: string,
  options: { hidden?: boolean; defaultValue?: string } = {},
): Promise<string> {
  const hint = options.defaultValue ? ` [${options.defaultValue}]` : "";
  return question(`${text}${hint}: `, options.hidden === true).then((answer) => {
    if (answer.length > 0) return answer;
    return options.defaultValue ?? "";
  });
}

export async function confirm(text: string, defaultValue = false): Promise<boolean> {
  const suffix = defaultValue ? "[Y/n]" : "[y/N]";
  const answer = (await question(`${text} ${suffix}: `, false)).toLowerCase();
  if (answer.length === 0) return defaultValue;
  return answer === "y" || answer === "yes";
}

/** Reads all of stdin, used by `login --key-stdin` and piped notes. */
export async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }
  return Buffer.concat(chunks).toString("utf8");
}
