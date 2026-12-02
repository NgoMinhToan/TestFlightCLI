import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { SIGNATURE_PATTERNS } from "../src/bundle.js";
import {
  extractZipEntry,
  readZipEntries,
  removeZipEntries,
} from "../src/zip.js";
import { buildZip, type ZipInput } from "./zip-fixture.js";

async function withArchive(
  entries: ZipInput[],
  run: (archivePath: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), "testflight-zip-"));
  try {
    const archivePath = path.join(directory, "archive.zip");
    await writeFile(archivePath, buildZip(entries));
    await run(archivePath);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("readZipEntries lists stored and deflated entries", async () => {
  await withArchive(
    [
      { name: "classes.dex", data: "dex-bytes" },
      { name: "lib/arm64-v8a/libapp.so", data: "native", method: 8 },
    ],
    async (archivePath) => {
      const entries = await readZipEntries(archivePath);
      assert.deepEqual(
        entries.map((entry) => entry.name),
        ["classes.dex", "lib/arm64-v8a/libapp.so"],
      );
      assert.equal(entries[0]?.method, 0);
      assert.equal(entries[1]?.method, 8);
      assert.equal(entries[0]?.uncompressedSize, "dex-bytes".length);
      assert.equal(entries[1]?.uncompressedSize, "native".length);
    },
  );
});

test("extractZipEntry writes stored and deflated entries", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "testflight-zip-"));
  try {
    const archivePath = path.join(directory, "archive.zip");
    await writeFile(
      archivePath,
      buildZip([
        { name: "stored.txt", data: "stored-content" },
        { name: "deflated.txt", data: "deflated-content", method: 8 },
      ]),
    );

    const storedTarget = path.join(directory, "stored.txt");
    await extractZipEntry(archivePath, "stored.txt", storedTarget);
    assert.equal(await readFile(storedTarget, "utf8"), "stored-content");

    const deflatedTarget = path.join(directory, "deflated.txt");
    await extractZipEntry(archivePath, "deflated.txt", deflatedTarget);
    assert.equal(await readFile(deflatedTarget, "utf8"), "deflated-content");

    await assert.rejects(
      extractZipEntry(archivePath, "missing.txt", path.join(directory, "missing.txt")),
      /does not contain "missing\.txt"/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("removeZipEntries drops ABI and signature entries, keeping the rest", async () => {
  await withArchive(
    [
      { name: "AndroidManifest.xml", data: "manifest" },
      { name: "classes.dex", data: "dex", method: 8 },
      { name: "lib/arm64-v8a/libapp.so", data: "arm64", method: 8 },
      { name: "lib/x86/libapp.so", data: "x86", method: 8 },
      { name: "resources.arsc", data: "resources" },
      { name: "META-INF/MANIFEST.MF", data: "old-manifest" },
      { name: "META-INF/CERT.SF", data: "old-sf" },
      { name: "META-INF/CERT.RSA", data: "old-rsa" },
      { name: "META-INF/services/keep.txt", data: "keep" },
    ],
    async (archivePath) => {
      const removed = await removeZipEntries(archivePath, [
        "lib/x86/*",
        ...SIGNATURE_PATTERNS,
      ]);
      assert.equal(removed, 4);

      const entries = await readZipEntries(archivePath);
      assert.deepEqual(
        entries.map((entry) => entry.name),
        [
          "AndroidManifest.xml",
          "classes.dex",
          "lib/arm64-v8a/libapp.so",
          "resources.arsc",
          "META-INF/services/keep.txt",
        ],
      );
      assert.equal(
        entries.find((entry) => entry.name === "classes.dex")?.method,
        8,
        "deflated entries stay deflated",
      );

      const directory = path.dirname(archivePath);
      const extracted = path.join(directory, "libapp.so");
      await extractZipEntry(archivePath, "lib/arm64-v8a/libapp.so", extracted);
      assert.equal(await readFile(extracted, "utf8"), "arm64");
    },
  );
});

test("removeZipEntries leaves the archive untouched when nothing matches", async () => {
  await withArchive(
    [{ name: "classes.dex", data: "dex" }],
    async (archivePath) => {
      const before = await readFile(archivePath);
      assert.equal(await removeZipEntries(archivePath, ["lib/x86/*"]), 0);
      assert.deepEqual(await readFile(archivePath), before);
    },
  );
});
