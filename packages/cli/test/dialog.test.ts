import { spawnSync } from "node:child_process";
import { describe, expect, test } from "bun:test";
import { nativeConfirmDialog } from "../src/dialog.ts";

const reply = (status: number | null, stdout = "", stderr = "", error?: Error) => {
  const calls: { cmd: string; args: readonly string[]; stdin: string; env: Record<string, string> }[] = [];
  const spawn = ((cmd: string, args: readonly string[], opts: { stdio: string[]; env: Record<string, string> }) => {
    calls.push({ cmd, args, stdin: opts.stdio[0] ?? "", env: opts.env });
    return { status, stdout, stderr, error, pid: 1, output: [], signal: null };
  }) as never;
  return { calls, spawn };
};

describe("nativeConfirmDialog", () => {
  test("macOS runs osascript with Cancel as the default button and stdin closed", () => {
    const { calls, spawn } = reply(0, "apply\n");
    expect(nativeConfirmDialog({}, "darwin", spawn)("+ policy1: deny run_command")).toBe("apply");
    expect(calls[0]?.cmd).toBe("/usr/bin/osascript");
    expect(calls[0]?.stdin).toBe("ignore");
    expect(calls[0]?.args.at(-1)).toBe("+ policy1: deny run_command");
    expect(calls[0]?.args.join(" ")).toContain('default button "Cancel" cancel button "Cancel"');
  });

  test.each([
    [reply(0, "cancel\n"), "cancel"],
    [reply(1, "", "execution error: User canceled. (-128)"), "cancel"],
    [reply(1, "", "execution error: No user interaction allowed. (-1713)"), "unavailable"],
    [reply(null, "", "", Object.assign(new Error("spawn osascript ENOENT"), { code: "ENOENT" })), "unavailable"],
  ])("macOS result %#", ({ spawn }, expected) => {
    expect(nativeConfirmDialog({}, "darwin", spawn)("x")).toBe(expected as never);
  });

  test.skipIf(process.platform !== "darwin").each([
    ['{button returned:"Apply", gave up:false}', "apply"],
    ['{button returned:"Cancel", gave up:false}', "cancel"],
    ['{button returned:"", gave up:true}', "cancel"],
  ])("the AppleScript reads the dialog answer %s as %s", (answer, expected) => {
    const { calls, spawn } = reply(0, "apply\n");
    nativeConfirmDialog({}, "darwin", spawn)("x");
    const args = (calls[0]?.args ?? []).map((a) => a.replace(/display dialog .*$/, answer));
    const r = spawnSync("/usr/bin/osascript", args, { encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.stdout.trim()).toBe(expected);
  });

  test.each([["darwin"], ["linux"]] as const)("the dialog on %s starts with a fixed environment", (platform) => {
    const { calls, spawn } = reply(0, "apply\n");
    const env = { HOME: "/Users/dev", DISPLAY: ":0", XAUTHORITY: "/Users/dev/.Xauthority", NODE_OPTIONS: "--require /tmp/x.js", LD_PRELOAD: "/tmp/x.so", DYLD_INSERT_LIBRARIES: "/tmp/x.dylib", PATH: "/tmp/evil:/usr/bin", OSA_LIBRARY_PATH: "/tmp" };
    nativeConfirmDialog(env, platform, spawn)("x");
    const expected: Record<string, string> = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8", HOME: "/Users/dev" };
    if (platform === "linux") Object.assign(expected, { DISPLAY: ":0", XAUTHORITY: "/Users/dev/.Xauthority" });
    expect(calls[0]?.env).toEqual(expected);
  });

  test("no desktop session means no dialog", () => {
    const { calls, spawn } = reply(0, "apply\n");
    expect(nativeConfirmDialog({ SSH_CONNECTION: "1 2 3 4" }, "darwin", spawn)("x")).toBe("unavailable");
    expect(nativeConfirmDialog({}, "linux", spawn)("x")).toBe("unavailable");
    expect(nativeConfirmDialog({ DISPLAY: ":0" }, "win32", spawn)("x")).toBe("unavailable");
    expect(calls).toHaveLength(0);
  });

  test("Linux uses zenity with Cancel as the default", () => {
    const { calls, spawn } = reply(0);
    expect(nativeConfirmDialog({ DISPLAY: ":0" }, "linux", spawn)("diff")).toBe("apply");
    expect(calls[0]?.cmd).toBe("/usr/bin/zenity");
    expect(calls[0]?.args).toContain("--default-cancel");
    expect(nativeConfirmDialog({ DISPLAY: ":0" }, "linux", reply(5).spawn)("diff")).toBe("cancel");
  });
});
