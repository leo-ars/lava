import { z } from "zod";

export type Command = (
  method: string,
  params?: Record<string, unknown>,
) => Promise<unknown>;

function channel(socket: WebSocket): Command {
  let next = 0;
  return (method, params = {}) =>
    new Promise<unknown>((resolve, reject) => {
      const id = ++next;
      const cleanup = () => {
        clearTimeout(timer);
        socket.removeEventListener("message", receive);
        socket.removeEventListener("close", fail);
        socket.removeEventListener("error", fail);
      };
      const fail = () => {
        cleanup();
        reject(new Error("Browser operation unavailable"));
      };
      const receive = (event: MessageEvent) => {
        try {
          const message = z
            .object({
              id: z.number().optional(),
              result: z.unknown().optional(),
              error: z.unknown().optional(),
            })
            .parse(JSON.parse(String(event.data)));
          if (message.id !== id) {
            return;
          }
          if (message.error) {
            fail();
            return;
          }
          cleanup();
          resolve(message.result);
        } catch {
          fail();
        }
      };
      const timer = setTimeout(fail, 6000);
      socket.addEventListener("close", fail);
      socket.addEventListener("error", fail);
      socket.addEventListener("message", receive);
      try {
        socket.send(JSON.stringify({ id, method, params }));
      } catch {
        fail();
      }
    });
}

// Keep secrets and binary inputs out of Browser Run script source, page snapshots and model tools.
// Browser Run pins this WebSocket to the selected live Chromium target.
export async function connectTarget<T>(
  browser: BrowserRun,
  sessionId: string,
  targetId: string,
  run: (call: Command) => Promise<T>,
) {
  const { webSocket } = await browser.connectSession(sessionId, { targetId });
  const response = await webSocket.fetch("http://host", {
    headers: { Upgrade: "websocket" },
  });
  const socket = response.webSocket;
  if (!socket) {
    throw new Error("Browser connection unavailable");
  }
  socket.accept();
  try {
    return await run(channel(socket));
  } finally {
    socket.close();
  }
}

// Use an isolated JS world so site code cannot override element setters, URL parsing or fetch.
export async function pageOperation(
  call: Command,
  origin: string,
  body: string,
  input: unknown = {},
) {
  const {
    frameTree: { frame },
  } = z
    .object({
      frameTree: z.object({
        frame: z.object({ url: z.string(), id: z.string() }),
      }),
    })
    .parse(await call("Page.getFrameTree"));
  if (new URL(frame.url).origin !== origin) {
    return undefined;
  }
  const { executionContextId } = z
    .object({ executionContextId: z.number() })
    .parse(
      await call("Page.createIsolatedWorld", {
        frameId: frame.id,
        worldName: "lava-private",
      }),
    );
  const result = z
    .object({
      result: z.object({ value: z.unknown().optional() }),
      exceptionDetails: z.unknown().optional(),
    })
    .parse(
      await call("Runtime.callFunctionOn", {
        executionContextId,
        functionDeclaration:
          'async function(origin,input){ "use strict"; if(location.origin!==origin || window!==window.top)return false; ' +
          body +
          " }",
        arguments: [{ value: origin }, { value: input }],
        returnByValue: true,
        awaitPromise: true,
        silent: true,
      }),
    );
  return result.exceptionDetails ? undefined : result.result.value;
}
