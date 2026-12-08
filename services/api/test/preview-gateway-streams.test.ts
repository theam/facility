import { type ClientRequest, createServer, request, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const gatewayModule = new URL("../../../runner/facility-preview-gateway.mjs", import.meta.url).href;
const { createPreviewGateway } = await import(gatewayModule);
const secret = "s".repeat(40);
const headers = { "x-facility-preview-token": secret };

let received = 0;
let closed = 0;
const backend = createServer((incoming, response) => {
  received++;
  incoming.socket.on("close", () => {
    closed++;
  });
  if (incoming.url === "/long-poll") return;
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.write("data: ready\n\n");
  if (incoming.url === "/crash") {
    setTimeout(() => incoming.socket.destroy(), 50);
    return;
  }
  const ticks = setInterval(() => response.write("data: tick\n\n"), 50);
  incoming.socket.on("close", () => clearInterval(ticks));
});
let gateway: Server;
let port = 0;
const browsers: ClientRequest[] = [];

function listen(server: Server) {
  return new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)),
  );
}

function browse(path: string) {
  const browser = request({ host: "127.0.0.1", port, path, headers });
  browser.on("error", () => undefined);
  browsers.push(browser);
  return browser;
}

describe("preview gateway stream termination", () => {
  beforeAll(async () => {
    gateway = createPreviewGateway({ target: await listen(backend), secret });
    port = await listen(gateway);
  });
  afterAll(() => {
    for (const browser of browsers) browser.destroy();
    gateway.closeAllConnections();
    gateway.close();
    backend.closeAllConnections();
    backend.close();
  });

  it("fails the browser's stream when the application dies mid-stream", async () => {
    const outcome = await new Promise<string>((resolve) => {
      const timer = setTimeout(() => resolve("still open"), 3_000);
      browse("/crash")
        .on("response", (response) => {
          response.resume();
          response.on("close", () => {
            clearTimeout(timer);
            resolve(response.complete ? "complete" : "aborted");
          });
        })
        .end();
    });
    expect(outcome).toBe("aborted");
  });

  it("closes the application's connection when the browser leaves a stream", async () => {
    const before = closed;
    await new Promise<void>((resolve) => {
      const browser = browse("/events");
      browser
        .on("response", (response) =>
          response.once("data", () => {
            browser.destroy();
            resolve();
          }),
        )
        .end();
    });
    await vi.waitFor(() => expect(closed).toBeGreaterThan(before), { timeout: 2_000 });
  });

  it("closes the application's connection when the browser leaves before it answers", async () => {
    const [receivedBefore, closedBefore] = [received, closed];
    const browser = browse("/long-poll");
    browser.end();
    await vi.waitFor(() => expect(received).toBeGreaterThan(receivedBefore));
    browser.destroy();
    await vi.waitFor(() => expect(closed).toBeGreaterThan(closedBefore), { timeout: 2_000 });
  });
});
