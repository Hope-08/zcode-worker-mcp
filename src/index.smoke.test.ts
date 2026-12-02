import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ENTRY = path.join(__dirname, "index.js");

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "zwm-smoke-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function seedTempZCodeHome(zcodeHome: string): void {
  const v2Dir = path.join(zcodeHome, "v2");
  mkdirSync(v2Dir, { recursive: true });
  writeFileSync(path.join(v2Dir, "provider_config.json"), "{}\n", "utf8");
  const db = new DatabaseSync(path.join(v2Dir, "tasks-index.sqlite"));
  try {
    db.exec(`
      CREATE TABLE hosts (
        host_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        target_json TEXT,
        membership_id TEXT,
        position INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE projects (
        project_id TEXT PRIMARY KEY,
        host_id TEXT NOT NULL REFERENCES hosts(host_id),
        name TEXT NOT NULL,
        name_overridden INTEGER NOT NULL DEFAULT 0,
        position INTEGER NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        pinned_at INTEGER,
        deleted INTEGER NOT NULL DEFAULT 0,
        deleted_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX idx_projects_host_name ON projects(host_id, name) WHERE deleted = 0;
      CREATE TABLE project_roots (
        project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
        root_path TEXT NOT NULL,
        position INTEGER NOT NULL,
        is_primary INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(project_id, root_path)
      );
      CREATE TABLE tasks (
        workspace_key TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        workspace_identity TEXT,
        task_id TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        task_status TEXT,
        provider TEXT,
        mode TEXT NOT NULL DEFAULT 'build',
        model TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        unread_at INTEGER,
        pinned INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        deleted INTEGER NOT NULL DEFAULT 0,
        title_overridden INTEGER NOT NULL DEFAULT 0,
        meta_json TEXT NOT NULL DEFAULT '{}',
        searchable_text TEXT NOT NULL DEFAULT '',
        host_id TEXT,
        root_path TEXT,
        project_id TEXT,
        cli_deleted INTEGER DEFAULT 0,
        worktree_root TEXT,
        PRIMARY KEY (workspace_key, task_id)
      );
    `);
  } finally {
    db.close();
  }
}

class StdioRpcHarness {
  readonly #child: ReturnType<typeof spawn>;
  readonly #pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  #nextId = 1;

  constructor(dataRoot: string, zcodeHome: string) {
    this.#child = spawn(process.execPath, [SERVER_ENTRY], {
      env: {
        ...process.env,
        ZCODE_WORKER_MCP_DATA_DIR: dataRoot,
        ZCODE_HOME: zcodeHome,
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const rl = readline.createInterface({ input: this.#child.stdout!, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: unknown };
      if (msg.id !== undefined && this.#pending.has(msg.id)) {
        const call = this.#pending.get(msg.id)!;
        clearTimeout(call.timer);
        this.#pending.delete(msg.id);
        if (msg.error) call.reject(new Error(JSON.stringify(msg.error)));
        else call.resolve(msg.result);
      }
    });
  }

  request(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}`));
      }, 10_000);
      this.#pending.set(id, { resolve, reject, timer });
      this.#child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.#child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async close(): Promise<number | null> {
    this.#child.stdin!.end();
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), 2000);
      this.#child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
  }
}

describe("MCP server stdio protocol smoke check", () => {
  it("initializes, lists 11 tools, manages ZCode projects, and rejects invalid arguments", async () => {
    const dataRoot = makeTempDir();
    const zcodeHome = makeTempDir();
    seedTempZCodeHome(zcodeHome);
    const rpc = new StdioRpcHarness(dataRoot, zcodeHome);
    try {
      const init = (await rpc.request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "mcp-smoke", version: "1.0.0" },
      })) as { instructions?: string };
      assert.ok(init.instructions && init.instructions.includes("zcode-worker-mcp wait"));
      assert.ok(init.instructions && init.instructions.includes("zcode_list_projects"));
      rpc.notify("notifications/initialized");

      const listRes = (await rpc.request("tools/list")) as { tools: Array<{ name: string }> };
      assert.deepEqual(
        listRes.tools.map((t) => t.name).sort(),
        [
          "zcode_cancel",
          "zcode_continue",
          "zcode_create_project",
          "zcode_doctor",
          "zcode_inspect_session",
          "zcode_list_projects",
          "zcode_list_sessions",
          "zcode_models",
          "zcode_reply",
          "zcode_start",
          "zcode_watch_session",
        ],
      );

      const doctor = (await rpc.request("tools/call", { name: "zcode_doctor", arguments: {} })) as {
        isError?: boolean;
        structuredContent?: { ok?: boolean; projects_count?: number; projects_schema_ready?: boolean };
      };
      assert.ok(!doctor.isError);
      assert.equal(doctor.structuredContent?.ok, true);
      assert.equal(doctor.structuredContent?.projects_schema_ready, true);
      assert.equal(doctor.structuredContent?.projects_count, 0);

      // Refuses to silently create missing directory unless create_directory=true
      const newProjectDir = path.join(dataRoot, "CapLineDemo");
      const missingDirCreate = (await rpc.request("tools/call", {
        name: "zcode_create_project",
        arguments: { workspace: newProjectDir },
      })) as { isError?: boolean; structuredContent?: { error?: { code?: string } } };
      assert.equal(missingDirCreate.isError, true);
      assert.equal(missingDirCreate.structuredContent?.error?.code, "DIRECTORY_NOT_FOUND");
      assert.equal(existsSync(newProjectDir), false);

      // Creates directory + project when create_directory=true
      const createdProj = (await rpc.request("tools/call", {
        name: "zcode_create_project",
        arguments: { workspace: newProjectDir, create_directory: true },
      })) as {
        isError?: boolean;
        structuredContent?: {
          ok?: boolean;
          created?: boolean;
          directory_created?: boolean;
          project?: { project_id?: string; name?: string };
        };
      };
      assert.ok(!createdProj.isError);
      assert.equal(createdProj.structuredContent?.created, true);
      assert.equal(createdProj.structuredContent?.directory_created, true);
      assert.equal(createdProj.structuredContent?.project?.name, "CapLineDemo");
      assert.equal(existsSync(newProjectDir), true);

      // Idempotent second call reuses the project
      const reusedProj = (await rpc.request("tools/call", {
        name: "zcode_create_project",
        arguments: { workspace: newProjectDir },
      })) as {
        isError?: boolean;
        structuredContent?: { created?: boolean; status?: string; project?: { project_id?: string } };
      };
      assert.ok(!reusedProj.isError);
      assert.equal(reusedProj.structuredContent?.created, false);
      assert.equal(reusedProj.structuredContent?.status, "existing");
      assert.equal(reusedProj.structuredContent?.project?.project_id, createdProj.structuredContent?.project?.project_id);

      const listedProj = (await rpc.request("tools/call", {
        name: "zcode_list_projects",
        arguments: { workspace: newProjectDir },
      })) as {
        isError?: boolean;
        structuredContent?: { count?: number; projects?: Array<{ project_id?: string }> };
      };
      assert.ok(!listedProj.isError);
      assert.equal(listedProj.structuredContent?.count, 1);
      assert.equal(listedProj.structuredContent?.projects?.[0]?.project_id, createdProj.structuredContent?.project?.project_id);

      const sessions = (await rpc.request("tools/call", {
        name: "zcode_list_sessions",
        arguments: { limit: 3, offset: 0, project_id: createdProj.structuredContent?.project?.project_id },
      })) as {
        isError?: boolean;
        structuredContent?: { total?: number; count?: number; offset?: number; has_more?: boolean; sessions?: unknown[] };
      };
      assert.ok(!sessions.isError);
      assert.equal(sessions.structuredContent?.total, 0);
      assert.equal(typeof sessions.structuredContent?.has_more, "boolean");
      assert.equal(sessions.structuredContent?.offset, 0);

      // Strict schema validation rejects unknown properties
      const extraField = (await rpc.request("tools/call", {
        name: "zcode_start",
        arguments: {
          task_id: "valid-id",
          workspace: dataRoot,
          objective: "Test",
          unknown_param: 123,
        },
      })) as { isError?: boolean };
      assert.equal(extraField.isError, true);

      // Missing workspace on zcode_start points caller to zcode_create_project instead of creating stray dirs
      const missingWs = (await rpc.request("tools/call", {
        name: "zcode_start",
        arguments: {
          task_id: "missing-ws-task",
          workspace: path.join(dataRoot, "DoesNotExistYet"),
          objective: "Test",
        },
      })) as { isError?: boolean; content: Array<{ text: string }> };
      assert.equal(missingWs.isError, true);
      assert.match(missingWs.content[0]!.text, /zcode_create_project/);

      // Pattern validation rejects spaces in task_id
      const badId = (await rpc.request("tools/call", {
        name: "zcode_start",
        arguments: {
          task_id: "bad id!",
          workspace: dataRoot,
          objective: "Test",
        },
      })) as { isError?: boolean };
      assert.equal(badId.isError, true);

      // Missing target returns actionable error
      const missing = (await rpc.request("tools/call", {
        name: "zcode_inspect_session",
        arguments: { task_id: "nonexistent-task" },
      })) as { isError?: boolean; content: Array<{ text: string }> };
      assert.equal(missing.isError, true);
      assert.match(missing.content[0]!.text, /zcode_list_sessions/);
    } finally {
      const code = await rpc.close();
      assert.equal(code, 0);
    }
  });
});
