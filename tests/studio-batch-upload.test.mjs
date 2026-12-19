import assert from "node:assert/strict";
import test from "node:test";
import { attachableRecords, chapterFileKey, createBatchUpload } from "../app/static/studio-batch-upload.mjs";
const { StagedUpload } = await import(new URL("../app/static/studio-upload.mjs?v=20261219-429-backoff", import.meta.url));

test("chapter filename matching preserves numbered and Introduction chapter names", () => {
  assert.equal(chapterFileKey("8.1 The attacking setup.mp4"), chapterFileKey("8.1 The attacking setup"));
  assert.equal(chapterFileKey("Introduction.MP4"), chapterFileKey("Introduction"));
});

test("chapter filename matching does not collapse different numbered chapters", () => {
  assert.notEqual(chapterFileKey("8.1.mp4"), chapterFileKey("8.2.mp4"));
});

test("staged records survive a later failed job and are retained for save-only retry", () => {
  const staged = { uploadID: "one", chapterID: "chapter-1" };
  const jobs = [{ done: true, record: staged, attached: false }, { done: false, record: null, problem: "network paused" }];
  assert.deepEqual(attachableRecords(jobs), [staged]);
  assert.deepEqual(attachableRecords(jobs), [staged]);
  jobs[0].attached = true;
  assert.deepEqual(attachableRecords(jobs), []);
});

test("mocked two-file UI resumes one interrupted selection and retries attachment save without a second upload", async () => {
  const priorDocument = globalThis.document, priorAdd = globalThis.addEventListener, online = [];
  const element = () => ({ hidden:false, disabled:false, value:"", textContent:"", dataset:{}, listeners:{}, append(){}, replaceChildren(){}, setAttribute(){}, addEventListener(type, fn){ this.listeners[type] = fn; } });
  const nodes = Object.fromEntries(["files", "folder", "preview", "status", "start", "pause"].map(key => [key, element()]));
  const root = { querySelector: selector => nodes[selector.match(/"([^\"]+)"/)[1]] };
  globalThis.document = { createElement: () => element() }; globalThis.Option = function(){}; globalThis.addEventListener = (name, fn) => { if (name === "online") online.push(fn); };
  const chapters = [{id:"one",title:"Introduction"},{id:"two",title:"8.1"}], context = {actorID:"a",courseID:"c",revision:1,metadata:{},chapters,chapterID:"one"};
  const file = name => Object.assign(new Blob(["x"], {type:"video/mp4"}), {name}); let runs = 0, saves = 0;
  const original = StagedUpload.prototype.run;
  StagedUpload.prototype.run = async function() { runs++; if (runs === 1) throw Object.assign(Error("interrupted"), {code:"network_error"}); return {state:"staged", uploadID:`u-${this.chapterID}`, chapterID:this.chapterID}; };
  try {
    createBatchUpload({root, api:{}, storage:{getItem(){return null},setItem(){}}, getContext:() => context, onComplete:async() => ++saves === 3});
    nodes.files.listeners.change({target:{files:[file("Introduction.mp4"),file("8.1.mp4")]}});
    nodes.start.listeners.click(); await new Promise(resolve => setTimeout(resolve, 0));
    online[0](); await new Promise(resolve => setTimeout(resolve, 0));
    nodes.start.listeners.click(); await new Promise(resolve => setTimeout(resolve, 0));
    nodes.start.listeners.click(); await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(runs, 3, nodes.status.textContent); assert.equal(saves, 3, nodes.status.textContent); assert.match(nodes.status.textContent, /Finished/);
  } finally { StagedUpload.prototype.run = original; globalThis.document = priorDocument; globalThis.addEventListener = priorAdd; }
});
