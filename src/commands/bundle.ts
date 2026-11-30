import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  booleanValue,
  expandCsv,
  listValue,
  parseCommandArgs,
  readGlobals,
  stringValue,
  withGlobals,
  type Globals,
  type ParsedValues,
} from "../args.js";
import { normalizeAbi, type Abi } from "../abi.js";
import {
  buildSignedApks,
  DEBUG_KEYSTORE_ALIAS,
  DEBUG_KEYSTORE_PASSWORD,
  detectKeystoreTypeFile,
  ensureBundletool,
  ensureDebugKeystore,
  parseKeystoreType,
  resolveBuildTools,
  resolveJavaPath,
  resolveKeytoolPath,
  resolveZipTools,
  type BuiltApks,
  type KeystoreType,
  type SigningOptions,
} from "../bundle.js";
import { CliError, UsageError } from "../errors.js";
import { printHelp } from "../help.js";
import {
  configureOutput,
  heading,
  info,
  line,
  note,
  paint,
  success,
  warn,
} from "../output.js";
import { confirm, isInteractive, promptText } from "../prompt.js";
import { runPublish } from "./publish.js";

const PUBLISH_STRING_OPTIONS: ReadonlyArray<[string, string]> = [
  ["app-id", "--app-id"],
  ["name", "--name"],
  ["version", "--version"],
  ["version-code", "--version-code"],
  ["release-notes", "--release-notes"],
  ["notes-file", "--notes-file"],
  ["published-at", "--published-at"],
  ["allow-mismatch", "--allow-mismatch"],
];

const BUNDLE_OPTIONS = {
  aab: { type: "string" },
  out: { type: "string" },
  ks: { type: "string" },
  "ks-pass": { type: "string" },
  "ks-key-alias": { type: "string" },
  "key-pass": { type: "string" },
  "ks-type": { type: "string" },
  abi: { type: "string", multiple: true },
  "build-tools": { type: "string" },
  bundletool: { type: "string" },
  java: { type: "string" },
  keep: { type: "boolean" },
  create: { type: "boolean" },
  "no-create": { type: "boolean" },
  "app-id": { type: "string" },
  name: { type: "string" },
  version: { type: "string" },
  "version-code": { type: "string" },
  "release-notes": { type: "string" },
  "notes-file": { type: "string" },
  "published-at": { type: "string" },
  "allow-mismatch": { type: "string" },
  "no-progress": { type: "boolean" },
  "dry-run": { type: "boolean", short: "n" },
  yes: { type: "boolean", short: "y" },
} as const;

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:=@%+,-]+$/.test(value)) return value;
  const escaped = value.replaceAll("'", String.raw`'\''`);
  return `'${escaped}'`;
}

async function resolveAabPath(
  values: ParsedValues,
  positionals: readonly string[],
  interactive: boolean,
): Promise<string> {
  if (positionals.length > 1) {
    throw new UsageError(
      "Too many arguments.",
      "Usage: testflight bundle [aab] [options]",
    );
  }
  const positional = positionals[0];
  const flag = stringValue(values, "aab");
  if (positional !== undefined && flag !== undefined) {
    throw new UsageError("Pass the .aab once, not both positionally and with --aab.");
  }

  let answer = flag ?? positional;
  if (answer === undefined) {
    if (!interactive) {
      throw new UsageError(
        "An .aab file is required.",
        "Pass an .aab path (or --aab <path>); prompts need an interactive terminal.",
      );
    }
    answer = await promptText("Path to a signed .aab file");
    if (answer.length === 0) {
      throw new CliError(
        "No .aab file provided; nothing was built or published.",
        "Run `testflight bundle <file.aab>` when you have the bundle.",
      );
    }
  }

  const aabPath = path.resolve(stripQuotes(answer));
  const infoStat = await stat(aabPath).catch(() => null);
  if (!infoStat?.isFile()) throw new CliError(`AAB not found: ${aabPath}`);
  if (infoStat.size === 0) throw new CliError(`AAB is empty: ${aabPath}`);
  return aabPath;
}

function parseRequestedAbis(values: ParsedValues): Abi[] {
  const requested: Abi[] = [];
  for (const raw of expandCsv(listValue(values, "abi"))) {
    const abi = normalizeAbi(raw);
    if (abi === null || abi === "universal") {
      throw new UsageError(
        `Unknown ABI "${raw}".`,
        "Use arm64-v8a, armeabi-v7a, x86_64 or x86. Omit --abi to build every ABI in the AAB.",
      );
    }
    requested.push(abi);
  }
  return requested;
}

function assertPublishableMode(
  globals: Globals,
  interactive: boolean,
  dryRun: boolean,
  assumeYes: boolean,
): void {
  if (dryRun || assumeYes) return;
  if (globals.json) {
    throw new UsageError(
      "--json cannot ask for confirmation.",
      "Add --yes to publish without prompting, or use --dry-run.",
    );
  }
  if (!interactive) {
    throw new CliError(
      "Confirmation required in a non-interactive session.",
      "Re-run with --yes to publish, or use --dry-run.",
    );
  }
}

async function resolveKeystoreType(
  values: ParsedValues,
  keystorePath: string,
): Promise<KeystoreType> {
  const declared = stringValue(values, "ks-type");
  if (declared !== undefined) {
    const parsed = parseKeystoreType(declared);
    if (parsed === null) {
      throw new UsageError(
        `Unknown keystore type "${declared}".`,
        "Use --ks-type JKS or --ks-type PKCS12.",
      );
    }
    return parsed;
  }
  const detected = await detectKeystoreTypeFile(keystorePath);
  if (detected === null) {
    throw new CliError(
      `Cannot detect the keystore type of ${keystorePath}.`,
      "Only JKS and PKCS12 are supported; pass --ks-type JKS or --ks-type PKCS12.",
    );
  }
  return detected;
}

async function resolveStorePassword(
  values: ParsedValues,
  interactive: boolean,
): Promise<string> {
  const flag = stringValue(values, "ks-pass");
  if (flag !== undefined) return flag;
  if (interactive) {
    return promptText("Keystore password", { hidden: true });
  }
  throw new UsageError(
    "Missing keystore password.",
    "Pass --ks-pass <password>, or run in an interactive terminal.",
  );
}

async function resolveKeyAlias(
  values: ParsedValues,
  interactive: boolean,
): Promise<string | null> {
  const flag = stringValue(values, "ks-key-alias");
  if (flag !== undefined) return flag;
  if (!interactive) return null;
  const answer = await promptText("Key alias (leave blank to auto-detect)");
  return answer.length > 0 ? stripQuotes(answer) : null;
}

async function resolveKeyPassword(
  values: ParsedValues,
  interactive: boolean,
  storePassword: string,
): Promise<string> {
  const flag = stringValue(values, "key-pass");
  if (flag !== undefined) return flag;
  if (!interactive) return storePassword;
  const answer = await promptText(
    "Key password (Enter = keystore password)",
    { hidden: true },
  );
  return answer.length > 0 ? answer : storePassword;
}

async function resolveSigning(
  values: ParsedValues,
  interactive: boolean,
): Promise<SigningOptions | null> {
  let rawPath = stringValue(values, "ks");
  if (rawPath === undefined && interactive) {
    const answer = await promptText(
      "Keystore path (leave blank to sign with the debug keystore)",
    );
    if (answer.length > 0) rawPath = answer;
  }
  if (rawPath === undefined) return null;

  const keystorePath = path.resolve(stripQuotes(rawPath));
  const infoStat = await stat(keystorePath).catch(() => null);
  if (!infoStat?.isFile()) throw new CliError(`Keystore not found: ${keystorePath}`);

  const keystoreType = await resolveKeystoreType(values, keystorePath);
  const storePassword = await resolveStorePassword(values, interactive);
  const keyAlias = await resolveKeyAlias(values, interactive);
  const keyPassword = await resolveKeyPassword(values, interactive, storePassword);

  return {
    keystorePath,
    keystoreType,
    storePassword,
    keyPassword,
    keyAlias,
    debug: false,
  };
}

async function resolveDebugSigning(javaPath: string): Promise<SigningOptions> {
  const keytoolPath = await resolveKeytoolPath(javaPath);
  const keystorePath = await ensureDebugKeystore(keytoolPath);
  const keystoreType = (await detectKeystoreTypeFile(keystorePath)) ?? "JKS";
  return {
    keystorePath,
    keystoreType,
    storePassword: DEBUG_KEYSTORE_PASSWORD,
    keyPassword: DEBUG_KEYSTORE_PASSWORD,
    keyAlias: DEBUG_KEYSTORE_ALIAS,
    debug: true,
  };
}

function publishFlagArgs(
  values: ParsedValues,
  globals: Globals,
  create: boolean,
): string[] {
  const args: string[] = [];
  if (create) args.push("--create");
  for (const [name, flag] of PUBLISH_STRING_OPTIONS) {
    const value = stringValue(values, name);
    if (value !== undefined) args.push(flag, value);
  }
  if (booleanValue(values, "no-progress")) args.push("--no-progress");
  if (globals.profile !== undefined) args.push("--profile", globals.profile);
  if (globals.baseUrl !== undefined) args.push("--base-url", globals.baseUrl);
  if (globals.key !== undefined) args.push("--key", globals.key);
  if (globals.verbose) args.push("--verbose");
  if (globals.noColor) args.push("--no-color");
  if (globals.json) args.push("--json");
  return args;
}

/** A copy-pasteable follow-up command; it never includes the management key. */
function continueCommand(
  apks: readonly string[],
  values: ParsedValues,
  globals: Globals,
  create: boolean,
): string {
  const parts = ["testflight", "publish", ...apks.map(shellQuote)];
  if (create) parts.push("--create");
  for (const [name, flag] of PUBLISH_STRING_OPTIONS) {
    const value = stringValue(values, name);
    if (value !== undefined) parts.push(flag, shellQuote(value));
  }
  if (globals.profile !== undefined) parts.push("--profile", shellQuote(globals.profile));
  if (globals.baseUrl !== undefined) parts.push("--base-url", shellQuote(globals.baseUrl));
  return parts.join(" ");
}

function printSignedApks(built: BuiltApks): void {
  line();
  heading("Signed APKs:");
  for (const apk of built.apks) line(`  ${paint("cyan", path.basename(apk))}`);
}

function cancelPublish(
  built: BuiltApks,
  values: ParsedValues,
  globals: Globals,
  create: boolean,
  signing: SigningOptions,
  outputDir: string,
): number {
  line();
  info(`Publish cancelled; signed APKs kept in ${outputDir}.`);
  if (signing.debug) {
    warn(
      "These APKs are signed with the debug keystore and cannot update a release build.",
    );
  }
  line("Run this when ready:");
  line(`  ${continueCommand(built.apks, values, globals, create)}`);
  return 0;
}

async function finishOutput(
  outputDir: string,
  temporary: boolean,
  keep: boolean,
): Promise<void> {
  if (temporary && !keep) {
    await rm(outputDir, { recursive: true, force: true });
    note(`Removed temporary directory ${outputDir}.`);
    return;
  }
  note(`Signed APKs kept in ${outputDir}.`);
}

async function prepareSigning(
  values: ParsedValues,
  interactive: boolean,
): Promise<{ signing: SigningOptions; javaPath: string }> {
  const javaPath = await resolveJavaPath(stringValue(values, "java"));
  const configured = await resolveSigning(values, interactive);
  if (configured !== null) return { signing: configured, javaPath };
  const signing = await resolveDebugSigning(javaPath);
  warn(
    "No keystore provided: APKs will be signed with the Android debug keystore " +
      "(~/.android/debug.keystore). Use them for testing only; they cannot update a release build.",
  );
  return { signing, javaPath };
}

async function prepareOutputDir(values: ParsedValues): Promise<{
  outputDir: string;
  temporary: boolean;
}> {
  const explicitOut = stringValue(values, "out");
  if (explicitOut === undefined) {
    return {
      outputDir: await mkdtemp(path.join(os.tmpdir(), "testflight-bundle-")),
      temporary: true,
    };
  }
  return { outputDir: path.resolve(stripQuotes(explicitOut)), temporary: false };
}

export async function runBundle(argv: string[]): Promise<number> {
  const { values, positionals } = parseCommandArgs(
    argv,
    withGlobals(BUNDLE_OPTIONS),
  );
  const globals = readGlobals(values);
  configureOutput({ json: globals.json, color: globals.noColor ? false : undefined });
  if (globals.help) {
    printHelp("bundle");
    return 0;
  }

  const interactive = isInteractive();
  const aabPath = await resolveAabPath(values, positionals, interactive);

  if (booleanValue(values, "create") && booleanValue(values, "no-create")) {
    throw new UsageError("Use either --create or --no-create, not both.");
  }
  const create = !booleanValue(values, "no-create");
  const requestedAbis = parseRequestedAbis(values);
  const dryRun = booleanValue(values, "dry-run");
  const assumeYes = booleanValue(values, "yes");
  assertPublishableMode(globals, interactive, dryRun, assumeYes);

  const { signing, javaPath } = await prepareSigning(values, interactive);
  const bundletoolJar = await ensureBundletool(
    stringValue(values, "bundletool"),
    (message) => line(message),
  );
  const buildTools = await resolveBuildTools(stringValue(values, "build-tools"));
  const zipTools = await resolveZipTools();

  const { outputDir, temporary } = await prepareOutputDir(values);
  await mkdir(outputDir, { recursive: true });

  note(`AAB: ${aabPath}`);
  note(
    signing.debug
      ? "Signing: Android debug keystore"
      : `Signing: ${signing.keystorePath} (${signing.keystoreType})`,
  );

  let built: BuiltApks;
  try {
    built = await buildSignedApks({
      aabPath,
      outputDir,
      javaPath,
      bundletoolJar,
      buildToolsDir: buildTools.dir,
      zipalignPath: buildTools.zipalign,
      apksignerPath: buildTools.apksigner,
      zipPath: zipTools.zipPath,
      unzipPath: zipTools.unzipPath,
      signing,
      requestedAbis: requestedAbis.length > 0 ? requestedAbis : null,
      onStep: (message) => line(message),
    });
  } catch (error) {
    warn(`Signed APKs and intermediate files are kept in ${outputDir}`);
    throw error;
  }

  printSignedApks(built);
  const publishFlags = publishFlagArgs(values, globals, create);

  if (dryRun) {
    const dryRunCode = await runPublish([...built.apks, ...publishFlags, "--dry-run"]);
    note(`Dry run: signed APKs kept in ${outputDir}.`);
    return dryRunCode;
  }
  if (!globals.json) {
    await runPublish([...built.apks, ...publishFlags, "--dry-run"]);
  }

  if (!assumeYes) {
    const accepted = await confirm(
      `Publish ${built.apks.length} APK(s) to the server?`,
      true,
    );
    if (!accepted) {
      return cancelPublish(built, values, globals, create, signing, outputDir);
    }
  }

  try {
    const code = await runPublish([...built.apks, ...publishFlags]);
    if (code !== 0) return code;
  } catch (error) {
    warn(`Publish failed; signed APKs are kept in ${outputDir}`);
    throw error;
  }

  success(`Published ${built.apks.length} APK(s).`);
  await finishOutput(outputDir, temporary, booleanValue(values, "keep"));
  return 0;
}
