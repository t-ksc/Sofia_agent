import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, symlink, writeFile, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createNodeWorkspaceRuntime, safeEnv } from "../src/platform/local-runtime.js";
import { createBuiltinTools } from "../src/tools/builtin.js";

const execFileAsync = promisify(execFile);

async function workspaceFixture() {
  const parent = await mkdtemp(path.join(os.tmpdir(), "sofia-hotfix-"));
  const root = path.join(parent, "workspace");
  await mkdir(root);
  return { parent, root, runtime: createNodeWorkspaceRuntime(root) };
}

async function initGitRepo(root: string): Promise<void> {
  await execFileAsync("git", ["init"], { cwd: root });
  await execFileAsync("git", ["config", "user.email", "hotfix@example.test"], { cwd: root });
  await execFileAsync("git", ["config", "user.name", "Sofia Hotfix"], { cwd: root });
  await execFileAsync("git", ["config", "commit.gpgsign", "false"], { cwd: root });
  await writeFile(path.join(root, "app.ts"), "export const value = 1;\n");
  await execFileAsync("git", ["add", "app.ts"], { cwd: root });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: root });
  await writeFile(path.join(root, "app.ts"), "export const value = 2;\n");
}

test("symlink to .env is rejected for reads and writes", async (t) => {
  const f = await workspaceFixture();
  try {
    await writeFile(path.join(f.root, ".env"), "API_KEY=secret\n");
    try {
      await symlink(".env", path.join(f.root, "notes.txt"));
    } catch {
      t.skip("symlink creation is unavailable in this environment");
      return;
    }
    await assert.rejects(f.runtime.readFile("notes.txt"), /sensitive workspace paths/);
    await assert.rejects(f.runtime.writeFile("notes.txt", "API_KEY=pwned\n"), /sensitive workspace paths/);
    assert.equal(await readFile(path.join(f.root, ".env"), "utf8"), "API_KEY=secret\n");
  } finally {
    await rm(f.parent, { recursive: true, force: true });
  }
});

test("symlink to .git/config and .sofia/secrets is rejected", async (t) => {
  const f = await workspaceFixture();
  try {
    await mkdir(path.join(f.root, ".git"), { recursive: true });
    await writeFile(path.join(f.root, ".git", "config"), "[core]\n");
    await mkdir(path.join(f.root, ".sofia", "secrets"), { recursive: true });
    await writeFile(path.join(f.root, ".sofia", "secrets", "token"), "secret-token");
    try {
      await symlink(path.join(".git", "config"), path.join(f.root, "git-config.txt"));
      await symlink(path.join(".sofia", "secrets", "token"), path.join(f.root, "token.txt"));
      await symlink(".git", path.join(f.root, "gitdir"), process.platform === "win32" ? "junction" : "dir");
    } catch {
      t.skip("symlink creation is unavailable in this environment");
      return;
    }
    await assert.rejects(f.runtime.readFile("git-config.txt"), /sensitive workspace paths/);
    await assert.rejects(f.runtime.readFile("token.txt"), /sensitive workspace paths/);
    await assert.rejects(f.runtime.readFile("gitdir/config"), /sensitive workspace paths/);
    await assert.rejects(f.runtime.writeFile("gitdir/hooks-pre-commit", "malicious"), /sensitive workspace paths/);
  } finally {
    await rm(f.parent, { recursive: true, force: true });
  }
});

test("ordinary workspace files remain readable when they are not sensitive", async () => {
  const f = await workspaceFixture();
  try {
    await writeFile(path.join(f.root, "readme.txt"), "hello");
    assert.equal(await f.runtime.readFile("readme.txt"), "hello");
  } finally {
    await rm(f.parent, { recursive: true, force: true });
  }
});

test("git.diff rejects --output, --no-index, and -c while normal diffs still work", async () => {
  const f = await workspaceFixture();
  try {
    await initGitRepo(f.root);
    const diffTool = createBuiltinTools().find((tool) => tool.name === "git.diff");
    const runTool = createBuiltinTools().find((tool) => tool.name === "git.run");
    assert.ok(diffTool);
    assert.ok(runTool);

    for (const args of [
      ["--output", "leak.diff"],
      ["--output=leak.diff"],
      ["--no-index", "/etc/passwd", "app.ts"],
      ["-c", "core.pager=cat"],
      ["--config", "core.pager=cat"],
      ["--git-dir", ".git"],
      ["--work-tree", "."],
      ["--ssh-command", "id"],
      ["--ext-diff"],
      ["--textconv"],
    ]) {
      await assert.rejects(
        f.runtime.git(["diff", ...args]),
        /not allowed by Sofia runtime policy/,
        JSON.stringify(args),
      );
      await assert.rejects(
        diffTool.execute({ args }, { runtime: f.runtime } as never),
        /not allowed by Sofia runtime policy/,
        "git.diff " + JSON.stringify(args),
      );
    }

    await assert.rejects(
      runTool.execute({ args: ["diff", "--output", "out.diff"] }, { runtime: f.runtime } as never),
      /not allowed by Sofia runtime policy/,
    );

    const plain = await f.runtime.git(["diff"]);
    assert.equal(plain.code, 0);
    assert.match(plain.stdout, /value = 2/);

    const stat = await diffTool.execute({ args: ["--stat"] }, { runtime: f.runtime } as never) as { stdout: string; code: number };
    assert.equal(stat.code, 0);
    assert.match(stat.stdout, /app\.ts/);

    const names = await f.runtime.git(["diff", "--name-only"]);
    assert.equal(names.code, 0);
    assert.match(names.stdout, /app\.ts/);

    const cached = await f.runtime.git(["diff", "--cached"]);
    assert.equal(cached.code, 0);

    const staged = await f.runtime.git(["diff", "--staged"]);
    assert.equal(staged.code, 0);

    const unified = await f.runtime.git(["diff", "-U3", "--unified=5", "--", "app.ts"]);
    assert.equal(unified.code, 0);
    assert.match(unified.stdout, /app\.ts/);
  } finally {
    await rm(f.parent, { recursive: true, force: true });
  }
});

test("safeEnv strips NODE_OPTIONS, DATABASE_URL, and SSH_AUTH_SOCK", async () => {
  const names = [
    "NODE_OPTIONS",
    "DATABASE_URL",
    "REDIS_URL",
    "UPSTASH_REDIS_REST_URL",
    "SSH_AUTH_SOCK",
    "PYTHONPATH",
    "LD_PRELOAD",
    "SOFIA_HOTFIX_ALLOWED",
  ] as const;
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  process.env.NODE_OPTIONS = "--require=./inject.js";
  process.env.DATABASE_URL = "postgres://secret";
  process.env.REDIS_URL = "redis://secret";
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.example/secret";
  process.env.SSH_AUTH_SOCK = "/tmp/ssh-agent.sock";
  process.env.PYTHONPATH = "/tmp/pwn";
  process.env.LD_PRELOAD = "/tmp/pwn.so";
  process.env.SOFIA_HOTFIX_ALLOWED = "allowed-value";
  try {
    const env = safeEnv();
    assert.equal(env.NODE_OPTIONS, undefined);
    assert.equal(env.DATABASE_URL, undefined);
    assert.equal(env.REDIS_URL, undefined);
    assert.equal(env.UPSTASH_REDIS_REST_URL, undefined);
    assert.equal(env.SSH_AUTH_SOCK, undefined);
    assert.equal(env.PYTHONPATH, undefined);
    assert.equal(env.LD_PRELOAD, undefined);
    assert.equal(env.SOFIA_HOTFIX_ALLOWED, undefined);
    assert.equal(typeof env.PATH, "string");

    const allowed = safeEnv(["SOFIA_HOTFIX_ALLOWED", "NODE_OPTIONS"]);
    assert.equal(allowed.SOFIA_HOTFIX_ALLOWED, "allowed-value");
    assert.equal(allowed.NODE_OPTIONS, undefined, "runtime injection variables stay blocked even if allowlisted");

    const f = await workspaceFixture();
    try {
      const result = await f.runtime.run(process.execPath, [
        "-e",
        "process.stdout.write(JSON.stringify({nodeOptions:process.env.NODE_OPTIONS??null,databaseUrl:process.env.DATABASE_URL??null,sshAuthSock:process.env.SSH_AUTH_SOCK??null,path:!!process.env.PATH}))",
      ]);
      assert.equal(result.code, 0);
      const child = JSON.parse(result.stdout) as {
        nodeOptions: string | null;
        databaseUrl: string | null;
        sshAuthSock: string | null;
        path: boolean;
      };
      assert.equal(child.nodeOptions, null);
      assert.equal(child.databaseUrl, null);
      assert.equal(child.sshAuthSock, null);
      assert.equal(child.path, true);
    } finally {
      await rm(f.parent, { recursive: true, force: true });
    }
  } finally {
    for (const name of names) {
      const value = previous[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
