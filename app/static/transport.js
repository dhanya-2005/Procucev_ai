export const browserInference = false;

export const apiFetch = (path, options) => fetch(path, options);

export function openTranscription(url) {
  return new WebSocket(url);
}
