import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  apksignerSignArgs,
  bundletoolCachePath,
  detectKeystoreType,
  detectKeystoreTypeFile,
  parseAbiDirectories,
  parseKeystoreType,
  pickBuildToolsDirectory,
  selectTargetAbis,
  SIGNATURE_PATTERNS,
  supports16KbPageAlignment,
  zipalignArgs,
  type SigningOptions,
} from "../src/bundle.js";

test("detectKeystoreType recognises JKS and PKCS12 content", () => {
  assert.equal(
    detectKeystoreType(Buffer.from([0xfe, 0xed, 0xfe, 0xed, 0x00, 0x00])),
    "JKS",
  );
  assert.equal(detectKeystoreType(Buffer.from([0x30, 0x82, 0x01, 0x02])), "PKCS12");
  assert.equal(detectKeystoreType(Buffer.from([0x30, 0x81, 0x20])), "PKCS12");
  assert.equal(detectKeystoreType(Buffer.from("PK\x03\x04")), null);
  assert.equal(detectKeystoreType(Buffer.alloc(0)), null);
});

test("parseKeystoreType accepts JKS and PKCS#12 spellings only", () => {
  assert.equal(parseKeystoreType("jks"), "JKS");
  assert.equal(parseKeystoreType(" PKCS12 "), "PKCS12");
  assert.equal(parseKeystoreType("PKCS#12"), "PKCS12");
  assert.equal(parseKeystoreType("bks"), null);
  assert.equal(parseKeystoreType(undefined), null);
});

test("detectKeystoreTypeFile reads the file header", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "testflight-keystore-"));
  try {
    const jks = path.join(directory, "upload.jks");
    await writeFile(jks, Buffer.from([0xfe, 0xed, 0xfe, 0xed, 0x01]));
    assert.equal(await detectKeystoreTypeFile(jks), "JKS");

    const pkcs12 = path.join(directory, "upload.p12");
    await writeFile(pkcs12, Buffer.from([0x30, 0x82, 0x00, 0x10]));
    assert.equal(await detectKeystoreTypeFile(pkcs12), "PKCS12");

    const unknown = path.join(directory, "upload.bks");
    await writeFile(unknown, Buffer.from("not a keystore"));
    assert.equal(await detectKeystoreTypeFile(unknown), null);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("pickBuildToolsDirectory sorts numerically, not lexicographically", () => {
  assert.equal(
    pickBuildToolsDirectory(["9.0.0", "35.0.0", "37.0.0", "36.0.0"]),
    "37.0.0",
  );
  assert.equal(pickBuildToolsDirectory(["34.0.1", "34.0.0"]), "34.0.1");
  assert.equal(pickBuildToolsDirectory(["preview"]), null);
  assert.equal(pickBuildToolsDirectory([]), null);
});

test("zipalign uses 16 KB page alignment on build-tools 35+", () => {
  assert.equal(supports16KbPageAlignment("/sdk/build-tools/37.0.0/"), true);
  assert.equal(supports16KbPageAlignment("/sdk/build-tools/34.0.0"), false);
  assert.deepEqual(zipalignArgs("/sdk/build-tools/37.0.0", "in.apk", "out.apk"), [
    "-f",
    "-P",
    "16",
    "4",
    "in.apk",
    "out.apk",
  ]);
  assert.deepEqual(zipalignArgs("/sdk/build-tools/34.0.0", "in.apk", "out.apk"), [
    "-f",
    "-p",
    "4",
    "in.apk",
    "out.apk",
  ]);
});

test("apksignerSignArgs carries the keystore type and passwords", () => {
  const signing: SigningOptions = {
    keystorePath: "/keys/upload.p12",
    keystoreType: "PKCS12",
    storePassword: "store-secret",
    keyPassword: "key-secret",
    keyAlias: "release",
    debug: false,
  };
  const args = apksignerSignArgs(signing, "in.apk", "out.apk");
  assert.deepEqual(args.slice(0, 2), ["sign", "--ks"]);
  assert.ok(args.includes("/keys/upload.p12"));
  assert.ok(args.includes("--ks-type"));
  assert.ok(args.includes("PKCS12"));
  assert.ok(args.includes("--ks-pass"));
  assert.ok(args.includes("pass:store-secret"));
  assert.ok(args.includes("--key-pass"));
  assert.ok(args.includes("pass:key-secret"));
  assert.ok(args.includes("--ks-key-alias"));
  assert.ok(args.includes("release"));
  assert.ok(args.includes("--v4-signing-enabled"));
  assert.ok(args.includes("false"));
  assert.equal(args.at(-1), "in.apk");
  assert.equal(args[args.indexOf("--out") + 1], "out.apk");

  const withoutAlias = apksignerSignArgs({ ...signing, keyAlias: null }, "in.apk", "out.apk");
  assert.equal(withoutAlias.includes("--ks-key-alias"), false);
});

test("parseAbiDirectories collects lib/<abi>/ entries", () => {
  assert.deepEqual(
    parseAbiDirectories([
      "lib/arm64-v8a/libapp.so",
      "lib/x86/libapp.so",
      "lib/arm64-v8a/libother.so",
      "META-INF/MANIFEST.MF",
      "classes.dex",
      "",
    ]),
    ["arm64-v8a", "x86"],
  );
  assert.deepEqual(parseAbiDirectories([]), []);
});

test("selectTargetAbis sorts by ABI priority and honours the request", () => {
  assert.deepEqual(selectTargetAbis(["x86", "arm64-v8a"], null), [
    "arm64-v8a",
    "x86",
  ]);
  assert.deepEqual(selectTargetAbis(["x86", "arm64-v8a"], ["x86"]), ["x86"]);
  assert.deepEqual(selectTargetAbis([], null), []);
});

test("signature patterns cover v1 entries only", () => {
  assert.ok(SIGNATURE_PATTERNS.includes("META-INF/*.SF"));
  assert.ok(SIGNATURE_PATTERNS.includes("META-INF/MANIFEST.MF"));
  assert.equal(SIGNATURE_PATTERNS.includes("lib/x86/*"), false);
});

test("bundletoolCachePath honours XDG_CACHE_HOME and the version", () => {
  assert.equal(
    bundletoolCachePath({ XDG_CACHE_HOME: "/cache" }, "/home/me"),
    path.join("/cache", "testflight", "bundletool-all-1.18.3.jar"),
  );
  assert.equal(
    bundletoolCachePath({}, "/home/me"),
    path.join("/home/me", ".cache", "testflight", "bundletool-all-1.18.3.jar"),
  );
});
