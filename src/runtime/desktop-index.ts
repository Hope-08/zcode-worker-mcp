import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { normalizeFsPath } from "./zcode-discovery.js";

export interface DesktopIndexSyncEntry {
  databasePath: string;
  workspaceKey: string;
  workspacePath: string;
  rootPath?: string;
  worktreeRoot?: string | null;
  projectId?: string | null;
  sessionId: string;
  taskId: string;
  title: string;
  model: string | null;
  provider: string;
  mode: string;
}

export interface DesktopProjectInfo {
  project_id: string;
  name: string;
  host_id: string;
  primary_root: string | null;
  roots: string[];
  pinned: boolean;
  deleted: boolean;
  created_at: string;
  updated_at: string;
  task_count: number;
  active_task_count: number;
}

export interface ListDesktopProjectsResult {
  schema_ready: boolean;
  projects: DesktopProjectInfo[];
}

export interface EnsureDesktopProjectResult {
  status: "created" | "existing";
  project_id: string;
  name: string;
  root_path: string;
  host_id: string;
  adopted_orphan_tasks: number;
}

export type EnsureDesktopProjectSafeResult =
  | { ok: true; result: EnsureDesktopProjectResult }
  | { ok: false; code: string; reason: string };

const REQUIRED_TASK_COLUMNS = [
  "workspace_key",
  "workspace_path",
  "workspace_identity",
  "task_id",
  "title",
  "task_status",
  "provider",
  "mode",
  "model",
  "created_at",
  "updated_at",
  "unread_at",
  "pinned",
  "archived",
  "deleted",
  "title_overridden",
  "meta_json",
  "searchable_text",
];

function getTableColumns(db: DatabaseSync, tableName: string): Set<string> {
  return new Set(
    (db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: unknown }>)
      .map((c) => c.name)
      .filter((n): n is string => typeof n === "string"),
  );
}

function hasTable(db: DatabaseSync, tableName: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(tableName) !== undefined;
}

function hasRequiredTaskSchema(db: DatabaseSync): boolean {
  const cols = getTableColumns(db, "tasks");
  return REQUIRED_TASK_COLUMNS.every((col) => cols.has(col));
}

function hasProjectSchema(db: DatabaseSync): boolean {
  return hasTable(db, "hosts") && hasTable(db, "projects") && hasTable(db, "project_roots");
}

function toIso(epochMs: unknown): string {
  const n = typeof epochMs === "number" ? epochMs : Number(epochMs);
  if (!Number.isFinite(n) || n <= 0) return new Date(0).toISOString();
  return new Date(n).toISOString();
}

function withWriteTransaction<T>(databasePath: string, operation: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(databasePath, { timeout: 2000 });
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      const value = operation(db);
      db.exec("COMMIT");
      return value;
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  } finally {
    db.close();
  }
}

function readProjectsWithRoots(
  db: DatabaseSync,
  options: { includeDeleted?: boolean; hostId?: string } = {},
): DesktopProjectInfo[] {
  if (!hasProjectSchema(db)) return [];

  const includeDeleted = options.includeDeleted ?? false;
  const hostFilter = options.hostId;
  const rootsRows = db
    .prepare("SELECT project_id, root_path, position, is_primary FROM project_roots ORDER BY position ASC, root_path ASC")
    .all() as Array<{ project_id?: unknown; root_path?: unknown; is_primary?: unknown }>;

  const rootsByProject = new Map<string, Array<{ rootPath: string; isPrimary: boolean }>>();
  for (const row of rootsRows) {
    if (typeof row.project_id !== "string" || typeof row.root_path !== "string") continue;
    const list = rootsByProject.get(row.project_id) ?? [];
    list.push({ rootPath: row.root_path, isPrimary: Number(row.is_primary) === 1 });
    rootsByProject.set(row.project_id, list);
  }

  const countsByProject = new Map<string, { total: number; active: number }>();
  if (hasTable(db, "tasks")) {
    const taskCols = getTableColumns(db, "tasks");
    if (taskCols.has("project_id")) {
      const cliDeletedClause = taskCols.has("cli_deleted") ? "AND coalesce(cli_deleted, 0) = 0" : "";
      const countRows = db
        .prepare(`
          SELECT project_id,
                 COUNT(*) AS total_cnt,
                 SUM(CASE WHEN task_status IN ('running', 'in_progress') THEN 1 ELSE 0 END) AS active_cnt
          FROM tasks
          WHERE project_id IS NOT NULL
            AND deleted = 0
            ${cliDeletedClause}
          GROUP BY project_id
        `)
        .all() as Array<{ project_id?: unknown; total_cnt?: unknown; active_cnt?: unknown }>;
      for (const r of countRows) {
        if (typeof r.project_id !== "string") continue;
        countsByProject.set(r.project_id, {
          total: Number(r.total_cnt ?? 0),
          active: Number(r.active_cnt ?? 0),
        });
      }
    }
  }

  const whereParts: string[] = [];
  const params: Array<string | number> = [];
  if (!includeDeleted) whereParts.push("deleted = 0");
  if (hostFilter) {
    whereParts.push("host_id = ?");
    params.push(hostFilter);
  }
  const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";

  const projRows = db
    .prepare(`SELECT * FROM projects ${whereSql} ORDER BY pinned DESC, position ASC, project_id ASC`)
    .all(...params) as Array<Record<string, unknown>>;

  return projRows.map((row) => {
    const projectId = String(row["project_id"] ?? "");
    const roots = rootsByProject.get(projectId) ?? [];
    const primary = roots.find((r) => r.isPrimary)?.rootPath ?? roots[0]?.rootPath ?? null;
    const counts = countsByProject.get(projectId);
    return {
      project_id: projectId,
      name: String(row["name"] ?? ""),
      host_id: String(row["host_id"] ?? "local"),
      primary_root: primary,
      roots: roots.map((r) => r.rootPath),
      pinned: Number(row["pinned"] ?? 0) === 1,
      deleted: Number(row["deleted"] ?? 0) === 1,
      created_at: toIso(row["created_at"]),
      updated_at: toIso(row["updated_at"]),
      task_count: counts?.total ?? 0,
      active_task_count: counts?.active ?? 0,
    };
  });
}

export function listDesktopProjects(
  databasePath: string,
  options: { include_deleted?: boolean; workspace?: string } = {},
): ListDesktopProjectsResult {
  if (!existsSync(databasePath)) {
    return { schema_ready: false, projects: [] };
  }
  const db = new DatabaseSync(databasePath, { readOnly: true, timeout: 2000 });
  try {
    if (!hasProjectSchema(db)) {
      return { schema_ready: false, projects: [] };
    }
    let projects = readProjectsWithRoots(db, {
      includeDeleted: options.include_deleted ?? false,
      hostId: "local",
    });
    if (options.workspace) {
      const targetNorm = normalizeFsPath(options.workspace);
      projects = projects.filter((p) => p.roots.some((r) => normalizeFsPath(r) === targetNorm));
    }
    return { schema_ready: true, projects };
  } finally {
    db.close();
  }
}

function adoptOrphanTasksForRoot(
  db: DatabaseSync,
  projectId: string,
  resolvedRoot: string,
): number {
  if (!hasTable(db, "tasks")) return 0;
  const cols = getTableColumns(db, "tasks");
  if (!cols.has("project_id") || !cols.has("host_id") || !cols.has("root_path")) return 0;

  const cliDeletedClause = cols.has("cli_deleted") ? "AND coalesce(cli_deleted, 0) = 0" : "";
  const candidates = db
    .prepare(`
      SELECT workspace_key, workspace_path, task_id, root_path
      FROM tasks
      WHERE deleted = 0
        ${cliDeletedClause}
        AND (host_id IS NULL OR host_id = 'local')
        AND project_id IS NULL
    `)
    .all() as Array<{
    workspace_key?: unknown;
    workspace_path?: unknown;
    task_id?: unknown;
    root_path?: unknown;
  }>;

  const targetNorm = normalizeFsPath(resolvedRoot);
  const updateStmt = db.prepare(`
    UPDATE tasks
    SET host_id = COALESCE(host_id, 'local'),
        root_path = COALESCE(root_path, workspace_path),
        project_id = ?
    WHERE workspace_key = ? AND task_id = ? AND project_id IS NULL
  `);

  let adopted = 0;
  for (const row of candidates) {
    if (typeof row.workspace_key !== "string" || typeof row.task_id !== "string") continue;
    const keyMatch = normalizeFsPath(row.workspace_key) === targetNorm;
    const pathMatch = typeof row.workspace_path === "string" && normalizeFsPath(row.workspace_path) === targetNorm;
    const rootMatch = typeof row.root_path === "string" && normalizeFsPath(row.root_path) === targetNorm;
    if (!keyMatch && !pathMatch && !rootMatch) continue;

    const info = updateStmt.run(projectId, row.workspace_key, row.task_id);
    adopted += Number(info.changes);
  }
  return adopted;
}

function resolveUniqueProjectName(db: DatabaseSync, baseName: string): string {
  const existsStmt = db.prepare("SELECT 1 FROM projects WHERE host_id = 'local' AND name = ? AND deleted = 0 LIMIT 1");
  let candidate = baseName;
  for (let suffix = 2; existsStmt.get(candidate) !== undefined; suffix += 1) {
    candidate = `${baseName} (${suffix})`;
  }
  return candidate;
}

/**
 * Ensures a local ZCode Desktop project exists in tasks-index.sqlite for the given workspace root.
 * Matches existing active projects by normalized root path so Windows drive-casing or trailing slashes
 * never produce duplicate projects.
 */
export function ensureDesktopProject(
  databasePath: string,
  params: { workspaceRoot: string; name?: string; adoptOrphanTasks?: boolean },
): EnsureDesktopProjectResult {
  if (!existsSync(databasePath)) {
    throw new Error(
      `TASKS_INDEX_NOT_FOUND: ZCode Desktop task index does not exist at "${databasePath}". Launch ZCode Desktop once to initialize it.`,
    );
  }

  const resolvedRoot = path.resolve(params.workspaceRoot);
  const targetNorm = normalizeFsPath(resolvedRoot);
  const adoptOrphans = params.adoptOrphanTasks ?? true;

  return withWriteTransaction(databasePath, (db) => {
    if (!hasProjectSchema(db)) {
      throw new Error(
        `DESKTOP_PROJECT_SCHEMA_UNAVAILABLE: "${databasePath}" does not have the expected hosts/projects/project_roots tables.`,
      );
    }

    db.prepare("INSERT OR IGNORE INTO hosts(host_id, kind, position) VALUES('local', 'local', (SELECT count(*) FROM hosts))").run();

    const existingProjects = readProjectsWithRoots(db, { includeDeleted: false, hostId: "local" });
    const matched = existingProjects.find((p) => p.roots.some((r) => normalizeFsPath(r) === targetNorm));
    if (matched) {
      const adopted = adoptOrphans ? adoptOrphanTasksForRoot(db, matched.project_id, resolvedRoot) : 0;
      const matchedRoot = matched.roots.find((r) => normalizeFsPath(r) === targetNorm) ?? matched.primary_root ?? resolvedRoot;
      return {
        status: "existing",
        project_id: matched.project_id,
        name: matched.name,
        root_path: matchedRoot,
        host_id: matched.host_id,
        adopted_orphan_tasks: adopted,
      };
    }

    const explicitName = params.name?.trim();
    const baseName = explicitName || path.basename(resolvedRoot) || resolvedRoot;
    const uniqueName = resolveUniqueProjectName(db, baseName);
    const projectId = randomUUID();
    const now = Date.now();

    db.prepare(`
      INSERT INTO projects (
        project_id, host_id, name, name_overridden, position,
        pinned, pinned_at, deleted, deleted_at, created_at, updated_at
      ) VALUES (
        ?, 'local', ?, ?, (SELECT coalesce(min(position), 1) - 1 FROM projects WHERE host_id = 'local'),
        0, NULL, 0, NULL, ?, ?
      )
    `).run(projectId, uniqueName, explicitName ? 1 : 0, now, now);

    db.prepare("INSERT INTO project_roots (project_id, root_path, position, is_primary) VALUES (?, ?, 0, 1)").run(
      projectId,
      resolvedRoot,
    );

    const adopted = adoptOrphans ? adoptOrphanTasksForRoot(db, projectId, resolvedRoot) : 0;
    return {
      status: "created",
      project_id: projectId,
      name: uniqueName,
      root_path: resolvedRoot,
      host_id: "local",
      adopted_orphan_tasks: adopted,
    };
  });
}

export function ensureDesktopProjectSafe(
  databasePath: string,
  params: { workspaceRoot: string; name?: string; adoptOrphanTasks?: boolean },
): EnsureDesktopProjectSafeResult {
  try {
    return { ok: true, result: ensureDesktopProject(databasePath, params) };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const colonIdx = msg.indexOf(":");
    const code = colonIdx > 0 && /^[A-Z0-9_]+$/.test(msg.slice(0, colonIdx)) ? msg.slice(0, colonIdx) : "PROJECT_ENSURE_FAILED";
    return { ok: false, code, reason: msg };
  }
}

function updateOwnedTaskRow(
  db: DatabaseSync,
  entry: DesktopIndexSyncEntry,
  status: "running" | "completed" | "error",
  cols: Set<string>,
): void {
  const row = db
    .prepare("SELECT meta_json FROM tasks WHERE workspace_key = ? AND task_id = ?")
    .get(entry.workspaceKey, entry.sessionId) as { meta_json?: unknown } | undefined;
  if (!row || typeof row.meta_json !== "string") return;

  let meta: Record<string, unknown>;
  try {
    const parsed = JSON.parse(row.meta_json) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    meta = parsed as Record<string, unknown>;
  } catch {
    return;
  }
  if (meta["traceId"] !== entry.taskId || meta["taskId"] !== entry.sessionId) return;

  const now = Date.now();
  meta["updatedAt"] = now;
  meta["status"] = status;
  if (entry.model) meta["model"] = entry.model;

  const hasProjectCols = cols.has("host_id") && cols.has("root_path") && cols.has("project_id");
  const rootPath = entry.rootPath ?? entry.workspacePath;
  if (hasProjectCols) {
    const worktreeSql = cols.has("worktree_root") ? ", worktree_root = COALESCE(worktree_root, ?)" : "";
    const params: Array<string | number | null> = [
      status,
      entry.model,
      now,
      JSON.stringify(meta),
      rootPath,
      entry.projectId ?? null,
    ];
    if (cols.has("worktree_root")) params.push(entry.worktreeRoot ?? null);
    params.push(entry.workspaceKey, entry.sessionId);
    db.prepare(`
      UPDATE tasks
      SET task_status = ?,
          model = COALESCE(?, model),
          updated_at = ?,
          meta_json = ?,
          host_id = COALESCE(host_id, 'local'),
          root_path = COALESCE(root_path, ?),
          project_id = COALESCE(project_id, ?)
          ${worktreeSql}
      WHERE workspace_key = ? AND task_id = ?
    `).run(...params);
    return;
  }

  db.prepare(
    "UPDATE tasks SET task_status = ?, model = COALESCE(?, model), updated_at = ?, meta_json = ? WHERE workspace_key = ? AND task_id = ?",
  ).run(status, entry.model, now, JSON.stringify(meta), entry.workspaceKey, entry.sessionId);
}

/**
 * Best-effort sync into ZCode Desktop's tasks-index.sqlite so delegated tasks
 * appear under their project in the Desktop UI sidebar. Never overrides existing user-owned rows.
 */
export function registerDesktopTaskSafe(entry: DesktopIndexSyncEntry): void {
  try {
    if (!existsSync(entry.databasePath)) return;
    withWriteTransaction(entry.databasePath, (db) => {
      if (!hasRequiredTaskSchema(db)) return;
      const cols = getTableColumns(db, "tasks");
      const now = Date.now();
      const title = entry.title.trim().slice(0, 80) || entry.taskId;
      const rootPath = entry.rootPath ?? entry.workspacePath;
      const metaJson = JSON.stringify({
        taskId: entry.sessionId,
        traceId: entry.taskId,
        title,
        titleOverridden: false,
        workspaceKey: entry.workspaceKey,
        workspacePath: entry.workspacePath,
        createdAt: now,
        updatedAt: now,
        mode: entry.mode,
        model: entry.model,
        provider: entry.provider,
        status: "running",
        target: null,
      });

      const hasProjectCols = cols.has("host_id") && cols.has("root_path") && cols.has("project_id");
      const extraCols: string[] = [];
      const args: Array<string | number | null> = [
        entry.workspaceKey,
        entry.workspacePath,
        entry.sessionId,
        title,
        "running",
        entry.provider,
        entry.mode,
        entry.model,
        now,
        now,
        metaJson,
        entry.taskId,
      ];
      if (hasProjectCols) {
        extraCols.push("host_id", "root_path", "project_id");
        args.push("local", rootPath, entry.projectId ?? null);
        if (cols.has("worktree_root")) {
          extraCols.push("worktree_root");
          args.push(entry.worktreeRoot ?? null);
        }
      }
      const extraColSql = extraCols.length > 0 ? `, ${extraCols.join(", ")}` : "";
      const extraPlaceholderSql = extraCols.map(() => ", ?").join("");

      db.prepare(`
        INSERT OR IGNORE INTO tasks (
          workspace_key, workspace_path, workspace_identity, task_id,
          title, task_status, provider, mode, model,
          created_at, updated_at, unread_at, pinned, archived, deleted,
          title_overridden, meta_json, searchable_text${extraColSql}
        ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, 0, 0, ?, ?${extraPlaceholderSql})
      `).run(...args);

      updateOwnedTaskRow(db, entry, "running", cols);

      // Even if ZCode runtime inserted the task row first, bind its project_id if still unassigned.
      if (hasProjectCols && entry.projectId) {
        db.prepare(`
          UPDATE tasks
          SET host_id = COALESCE(host_id, 'local'),
              root_path = COALESCE(root_path, ?),
              project_id = COALESCE(project_id, ?)
          WHERE workspace_key = ? AND task_id = ? AND project_id IS NULL
        `).run(rootPath, entry.projectId, entry.workspaceKey, entry.sessionId);
      }
    });
  } catch {
    // Best-effort UI mirror only; never block or fail worker execution.
  }
}

export function updateDesktopTaskStatusSafe(
  entry: DesktopIndexSyncEntry,
  status: "completed" | "error",
): void {
  try {
    if (!existsSync(entry.databasePath)) return;
    withWriteTransaction(entry.databasePath, (db) => {
      if (!hasRequiredTaskSchema(db)) return;
      const cols = getTableColumns(db, "tasks");
      updateOwnedTaskRow(db, entry, status, cols);
    });
  } catch {
    // Best-effort UI mirror only.
  }
}
