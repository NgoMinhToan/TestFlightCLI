import { copyFile, mkdir, open, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { normalizeAbi, sortAbis, type Abi } from "./abi.js";
import { CliError } from "./errors.js";
import {
  errorMessage,
  findExecutable,
  isExecutable,
  isFile,
  outputTail,
  runCommand,
  type CommandResult,
} from "./tools.js";

export const BUNDLETOOL_VERSION = "1.18.3";
export const BUNDLETOOL_JAR_NAME = `bundletool-all-${BUNDLETOOL_VERSION}.jar`;
export const BUNDLETOOL_URL = `https://github.com/google/bundletool/releases/download/${BUNDLETOOL_VERSION}/${BUNDLETOOL_JAR_NAME}`;

export const DEBUG_KEYSTORE_ALIAS = "androiddebugkey";
export const DEBUG_KEYSTORE_PASSWORD = "android";

/** Signature entries left behind by a previous APK signature scheme. */
export const SIGNATURE_PATTERNS: readonly string[] = [
  "META-INF/*.SF",
  "META-INF/*.RSA",
  "META-INF/*.DSA",
  "META-INF/*.EC",
  "META-INF/MANIFEST.MF",
];

export type KeystoreType = "JKS" | "PKCS12";

export interface SigningOptions {
  keystorePath: string;
  keystoreType: KeystoreType;
  storePassword: string;
  keyPassword: string;
  keyAlias: string | null;
  /** True when the Android debug keystore was selected automatically. */
  debug: boolean;
}

export interface BuildToolsPaths {
  dir: string;
  zipalign: string;
  apksigner: string;
}

export interface BuildSignedApksOptions {
  aabPath: string;
  outputDir: string;
  javaPath: string;
  bundletoolJar: string;
  buildToolsDir: string;
  zipalignPath: string;
  apksignerPath: string;
  zipPath: string;
  unzipPath: string;
  signing: SigningOptions;
  /** `null` builds every ABI found in the universal APK. */
  requestedAbis: Abi[] | null;
  onStep?: (message: string) => void;
}

export interface BuiltApks {
  apks: string[];
  /** Empty when the APK has no native libraries and is published as universal. */
  abis: Abi[];
}

/** JKS starts with 0xFEEDFEED, PKCS12 is a DER SEQUENCE. */
export function detectKeystoreType(bytes: Uint8Array): KeystoreType | null {
  if (
    bytes.length >= 4 &&
    bytes[0] === 0xfe &&
    bytes[1] === 0xed &&
    bytes[2] === 0xfe &&
    bytes[3] === 0xed
  ) {
    return "JKS";
  }
  if (
    bytes.length >= 2 &&
    bytes[0] === 0x30 &&
    (bytes[1] === 0x81 || bytes[1] === 0x82 || bytes[1] === 0x83)
  ) {
    return "PKCS12";
  }
  return null;
}

export function parseKeystoreType(raw: string | undefined): KeystoreType | null {
  if (raw === undefined) return null;
  const normalized = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (normalized === "JKS") return "JKS";
  if (normalized === "PKCS12") return "PKCS12";
  return null;
}

export async function detectKeystoreTypeFile(filePath: string): Promise<KeystoreType | null> {
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.alloc(8);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return detectKeystoreType(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

export function bundletoolCachePath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  const configured = env.XDG_CACHE_HOME?.trim();
  const root = configured && configured.length > 0 ? configured : path.join(home, ".cache");
  return path.join(root, "testflight", BUNDLETOOL_JAR_NAME);
}

function versionKey(name: string): number[] {
  return name.split(/[.\-_]/).map((part) => {
    const match = /^(\d+)/.exec(part);
    return match?.[1] !== undefined ? Number(match[1]) : 0;
  });
}

function compareVersionKeys(left: number[], right: number[]): number {
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** Picks the highest numeric build-tools directory (35.0.0 > 34.0.0 > 9.0.0). */
export function pickBuildToolsDirectory(names: readonly string[]): string | null {
  const candidates = names.filter((name) => /^\d/.test(name));
  if (candidates.length === 0) return null;
  const sorted = [...candidates].sort((left, right) =>
    compareVersionKeys(versionKey(right), versionKey(left)),
  );
  return sorted[0] ?? null;
}

/** build-tools 35+ understands `-P 16` (16 KB page alignment). */
export function supports16KbPageAlignment(buildToolsDirOrName: string): boolean {
  const name = path.basename(buildToolsDirOrName.replace(/[\\/]+$/, ""));
  const major = Number(/^(\d+)/.exec(name)?.[1] ?? "");
  return Number.isFinite(major) && major >= 35;
}

export function zipalignArgs(
  buildToolsDirOrName: string,
  input: string,
  output: string,
): string[] {
  const alignment = supports16KbPageAlignment(buildToolsDirOrName)
    ? ["-P", "16"]
    : ["-p"];
  return ["-f", ...alignment, "4", input, output];
}

export function apksignerSignArgs(
  signing: SigningOptions,
  input: string,
  output: string,
): string[] {
  const args = [
    "sign",
    "--ks",
    signing.keystorePath,
    "--ks-type",
    signing.keystoreType,
    "--ks-pass",
    `pass:${signing.storePassword}`,
    "--key-pass",
    `pass:${signing.keyPassword}`,
    "--v4-signing-enabled",
    "false",
    "--out",
    output,
  ];
  if (signing.keyAlias !== null && signing.keyAlias.length > 0) {
    args.push("--ks-key-alias", signing.keyAlias);
  }
  args.push(input);
  return args;
}

/** Extracts `lib/<dir>/` names from `unzip -Z1` output. */
export function parseAbiDirectories(lines: readonly string[]): string[] {
  const directories = new Set<string>();
  for (const line of lines) {
    const match = /^lib\/([^/]+)\//.exec(line.trim());
    if (match?.[1] !== undefined) directories.add(match[1]);
  }
  return [...directories].sort();
}

export function selectTargetAbis(
  available: readonly Abi[],
  requested: readonly Abi[] | null,
): Abi[] {
  return requested === null ? sortAbis(available) : sortAbis(requested);
}

function failure(label: string, result: CommandResult, hint?: string): CliError {
  const detail = outputTail(result.stderr.length > 0 ? result.stderr : result.stdout);
  return new CliError(
    `${label} failed with exit code ${result.code}.${detail.length > 0 ? `\n${detail}` : ""}`,
    hint,
  );
}

async function runOrThrow(
  label: string,
  command: string,
  args: readonly string[],
  hint?: string,
): Promise<CommandResult> {
  const result = await runCommand(command, args, { missingHint: hint });
  if (result.code !== 0) throw failure(label, result, hint);
  return result;
}

/** `zip -d` exits 12 when no pattern matched, which is fine here. */
async function deleteZipEntries(
  zipPath: string,
  archive: string,
  patterns: readonly string[],
): Promise<void> {
  const result = await runCommand(zipPath, ["-q", "-d", archive, ...patterns]);
  if (result.code !== 0 && result.code !== 12) {
    throw failure("zip -d", result, "Install Info-ZIP zip, or remove apksigner/zipalign by hand.");
  }
}

/**
 * Bundletool turns the AAB into a universal APK; this then copies it once per
 * ABI, drops every other `lib/<abi>/` directory, zipaligns and signs with
 * apksigner. That yields standalone APKs (not the configuration splits that
 * `publish` rejects) signed with the caller's keystore.
 */
export async function buildSignedApks(
  options: BuildSignedApksOptions,
): Promise<BuiltApks> {
  const step = options.onStep ?? (() => undefined);
  await mkdir(options.outputDir, { recursive: true });

  const workDir = path.join(options.outputDir, ".work");
  await rm(workDir, { recursive: true, force: true });
  await mkdir(workDir, { recursive: true });

  const apksFile = path.join(workDir, "bundle.apks");
  step("Building a universal APK from the AAB…");
  await runOrThrow(
    "bundletool build-apks",
    options.javaPath,
    [
      "-jar",
      options.bundletoolJar,
      "build-apks",
      `--bundle=${options.aabPath}`,
      `--output=${apksFile}`,
      "--mode=universal",
      "--overwrite",
    ],
    "Install a JDK 17+, or pass --java <path> / --bundletool <jar>.",
  );

  const extractDir = path.join(workDir, "extract");
  await mkdir(extractDir, { recursive: true });
  await runOrThrow("unzip", options.unzipPath, ["-qo", apksFile, "-d", extractDir]);
  const universalApk = path.join(extractDir, "universal.apk");
  if (!(await isFile(universalApk))) {
    throw new CliError("bundletool produced no universal.apk inside the APK set.");
  }

  const listing = await runOrThrow("unzip", options.unzipPath, ["-Z1", universalApk]);
  const abiDirectories = parseAbiDirectories(listing.stdout.split(/\r?\n/));
  const available = sortAbis(
    abiDirectories
      .map((directory) => normalizeAbi(directory))
      .filter((abi): abi is Abi => abi !== null),
  );

  if (options.requestedAbis !== null) {
    const missing = options.requestedAbis.filter((abi) => !available.includes(abi));
    if (missing.length > 0) {
      throw new CliError(
        `The AAB has no native libraries for: ${missing.join(", ")}.`,
        `Available ABIs: ${available.length > 0 ? available.join(", ") : "none"}.`,
      );
    }
  }

  const targets = selectTargetAbis(available, options.requestedAbis);
  step(
    targets.length > 0
      ? `Signing ${targets.length} APK(s): ${targets.join(", ")}…`
      : "Signing one universal APK…",
  );

  const signed: string[] = [];
  const signCopy = async (
    destination: string,
    strippedAbiDirectories: readonly string[],
  ): Promise<void> => {
    const working = path.join(workDir, `work-${signed.length}.apk`);
    const aligned = `${working}.aligned`;
    try {
      await copyFile(universalApk, working);
      await deleteZipEntries(options.zipPath, working, [
        ...strippedAbiDirectories.map((directory) => `lib/${directory}/*`),
        ...SIGNATURE_PATTERNS,
      ]);
      await runOrThrow(
        "zipalign",
        options.zipalignPath,
        zipalignArgs(options.buildToolsDir, working, aligned),
      );
      await runOrThrow(
        "apksigner",
        options.apksignerPath,
        apksignerSignArgs(options.signing, aligned, destination),
      );
      await runOrThrow("apksigner verify", options.apksignerPath, ["verify", destination]);
    } finally {
      await rm(working, { force: true });
      await rm(aligned, { force: true });
    }
    signed.push(destination);
  };

  if (targets.length === 0) {
    await signCopy(path.join(options.outputDir, "app-universal-release.apk"), []);
  } else {
    for (const abi of targets) {
      const otherDirectories = abiDirectories.filter(
        (directory) => directory.toLowerCase() !== abi,
      );
      await signCopy(
        path.join(options.outputDir, `app-${abi}-release.apk`),
        otherDirectories,
      );
    }
  }

  await rm(workDir, { recursive: true, force: true });
  return { apks: signed, abis: targets };
}

function executableName(base: string, windowsName = `${base}.exe`): string {
  return process.platform === "win32" ? windowsName : base;
}

export async function resolveJavaPath(explicit: string | undefined): Promise<string> {
  if (explicit !== undefined) {
    const candidate = path.resolve(explicit);
    if (await isExecutable(candidate)) return candidate;
    throw new CliError(`Java executable not found: ${candidate}`);
  }
  const javaHome = process.env.JAVA_HOME?.trim();
  if (javaHome !== undefined && javaHome.length > 0) {
    const candidate = path.join(javaHome, "bin", executableName("java"));
    if (await isExecutable(candidate)) return candidate;
  }
  const found = await findExecutable("java");
  if (found !== null) return found;
  throw new CliError(
    "Java not found.",
    "Install a JDK 17+ (bundletool runs on Java), or pass --java <path>.",
  );
}

export async function resolveKeytoolPath(javaPath: string): Promise<string | null> {
  const sibling = path.join(path.dirname(javaPath), executableName("keytool"));
  if (await isExecutable(sibling)) return sibling;
  return findExecutable("keytool");
}

export async function resolveBuildTools(explicit: string | undefined): Promise<BuildToolsPaths> {
  const candidates: string[] = [];
  if (explicit !== undefined) {
    candidates.push(path.resolve(explicit));
  } else {
    const configured = process.env.TESTFLIGHT_BUILD_TOOLS?.trim();
    if (configured !== undefined && configured.length > 0) {
      candidates.push(path.resolve(configured));
    } else {
      const sdk = process.env.ANDROID_HOME?.trim() || process.env.ANDROID_SDK_ROOT?.trim();
      if (sdk !== undefined && sdk.length > 0) {
        const root = path.join(sdk, "build-tools");
        const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
        const name = pickBuildToolsDirectory(
          entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name),
        );
        if (name !== null) candidates.push(path.join(root, name));
      }
    }
  }

  for (const directory of candidates) {
    const zipalign = path.join(directory, executableName("zipalign"));
    const apksigner = path.join(
      directory,
      executableName("apksigner", "apksigner.bat"),
    );
    if ((await isExecutable(zipalign)) && (await isExecutable(apksigner))) {
      return { dir: directory, zipalign, apksigner };
    }
  }

  throw new CliError(
    "Android build-tools not found (zipalign and apksigner are required).",
    "Pass --build-tools <dir>, set TESTFLIGHT_BUILD_TOOLS, or set ANDROID_HOME to your Android SDK.",
  );
}

export async function resolveZipTools(): Promise<{ zipPath: string; unzipPath: string }> {
  const zipPath = await findExecutable("zip");
  const unzipPath = await findExecutable("unzip");
  if (zipPath === null || unzipPath === null) {
    throw new CliError(
      "The zip and unzip commands are required to split the universal APK.",
      "Install Info-ZIP (usually preinstalled on macOS and Linux).",
    );
  }
  return { zipPath, unzipPath };
}

export async function ensureDebugKeystore(keytoolPath: string | null): Promise<string> {
  const file = path.join(os.homedir(), ".android", "debug.keystore");
  if (await isFile(file)) return file;
  if (keytoolPath === null) {
    throw new CliError(
      "No keystore was provided and keytool is unavailable to create a debug keystore.",
      "Install a JDK, or pass --ks <keystore> (plus --ks-pass and --ks-key-alias).",
    );
  }
  await mkdir(path.dirname(file), { recursive: true });
  // keytool asks for the new store password twice, then for the key password
  // (Enter keeps the store password). Feeding it on stdin keeps the
  // well-known Android debug password off the command line.
  const result = await runCommand(
    keytoolPath,
    [
      "-genkeypair",
      "-keystore",
      file,
      "-storetype",
      "JKS",
      "-alias",
      DEBUG_KEYSTORE_ALIAS,
      "-keyalg",
      "RSA",
      "-keysize",
      "2048",
      "-validity",
      "10000",
      "-dname",
      "CN=Android Debug,O=Android,C=US",
    ],
    {
      input: `${DEBUG_KEYSTORE_PASSWORD}\n${DEBUG_KEYSTORE_PASSWORD}\n\n`,
    },
  );
  if (result.code !== 0) throw failure("keytool", result);
  return file;
}

/** Returns a local bundletool jar, downloading it into the user cache once. */
export async function ensureBundletool(
  explicit: string | undefined,
  onStep: (message: string) => void,
): Promise<string> {
  const configured = explicit ?? process.env.TESTFLIGHT_BUNDLETOOL?.trim();
  if (configured !== undefined && configured.length > 0) {
    const jar = path.resolve(configured);
    if (!(await isFile(jar))) {
      throw new CliError(
        `bundletool jar not found: ${jar}`,
        "Pass --bundletool <path/to/bundletool-all.jar>.",
      );
    }
    return jar;
  }

  const jar = bundletoolCachePath();
  if (await isFile(jar)) return jar;

  onStep(`Downloading bundletool ${BUNDLETOOL_VERSION}…`);
  let response: Response;
  try {
    response = await fetch(BUNDLETOOL_URL, { signal: AbortSignal.timeout(180_000) });
  } catch (error) {
    throw new CliError(
      `Could not download bundletool: ${errorMessage(error)}`,
      "Pass --bundletool <jar> to use a local copy, or set TESTFLIGHT_BUNDLETOOL.",
    );
  }
  if (!response.ok) {
    throw new CliError(
      `Could not download bundletool (HTTP ${response.status}).`,
      "Pass --bundletool <jar> to use a local copy, or set TESTFLIGHT_BUNDLETOOL.",
    );
  }

  const data = Buffer.from(await response.arrayBuffer());
  if (data.byteLength < 1_000_000) {
    throw new CliError(
      "The downloaded bundletool jar looks incomplete.",
      "Pass --bundletool <jar> to use a local copy.",
    );
  }
  await mkdir(path.dirname(jar), { recursive: true });
  await writeFile(jar, data);
  return jar;
}
