import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, stat } from "node:fs/promises";
import path from "node:path";
import { CliError } from "./errors.js";

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface CommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Stream child output straight to this process (no capture). */
  inherit?: boolean;
  /** Text written to the child's stdin, then closed. */
  input?: string;
  /** Hint shown when the executable itself cannot be started. */
  missingHint?: string;
}

/**
 * Runs a child process without a shell. Non-zero exit codes are returned to
 * the caller (use `code` to decide), but a missing executable becomes a
 * `CliError` so callers never see a raw ENOENT.
 */
export function runCommand(
  command: string,
  args: readonly string[],
  options: CommandOptions = {},
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        stdio: options.inherit
          ? "inherit"
          : [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      });
    } catch (error) {
      reject(
        new CliError(
          `Cannot run "${command}": ${errorMessage(error)}`,
          options.missingHint,
        ),
      );
      return;
    }

    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    if (options.input !== undefined && child.stdin) {
      child.stdin.on("error", () => undefined);
      child.stdin.end(options.input);
    }

    child.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        reject(
          new CliError(
            `Cannot run "${command}": executable not found.`,
            options.missingHint,
          ),
        );
        return;
      }
      reject(new CliError(`Cannot run "${command}": ${error.message}`));
    });

    child.once("close", (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

export async function isFile(filePath: string): Promise<boolean> {
  const info = await stat(filePath).catch(() => null);
  return info?.isFile() === true;
}

/** True for a regular file the current user can execute. */
export async function isExecutable(filePath: string): Promise<boolean> {
  if (!(await isFile(filePath))) return false;
  try {
    await access(
      filePath,
      process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK,
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Looks a binary up on PATH. On Windows, PATHEXT extensions are tried as well,
 * so `apksigner` finds `apksigner.bat`.
 */
export async function findExecutable(name: string): Promise<string | null> {
  const directories = (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter((directory) => directory.length > 0);
  const extensions =
    process.platform === "win32"
      ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .filter((extension) => extension.length > 0)
      : [""];

  for (const directory of directories) {
    for (const extension of extensions) {
      const suffixes = new Set([extension, extension.toLowerCase()]);
      for (const suffix of suffixes) {
        const candidate = path.join(directory, `${name}${suffix}`);
        if (await isExecutable(candidate)) return candidate;
      }
    }
  }
  return null;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Keeps the last `max` characters so command failure output stays readable. */
export function outputTail(text: string, max = 2_000): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return `…${trimmed.slice(-max)}`;
}
