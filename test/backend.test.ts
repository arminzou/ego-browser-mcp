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
      stagedFilePath: "C:\\temp\\resume.pdf",
      mode: "input",
    });
    await backend.upload({
      sessionId: sid,
      name: "s1",
      pageId: pid,
      target: "button.upload",
      stagedFilePath: "C:\\temp\\resume.pdf",
      mode: "chooser",
    });

    assert.match(scripts[0] ?? "", /page\.setInputFiles\("input\[type=file\]", \["C:\/temp\/resume\.pdf"\]\)/);
    assert.match(scripts[1] ?? "", /page\.waitForFileChooser/);
    assert.match(scripts[1] ?? "", /chooser\.setFiles\("C:\/temp\/resume\.pdf"\)/);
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
