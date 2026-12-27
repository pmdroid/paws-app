import { lookup } from "node:dns/promises";
import { connect, isIP, type Socket } from "node:net";
import { connect as connectTls, type TLSSocket } from "node:tls";
import { publicAddress } from "../public-address";
import { abortable } from "../workspace-webhooks";

export type SmtpServer = { host: string; port: number; user: string; password: string };
export type SmtpMessage = { from: string; to: readonly string[]; data: string };
export type SmtpOptions = {
  /* Why: Tests trust the certificate of their own server with it. */
  ca?: string | undefined;
  /* Why: Tests can't listen on the usual port. */
  directPort?: number | undefined;
  publicOnly?: boolean;
  signal?: AbortSignal;
  beforeSend?: () => Promise<boolean>;
};

// Invariant: It ends before the lease of the outbox does.
const TIMEOUT_MS = 25_000;
const MAX_REPLY = 64 * 1024;
const UNREACHABLE = "The mail server could not be reached over TLS.";
export class UnconfirmedEmail extends Error {}
class NoReply extends Error {}
const base64 = (text: string) => Buffer.from(text).toString("base64");

/* Security: Errors carry the reply code alone. A reply can repeat the user name or an address. */
function conversation(socket: Socket) {
  let text = "";
  let ended = false;
  let wake = () => {};
  const end = () => {
    ended = true;
    wake();
  };
  socket.on("error", end).on("close", end);
  socket.on("data", (chunk) => {
    text += String(chunk);
    if (text.length > MAX_REPLY) socket.destroy();
    wake();
  });
  return async (command: string | null, expected: 2 | 3, refused: string) => {
    if (command !== null) socket.write(`${command}\r\n`);
    for (;;) {
      const reply = /^(?:\d{3}-[^\n]*\n)*(\d{3})(?: [^\n]*)?\r?\n/.exec(text);
      if (reply) {
        text = text.slice(reply[0].length);
        if (reply[1]![0] === String(expected)) return reply[0];
        throw new Error(`${refused} (code ${reply[1]}).`);
      }
      if (ended) throw new NoReply(UNREACHABLE);
      await new Promise<void>((resolve) => (wake = resolve));
    }
  };
}

function verified(socket: TLSSocket) {
  return new Promise<void>((resolve, reject) => {
    const failed = () => reject(new Error(UNREACHABLE));
    socket.once("secureConnect", resolve).once("error", failed).once("close", failed);
  });
}

/* Security: The connection goes to the address that was checked, so a second lookup can't change it. */
async function publicHost(host: string, signal: AbortSignal) {
  const found = await abortable(lookup(host, { all: true }), signal).catch(() => []);
  if (!found[0] || !found.every(publicAddress))
    throw new Error("The mail server could not be reached at a public address.");
  return found[0].address;
}

/* Security: The password and the message only go over a verified TLS connection. Port 465 starts
 * with TLS, and on any other port a server without STARTTLS is refused.
 */
export async function sendSmtp(server: SmtpServer, message: SmtpMessage, options: SmtpOptions) {
  const { host, port, user, password } = server;
  const deadline = AbortSignal.timeout(TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  signal.throwIfAborted();
  const address = options.publicOnly ? await publicHost(host, signal) : host;
  signal.throwIfAborted();
  const plain = port === (options.directPort ?? 465) ? null : connect({ host: address, port });
  let socket: Socket | null = plain;
  const stop = () => socket?.destroy();
  signal.addEventListener("abort", stop, { once: true });
  try {
    if (plain) {
      const ask = conversation(plain);
      await ask(null, 2, "The mail server refused the connection");
      await ask("EHLO [127.0.0.1]", 2, "The mail server refused the connection");
      await ask("STARTTLS", 2, "The mail server doesn't offer TLS");
      plain.removeAllListeners("data");
    }
    signal.throwIfAborted();
    const encrypted = connectTls({
      ...{ host: address, port, ca: options.ca },
      ...(isIP(host) ? {} : { servername: host }),
      ...(plain && { socket: plain }),
    });
    socket = encrypted;
    await verified(encrypted);
    const ask = conversation(encrypted);
    if (!plain) await ask(null, 2, "The mail server refused the connection");
    const offers = await ask("EHLO [127.0.0.1]", 2, "The mail server refused the connection");
    const refused = "The mail server refused the user name or password";
    if (/^250[ -]AUTH .*\bPLAIN\b/im.test(offers))
      await ask(`AUTH PLAIN ${base64(`\0${user}\0${password}`)}`, 2, refused);
    else {
      await ask("AUTH LOGIN", 3, refused);
      await ask(base64(user), 3, refused);
      await ask(base64(password), 2, refused);
    }
    await ask(`MAIL FROM:<${message.from}>`, 2, "The mail server refused the sender");
    let accepted = 0;
    let error: unknown;
    for (const to of message.to)
      await ask(`RCPT TO:<${to}>`, 2, "The mail server refused a recipient").then(
        () => accepted++,
        (cause) => (error = cause),
      );
    if (accepted === 0) throw error;
    if (options.beforeSend && !(await options.beforeSend()))
      throw new Error("The email is no longer current.");
    await ask("DATA", 3, "The mail server refused the message");
    await ask(`${message.data}\r\n.`, 2, "The mail server refused the message").catch((cause) => {
      throw cause instanceof NoReply
        ? new UnconfirmedEmail("The mail server took the email but didn't confirm it.")
        : cause;
    });
    encrypted.end("QUIT\r\n", stop);
    return message.to.length - accepted;
  } finally {
    signal.removeEventListener("abort", stop);
    if (!socket?.writableEnded) stop();
  }
}
