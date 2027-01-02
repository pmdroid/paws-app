/* Invariant: Paws packs the text of this function into the program's arguments. So it uses nothing
 * from outside itself, and it stays small.
 */
export async function agent() {
  type Server = { command: string; args: string[]; env: { name: string; value: string }[] };
  type Session = { cwd: string; tools?: Server };
  type Params = {
    cwd: string;
    sessionId: string;
    mcpServers?: Server[];
    prompt: { text?: string }[];
  };
  const sessions = new Map<string, Session>();
  const line = (message: object) => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`;
  const send = (message: object) => void process.stdout.write(line(message));

  const answer = async (method: string, params: Params) => {
    if (method === "initialize")
      return { protocolVersion: 1, agentCapabilities: {}, authMethods: [] };
    if (method === "session/new") {
      const sessionId = crypto.randomUUID();
      sessions.set(sessionId, { cwd: params.cwd, tools: params.mcpServers?.[0] });
      // Why: Paws fails a run whose agent doesn't say which model it used.
      const model = { value: "scripted", name: "Scripted" };
      const option = { id: "model", name: "Model", category: "model", type: "select" };
      const configOptions = [{ ...option, currentValue: model.value, options: [model] }];
      return { sessionId, configOptions };
    }
    const session = sessions.get(params.sessionId);
    if (!session) throw new Error("Unknown session");
    if (method !== "session/prompt") throw new Error("Unknown method");
    const prompt = params.prompt.map((part) => part.text ?? "").join("\n");
    const text = await play(prompt, session).catch((error) => `I stopped: ${error.message}`);
    send({
      method: "session/update",
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      },
    });
    return { stopReason: "end_turn" };
  };

  async function play(prompt: string, session: Session) {
    const [, name = "none", run = ""] = /case: ([a-z-]+)(?: ([a-z0-9]{1,40}))?/.exec(prompt) ?? [];
    if (!["finished", "stuck"].includes(name) || !run)
      throw new Error(`I don't know the case "${name}".`);
    // Why: The file on main then also proves that the agent reached a tool of Paws from the VM.
    if (!session.tools) throw new Error("Paws gave me no tools.");
    const steps = [{ content: "Write the file of this test run", status: "completed" }];
    await callTool(session.tools, "update_plan", { steps });
    const { cwd } = session;
    const file = `runs/${run}.txt`;
    const read = async () =>
      (await Bun.file(`${cwd}/${file}`).exists())
        ? linesOf(await Bun.file(`${cwd}/${file}`).text())
        : [];
    const write = async (lines: string[]) => {
      await Bun.write(`${cwd}/${file}`, [...new Set(lines), ""].join("\n"));
      await git(cwd, "add", file);
    };
    const trailers = [...new Set(prompt.match(/^Co-authored-by: .+$/gm) ?? [])].join("\n");
    const commit = (title: string) =>
      git(...[cwd, "commit", "-q", "-m", title], ...(trailers ? ["-m", trailers] : []));
    const before = await read();

    if (prompt.includes("no longer rebases cleanly")) {
      if (name === "stuck") return "I can't resolve this conflict.";
      await git(cwd, "reset", "-q", "--soft", await git(cwd, "merge-base", "HEAD", "origin/main"));
      await commit(`Add the file of test run ${run}`);
      const main = linesOf(await git(cwd, "show", `origin/main:${file}`));
      // Why: The rebase stops at the conflict, and keeps both sides' lines.
      await git(cwd, "rebase", "-q", "origin/main").catch(() => {});
      await write([...main, ...before]);
      await git(cwd, "-c", "core.editor=true", "rebase", "--continue");
      return `I rebased ${file}.`;
    }

    const wanted = ["update_plan answered"];
    for (const [, asked] of prompt.matchAll(/Please add the line "([a-z ]+)"/g))
      wanted.push(asked!);
    if (prompt.includes("CI failed on the pull request"))
      wanted.push(
        name === "stuck" ? `tried again after ${before.length}` : "fixed the failed check",
      );
    if (wanted.every((one) => before.includes(one))) return `${file} is as it should be.`;
    await write([...before, ...wanted]);
    await commit(
      before.length ? `Change the file of test run ${run}` : `Add the file of test run ${run}`,
    );
    return `I wrote ${file}.`;
  }

  function linesOf(text: string) {
    return text.split("\n").filter(Boolean);
  }

  async function git(cwd: string, ...args: string[]) {
    const child = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    const [code, out, problem] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (code !== 0) throw new Error(`git ${args[0]}: ${problem || out}`);
    return out.trim();
  }

  async function callTool(server: Server, name: string, args: object) {
    const env = Object.fromEntries(server.env.map((entry) => [entry.name, entry.value]));
    const child = Bun.spawn([server.command, ...server.args], {
      env: { PATH: process.env.PATH, ...env },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
    const write = (message: object) => {
      child.stdin.write(line(message));
      child.stdin.flush();
    };
    const clientInfo = { name: "scripted", version: "0.1.0" };
    const start = { protocolVersion: "2024-11-05", capabilities: {}, clientInfo };
    write({ id: 1, method: "initialize", params: start });
    let text = "";
    const decoder = new TextDecoder();
    for await (const bytes of child.stdout) {
      text += decoder.decode(bytes, { stream: true });
      const lines = text.split("\n");
      text = lines.pop()!;
      for (const { id, result, error } of lines.filter(Boolean).map((one) => JSON.parse(one))) {
        if (error) throw new Error(error.message);
        if (id === 1) {
          write({ method: "notifications/initialized" });
          write({ id: 2, method: "tools/call", params: { name, arguments: args } });
        } else if (id === 2) {
          child.stdin.end();
          if (result.isError) throw new Error(result.content?.[0]?.text ?? `${name} failed`);
          return;
        }
      }
    }
    throw new Error(`${name} gave no answer.`);
  }

  for await (const text of console) {
    if (!text.trim()) continue;
    const { id, method, params } = JSON.parse(text);
    if (id === undefined || !method) continue;
    void answer(method, params ?? {}).then(
      (result) => send({ id, result }),
      (error) => send({ id, error: { code: -32_603, message: error.message } }),
    );
  }
}
