import assert from "node:assert/strict";
import fs, { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

// 无本地依赖时通过 PI_ADDON_HOST_ROOT 使用正式 SDK 的本地入口，测试不安装依赖。
const pluginDir = dirname(fileURLToPath(import.meta.url));
const host = resolve(process.env.PI_ADDON_HOST_ROOT || pluginDir);
const hostRequire = createRequire(resolve(host, "package.json"));
const { createJiti } = await import(pathToFileURL(hostRequire.resolve("jiti")));
const jiti = createJiti(import.meta.url, {
  alias: {
    "@earendil-works/pi-coding-agent": resolve(host, "node_modules/@earendil-works/pi-coding-agent/dist/index.js"),
    "@earendil-works/pi-ai": resolve(host, "node_modules/@earendil-works/pi-ai/dist/index.js"),
  },
});
const { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, getCurrentSystemPrompt } = await jiti.import("@earendil-works/pi-ai");
const { createAgentSessionFromServices, createAgentSessionServices, ModelRuntime, SessionManager, SettingsManager } = await jiti.import("@earendil-works/pi-coding-agent");
const { appendAddon, ensureSessionAddon, sessionAddonPath, ADDON_CACHE_MAX_ENTRIES } = await jiti.import("./index.ts");
const extensionPath = join(pluginDir, "index.ts");
function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-addon-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const writeDefault = (dir, text) => writeFileSync(join(dir, "pi-web-system-prompt-addon.json"), JSON.stringify({ version: 1, text }));
function writeSession(dir, id, value) {
  const path = sessionAddonPath(dir, id);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ version: 1, ...value }));
}

test("a session snapshots the default once, off by default", (t) => {
  const dir = tempDir(t);
  writeDefault(dir, "one");
  assert.deepEqual(ensureSessionAddon(dir, "a"), { enabled: false, text: "one" });
  writeDefault(dir, "two");
  assert.deepEqual(ensureSessionAddon(dir, "a"), { enabled: false, text: "one" });
  assert.equal(JSON.parse(readFileSync(sessionAddonPath(dir, "a"), "utf8")).version, 1);
});

test("rejects session ids that would escape the directory", () => {
  assert.throws(() => sessionAddonPath("/tmp", "../evil"), RangeError);
});

test("appends only when enabled and non-blank", () => {
  assert.equal(appendAddon("Base\n", { enabled: true, text: " Extra\n" }), "Base\n\nExtra");
  assert.equal(appendAddon(" ", { enabled: true, text: "Extra" }), "Extra");
  assert.equal(appendAddon("Base", { enabled: false, text: "Extra" }), undefined);
  assert.equal(appendAddon("Base", { enabled: true, text: " " }), undefined);
});

// 走 SDK 真实的扩展加载器（别名后的 pi-ai 视图），并让扩展读这个目录。
async function createSession(t, dir) {
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
  const faux = fauxProvider({ models: [{ id: "faux-model" }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const services = await createAgentSessionServices({
    cwd: dir,
    agentDir: dir,
    modelRuntime,
    settingsManager: SettingsManager.inMemory(),
    resourceLoaderOptions: {
      additionalExtensionPaths: [extensionPath],
      noSkills: true,
      noThemes: true,
      noPromptTemplates: true,
      noContextFiles: true,
    },
  });
  const { errors } = services.resourceLoader.getExtensions();
  assert.deepEqual(errors, []);
  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager: SessionManager.inMemory(dir),
    model: faux.getModel("faux-model"),
  });
  t.after(() => session.dispose());
  await session.bindExtensions({});
  return { faux, session };
}

test("toggling or editing mid-run applies to the next model call and ignores the default", async (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, "target.txt"), "x");
  writeDefault(dir, "SNAPSHOT_MARKER");
  const { faux, session } = await createSession(t, dir);
  const id = session.sessionId;
  const seen = [];
  const see = (context) => seen.push(getCurrentSystemPrompt(context.messages));
  const readCall = () => fauxAssistantMessage([fauxToolCall("read", { path: join(dir, "target.txt") })], { stopReason: "toolUse" });

  faux.setResponses([
    (context) => { see(context); writeSession(dir, id, { enabled: true, text: "SNAPSHOT_MARKER" }); writeDefault(dir, "GLOBAL_EDIT"); return readCall(); },
    (context) => { see(context); writeSession(dir, id, { enabled: true, text: "EDITED_MARKER" }); return readCall(); },
    (context) => { see(context); writeSession(dir, id, { enabled: false, text: "EDITED_MARKER" }); return readCall(); },
    (context) => { see(context); return fauxAssistantMessage([fauxText("done")]); },
  ]);
  await session.prompt("hi");

  assert.equal(seen.length, 4);
  assert.doesNotMatch(seen[0], /SNAPSHOT_MARKER/);
  assert.match(seen[1], /SNAPSHOT_MARKER$/);
  assert.match(seen[2], /EDITED_MARKER$/);
  assert.equal(seen[3], seen[0]);
});

function countReads(paths, fn) {
  const original = fs.readFileSync;
  const targets = new Set(paths);
  let count = 0;
  fs.readFileSync = (...args) => {
    if (typeof args[0] === "string" && targets.has(args[0])) count += 1;
    return original(...args);
  };
  try {
    return { result: fn(), count };
  } finally {
    fs.readFileSync = original;
  }
}

test("文件版本缓存跳过重复读盘，并在修改、删除、权限变化后正确失效", (t) => {
  const dir = tempDir(t);
  writeDefault(dir, "default");
  assert.deepEqual(ensureSessionAddon(dir, "cached"), { enabled: false, text: "default" });
  const path = sessionAddonPath(dir, "cached");
  const fixed = new Date(1_700_000_000_000);
  writeSession(dir, "cached", { enabled: true, text: "value-1" });
  utimesSync(path, fixed, fixed);

  const first = countReads([path], () => ensureSessionAddon(dir, "cached"));
  assert.equal(first.count, 1);
  assert.deepEqual(first.result, { enabled: true, text: "value-1" });

  const hit = countReads([path], () => ensureSessionAddon(dir, "cached"));
  assert.equal(hit.count, 0);
  assert.deepEqual(hit.result, { enabled: true, text: "value-1" });

  // 同长度改写并把 mtime 还原到同一时刻：ctimeNs 变化仍应触发重新读盘。
  const before = statSync(path, { bigint: true });
  writeSession(dir, "cached", { enabled: true, text: "value-2" });
  utimesSync(path, fixed, fixed);
  const after = statSync(path, { bigint: true });
  assert.equal(after.size, before.size);
  assert.equal(after.mtimeNs, before.mtimeNs);
  const edited = countReads([path], () => ensureSessionAddon(dir, "cached"));
  assert.equal(edited.count, 1);
  assert.deepEqual(edited.result, { enabled: true, text: "value-2" });

  if (process.platform !== "win32") {
    // 权限变化使 ctime 改变：缓存失效且无法读取时按原语义用默认快照，不返回旧缓存。
    chmodSync(path, 0o000);
    try {
      const denied = countReads([path], () => ensureSessionAddon(dir, "cached"));
      assert.ok(denied.count >= 1);
      assert.deepEqual(denied.result, { enabled: false, text: "default" });
    } finally {
      chmodSync(path, 0o600);
    }
    const restored = countReads([path], () => ensureSessionAddon(dir, "cached"));
    assert.equal(restored.count, 1);
    assert.deepEqual(restored.result, { enabled: true, text: "value-2" });
  }

  // 删除缓存文件后按原语义用当前默认内容重建副本。
  rmSync(path);
  writeDefault(dir, "default-2");
  assert.deepEqual(ensureSessionAddon(dir, "cached"), { enabled: false, text: "default-2" });
  const recreated = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(recreated.version, 1);
  assert.equal(recreated.fromDefault, true);
});

test("缓存容量有上限，按最近使用淘汰并且异常文件不污染缓存", (t) => {
  const dir = tempDir(t);
  writeDefault(dir, "base");
  const first = sessionAddonPath(dir, "s-0");
  const second = sessionAddonPath(dir, "s-1");
  for (let index = 0; index < ADDON_CACHE_MAX_ENTRIES; index += 1) {
    writeSession(dir, `s-${index}`, { enabled: true, text: `text-${index}` });
    assert.deepEqual(ensureSessionAddon(dir, `s-${index}`), { enabled: true, text: `text-${index}` });
  }
  // 重新访问 s-0 刷新 LRU；加入 s-new 后应淘汰最久未用的 s-1。
  const refreshed = countReads([first], () => ensureSessionAddon(dir, "s-0"));
  assert.equal(refreshed.count, 0);
  assert.deepEqual(refreshed.result, { enabled: true, text: "text-0" });
  writeSession(dir, "s-new", { enabled: true, text: "text-new" });
  ensureSessionAddon(dir, "s-new");

  const kept = countReads([first], () => ensureSessionAddon(dir, "s-0"));
  assert.equal(kept.count, 0, "刷新过的 s-0 应仍在缓存中");
  assert.deepEqual(kept.result, { enabled: true, text: "text-0" });
  const evicted = countReads([second], () => ensureSessionAddon(dir, "s-1"));
  assert.equal(evicted.count, 1, "被淘汰的 s-1 需要重新读取");
  assert.deepEqual(evicted.result, { enabled: true, text: "text-1" });

  // 损坏 JSON：返回默认快照且不覆盖原文件；修复后版本变化立即读到新内容。
  const broken = sessionAddonPath(dir, "broken");
  mkdirSync(dirname(broken), { recursive: true });
  writeFileSync(broken, "{broken");
  assert.deepEqual(ensureSessionAddon(dir, "broken"), { enabled: false, text: "base" });
  assert.equal(readFileSync(broken, "utf8"), "{broken");
  writeSession(dir, "broken", { enabled: true, text: "fixed" });
  assert.deepEqual(ensureSessionAddon(dir, "broken"), { enabled: true, text: "fixed" });
});

test("并发创建同一会话快照时原子发布，不产生残留临时文件", async (t) => {
  const dir = tempDir(t);
  writeDefault(dir, "race-default");
  const sessionId = "race-session";
  const aliasAgent = resolve(host, "node_modules/@earendil-works/pi-coding-agent/dist/index.js");
  const aliasAi = resolve(host, "node_modules/@earendil-works/pi-ai/dist/index.js");
  const script = `
    import { createRequire } from "node:module";
    import { pathToFileURL } from "node:url";
    import { resolve } from "node:path";
    const host = process.env.PI_ADDON_HOST_ROOT;
    const require = createRequire(resolve(host, "package.json"));
    const { createJiti } = await import(pathToFileURL(require.resolve("jiti")));
    const jiti = createJiti(import.meta.url, { alias: {
      "@earendil-works/pi-coding-agent": ${JSON.stringify(aliasAgent)},
      "@earendil-works/pi-ai": ${JSON.stringify(aliasAi)},
    }});
    const { ensureSessionAddon } = await jiti.import(process.env.PI_ADDON_INDEX_URL);
    process.stdout.write(JSON.stringify(ensureSessionAddon(process.env.PI_ADDON_AGENT_DIR, process.env.PI_ADDON_SESSION_ID)));
  `;
  const env = {
    ...process.env,
    PI_ADDON_HOST_ROOT: host,
    PI_ADDON_INDEX_URL: pathToFileURL(extensionPath).href,
    PI_ADDON_AGENT_DIR: dir,
    PI_ADDON_SESSION_ID: sessionId,
  };
  const run = promisify(execFile);
  const results = await Promise.all([
    run(process.execPath, ["--input-type=module", "-e", script], { env }),
    run(process.execPath, ["--input-type=module", "-e", script], { env }),
  ]);
  for (const result of results) {
    assert.deepEqual(JSON.parse(result.stdout), { enabled: false, text: "race-default" });
  }
  const sessionDir = dirname(sessionAddonPath(dir, sessionId));
  const files = readdirSync(sessionDir);
  assert.ok(files.includes(`${sessionId}.json`));
  assert.equal(files.filter((name) => name.includes(".tmp")).length, 0);
  assert.equal(JSON.parse(readFileSync(sessionAddonPath(dir, sessionId), "utf8")).text, "race-default");
});
