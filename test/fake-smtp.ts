import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createTlsServer, TLSSocket } from "node:tls";

type Mail = { from: string; to: string[]; data: string };

async function certificate() {
  const dir = mkdtempSync(join(tmpdir(), "paws-smtp-"));
  const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
  const made = Bun.spawn(
    [
      ...["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key],
      ...["-out", cert, "-days", "2", "-subj", "/CN=localhost"],
      ...["-addext", "subjectAltName=DNS:localhost"],
    ],
    { stdout: "ignore", stderr: "ignore" },
  );
  if ((await made.exited) !== 0) throw new Error("openssl could not make a certificate.");
  const pair = { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
  rmSync(dir, { recursive: true });
  return pair;
}

export async function fakeSmtp(login: { user: string; password: string }) {
  const pair = await certificate();
  const state = {
    mails: [] as Mail[],
    plainCommands: [] as string[],
    auth: "PLAIN LOGIN",
    starttls: true,
    silent: false,
    confirm: true,
    refuse: null as RegExp | null,
    onMail: async () => {},
  };
  const sockets = new Set<Socket>();
  const base64 = (text: string) => Buffer.from(text).toString("base64");

  function serve(socket: Socket, secure: boolean, greet: boolean) {
    sockets.add(socket);
    socket.on("error", () => {});
    const say = (line: string) => void socket.write(`${line}\r\n`);
    let buffer = "";
    let mail: Mail = { from: "", to: [], data: "" };
    let expect: "command" | "user" | "password" | "data" = "command";
    let signedIn = false;
    if (greet && !state.silent) say("220 mail ready");

    async function handle(line: string) {
      if (expect === "data") {
        if (line !== ".") return void (mail.data += `${line}\r\n`);
        state.mails.push(mail);
        expect = "command";
        return state.confirm ? say("250 queued") : void socket.destroy();
      }
      if (expect !== "command") {
        const right = line === base64(login[expect]);
        if (expect === "user") {
          expect = "password";
          return say("334 UGFzc3dvcmQ6");
        }
        expect = "command";
        signedIn = right;
        return say(right ? "235 welcome" : `535 wrong login for ${login.user}`);
      }
      if (!secure) state.plainCommands.push(line);
      if (state.refuse?.test(line)) return say(`550 no ${line}`);
      if (line.startsWith("EHLO")) {
        const offers = secure ? [`AUTH ${state.auth}`] : state.starttls ? ["STARTTLS"] : [];
        say("250-localhost");
        for (const offer of offers) say(`250-${offer}`);
        return say("250 8BITMIME");
      }
      if (line === "STARTTLS" && !secure && state.starttls) {
        say("220 go");
        socket.removeAllListeners("data");
        return serve(new TLSSocket(socket, { isServer: true, ...pair }), true, false);
      }
      if (line.startsWith("AUTH PLAIN") && secure) {
        signedIn = line === `AUTH PLAIN ${base64(`\0${login.user}\0${login.password}`)}`;
        return say(signedIn ? "235 welcome" : `535 wrong login for ${login.user}`);
      }
      if (line === "AUTH LOGIN" && secure) {
        expect = "user";
        return say("334 VXNlcm5hbWU6");
      }
      if (!signedIn) return say("530 sign in first");
      if (line.startsWith("MAIL FROM:")) {
        await state.onMail();
        mail = { from: line.slice(10), to: [], data: "" };
        return say("250 ok");
      }
      if (line.startsWith("RCPT TO:")) {
        mail.to.push(line.slice(8));
        return say("250 ok");
      }
      if (line === "DATA") {
        expect = "data";
        return say("354 go on");
      }
      if (line === "QUIT") return void socket.end("221 bye\r\n");
      return say("500 unknown");
    }

    socket.on("data", (chunk) => {
      if (state.silent) return;
      buffer += String(chunk);
      const lines = buffer.split("\r\n");
      buffer = lines.pop()!;
      void (async () => {
        for (const line of lines) await handle(line);
      })();
    });
  }

  const starttls = createServer((socket) => serve(socket, false, true));
  const direct = createTlsServer(pair, (socket) => serve(socket, true, true));
  const listen = (server: typeof starttls) =>
    new Promise<number>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)),
    );
  return {
    state,
    ca: pair.cert,
    port: await listen(starttls),
    directPort: await listen(direct),
    close() {
      for (const socket of sockets) socket.destroy();
      starttls.close();
      direct.close();
    },
  };
}
