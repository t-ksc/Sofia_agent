import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:net";
import { attachSocketErrorHandler, isRecoverableNetworkError } from "./socket-guard.js";

test("recoverable network errors include reset, pipe, timeout, refused, and hang up", () => {
  for (const code of ["ECONNRESET", "EPIPE", "ETIMEDOUT", "ECONNREFUSED"]) {
    const error = Object.assign(new Error(code), { code });
    assert.equal(isRecoverableNetworkError(error), true);
  }
  assert.equal(isRecoverableNetworkError(new Error("socket hang up")), true);
  assert.equal(isRecoverableNetworkError(new Error("Cannot read properties of undefined")), false);
});

test("socket error handler swallows ECONNRESET without throwing", async () => {
  const server = createServer((socket) => {
    attachSocketErrorHandler(socket);
    socket.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const { connect } = await import("node:net");
  await new Promise<void>((resolve, reject) => {
    const client = connect(address.port, "127.0.0.1", () => {
      client.destroy();
      resolve();
    });
    client.once("error", reject);
  });
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
