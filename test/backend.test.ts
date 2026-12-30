import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EgoBrowserCliBackend, type ScriptRunInput } from "../src/backend.js";
import { ProtocolError, createSessionId, parsePageId } from "../src/protocol.js";

describe("EgoBrowserCliBackend", () => {
  it("invokes ego-browser nodejs with JSON-escaped arguments and parses sentinel output", async () => {
    const calls: ScriptRunInput[] = [];
    const backend = new EgoBrowserCliBackend({
      command: "ego-browser-test",
      serverName: "work-1",
      runner: async (input) => {
        calls.push(input);
        return {
          stdout: [
            "some browser log chatter",
            '__EGO_MCP_RESULT__:{"initialPage":{"pageId":"p1","url":"about:blank","title":"New"}}',
            "p1 (agent) about:blank",
          ].join("\n"),
          stderr: "",
          exitCode: 0,
        };
      },
    });

    const sid = createSessionId();
    const res = await backend.createSession({ sessionId: sid, name: 'team "quoted"\nspace' });

    assert.equal(res.initialPage.pageId, "p1");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.command, "ego-browser-test");
    assert.deepEqual(calls[0]?.args, ["--ego-server-name=work-1", "nodejs"]);
    assert.match(calls[0]?.script ?? "", /createTaskSpace\("team \\"quoted\\"\\nspace"\)/);
  });

  it("treats an empty EGO_BROWSER_BIN as unset and honors a set one", async () => {
    const before = process.env["EGO_BROWSER_BIN"];
    try {
      for (const [value, expected] of [
        ["", "ego-browser"],
        ["/opt/ego-browser", "/opt/ego-browser"],
      ] as const) {
        process.env["EGO_BROWSER_BIN"] = value;
        let command = "";
        const backend = new EgoBrowserCliBackend({
          runner: async (input) => {
            command = input.command;
            return { stdout: '__EGO_MCP_RESULT__:{"ok":true}', stderr: "", exitCode: 0 };
          },
        });
        await backend.closeSession({ sessionId: createSessionId(), name: "s1" });
        assert.equal(command, expected);
      }
    } finally {
      if (before === undefined) {
        delete process.env["EGO_BROWSER_BIN"];
      } else {
        process.env["EGO_BROWSER_BIN"] = before;
      }
    }
  });

  it("normalizes Windows screenshot paths and rejects invalid server names", async () => {
    assert.throws(
      () => new EgoBrowserCliBackend({ serverName: "bad name!" }),
      (err: unknown) => err instanceof ProtocolError && err.code === "INVALID_REQUEST",
    );

    let capturedScript = "";
    const backend = new EgoBrowserCliBackend({
      runner: async (input) => {
        capturedScript = input.script;
        return {
          stdout:
            '__EGO_MCP_RESULT__:{"data":"iVBORw0KGgo=","path":"C:/temp/shot.png","mimeType":"image/png","sizeBytes":512}',
          stderr: "",
          exitCode: 0,
        };
      },
    });

    const shot = await backend.screenshot({
      sessionId: createSessionId(),
      name: "s1",
      pageId: parsePageId("p1"),
      outputPath: "C:\\temp\\shot.png",
    });

    assert.equal(shot.sizeBytes, 512);
    assert.equal(shot.data, "iVBORw0KGgo=");
    assert.equal(shot.path, "C:/temp/shot.png");
    assert.match(capturedScript, /"C:\/temp\/shot\.png"/);
    assert.match(capturedScript, /const keepFile = true;/);
  });

  describe("screenshot at a width", () => {
    const PNG = Buffer.from("fake png");

    /** Runs the generated script against a page that is 1280 wide and scrolled to 700. */
    async function shoot(options: { width?: number; top?: number }, failCapture = false) {
      const calls: string[] = [];
      const metrics: unknown[] = [];
      let scrollY = 700;
      const page = {
        cdp: async (method: string, params?: unknown) => {
          calls.push(method);
          if (method === "Emulation.setDeviceMetricsOverride") metrics.push(params);
          if (method === "Page.captureScreenshot") {
            if (failCapture) throw new Error("capture failed");
            calls.push(`captured at ${scrollY}`);
            return { data: PNG.toString("base64") };
          }
          return {};
        },
        evaluate: async (_fn: unknown, top?: number) => {
          if (top === undefined) return scrollY;
          scrollY = top;
          return 5000;
        },
        screenshot: async () => {
          throw new Error("page.screenshot() must not be used at a width");
        },
      };
      const backend = new EgoBrowserCliBackend({
        runner: async ({ script }) => {
          const lines: string[] = [];
          const AsyncFunction = (async () => {}).constructor as new (
            ...args: string[]
          ) => (...args: unknown[]) => Promise<void>;
          await new AsyncFunction("useTaskSpace", "console", script)(
            async () => ({ page: () => page }),
            { log: (line: string) => lines.push(line) },
          );
          return { stdout: lines.join("\n"), stderr: "", exitCode: 0 };
        },
      });
      const shot = await backend
        .screenshot({ sessionId: createSessionId(), name: "s1", pageId: parsePageId("p1"), ...options })
        .catch((error: unknown) => error as Error);
      return { shot, calls, metrics, scrollY: () => scrollY };
    }

    it("captures a phone layout from `top` and reports the page height", async () => {
      const { shot, calls, metrics } = await shoot({ width: 390, top: 1600 });
      assert.ok(!(shot instanceof Error), String(shot));
      assert.equal(shot.data, PNG.toString("base64"));
      assert.equal(shot.pageHeight, 5000);
      assert.deepEqual(metrics, [{ width: 390, height: 900, deviceScaleFactor: 2, mobile: true }]);
      assert.ok(calls.includes("captured at 1600"));
    });

    it("captures a desktop layout without phone emulation, from the top by default", async () => {
      const { calls, metrics } = await shoot({ width: 1200 });
      assert.deepEqual(metrics, [{ width: 1200, height: 900, deviceScaleFactor: 1, mobile: false }]);
      assert.ok(calls.includes("captured at 0"));
    });

    it("gives the page its own size and place back, also after a failure", async () => {
      for (const failCapture of [false, true]) {
        const { shot, calls, scrollY } = await shoot({ width: 390 }, failCapture);
        assert.equal(shot instanceof Error, failCapture);
        assert.ok(
          calls.lastIndexOf("Emulation.clearDeviceMetricsOverride") > calls.indexOf("Page.captureScreenshot"),
        );
        assert.equal(scrollY(), 700);
      }
    });
  });

  it("parses sentinel output emitted on stderr when stdout is empty", async () => {
    const backend = new EgoBrowserCliBackend({
      runner: async () => ({
        stdout: "",
        stderr: '__EGO_MCP_RESULT__:{"initialPage":{"pageId":"p1","url":"chrome://newtab/","title":"New Tab"}}\r\n',
        exitCode: 0,
      }),
    });

    const res = await backend.createSession({ sessionId: createSessionId(), name: "win-pipe" });
    assert.equal(res.initialPage.pageId, "p1");
    assert.equal(res.initialPage.url, "chrome://newtab/");
  });

  it("generates setInputFiles and waitForFileChooser upload scripts", async () => {
    const scripts: string[] = [];
    const backend = new EgoBrowserCliBackend({
      runner: async (input) => {
        scripts.push(input.script);
        return { stdout: '__EGO_MCP_RESULT__:{"ok":true}', stderr: "", exitCode: 0 };
      },
    });
    const sid = createSessionId();
    const pid = parsePageId("p1");

    await backend.upload({
      sessionId: sid,
      name: "s1",
      pageId: pid,
      target: "input[type=file]",
      stagedFilePath: "C:\\temp\\report.pdf",
      mode: "input",
    });
    await backend.upload({
      sessionId: sid,
      name: "s1",
      pageId: pid,
      target: "button.upload",
      stagedFilePath: "C:\\temp\\report.pdf",
      mode: "chooser",
    });

    assert.match(scripts[0] ?? "", /page\.setInputFiles\("input\[type=file\]", \["C:\/temp\/report\.pdf"\]\)/);
    assert.match(scripts[1] ?? "", /page\.waitForFileChooser/);
    assert.match(scripts[1] ?? "", /chooser\.setFiles\("C:\/temp\/report\.pdf"\)/);
  });

  it("surfaces backend failures as BACKEND_ERROR and malformed results as PROTOCOL_ERROR", async () => {
    const failing = new EgoBrowserCliBackend({
      runner: async () => ({ stdout: "", stderr: "browser crashed", exitCode: 1 }),
    });
    await assert.rejects(
      () => failing.closeSession({ sessionId: createSessionId(), name: "s1" }),
      (err: unknown) => err instanceof ProtocolError && err.code === "BACKEND_ERROR",
    );

    const malformed = new EgoBrowserCliBackend({
      runner: async () => ({
        stdout: '__EGO_MCP_RESULT__:{"wrong":true}',
        stderr: "",
        exitCode: 0,
      }),
    });
    await assert.rejects(
      () => malformed.closeSession({ sessionId: createSessionId(), name: "s1" }),
      (err: unknown) => err instanceof ProtocolError && err.code === "PROTOCOL_ERROR",
    );
  });
});
