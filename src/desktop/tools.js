/*
 * Finding and running the computer's own tools: on a Mac, the login shell's
 * PATH (so Homebrew tools are found), Xcode's toolchain (clangd,
 * sourcekit-lsp, clang-format, swift-format) and MATLAB's checker inside its
 * app; on Windows, PATH with its .exe and .cmd names, and where pip and npm
 * put tools.
 */

import { fs, path, os, childProcess } from "../node";

const WINDOWS = typeof process !== "undefined" && process.platform === "win32";

// Where tools live besides PATH.
function extraDirs(home, windows, env) {
  if (windows) {
    const dirs = [env.APPDATA && path.win32.join(env.APPDATA, "npm"), path.win32.join(home, ".cargo", "bin"), path.win32.join(home, "go", "bin"), path.win32.join(home, ".local", "bin")];
    // pip install --user puts ruff, black and pyright here.
    for (const root of [env.APPDATA && path.win32.join(env.APPDATA, "Python"), env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, "Programs", "Python")]) {
      if (!root) continue;
      let names = [];
      try {
        names = fs.readdirSync(root).filter((n) => /^Python\d+$/i.test(n));
      } catch {
        // no Python there
      }
      for (const n of names.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))) dirs.push(path.win32.join(root, n, "Scripts"));
    }
    return dirs.filter(Boolean);
  }
  return ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", `${home}/.local/bin`, `${home}/.cargo/bin`, `${home}/go/bin`, `${home}/.npm-global/bin`];
}

// Windows calls it Path; a copied environment can have both.
function pathKey(env) {
  return Object.keys(env).find((k) => k.toUpperCase() === "PATH") || "PATH";
}

// The names a tool can have on disk: on Windows, with each of PATHEXT's
// endings (an npm tool's file without one is a shell script Windows can't run).
function fileNames(name, windows, env) {
  if (!windows || /\.(exe|cmd|bat|com)$/i.test(name)) return [name];
  const exts = (env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((e) => e.trim().toLowerCase())
    .filter((e) => [".exe", ".cmd", ".bat", ".com"].includes(e));
  return [".exe", ".cmd", ".bat", ".com"].filter((e) => exts.includes(e)).map((e) => name + e);
}

// cmd.exe runs .cmd and .bat files; Node won't start them directly.
function needsShell(file, windows = WINDOWS) {
  return windows && /\.(cmd|bat)$/i.test(file);
}

// A command line for cmd.exe: each part in double quotes.
function cmdLine(file, args) {
  return [file, ...args].map((a) => `"${String(a).replace(/"/g, '""')}"`).join(" ");
}

// Start a tool: no console window on Windows, and .cmd tools through cmd.exe.
function spawnTool(file, args, options, windows = WINDOWS) {
  const o = Object.assign({ stdio: ["pipe", "pipe", "pipe"] }, options, { windowsHide: true });
  if (needsShell(file, windows)) return childProcess.spawn(cmdLine(file, args), [], Object.assign(o, { shell: true }));
  return childProcess.spawn(file, args, o);
}

// Stop a tool; on Windows the whole tree, since a .cmd tool runs under cmd.exe.
function killTool(child, windows = WINDOWS) {
  if (!child) return;
  if (windows && child.pid) {
    try {
      childProcess.execFile("taskkill", ["/T", "/F", "/PID", String(child.pid)], { windowsHide: true }, () => {});
    } catch {
      // fall back to killing what we started
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // it has already exited
  }
}

class Tools {
  constructor({ windows = WINDOWS, env = process.env } = {}) {
    this.windows = windows;
    this.sysEnv = env;
    const home = os.homedir();
    const sep = windows ? ";" : ":";
    this.sep = sep;
    const own = (env[pathKey(env)] || "").split(sep);
    this.path = [...new Set([...own, ...extraDirs(home, windows, env)].filter(Boolean))].join(sep);
    this.found = new Map(); // name -> path or null
    // The real path: Windows' temp folder can be a short name (C:\Users\KRISHN~1\…),
    // and language servers report files under the long one.
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), "tahoe-code-"));
    if (windows) {
      try {
        this.dir = fs.realpathSync.native(this.dir);
      } catch {
        // keep the name as it is
      }
    }
    this.ready = windows
      ? Promise.resolve()
      : new Promise((resolve) => {
          const shell = env.SHELL || "/bin/zsh";
          childProcess.execFile(shell, ["-l", "-c", 'printf "%s" "$PATH"'], { timeout: 6000 }, (error, stdout) => {
            if (!error && stdout) this.path = [...new Set([...stdout.trim().split(":"), ...this.path.split(":")])].join(":");
            resolve();
          });
        });
  }

  env(extra = {}) {
    const env = Object.assign({}, process.env);
    for (const k of Object.keys(env)) if (k.toUpperCase() === "PATH") delete env[k];
    // Python tools on Windows read and write the console's code page otherwise.
    if (this.windows) env.PYTHONIOENCODING = "utf-8";
    return Object.assign(env, { PATH: this.path, NO_COLOR: "1", TERM: "dumb" }, extra);
  }

  // A tool's full path, or null: PATH first, then Xcode, then known app folders.
  async which(name) {
    if (this.found.has(name)) return this.found.get(name);
    await this.ready;
    let where = null;
    search: for (const dir of this.path.split(this.sep)) {
      for (const file of fileNames(name, this.windows, this.sysEnv)) {
        const p = path.join(dir, file);
        try {
          fs.accessSync(p, fs.constants.X_OK);
          if (this.windows && !fs.statSync(p).isFile()) continue;
          where = p;
          break search;
        } catch {
          // not there; try the next place
        }
      }
    }
    if (!where && !this.windows && process.platform === "darwin" && ["clangd", "sourcekit-lsp", "clang-format", "swift-format", "clang", "clang++", "swiftc"].includes(name)) {
      where = await new Promise((resolve) => childProcess.execFile("/usr/bin/xcrun", ["--find", name], { timeout: 8000 }, (e, out) => resolve(!e && out.trim() ? out.trim() : null)));
    }
    if (!where && name === "mlint") where = matlabTool("mlint", this.windows);
    this.found.set(name, where);
    return where;
  }

  // Python 3, as [command, ...its first arguments], or null. On Windows,
  // python3 is often the Microsoft Store's placeholder (exit code 9009), so
  // py -3, python and python3 are each tried until one runs.
  async python() {
    if (this.found.has(" python")) return this.found.get(" python");
    let found = null;
    if (!this.windows) {
      const py = (await this.which("python3")) || "/usr/bin/python3";
      found = [py];
    } else {
      for (const [name, pre] of [["py", ["-3"]], ["python", []], ["python3", []]]) {
        const file = await this.which(name);
        if (!file) continue;
        const r = await this.run(file, [...pre, "-c", "import sys; print(sys.version_info[0])"], { timeout: 6000 });
        if (r.code === 0 && r.stdout.trim() === "3") {
          found = [file, ...pre];
          break;
        }
      }
    }
    this.found.set(" python", found);
    return found;
  }

  // bash for checking shell blocks, or null. On Windows, Git's bash: the one in
  // System32 starts WSL, which may have no Linux installed.
  async bash() {
    if (!this.windows) return (await this.which("bash")) || "/bin/bash";
    for (const root of [this.sysEnv.ProgramFiles, this.sysEnv.ProgramW6432, this.sysEnv.LOCALAPPDATA && path.join(this.sysEnv.LOCALAPPDATA, "Programs")].filter(Boolean)) {
      const p = path.join(root, "Git", "bin", "bash.exe");
      if (fs.existsSync(p)) return p;
    }
    const found = await this.which("bash");
    return found && !/[\\/]system32[\\/]/i.test(found) ? found : null;
  }

  // Run a tool with optional stdin; resolves { code, stdout, stderr, timedOut }.
  run(file, args, { input, cwd, timeout = 8000, env } = {}) {
    return new Promise((resolve) => {
      let child;
      try {
        child = spawnTool(file, args, { cwd: cwd || this.dir, env: env || this.env() }, this.windows);
      } catch (e) {
        resolve({ code: -1, stdout: "", stderr: String(e.message || e) });
        return;
      }
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const timer = window.setTimeout(() => {
        timedOut = true;
        killTool(child, this.windows);
      }, timeout);
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("error", (e) => {
        window.clearTimeout(timer);
        resolve({ code: -1, stdout, stderr: stderr + String(e.message || e) });
      });
      child.on("close", (code) => {
        window.clearTimeout(timer);
        // Windows tools end lines with \r\n; the parsers and the editor want \n.
        if (this.windows) [stdout, stderr] = [stdout, stderr].map((x) => x.replace(/\r\n/g, "\n"));
        resolve({ code, stdout, stderr, timedOut });
      });
      if (input != null) child.stdin.end(input);
      else child.stdin.end();
    });
  }

  // A scratch file for a tool that only reads files.
  scratch(name, text) {
    const file = path.join(this.dir, name);
    fs.writeFileSync(file, text);
    return file;
  }

  stop() {
    fs.promises.rm(this.dir, { recursive: true, force: true }).catch(() => {});
  }
}

// MATLAB keeps its tools inside the app; the newest one wins.
function matlabTool(name, windows = WINDOWS) {
  if (windows) {
    for (const root of [process.env.ProgramFiles || "C:\\Program Files", process.env.ProgramW6432].filter(Boolean)) {
      let releases = [];
      try {
        releases = fs.readdirSync(path.join(root, "MATLAB")).filter((n) => /^R\d{4}[ab]$/.test(n)).sort().reverse();
      } catch {
        // no MATLAB here
      }
      for (const r of releases) {
        const p = path.join(root, "MATLAB", r, "bin", "win64", `${name}.exe`);
        if (fs.existsSync(p)) return p;
      }
    }
    return null;
  }
  for (const root of ["/Applications", path.join(os.homedir(), "Applications")]) {
    let apps = [];
    try {
      apps = fs.readdirSync(root).filter((n) => /^MATLAB_R\d{4}[ab]\.app$/.test(n)).sort().reverse();
    } catch {
      // no Applications folder here
    }
    for (const app of apps) {
      const p = path.join(root, app, "bin", process.arch === "arm64" ? "maca64" : "maci64", name);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

function matlabRoot() {
  const mlint = matlabTool("mlint");
  return mlint ? path.resolve(path.dirname(mlint), "..", "..") : null;
}

export { Tools, matlabTool, matlabRoot, spawnTool, killTool, cmdLine, fileNames, needsShell };
