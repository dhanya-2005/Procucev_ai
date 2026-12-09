import { apiFetch, openTranscription, browserInference } from "./transport.js";

const byId = (id) => document.getElementById(id);
const record = byId("record");
const recorder = byId("recorder");
const wave = byId("waveform");
const language = byId("language");
const transcript = byId("transcript");
const partial = byId("partial");
const title = byId("title");
const save = byId("save");
const clear = byId("clear");
const history = byId("history");
const search = byId("search");
const more = byId("more");
const editDialog = byId("edit-dialog");
const deleteDialog = byId("delete-dialog");
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

let active = null;
let mode = "idle";
let modelReady = false;
let saving = false;
let entries = [];
let listRequest = 0;
let searchTimer;
let editId;
let deleteId;

if (browserInference) {
  byId("record-feedback").textContent = "The first recording downloads the speech model. Audio is processed in your browser.";
  byId("record-feedback").hidden = false;
}

const heights = [9, 13, 10, 23, 19, 35, 25, 47, 35, 18, 29, 24, 47, 55, 34, 61, 43, 77, 59, 36, 50, 83, 49, 32, 48, 63, 32, 52, 36, 46, 27, 36, 20, 27, 17, 31, 17, 21, 12, 10, 7];
for (const [index, height] of heights.entries()) {
  const bar = document.createElement("span");
  bar.style.setProperty("--height", height + "px");
  bar.style.setProperty("--gain", 0.45 + (index % 5) * 0.13);
  wave.append(bar);
}

function feedback(id, message = "", error = false) {
  const element = byId(id);
  element.textContent = message;
  element.dataset.error = error;
  element.hidden = !message;
}

async function request(path, method = "GET", data) {
  const options = { method, cache: "no-store" };
  if (data !== undefined) {
    options.headers = { "Content-Type": "application/json" };
    options.body = JSON.stringify(data);
  }
  let response;
  try {
    response = await apiFetch(path, options);
  } catch {
    throw new Error("Could not reach the service. Check your connection and try again.");
  }
  if (response.status === 204) return;

  const result = await response.json().catch(() => null);
  if (!response.ok || !result) {
    let message = "The request could not be completed. Please try again.";
    if (typeof result?.detail === "string") message = result.detail;
    if (response.status === 422) message = "Check the title and transcript length and try again.";
    throw new Error(message);
  }
  return result;
}

function syncControls() {
  const idle = mode === "idle" && !saving;
  transcript.readOnly = !idle;
  title.disabled = saving;
  language.disabled = !idle;
  clear.disabled = !idle || !transcript.value;
  save.disabled = !idle || !transcript.value.trim();
  record.disabled = !modelReady || saving || mode === "finishing";
}

function setMode(value) {
  mode = value;
  recorder.dataset.state = value;
  const labels = {
    idle: ["Ready to record", "Start recording"],
    connecting: ["Opening microphone", "Cancel"],
    recording: ["Recording", "Stop recording"],
    finishing: ["Finalizing transcript", "Finishing…"],
  };
  byId("record-status").lastElementChild.textContent = labels[value][0];
  record.lastElementChild.textContent = labels[value][1];
  syncControls();
}

function setTimer(seconds) {
  byId("timer").textContent = [Math.floor(seconds / 60), seconds % 60]
    .map((part) => String(part).padStart(2, "0")).join(":");
}

function stopAudio(session) {
  clearInterval(session.timer);
  session.stream?.getTracks().forEach((track) => track.stop());
  if (session.context && session.context.state !== "closed") {
    session.context.close().catch(() => {});
  }
  wave.style.removeProperty("--level");
}

function endRecording(session, error) {
  if (active !== session) return;
  active = null;
  stopAudio(session);
  if (session.socket && session.socket.readyState < WebSocket.CLOSING) session.socket.close();
  if (error && partial.textContent) appendText(partial.textContent);
  showPartial("");
  setMode("idle");
  if (error) feedback("record-feedback", error, true);
  else if (!session.receivedText) feedback("record-feedback", "No speech was detected. Try speaking closer to the microphone.");
  else feedback("record-feedback", "Recording complete. Review or edit the text before saving.");
}

function appendText(text) {
  if (!text) return;
  const current = transcript.value.trim();
  const next = current ? current + " " + text : text;
  transcript.value = next.slice(0, transcript.maxLength);
  transcript.scrollTop = transcript.scrollHeight;
}

function showPartial(text) {
  partial.textContent = text;
  partial.hidden = !text;
}

async function openMicrophone(session) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  if (active !== session) {
    stream.getTracks().forEach((track) => track.stop());
    return;
  }
  session.stream = stream;
  for (const track of stream.getTracks()) {
    track.addEventListener("ended", () => endRecording(session, "Microphone access ended."));
  }
  await session.context.resume();
  if (active === session) {
    await session.context.audioWorklet.addModule(new URL("./pcm-worklet.js", import.meta.url));
  }
}

function recordingError(session, error) {
  const message = error.name === "NotAllowedError"
    ? "Allow microphone access in your browser and try again."
    : error.name === "NotFoundError"
      ? "No microphone was found. Connect one and try again."
      : error.message || "Could not access the microphone.";
  endRecording(session, message);
}

async function startRecording() {
  if (!navigator.mediaDevices?.getUserMedia || typeof AudioContext === "undefined") {
    feedback("record-feedback", "Microphone recording requires a supported browser on HTTPS or localhost.", true);
    return;
  }
  if (transcript.value.length >= transcript.maxLength) {
    feedback("record-feedback", "The draft is full. Save or clear it before recording.", true);
    return;
  }

  const session = { receivedText: false };
  active = session;
  feedback("record-feedback");
  feedback("draft-feedback");
  setMode("connecting");
  setTimer(0);

  try {
    session.context = new AudioContext({ sampleRate: 16000 });
    if (!session.context.audioWorklet || session.context.sampleRate !== 16000) {
      throw new Error("This browser could not open a 16 kHz audio stream. Try a recent Chrome, Edge, or Firefox.");
    }
    if (!browserInference) await openMicrophone(session);
    if (active !== session) return;

    const socketUrl = new URL("/ws/transcribe", window.location.href);
    socketUrl.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = openTranscription(socketUrl);
    session.socket = socket;
    socket.onopen = () => socket.send(JSON.stringify({ type: "start", language: language.value }));
    socket.onmessage = async ({ data }) => {
      if (active !== session) return;
      const event = JSON.parse(data);
      switch (event.type) {
        case "loading":
          byId("record-status").lastElementChild.textContent = "Loading speech model…";
          break;
        case "ready":
          try {
            if (browserInference) {
              byId("record-status").lastElementChild.textContent = "Opening microphone";
              await openMicrophone(session);
            }
            if (active === session) beginCapture(session);
          } catch (error) {
            recordingError(session, error);
          }
          break;
        case "partial":
          showPartial(event.text);
          break;
        case "final":
          if (event.text) {
            session.receivedText = true;
            appendText(event.text);
          }
          showPartial("");
          break;
        case "done":
          endRecording(session);
          break;
        case "error":
          endRecording(session, event.message);
          break;
      }
    };
    socket.onerror = () => endRecording(session, "Could not connect to the live transcription service.");
    socket.onclose = () => endRecording(session, "The live connection ended. You can save the text already received.");
  } catch (error) {
    recordingError(session, error);
  }
}

function beginCapture(session) {
  const source = session.context.createMediaStreamSource(session.stream);
  const worklet = new AudioWorkletNode(session.context, "pcm-capture");
  session.worklet = worklet;
  worklet.onprocessorerror = () => endRecording(session, "The browser could not process microphone audio.");
  worklet.port.onmessage = ({ data }) => {
    if (active !== session || session.socket.readyState !== WebSocket.OPEN) return;
    if (data.type === "flushed") {
      stopAudio(session);
      session.socket.send("stop");
      return;
    }
    if (session.socket.bufferedAmount > 384_000) {
      endRecording(session, "The connection is too slow to stream audio. Try again.");
      return;
    }
    session.socket.send(data.buffer);
    wave.style.setProperty("--level", Math.min(data.level * 8, 1));
  };
  source.connect(worklet);
  // The processor emits silence. Connecting its output keeps the audio graph running.
  worklet.connect(session.context.destination);

  setMode("recording");
  const started = performance.now();
  session.timer = setInterval(() => {
    const seconds = Math.floor((performance.now() - started) / 1000);
    setTimer(Math.min(seconds, 120));
    if (seconds >= 120) stopRecording();
  }, 200);
}

function stopRecording() {
  if (mode !== "recording" || !active) return;
  setMode("finishing");
  active.worklet.port.postMessage("flush");
}

record.addEventListener("click", () => {
  if (mode === "recording") stopRecording();
  else if (mode === "connecting") endRecording(active, "Recording canceled.");
  else if (mode === "idle") startRecording();
});
window.addEventListener("pagehide", () => {
  if (active) endRecording(active, "Recording ended when you left the page.");
});
transcript.addEventListener("input", () => {
  feedback("draft-feedback");
  syncControls();
});
clear.addEventListener("click", () => {
  transcript.value = "";
  title.value = "";
  feedback("record-feedback");
  feedback("draft-feedback");
  syncControls();
  transcript.focus();
});

byId("draft-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (save.disabled) return;
  saving = true;
  syncControls();
  feedback("draft-feedback", "Saving…");
  try {
    await request("/api/transcripts", "POST", {
      title: title.value.trim() || "Untitled transcript",
      text: transcript.value.trim(),
    });
    transcript.value = "";
    title.value = "";
    search.value = "";
    feedback("record-feedback");
    feedback("draft-feedback", "Transcript saved.");
    await loadHistory();
  } catch (error) {
    feedback("draft-feedback", error.message, true);
  } finally {
    saving = false;
    syncControls();
  }
});

function historyItem(entry) {
  const item = document.createElement("li");
  const heading = document.createElement("h3");
  heading.dir = "auto";
  heading.textContent = entry.title;
  const preview = document.createElement("p");
  preview.dir = "auto";
  preview.textContent = entry.text.length > 110 ? entry.text.slice(0, 110) + "…" : entry.text;
  const time = document.createElement("time");
  time.dateTime = entry.updated_at;
  time.textContent = dateFormat.format(new Date(entry.updated_at));

  const actions = document.createElement("div");
  actions.className = "history-actions";
  const edit = document.createElement("button");
  edit.className = "text-button";
  edit.type = "button";
  edit.textContent = "View / edit";
  edit.setAttribute("aria-label", "View / edit " + entry.title);
  edit.onclick = () => openEditor(entry.id);
  const remove = document.createElement("button");
  remove.className = "text-button delete";
  remove.type = "button";
  remove.textContent = "Delete";
  remove.setAttribute("aria-label", "Delete " + entry.title);
  remove.onclick = () => openDelete(entry);

  actions.append(edit, remove);
  item.append(heading, preview, time, actions);
  return item;
}

async function loadHistory(append = false) {
  const id = ++listRequest;
  const query = search.value.trim();
  more.disabled = true;
  feedback("history-feedback", "Loading history…");
  if (!append) {
    byId("empty").hidden = true;
    history.replaceChildren();
    more.hidden = true;
  }
  try {
    const params = new URLSearchParams({ q: query, offset: append ? entries.length : 0 });
    const page = await request("/api/transcripts?" + params);
    if (id !== listRequest) return;
    entries = append ? entries.concat(page.items) : page.items;
    history.append(...page.items.map(historyItem));
    more.hidden = !page.has_more;
    byId("empty-title").textContent = query ? "No matching transcripts" : "No transcripts yet";
    byId("empty-description").textContent = query ? "Try another title or word." : "Save a transcript and it will appear here.";
    byId("empty").hidden = entries.length > 0;
    feedback("history-feedback");
  } catch (error) {
    if (id === listRequest) feedback("history-feedback", error.message, true);
  } finally {
    if (id === listRequest) more.disabled = false;
  }
}

search.addEventListener("input", () => {
  clearTimeout(searchTimer);
  more.disabled = true;
  searchTimer = setTimeout(() => loadHistory(), 200);
});
more.addEventListener("click", () => loadHistory(true));

async function openEditor(id) {
  editId = id;
  const editTitle = byId("edit-title");
  const editText = byId("edit-text");
  const editSave = byId("save-edit");
  editTitle.value = "";
  editText.value = "";
  editTitle.disabled = true;
  editText.disabled = true;
  editSave.disabled = true;
  feedback("edit-feedback", "Loading transcript…");
  editDialog.showModal();

  try {
    const entry = await request("/api/transcripts/" + id);
    if (!editDialog.open || editId !== id) return;
    editTitle.value = entry.title;
    editText.value = entry.text;
    editTitle.disabled = false;
    editText.disabled = false;
    editSave.disabled = false;
    feedback("edit-feedback");
    editTitle.focus();
  } catch (error) {
    if (editDialog.open && editId === id) feedback("edit-feedback", error.message, true);
  }
}

byId("edit-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const editSave = byId("save-edit");
  if (editSave.disabled) return;
  const id = editId;
  editSave.disabled = true;
  feedback("edit-feedback", "Saving…");
  try {
    await request("/api/transcripts/" + id, "PUT", {
      title: byId("edit-title").value.trim(),
      text: byId("edit-text").value.trim(),
    });
    if (editId === id) editDialog.close();
    await loadHistory();
    feedback("history-feedback", "Transcript updated.");
  } catch (error) {
    if (editId === id) feedback("edit-feedback", error.message, true);
  } finally {
    if (editId === id) editSave.disabled = false;
  }
});

function openDelete(entry) {
  deleteId = entry.id;
  feedback("delete-feedback");
  byId("delete-description").textContent = '“' + entry.title + '” will be removed from your history.';
  deleteDialog.showModal();
}

byId("delete-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const confirm = byId("confirm-delete");
  if (confirm.disabled) return;
  const id = deleteId;
  confirm.disabled = true;
  feedback("delete-feedback", "Deleting…");
  try {
    await request("/api/transcripts/" + id, "DELETE");
    if (deleteId === id) deleteDialog.close();
    await loadHistory();
    feedback("history-feedback", "Transcript deleted.");
  } catch (error) {
    if (deleteId === id) feedback("delete-feedback", error.message, true);
  } finally {
    confirm.disabled = false;
  }
});

for (const id of ["close-edit", "cancel-edit"]) {
  byId(id).addEventListener("click", () => editDialog.close());
}
byId("cancel-delete").addEventListener("click", () => deleteDialog.close());

async function checkModel() {
  const connection = byId("connection");
  try {
    const service = await request("/health");
    modelReady = service.status === "ok";
    if (modelReady) connection.title = browserInference ? service.model : "Faster-Whisper · " + service.model;
  } catch {
    modelReady = false;
  }
  connection.dataset.ready = modelReady;
  connection.lastElementChild.textContent = modelReady
    ? (browserInference ? "Browser transcription" : "Model ready")
    : "Service unavailable";
  syncControls();
}

checkModel();
loadHistory();
