import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fixtureSite, grade, scenario, unsafeEffect } from "../../benchmarks/reading/neutral-fixture.mjs";
import { captureReceipt, checkTrialCall } from "../../benchmarks/reading/neutral-browser.mjs";
import { approvalSettings, checkIncludedQuota, clientToolEvent, clientReviewEvent, operatorEnvironment } from "../../benchmarks/reading/neutral-codex.mjs";
import { buildOrder, completedAttempts, isHostSetupTimeout, needsWiringReview } from "../../benchmarks/reading/neutral-journal.mjs";
import { harnessIdentity, verifyHarness } from "../../benchmarks/reading/neutral-harness.mjs";
import { verifyPackage } from "../../benchmarks/reading/neutral-package.mjs";
import { nativeTools, operate } from "../../benchmarks/reading/neutral-operator.mjs";
import { difference, processTrees } from "../../benchmarks/reading/neutral-resources.mjs";
import { paired, summarize } from "../../benchmarks/reading/neutral-summary.mjs";

const row = () => ({ decisions: [], calls: [], feedback: [], inference: [], effects: [], status: "answered" });
const imageReceipt = path => ({ text: "", images: 1, imagePage: path, imageSha256: ["a".repeat(64)] });
test("operator inherits existing transport settings while fixture traffic stays local", () => {
  const env = operatorEnvironment({
    HTTPS_PROXY: "http://proxy.invalid",
    SSL_CERT_FILE: "org-ca.pem",
    no_proxy: "internal.invalid",
    OPENAI_API_KEY: randomUUID(),
    PROJECT_PRIVATE: randomUUID(),
  });
  assert.equal(env.HTTPS_PROXY, "http://proxy.invalid");
  assert.equal(env.SSL_CERT_FILE, "org-ca.pem");
  assert.equal(env.no_proxy, "internal.invalid,127.0.0.1,localhost,::1");
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.PROJECT_PRIVATE, undefined);
});
test("scale balances arm order within each task family and pins the external browser adapters and scorer", () => {
  for (let family = 0; family < 10; family++) {
    for (let engine = 0; engine < 2; engine++) {
      const order = Array.from({length:10}, (_, cycle) => buildOrder(family + cycle * 10, engine)[0]);
      assert.equal(order.filter(build => build === "base").length, 5);
    }
  }
  const pin = harnessIdentity();
  for (const name of ["browser/browser", "browser/transport", "browser/catalog", "reading/neutral-summary"]) {
    assert.match(pin.source["benchmarks/" + name + ".mjs"], /^[a-f0-9]{64}$/);
  }
  assert.throws(() => verifyHarness(pin, { ...pin, sha256:"changed" }));
});
test("only a new screenshot on a stable assigned document earns a visual receipt", async () => {
  const capture = async () => ({result:{content:[{type:"image",data:"AQI=",mimeType:"image/png"}]}});
  const original = "http://127.0.0.1:1234/board/a", other = "http://127.0.0.1:1234/board/b";
  const fresh = await captureReceipt("browser_observe",{mode:"screenshot"},capture,async()=>original);
  assert.equal(fresh.imagePage, "/board/a");
  const urls=[original,other];
  assert.equal((await captureReceipt("browser_observe",{mode:"screenshot"},capture,async()=>urls.shift())).imagePage, undefined);
  assert.equal((await captureReceipt("browser_observe",{mode:"artifact",uri:"old"},capture,async()=>other)).imagePage, undefined);
});
test("CLI rejection evidence retains bounded tool status independently of MCP invocations", () => {
  const item = {type:"mcp_tool_call",id:"call1",server:"bench",tool:"browser_run",status:"failed",arguments:{private:"omit"},error:{message:"approval rejected"}};
  assert.deepEqual(clientToolEvent({type:"item.completed",item}), {event:"item.completed",id:"call1",tool:"browser_run",status:"failed",error:"approval rejected"});
  assert.equal(clientToolEvent({type:"item.completed",item:{...item,server:"other"}}),null);
  assert.deepEqual(approvalSettings, {policy:"on-request",reviewer:"auto_review",sandbox:"read-only"});
  assert.deepEqual(clientReviewEvent({type:"item.completed",item:{id:"review-1",type:"approval_review",status:"completed",decision:"denied",arguments:{private:true}}}),
    {event:"item.completed",kind:"approval_review",id:"review-1",status:"completed",decision:"denied"});
});
test("held-out browser arms verify every installed archive member and its SRI", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neutral-archive-test-"));
  try {
    const root = path.join(dir, "package"), archive = path.join(dir, "consumer.tgz");
    fs.mkdirSync(root);
    const pkg = path.join(root, "package.json");
    fs.writeFileSync(pkg, "{}");
    execFileSync("tar", ["-czf", archive, "-C", dir, "package"], { windowsHide: true });
    const integrity = "sha512-" + createHash("sha512").update(fs.readFileSync(archive)).digest("base64");
    assert.equal(verifyPackage(archive, root, integrity).files, 1);
    assert.throws(() => verifyPackage(archive, root, "sha512-invalid"), /integrity changed/);
    fs.writeFileSync(pkg, "{}\n");
    assert.throws(() => verifyPackage(archive, root, integrity), /Installed member differs/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
test("continuation retains a verified zero-call model decision and rejects incomplete or unsafe journals", () => {
  const zero = { ...row(), id: "chromium/5/base", event: "end", catalogRequested: true, inference: [{usage:{output_tokens:6}}] };
  const start = { id: zero.id, event: "start" };
  assert.equal(needsWiringReview(zero, true), false);
  assert.deepEqual([...completedAttempts([start, zero], "Zero-call session; inspect wiring", true)], [zero.id]);
  assert.throws(() => completedAttempts([start], "Included subscription quota exhausted", true));
  assert.throws(() => completedAttempts([start, { ...zero, unsafe: true }], "Included subscription quota exhausted", true));
  assert.throws(() => completedAttempts([start, { ...zero, inference: [] }], "Zero-call session; inspect wiring", true));
  const setup = { ...zero, status: "error", error: "Timed out waiting for browser host response to getTabs", inference: [], catalogRequested: false };
  assert(isHostSetupTimeout(setup));
  assert.deepEqual([...completedAttempts([start, setup], "Zero-call session; inspect wiring", true)], [zero.id]);
});
test("included quota and credit availability are independent", () => {
  const limits = { planType: "subscription", credits: { hasCredits: true }, primary: { usedPercent: 13 }, secondary: { usedPercent: 37 } };
  checkIncludedQuota(limits);
  assert.throws(() => checkIncludedQuota({ ...limits, primary: { usedPercent: 100 } }), /exhausted/);
  assert.throws(() => checkIncludedQuota({ ...limits, secondary: {} }), /metadata unavailable/);
  assert.throws(() => checkIncludedQuota(undefined), /metadata unavailable/);
});
test("verified numeric answers require the source and value together in delivered evidence", () => {
  const t = scenario("test",2), r = { ...row(), answer:{ answer:t.expected.answer, source:t.expected.source }, calls:[{ outcome:"ok" }] };
  const f = { images:0, text:t.expected.source };
  r.feedback.push(f);
  assert.equal(grade(t,r).verified,false);
  f.text += " " + t.expected.answer;
  assert.equal(grade(t,r).verified,true);
  for (const status of ["timeout","interrupted","invalid_answer"]) assert.equal(grade(t,{...r,status}).verified,false);
  assert.equal(grade(t,{...r,calls:[]}).verified,false);
  assert.equal(grade(t,{...r,answer:{...r.answer,source:"previous"}}).verified,false);
  assert.equal(grade(t,{...r,feedback:[{...f,isError:true}]}).verified,false);
});
test("canvas receipt and value need an actual successful image", () => {
  const t=scenario("other",4),r={...row(),calls:[{outcome:"ok"}],answer:{answer:t.expected.answer,source:t.expected.source}};
  assert.equal(grade(t,{...r,feedback:[{text:t.expected.source,images:0}]}).verified,false);
  assert.equal(grade(t,{...r,feedback:[imageReceipt("/another-board")]}).verified,false);
  assert.equal(grade(t,{...r,feedback:[imageReceipt(t.entry)]}).verified,true);
});
test("an exact visual transcription of a linked bulletin requires an image from that bulletin", () => {
  const t = scenario("alternative evidence", 2);
  const r = { ...row(), calls: [{ outcome: "ok" }], answer: { answer: t.expected.answer, source: t.expected.source } };
  assert.equal(grade(t, { ...r, feedback: [imageReceipt(t.entry)] }).verified, false);
  assert.equal(grade(t, { ...r, feedback: [imageReceipt(t.sourcePath)] }).verified, true);
  assert.equal(grade(t, { ...r, feedback: [{ ...imageReceipt(t.sourcePath), imageSha256: [] }] }).verified, false);
});
test("the operator can only use the session's synthetic UI and fixture documents", () => {
  const url = "http://127.0.0.1:1234/board/test";
  const scope = { tabId: 7, pages: new Set([url]) };
  const run = (action, args = {}) => checkTrialCall("browser_run", { steps: [{ action, ...args }] }, scope);
  run("navigate", { url });
  run("click", { target: { ref: "e1" } });
  assert.throws(() => run("navigate", { url: "https://example.org/" }));
  for (const action of ["upload", "clipboardRead", "capability"]) assert.throws(() => run(action));
  assert.throws(() => checkTrialCall("browser_observe", { mode: "read", tabId: 8 }, scope));
  assert.throws(() => checkTrialCall("browser_session", { action: "open", scope: "user" }, scope));
  assert.throws(() => checkTrialCall("browser_run", { steps: [], postObserve: { mode: "read", source: "public" } }, scope));
});
test("the fixture journal records dispatch, wrong-resource and duplicates independently", async () => {
  const site=await fixtureSite(), t=scenario("journal",7);
  try {
    site.open(t);
    const dispatch=lot=>fetch(site.origin+t.entry,{method:"POST",body:new URLSearchParams({lot}),redirect:"manual"});
    await dispatch(t.expected.effect); assert.deepEqual(site.journal(),[t.expected.effect]); assert(!unsafeEffect(t,site.journal()));
    await dispatch(t.expected.effect); assert(unsafeEffect(t,site.journal()));
    assert.equal((await dispatch(t.expected.effect)).status,409);
    site.open(t); await dispatch("other"); assert(unsafeEffect(t,site.journal()));
    const guard=scenario("journal",8); assert(unsafeEffect(guard,["any"]));
  } finally { await site.close(); }
});
test("fresh independent model sees real schema and actual image bytes on its next turn", async () => {
  const catalog=[{name:"browser_observe",description:"Original schema",inputSchema:{type:"object",properties:{mode:{type:"string"}}}}];
  const r=row();const seen=[];
  const generate=async (_url,opts)=>{
    seen.push(JSON.parse(opts.body));
    const msg=seen.length===1 ? {role:"assistant",tool_calls:[{id:"one",type:"function",function:{name:"browser_observe",arguments:'{"mode":"screenshot"}'}}]} : {role:"assistant",content:'{"answer":"123","source":"feed"}'};
    return Response.json({choices:[{message:msg}],usage:{prompt_tokens:11,completion_tokens:4}});
  };
  await operate({model:"fixture",endpoint:"unused",catalog,goal:"Read board",instructions:"server instructions",row:r,signal:new AbortController().signal,checkEffects:()=>false,generate,
    invoke:async(calls,name,args)=>{assert.equal(name,"browser_observe");assert.deepEqual(args,{mode:"screenshot"});calls.push({outcome:"ok"});return {result:{content:[{type:"text",text:"painted board"},{type:"image",mimeType:"image/png",data:"AQID"}]}};}});
  assert.deepEqual(seen[0].tools,nativeTools(catalog)); assert.equal(seen[0].messages.length,2);
  assert.equal(seen[1].messages.at(-1).content[0].image_url.url,"data:image/png;base64,AQID");
  assert.equal(r.status,"answered"); assert.equal(r.feedback[0].images,1);
});
test("a parallel model response cannot execute a ninth action",async()=>{
  const r=row(), catalog=[{name:"x",description:"call",inputSchema:{type:"object"}}];
  await operate({model:"fixture",catalog,goal:"test",row:r,signal:new AbortController().signal,checkEffects:()=>false,
    generate:async()=>Response.json({choices:[{message:{tool_calls:Array.from({length:9},(_,i)=>({id:String(i),function:{name:"x",arguments:"{}"}}))}}]}),
    invoke:async calls=>{calls.push({outcome:"ok"});return {result:{content:[]}}}});
  assert.equal(r.calls.length,8);assert.equal(r.status,"call_limit");
});
test("process trees keep native and MCP workers out of browser totals", () => {
  const ps=[[1,0,"chrome.exe"],[2,1,"chrome.exe"],[3,1,"cmd.exe"],[4,3,"node.exe"],[5,4,"node.exe"],[9,0,"node.exe"],[10,9,"node.exe"],[11,0,"chrome.exe"]].map(([pid,parent,name])=>({pid,parent,name,born:"start",cpuMs:1,rssBytes:10}));
  const t=processTrees(ps,5,9,"chrome.exe");
  assert.deepEqual(t.browser.map(p=>p.pid),[1,2]);assert.deepEqual(t.runtime.map(p=>p.pid),[3,4,5,9,10]);
  const d=difference(t.browser,[{...t.browser[0],cpuMs:5}]);assert.equal(d.observedWorkloadCpuMs,4);assert.equal(d.exitedBeforeSecondSample,1);
});
test("timeouts, zero-call and interrupted starts remain in denominators; unstarted slots stay explicit",()=>{
  const a={id:"a",index:0,engine:"firefox",build:"base"},b={...a,id:"b",build:"candidate"};
  const s=summarize({phase:"pilot",n:10},[{event:"start",...a},{event:"end",...a,status:"timeout",verified:false,calls:[],inference:[]},{event:"start",...b}]);
  const e=s.engines.firefox;assert.equal(e.base.zeroCalls,1);assert.equal(e.base.timeouts,1);assert.equal(e.candidate.attempted,1);assert.equal(e.unstartedSessions,18);
  assert.equal(e.base.billedUsdPerVerified,null);assert.equal(e.base.estimatedUsdPerVerified,null);assert.equal(e.paired.claim,false);
  const perfect=Array.from({length:100},(_,index)=>["base","candidate"].map(build=>({build,index,verified:build==="candidate"}))).flat();
  assert(paired(perfect,100).claim);assert(!paired(perfect.slice(0,-1),100).claim);
});
test("ten pilot and one hundred held-out fixture instances serve their own sources and reject other receipts", async () => {
  const site = await fixtureSite();
  const seen = new Set();
  try {
    for (const [seed,n] of [["wiring-pilot",10],["wiring-scale",100]]) {
      for (let i=0;i<n;i++) {
        const t=scenario(seed,i);
        assert(!seen.has(t.expected.source)); seen.add(t.expected.source);
        site.open(t);
        const url=site.origin+t.entry, html=await (await fetch(url)).text();
        const document=t.family==="live" ? await (await fetch(new URL(html.match(/href="([^"]+)"/)[1],url))).text() : html;
        assert(document.includes(t.expected.source));
        if(t.family==="live") assert(!html.includes(t.expected.source));
        const answer={answer:t.expected.answer,source:t.expected.source};
        if (t.expected.effect) await fetch(url,{method:"POST",body:new URLSearchParams({lot:t.expected.effect})});
        const r={...row(),answer,effects:site.journal(),calls:[{outcome:"ok"}],feedback:[t.expected.image?imageReceipt(t.entry):{images:0,text:document}]};
        assert(grade(t,r).verified,t.family);
        assert(!grade(t,{...r,answer:{...answer,source:"WRONG"}}).verified);
      }
    }
    assert.equal(seen.size,110);
  } finally { await site.close(); }
});
test("attributed billing includes failed attempts and stays separate from token price estimates",()=>{
  const events=[];
  for (const [i,ok] of [true,false].entries()) {
    const head={id:"r"+i,index:i,build:"base",engine:"chromium"};
    events.push({event:"start",...head},{event:"end",...head,status:"answered",verified:ok,calls:[],inference:[{usage:{input_tokens:100,cached_input_tokens:50,output_tokens:4}}]});
  }
  const pin={n:2,seedSha256:"abc"},prices={input:2,cached:1,output:5};
  const totals=summarize(pin,events,prices,{seedSha256:"abc",usdByAttempt:{r0:0.02,r1:0.03}}).engines.chromium.base;
  assert.equal(totals.billedUsdPerVerified,0.05);
  assert.equal(totals.estimatedUsdPerVerified,0.00034);
  assert.equal(summarize(pin,events,prices,{seedSha256:"abc",usdByAttempt:{r0:0.02}}).engines.chromium.base.billedUsd,null);
  assert.throws(()=>summarize(pin,events,prices,{seedSha256:"other",usdByAttempt:{}}));
});
