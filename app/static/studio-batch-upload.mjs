// A deliberately serial wrapper around the reconciled single-chapter uploader.
// Files stay only in this open page; durable progress stays in StagedUpload.
import { StagedUpload } from "./studio-upload.mjs?v=20261219-429-backoff";

const thumb = () => new Blob([new Uint8Array([137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,0,1,0,0,0,1,8,6,0,0,0,31,21,196,137,0,0,0,13,73,72,68,73,68,65,84,8,215,99,248,207,192,240,31,0,5,0,1,255,137,153,61,29,0,0,0,0,73,69,78,68,174,66,96,130])], {type:"image/png"});
export const chapterFileKey = value => String(value || "").replace(/\.mp4$/i, "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
// Kept separate so a later failed file cannot discard records already proven
// staged; a subsequent click only retries the final draft save.
export const attachableRecords = jobs => jobs.filter(job => job.done && job.record && !job.attached).map(job => job.record);

export function createBatchUpload({root, api, storage = globalThis.localStorage, getContext, onComplete = async () => false}) {
  const find = name => root.querySelector(`[data-batch-upload="${name}"]`);
  let jobs = [], running = false, paused = false, active = null, selectedContext = null, activeJob = null, reconnectRetry = false;
  const say = text => { find("status").textContent = text; };
  const contextOK = () => { const now = getContext(); return now && selectedContext && now.courseID === selectedContext.courseID && now.revision === selectedContext.revision; };
  const chapters = () => selectedContext?.chapters || [];
  function candidates(file) { const key = chapterFileKey(file.name); return chapters().filter(chapter => !chapter.video && !chapter.videoUploadID && chapterFileKey(chapter.title) === key); }
  function render() {
    root.hidden = !getContext()?.chapterID && !Array.isArray(getContext()?.chapters);
    find("preview").replaceChildren(...jobs.map((job, index) => {
      const row = document.createElement("div"); row.className = "batch-upload-row"; row.dataset.state = job.problem ? "problem" : job.done ? "done" : "ready";
      const name = document.createElement("small"); name.textContent = `${job.file.webkitRelativePath || job.file.name} (${Math.ceil(job.file.size / 1024 / 1024)} MB)`;
      const select = document.createElement("select"); select.setAttribute("aria-label", `Chapter for ${job.file.name}`);
      select.append(new Option(job.problem || "Skip this file", ""));
      for (const chapter of chapters()) if (!chapter.video && !chapter.videoUploadID) select.append(new Option(chapter.title, chapter.id, false, job.chapterID === chapter.id));
      select.disabled = running || job.done; select.addEventListener("change", () => { const duplicate = select.value && jobs.some(other => other !== job && other.chapterID === select.value && !other.problem); job.chapterID = duplicate ? null : (select.value || null); job.problem = duplicate ? "That chapter is already mapped to another file" : job.chapterID ? "" : "Skipped by author"; render(); });
      const state = document.createElement("small"); state.textContent = job.done ? "Staged" : job.problem || (job.chapterID ? "Ready" : "Needs a chapter");
      row.append(name, select, state); return row;
    }));
    const ready = jobs.some(job => job.chapterID && !job.problem && (!job.done || job.record) && !job.attached);
    find("start").disabled = running || !ready || !contextOK(); find("pause").disabled = !running && !paused;
    find("pause").textContent = running ? "Pause" : paused ? "Resume" : "Pause";
  }
  function choose(files) {
    selectedContext = getContext(); paused = false; active = null; activeJob = null; reconnectRetry = false;
    const used = new Set(); jobs = [...files].filter(file => file.type === "video/mp4" || /\.mp4$/i.test(file.name)).map(file => {
      const matches = candidates(file); const chapter = matches.length === 1 && !used.has(matches[0].id) ? matches[0] : null;
      if (chapter) used.add(chapter.id);
      return {file, chapterID: chapter?.id || null, problem: chapter ? "" : matches.length > 1 ? "More than one matching chapter" : "No unique chapter match", done: false, record: null, attached: false};
    });
    say(jobs.length ? "Review the chapter mapping, then upload all. Existing attached chapters are excluded." : "No MP4 files selected."); render();
  }
  async function start() {
    if (running) return; if (paused) { paused = false; } if (!contextOK()) { say("The saved course changed. Re-select files against the current revision."); render(); return; }
    running = true;
    try {
      for (const job of jobs) {
        // Records completed in this open selection are save-only retries. A
        // newly selected/reloaded file never has record, so it still runs the
        // full fingerprint and remote identity verification above attachment.
        if (paused) break; if (!job.chapterID || job.problem || job.attached || (job.done && job.record)) continue;
        if (!contextOK()) throw new Error("The course revision changed. Remaining files were not uploaded.");
        const chapter = chapters().find(item => item.id === job.chapterID);
        if (!chapter || chapter.video || chapter.videoUploadID) { job.problem = "Chapter already has a video"; continue; }
        activeJob = job; active = new StagedUpload({api, storage, actorID:selectedContext.actorID, courseID:selectedContext.courseID, revision:selectedContext.revision, metadata:selectedContext.metadata, chapterID:chapter.id,
          onPreparing:(done,total) => { say(`Preparing ${job.file.name}: ${Math.floor(done * 100 / total)}%`); },
          onProgress:record => { const p = record.progress?.video; if (p) say(`Uploading ${job.file.name}: ${Math.floor(p.offset * 100 / p.byteLength)}%`); }});
        // Even a locally marked staged record must pass run()'s complete
        // fingerprint and remote-identity checks before it may be attached.
        // This prevents a reselected same-named file from attaching old bytes.
        const record = await active.run({title:chapter.title, video:job.file, thumbnail:thumb()});
        if (record?.state !== "staged") { job.problem = "Paused before staging"; continue; }
        job.done = true; job.record = record; render();
      }
      if (paused) { say("Paused. Selected files remain available in this tab; acknowledged progress is retained."); return; }
      const staged = attachableRecords(jobs);
      if (staged.length) {
        say("Saving staged video attachments to this course…");
        if (!contextOK()) throw new Error("The course revision changed before attachments could be saved.");
        if (!await onComplete(staged)) throw new Error("Videos were staged but their chapter attachments were not saved. Retry Save only; they will not be uploaded again.");
        for (const job of jobs) if (staged.includes(job.record)) job.attached = true;
      }
      say(`Finished: ${jobs.filter(job => job.done).length} staged; ${jobs.filter(job => job.problem).length} skipped or flagged.`);
    } catch (error) {
      // One reconnect continuation is allowed only for an interrupted request
      // in this still-open selection. start() re-fingerprints File bytes and
      // reconciles the immutable operation before any further effect.
      reconnectRetry = !paused && error?.code === "network_error";
      say(error.message || "Upload stopped. Acknowledged progress was retained.");
    } finally { running = false; active = null; activeJob = null; render(); }
  }
  find("files").addEventListener("change", event => choose(event.target.files));
  find("folder").addEventListener("change", event => choose(event.target.files));
  find("start").addEventListener("click", start);
  find("pause").addEventListener("click", () => { if (running) { paused = true; active?.pause(); say("Pausing after the current operation is reconciled…"); } else if (paused) void start(); render(); });
  // Network restoration resumes once only when the selected files and course
  // revision are unchanged. It re-enters run(), never trusts inspect() alone.
  globalThis.addEventListener?.("online", () => {
    if (running || paused || !reconnectRetry || !contextOK()) return;
    reconnectRetry = false;
    say("Network restored. Safely reconciling the selected upload…");
    void start();
  });
  return {refresh: render, clear: () => { active?.pause(); jobs = []; selectedContext = null; render(); }};
}
