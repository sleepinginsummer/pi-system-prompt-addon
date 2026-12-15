import fs, { type BigIntStats } from "node:fs";
import { dirname, join } from "node:path";
import { getCurrentSystemMessage, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * 磁盘格式与 pi-web 的 lib/system-prompt-addon.ts 共用，改格式要两边一起改。
 * 全局文件只存新会话的默认内容；会话副本在会话开始时创建，此后只读写副本。
 */
type SessionAddon = { enabled: boolean; text: string };
type JsonObject = Record<string, unknown>;

interface FileVersionEntry {
  version: string;
  value: JsonObject | null;
}

/** 文件版本缓存上限（按最近使用淘汰），避免长期进程随会话数累积内容。 */
export const ADDON_CACHE_MAX_ENTRIES = 64;
const jsonCache = new Map<string, FileVersionEntry>();

function versionOf(stats: BigIntStats): string {
  // 版本含 ctimeNs：同长度改写即使还原 mtime、权限变化等元数据变化也会使缓存失效。
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
}

function remember(path: string, entry: FileVersionEntry): void {
  // 命中时移到末尾刷新 LRU；超限淘汰最久未使用的条目。
  jsonCache.delete(path);
  jsonCache.set(path, entry);
  while (jsonCache.size > ADDON_CACHE_MAX_ENTRIES) {
    const oldest = jsonCache.keys().next().value;
    if (oldest === undefined) break;
    jsonCache.delete(oldest);
  }
}

function parseJson(content: string): JsonObject | null {
  try {
    const parsed: unknown = JSON.parse(content);
    return parsed && typeof parsed === "object" ? parsed as JsonObject : null;
  } catch {
    return null;
  }
}

/**
 * 带文件版本缓存的读取：版本未变时只 stat 不读盘。
 * 读取前后版本不一致（并发替换/原地改写）会重试，不把错位内容写进缓存；
 * 删除或读取异常时统一清掉旧条目并返回 null，保持原语义。
 */
function readJson(path: string): JsonObject | null {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const before = fs.statSync(path, { bigint: true });
      const cached = jsonCache.get(path);
      if (cached && cached.version === versionOf(before)) {
        remember(path, cached);
        return cached.value;
      }
      const content = fs.readFileSync(path, "utf8");
      const after = fs.statSync(path, { bigint: true });
      if (versionOf(before) !== versionOf(after)) continue;
      const value = parseJson(content);
      remember(path, { version: versionOf(after), value });
      return value;
    } catch {
      // 任意一次 stat/读取失败或文件消失：清掉旧版本，按原语义返回 null。
      jsonCache.delete(path);
      return null;
    }
  }
  // 连续落在并发改动中：这次不缓存，避免把错位内容留给下一次。
  try {
    return parseJson(fs.readFileSync(path, "utf8"));
  } catch {
    jsonCache.delete(path);
    return null;
  }
}

export function sessionAddonPath(agentDir: string, sessionId: string): string {
  // 会话 id 要拼进路径，挡住分隔符和 “..”。
  if (!/^[\w-]+$/.test(sessionId)) throw new RangeError("Invalid sessionId");
  return join(agentDir, "pi-web-system-prompt-addon-sessions", `${sessionId}.json`);
}

function acquireLockDirSync(lockDir: string, staleMs = 30_000, maxWaitMs = 2_000): boolean {
  const deadline = Date.now() + maxWaitMs;
  const sleep = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  while (Date.now() < deadline) {
    try {
      fs.mkdirSync(lockDir, { mode: 0o700 });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
      try {
        if (Date.now() - fs.statSync(lockDir).mtimeMs > staleMs) {
          fs.rmdirSync(lockDir);
          continue;
        }
      } catch (staleError) {
        const staleCode = (staleError as NodeJS.ErrnoException).code;
        // ENOENT 表示锁刚被释放，可立即重试；ENOTEMPTY/EACCES 等不可重试错误直接退出，避免卡死宿主进程。
        if (staleCode !== "ENOENT") return false;
        continue;
      }
      if (Date.now() >= deadline) return false;
      sleep();
    }
  }
  return false;
}

export function ensureSessionAddon(agentDir: string, sessionId: string): SessionAddon {
  const path = sessionAddonPath(agentDir, sessionId);
  const stored = readJson(path);
  if (stored && typeof stored.text === "string") return { enabled: stored.enabled === true, text: stored.text };

  const defaultText = readJson(join(agentDir, "pi-web-system-prompt-addon.json"))?.text;
  const created = { enabled: false, text: typeof defaultText === "string" ? defaultText : "" };
  fs.mkdirSync(dirname(path), { recursive: true });
  const payload = JSON.stringify({ version: 1, ...created, fromDefault: true }, null, 2);
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, payload, { mode: 0o600 });
  try {
    // 排他原子发布：目标已存在时不覆盖并发写入的编辑，改为重读现有快照。
    fs.linkSync(temp, path);
    jsonCache.delete(path);
    return created;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      const raced = readJson(path);
      if (raced && typeof raced.text === "string") {
        return { enabled: raced.enabled === true, text: raced.text };
      }
      return created;
    }
    if (code === "EXDEV" || code === "EPERM" || code === "ENOTSUP") {
      // 硬链不可用时与 pi-web 共用 ${path}.lock，持锁重读后通过临时文件 rename 原子发布，避免暴露残缺 JSON。
      const lockDir = `${path}.lock`;
      if (!acquireLockDirSync(lockDir)) {
        const raced = readJson(path);
        if (raced && typeof raced.text === "string") {
          return { enabled: raced.enabled === true, text: raced.text };
        }
        return created;
      }
      try {
        // 仅在目标路径明确返回 ENOENT 时才发布默认快照；文件已存在或读取出错时保留原文件。
        let missing = false;
        try {
          fs.statSync(path);
        } catch (statError) {
          if ((statError as NodeJS.ErrnoException).code === "ENOENT") {
            missing = true;
          }
        }
        if (!missing) {
          const raced = readJson(path);
          if (raced && typeof raced.text === "string") {
            return { enabled: raced.enabled === true, text: raced.text };
          }
          return created;
        }
        fs.renameSync(temp, path);
        jsonCache.delete(path);
        return created;
      } finally {
        try {
          fs.rmdirSync(lockDir);
        } catch {
          // ignore lock cleanup failure
        }
      }
    }
    throw error;
  } finally {
    try {
      fs.unlinkSync(temp);
    } catch {
      // ignore temp cleanup failure
    }
  }
}

export function appendAddon(systemPrompt: string, addon: SessionAddon): string | undefined {
  const text = addon.text.trim();
  if (!addon.enabled || !text) return undefined;
  const base = systemPrompt.trimEnd();
  return base ? `${base}\n\n${text}` : text;
}

export function createExtension(agentDir: string) {
  return (pi: ExtensionAPI) => {
    // SDK 的强制提示词投影包在 context 事件外层，本轮有扩展返回过 systemPrompt 时会盖掉
    // 下面的结果，所以这种情况在这里接到强制文本后面。
    pi.on("before_agent_start", (event, ctx) => {
      const addon = ensureSessionAddon(agentDir, ctx.sessionManager.getSessionId());
      if (event.systemPromptOptions.forceSystemPrompt === undefined) return undefined;
      const systemPrompt = appendAddon(event.systemPrompt, addon);
      return systemPrompt === undefined ? undefined : { systemPrompt };
    });

    // 每次调用模型前读副本，运行途中的修改下一次调用即生效；结果只进请求，不进 transcript。
    pi.on("context_with_system", (event, ctx) => {
      const addon = ensureSessionAddon(agentDir, ctx.sessionManager.getSessionId());
      const content = appendAddon(getCurrentSystemPrompt(event.messages), addon);
      if (content === undefined) return undefined;
      const current = getCurrentSystemMessage(event.messages);
      return {
        messages: [
          {
            role: "system" as const,
            content,
            ...(current?.toolsAdded ? { toolsAdded: current.toolsAdded } : {}),
            timestamp: current?.timestamp ?? Date.now(),
          },
          ...event.messages.filter((message) => message.role !== "system"),
        ],
      };
    });
  };
}

export default function (pi: ExtensionAPI) {
  createExtension(getAgentDir())(pi);
}
