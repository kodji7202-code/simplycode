import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import { selectDownloads, macCopy, repository } from "./releases.mjs";

const url = (name) => `https://github.com/${repository}/releases/download/v9.0.0/${name}`;
const release = (names) => ({
  tag_name: "v9.0.0",
  assets: names.map((name) => ({ name, browser_download_url: url(name) })),
});

NodeTest.test("selects installers by platform, not the first asset or an update file", () => {
  const selected = selectDownloads(
    release([
      "SimplyCode-9.0.0-x64.exe.blockmap",
      "SimplyCode-9.0.0-arm64.exe",
      "SimplyCode-9.0.0-arm64.dmg",
      "SimplyCode-9.0.0-x64.dmg",
      "SimplyCode-9.0.0-x64.exe",
      "t3-9.0.0-win32-x64.zip",
    ]),
  );
  NodeAssert.equal(selected.windows, url("SimplyCode-9.0.0-x64.exe"));
  NodeAssert.equal(selected["mac-arm64"], url("SimplyCode-9.0.0-arm64.dmg"));
  NodeAssert.equal(selected["mac-x64"], url("SimplyCode-9.0.0-x64.dmg"));
  NodeAssert.equal(macCopy(selected).status, "PREVIEW AVAILABLE");
});

NodeTest.test("the verified release snapshot never fabricates macOS assets", async () => {
  const snapshot = JSON.parse(
    await NodeFSP.readFile(new URL("./release.json", import.meta.url), "utf8"),
  );
  const selected = selectDownloads(snapshot);
  NodeAssert.equal(
    selected.windows,
    "https://github.com/kodji7202-code/simplycode/releases/download/v0.1.1/SimplyCode-0.1.1-x64.exe",
  );
  NodeAssert.equal(selected["mac-arm64"], undefined);
  NodeAssert.equal(selected["mac-x64"], undefined);
  NodeAssert.equal(macCopy(selected).status, "NOT IN THIS RELEASE YET");
});

NodeTest.test("a single Mac architecture does not enable the other one", () => {
  const selected = selectDownloads(release(["SimplyCode-9.0.0-arm64.dmg"]));
  NodeAssert.equal(selected["mac-arm64"], url("SimplyCode-9.0.0-arm64.dmg"));
  NodeAssert.equal(selected["mac-x64"], undefined);
  NodeAssert.equal(selected.windows, undefined);
});

NodeTest.test("does not link untrusted asset hosts, other repositories, or malformed data", () => {
  const data = release(["SimplyCode-9.0.0-x64.exe"]);
  for (const unsafe of [
    "javascript:alert(1)",
    "https://example.com/file.exe",
    "https://github.com/other/repo/releases/download/v9/file.exe",
  ]) {
    data.assets[0].browser_download_url = unsafe;
    NodeAssert.equal(selectDownloads(data).windows, undefined);
  }
  NodeAssert.throws(() => selectDownloads({}), /Invalid GitHub release/);
});
