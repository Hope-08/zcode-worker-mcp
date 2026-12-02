import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import {
  ensureDesktopProject,
  ensureDesktopProjectSafe,
  listDesktopProjects,
  registerDesktopTaskSafe,
  updateDesktopTaskStatusSafe,
} from "./desktop-index.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "zwm-desktop-index-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createMockTasksIndexDb(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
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
      CREATE UNIQUE INDEX idx_tasks_host_task ON tasks(host_id, task_id) WHERE host_id IS NOT NULL;
    `);
  } finally {
    db.close();
  }
}

describe("desktop-index project management", () => {
  it("creates, reuses (case-insensitive on Windows), deduplicates names, and adopts orphan tasks", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "tasks-index.sqlite");
    createMockTasksIndexDb(dbPath);

    const repoA = path.join(dir, "CapLine");
    const repoB = path.join(dir, "nested", "CapLine");

    // Seed an orphan local task and a pre-assigned task in repoA
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare(`
        INSERT INTO tasks (
          workspace_key, workspace_path, workspace_identity, task_id,
          title, task_status, provider, mode, model, created_at, updated_at,
          meta_json, searchable_text, host_id, root_path, project_id
        ) VALUES (?, ?, NULL, ?, 'Orphan', 'completed', 'glm', 'yolo', 'm1', 100, 100, '{}', '', 'local', ?, NULL)
      `).run(repoA, repoA, "sess_orphan_1", repoA);

      db.prepare(`
        INSERT INTO tasks (
          workspace_key, workspace_path, workspace_identity, task_id,
          title, task_status, provider, mode, model, created_at, updated_at,
          meta_json, searchable_text, host_id, root_path, project_id
        ) VALUES (?, ?, NULL, ?, 'Assigned', 'completed', 'glm', 'yolo', 'm1', 100, 100, '{}', '', 'local', ?, 'other-proj')
      `).run(repoA, repoA, "sess_assigned_1", repoA);
    } finally {
      db.close();
    }

    const created = ensureDesktopProject(dbPath, { workspaceRoot: repoA });
    assert.equal(created.status, "created");
    assert.equal(created.name, "CapLine");
    assert.equal(created.adopted_orphan_tasks, 1);

    // Verify existing project is reused even with trailing separator / different case on Windows
    const variantPath = process.platform === "win32" ? `${repoA.toLowerCase()}\\` : `${repoA}/`;
    const reused = ensureDesktopProject(dbPath, { workspaceRoot: variantPath, name: "IgnoredRename" });
    assert.equal(reused.status, "existing");
    assert.equal(reused.project_id, created.project_id);
    assert.equal(reused.name, "CapLine");

    // Verify assigned task was NOT overwritten
    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const orphanRow = verifyDb
        .prepare("SELECT project_id FROM tasks WHERE task_id = 'sess_orphan_1'")
        .get() as { project_id: string | null };
      const assignedRow = verifyDb
        .prepare("SELECT project_id FROM tasks WHERE task_id = 'sess_assigned_1'")
        .get() as { project_id: string | null };
      assert.equal(orphanRow.project_id, created.project_id);
      assert.equal(assignedRow.project_id, "other-proj");
    } finally {
      verifyDb.close();
    }

    // Different root with same folder basename gets " (2)"
    const created2 = ensureDesktopProject(dbPath, { workspaceRoot: repoB });
    assert.equal(created2.status, "created");
    assert.equal(created2.name, "CapLine (2)");

    const listed = listDesktopProjects(dbPath, { workspace: repoA });
    assert.equal(listed.schema_ready, true);
    assert.equal(listed.projects.length, 1);
    assert.equal(listed.projects[0]?.task_count, 1);
  });

  it("registers tasks with project_id, root_path, and worktree_root and degrades cleanly when missing", () => {
    const dir = makeTempDir();
    const missingDb = path.join(dir, "missing.sqlite");
    const safeMissing = ensureDesktopProjectSafe(missingDb, { workspaceRoot: dir });
    assert.equal(safeMissing.ok, false);
    if (!safeMissing.ok) {
      assert.equal(safeMissing.code, "TASKS_INDEX_NOT_FOUND");
    }

    const dbPath = path.join(dir, "tasks-index.sqlite");
    createMockTasksIndexDb(dbPath);
    const repo = path.join(dir, "MyRepo");
    const worktree = path.join(dir, "wt-1");
    const proj = ensureDesktopProject(dbPath, { workspaceRoot: repo });

    const entry = {
      databasePath: dbPath,
      workspaceKey: repo,
      workspacePath: repo,
      rootPath: worktree,
      worktreeRoot: worktree,
      projectId: proj.project_id,
      sessionId: "sess_wt_1",
      taskId: "task-wt-1",
      title: "task-wt-1",
      model: "glm/m1",
      provider: "glm",
      mode: "yolo",
    };
    registerDesktopTaskSafe(entry);
    updateDesktopTaskStatusSafe(entry, "completed");

    const checkDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = checkDb
        .prepare("SELECT host_id, root_path, project_id, worktree_root, task_status FROM tasks WHERE task_id = 'sess_wt_1'")
        .get() as Record<string, unknown>;
      assert.equal(row["host_id"], "local");
      assert.equal(row["root_path"], worktree);
      assert.equal(row["project_id"], proj.project_id);
      assert.equal(row["worktree_root"], worktree);
      assert.equal(row["task_status"], "completed");
    } finally {
      checkDb.close();
    }
  });
});
