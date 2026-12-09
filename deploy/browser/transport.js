export const browserInference = true;

export const apiFetch = (path, options) => fetch(path, options);

let worker;

export function openTranscription() {
  if (!worker) worker = new Worker(new URL("./speech-worker.js", import.meta.url), { type: "module" });
  const channel = new MessageChannel();
  const port = channel.port1;
  const connection = {
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
    send(data) {
      if (typeof data === "string") port.postMessage(data);
      else port.postMessage(data, [data]);
    },
    close() {
      if (connection.readyState === WebSocket.CLOSED) return;
      connection.readyState = WebSocket.CLOSED;
      worker?.removeEventListener("error", workerError);
      port.postMessage("disconnect");
      port.close();
    },
  };
  function workerError() {
    worker?.terminate();
    worker = undefined;
    connection.onerror?.();
  }
  worker.addEventListener("error", workerError, { once: true });
  port.onmessage = ({ data }) => {
    if (connection.readyState === WebSocket.OPEN) {
      connection.onmessage?.({ data: JSON.stringify(data) });
    }
  };
  worker.postMessage({ port: channel.port2 }, [channel.port2]);
  queueMicrotask(() => {
    if (connection.readyState === WebSocket.OPEN) connection.onopen?.();
  });
  return connection;
}
