import { StagedUpload, PRIVATE_UPLOADS_ENABLED, paidUploadCourse, FREE_UPLOAD_EXPLANATION } from "./studio-upload.mjs?v=20261219-503-reconcile";

export function createUploadPanel({ api, getContext, root, enabled = PRIVATE_UPLOADS_ENABLED, storage, onStaged = () => {} }) {
  let uploader = null, contextKey = null, staged = null, busy = false, savedRecord = null, checkedEarlier = false;
  const find = id => root.querySelector(`[data-upload="${id}"]`);
  const message = text => { find("status").textContent = text; };
  const isEarlierRevision = (record = savedRecord, context = getContext()) => Boolean(record && context && record.draftRevision !== context.revision);
  const stage = (record, context, current = uploader) => record?.state === "staged" && record.draftRevision === context.revision ? {
    key: current?.key, actorID: context.actorID, courseID: context.courseID,
    chapterID: context.chapterID || null, uploadID: record.uploadID,
  } : null;
  const thumbnail = () => new Blob([
    new Uint8Array([137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,0,1,0,0,0,1,8,6,0,0,0,31,21,196,137,0,0,0,13,73,68,65,84,8,215,99,248,207,192,240,31,0,5,0,1,255,137,153,61,29,0,0,0,0,73,69,78,68,174,66,96,130])
  ], { type: "image/png" });
  function renderProgress(record) {
    // Reconciliation is deliberately read-only. Show it only while there is
    // saved unfinished work; it cannot create or repeat an upload operation.
    const earlier = isEarlierRevision(record);
    find("check").hidden = !["reservation_unconfirmed", "paused", "blocked", "active", "uploading"].includes(record.state);
    find("check").textContent = earlier ? "Check earlier upload" : "Check progress";
    find("recover").hidden = record.state !== "blocked";
    find("recover").textContent = earlier ? "Check whether a new upload is safe" : "Start a new upload";
    find("progress").hidden = false;
    if (record.progress) {
      find("progress").max = record.progress.video.byteLength + record.progress.thumbnail.byteLength;
      find("progress").value = record.progress.video.offset + record.progress.thumbnail.offset;
    }
    if (earlier) {
      if (!checkedEarlier) return message("Checking the earlier upload before a new chapter revision can start…");
      if (record.state === "blocked") return message("Earlier upload is blocked. It was not retried; check whether a new upload is safe.");
      if (record.state === "active") return message("Earlier upload is still active. It will not be retried; check its status before starting a new revision.");
      if (record.state === "reservation_unconfirmed") return message("Earlier upload reservation is unconfirmed. No new upload can start until its outcome is known.");
      return message("Earlier upload checked. Choose a video to start this chapter’s new revision; earlier progress is kept.");
    }
    if (record.state === "staged") return message("Checking video…");
    const p = record.progress;
    const bytes = p ? p.video.offset + p.thumbnail.offset : 0;
    const total = record.files.video.byteLength + record.files.thumbnail.byteLength;
    find("progress").max = total; find("progress").value = bytes;
    find("progress").setAttribute("aria-valuetext", `${bytes} of ${total} bytes acknowledged`);
    message(record.state === "reservation_unconfirmed" ? "Reservation not confirmed. Its outcome must be checked before another upload."
      : record.state === "blocked" ? "Upload needs attention: an operation is uncertain or expired. No operation will be repeated."
        : record.state === "uploading" ? "Uploading video…" : "Choose the same video to continue upload.");
  }
  function controls(context) {
    const paid = context && (context.chapterID || paidUploadCourse(context.metadata));
    const uncertainEarlier = isEarlierRevision() && ["reservation_unconfirmed", "active"].includes(savedRecord?.state);
    for (const id of ["title", "video", "thumbnail", "start"]) find(id).disabled = !paid || busy || Boolean(context?.dirty) || uncertainEarlier;
    find("check").disabled = busy || !uploader;
    find("pause").disabled = !busy;
    find("recover").disabled = busy || !uploader || find("recover").hidden;
    if (!paid) message(FREE_UPLOAD_EXPLANATION);
    else if (context.dirty && !busy) message("Save the chapter before uploading a video.");
  }
  function refresh() {
    const context = getContext();
    root.hidden = !enabled || Boolean(context?.hasVideo);
    if (!enabled || context?.hasVideo) { uploader?.pause(); return; }
    const key = context && `${context.actorID}:${context.courseID}:${context.revision}:${context.chapterID || ""}`;
    if (key !== contextKey) {
      // A chapter/revision change must not retain an attachable upload identity.
      // The saved pointer remains in storage for safe read-only reconciliation.
      staged = null; savedRecord = null; checkedEarlier = false;
      // An old read-only check can settle later, but must never lock the next chapter.
      busy = false; uploader?.pause(); uploader = null; contextKey = key;
      find("video").value = ""; find("thumbnail").value = ""; find("title").value = "";
      find("progress").hidden = true; find("progress").value = 0; find("progress").max = 1;
      find("check").hidden = true; find("recover").hidden = true;
      if (context) {
        try {
          uploader = new StagedUpload({ api, storage: storage ?? globalThis.localStorage, ...context, onPreparing: (done, total) => { if (uploader && contextKey === `${context.actorID}:${context.courseID}:${context.revision}:${context.chapterID || ""}`) message(`Preparing video… ${Math.floor(done * 100 / total)}%`); }, onProgress: record => { if (`${record.actorID}:${record.courseID}:${record.draftRevision}:${record.chapterID || ""}` === contextKey) renderProgress(record); } });
          const record = uploader.load();
          if (record) {
            savedRecord = record; staged = stage(record, context); find("title").value = record.title; renderProgress(record);
            // This is a safe, read-only request. Do it automatically so authors
            // never have to guess whether an earlier chapter upload is active.
            if (isEarlierRevision(record, context) && record.uploadID && record.state !== "staged") reconcileEarlier(uploader, context);
          } else { message("Choose an MP4 video to upload."); }
        } catch { find("recover").hidden = true; message("Upload progress storage is unavailable. No upload was started."); }
      }
    }
    controls(context);
  }
  async function reconcileEarlier(current = uploader, context = getContext()) {
    if (!current || busy || !isEarlierRevision(savedRecord, context)) return;
    busy = true; controls(context); message("Checking the earlier upload before a new chapter revision can start…");
    try {
      const record = await current.inspect();
      if (current === uploader && record) { savedRecord = record; checkedEarlier = true; renderProgress(record); }
    } catch (error) { if (current === uploader) message(error.message); }
    finally { if (current === uploader) { busy = false; controls(getContext()); } }
  }
  async function uploadSelectedVideo() {
    if (!enabled || busy || !uploader) return;
    const context = getContext();
    if (!context || context.hasVideo || context.dirty || !(context.chapterID || paidUploadCourse(context.metadata))) return refresh();
    const video = find("video").files?.[0];
    if (!video) return;
    busy = true; const current = uploader; controls(context);
    message("Preparing video…");
    try {
      const previous = current.load();
      const inputs = { title: context.chapterTitle || "Chapter video", video, thumbnail: thumbnail() };
      if (context.chapterID && previous && previous.draftRevision !== context.revision) message("Checking the earlier upload before starting this chapter revision…");
      const record = context.chapterID && previous && previous.draftRevision !== context.revision ? await current.restartForRevision(inputs) : await current.run(inputs);
      if (current === uploader && record) savedRecord = record;
      if (current === uploader && record?.state === "staged" && record.draftRevision === getContext()?.revision && context.chapterID === getContext()?.chapterID) {
        staged = stage(record, context, current);
        const attached = await onStaged(record);
        if (current === uploader) message(attached === false
          ? "Video bytes are saved, but the chapter attachment was not saved. Keep this upload; retry saving the chapter."
          : "Video bytes are saved and attached to this chapter. Checking video…");
      } }
    catch (error) { if (current === uploader) message(error.message); }
    finally { if (current === uploader) find("video").value = ""; busy = false; controls(getContext()); }
  }
  find("start").addEventListener("click", uploadSelectedVideo);
  find("video").addEventListener("change", uploadSelectedVideo);
  find("check").addEventListener("click", async () => {
    if (!enabled || busy || !uploader) return;
    const current = uploader; busy = true; controls(getContext());
    try { const record = await current.inspect(); if (!record) message("No saved upload for this course."); else if (current === uploader) { savedRecord = record; checkedEarlier ||= isEarlierRevision(record); renderProgress(record); if (record.state === "staged" && record.draftRevision === getContext()?.revision) { staged = stage(record, getContext(), current); await onStaged(record); } } }
    catch (error) { if (current === uploader) message(error.message); }
    finally { busy = false; controls(getContext()); }
  });
  find("pause").addEventListener("click", () => { uploader?.pause(); message("Pausing after the current operation is reconciled. Acknowledged progress will be kept."); });
  find("recover").addEventListener("click", async () => {
    if (!uploader || busy) return;
    busy = true; controls(getContext());
    try {
      await uploader.archiveTerminalPointer();
      staged = null; savedRecord = null; uploader = null; contextKey = null;
      message("The released upload record was kept as a local backup. You can choose a new video for this chapter.");
      refresh();
    } catch (error) { message(error.message); }
    finally { busy = false; controls(getContext()); }
  });
  function startNew() {
    if (busy || !uploader) throw new Error("Wait for the current upload or validation to finish.");
    const record = uploader.load();
    if (record && record.state !== "staged") throw new Error("Resume or reconcile the unfinished upload before starting another.");
    const context = getContext();
    const matchingStaged = staged && context && staged.actorID === context.actorID && staged.courseID === context.courseID && staged.chapterID === (context.chapterID || null);
    if (matchingStaged) (storage ?? globalThis.localStorage).removeItem(staged.key);
    else if (record) (storage ?? globalThis.localStorage).removeItem(uploader.key);
    staged = null; savedRecord = null;
    uploader = null; contextKey = null; refresh();
  }
  function validationFailed({ courseID, chapterID, uploadID, error }) {
    const context = getContext();
    if (context?.courseID === courseID && context.chapterID === chapterID && staged?.uploadID === uploadID) message(error);
  }
  return { refresh, startNew, validationFailed, clear: () => { uploader?.pause(); uploader = null; contextKey = null; staged = null; savedRecord = null; root.hidden = true; } };
}
