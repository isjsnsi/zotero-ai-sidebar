const test=require("node:test"),assert=require("node:assert/strict");
const h=require("../addon/health.js").SidebarHealth;
test("legacy workflow and session errors have distinct Chinese guidance",()=>{
  assert.equal(h.classify("agent-preset/invalid: workflow-ptc never started").code,"DSH_WORKFLOW");
  assert.equal(h.classify("agent-preset/invalid: x").code,"DSH_PRESET");
  assert.equal(h.classify("HTTP 401").code,"AUTH");
  assert.equal(h.classify("fetch failed").code,"OFFLINE");
  assert.equal(h.classify("TimeoutError").code,"TIMEOUT");
  assert.equal(h.classify("thread not loaded").code,"SESSION");
  assert.equal(h.classify("Method not found").code,"UNSUPPORTED");
  assert.equal(h.classify("ENOSPC: no space left on device").code,"DISK");
  assert.equal(h.classify("EACCES: permission denied").code,"PERMISSION");
  assert.equal(h.classify("spawn codex ENOENT").code,"MISSING");
  assert.equal(h.classify("ECONNRESET").code,"OFFLINE");
});
test("unknown raw English exceptions become Chinese guidance while Chinese hints pass through",()=>{
  const raw=h.classify("Unexpected token '}' in JSON at position 42 https://127.0.0.1:3080/?token=SECRET");
  assert.equal(raw.code,"OTHER");
  assert.match(raw.text,/[\u4e00-\u9fff]/);
  assert.equal(raw.text.includes("Unexpected"),false);
  assert.equal(raw.text.includes("SECRET"),false);
  const hint=h.classify("找不到设定的 Codex 可执行文件，请重新选择。");
  assert.equal(hint.code,"OTHER");
  assert.equal(hint.text,"找不到设定的 Codex 可执行文件，请重新选择。");
});
test("only a complete local DSH launch URL is accepted",()=>{
  const url="http://127.0.0.1:3080/?token=abc-DEF_1";
  assert.equal(h.localURL(url),url);
  for(const bad of ["https://host/",url.replace("127.0.0.1","127.0.0.1@host"),url+"&next=x",url.replace("3080","65536"),url.split("?")[0]])assert.throws(()=>h.localURL(bad));
});
test("retry keeps modified text and paper, accepts unchanged restored draft",()=>{
  const paper={},request={text:"test",paper};
  assert.equal(h.retryMode(request,"test",paper),"restored");
  assert.equal(h.retryMode(request,"other",paper),"changed");
  assert.equal(h.retryMode(request,"test",{}),"changed");
  assert.equal(h.retryMode(request,"",null),"empty");
});
test("logs contain no raw error, credentials or messages and rotate",async()=>{
  let data;
  global.PathUtils={join:()=>"",profileDir:""};
  global.IOUtils={stat:async()=>({size:150000}),writeUTF8:async(_,text,opts)=>data={text,opts}};
  const info=h.classify("problem http://127.0.0.1:3080/?token=PRIVATE");
  assert(!info.text.includes("PRIVATE"));
  await h.log("dsh","error",info.code);
  assert.match(data.text,/dsh error OTHER/);
  assert(!data.text.includes("problem"));
  assert.equal(data.opts.mode,"overwrite");
});const vm = require("node:vm"), fs = require("node:fs"), path = require("node:path");
const source = file => fs.readFileSync(path.join(__dirname,"../addon",file),"utf8");
test("service handover preserves other windows and native sessions",()=>{
  const ctx={ChromeUtils:{importESModule:()=>({})}};
  vm.runInNewContext(source("dsh.js"),ctx);
  const web=new ctx.DshWeb();
  let stops=0;
  web.process={kill:async()=>{stops++}};
  web.ownedURL="http://127.0.0.1:5555/?token=old";
  const other="http://127.0.0.1:3080/?token=new";
  web.clients.add(1); web.releaseUnused(other);
  web.clients.clear(); web.nativeOpened=true; web.releaseUnused(other);
  web.nativeOpened=false; web.releaseUnused(web.ownedURL);
  assert.equal(stops,0);
  web.releaseUnused(other);
  assert.equal(stops,1);
});
test("retry handler sends once, restores same paper and preserves changed drafts",()=>{
  const src=source("bootstrap.js");
  const calls=[], paper={id:1};
  const ctx={runtime:{SidebarHealth:h},selected:"dsh",busy:false,navigating:false,connecting:false,
    launchingNative:false,ready:true,prompt:{value:"test",focus(){}},draftPaper:paper,
    fitPrompt(){},updatePaperContext(){},showStatus(){},sendText(...args){calls.push(args);ctx.busy=true}};
  vm.runInNewContext(src.slice(src.indexOf("  function retryRequest("),src.indexOf("  async function sendText(")),ctx);
  const req={text:"test",paper,provider:"dsh",restore(){ctx.prompt.value="test";ctx.draftPaper=paper}};
  ctx.retryRequest(req);ctx.retryRequest(req);
  assert.equal(calls.length,1);
  assert.equal(ctx.prompt.value,"");
  assert.equal(calls[0][2],paper);
  calls[0][1]();assert.equal(ctx.prompt.value,"test");
  ctx.busy=false;ctx.prompt.value="edited";ctx.retryRequest(req);
  assert.equal(calls.length,1);assert.equal(ctx.prompt.value,"edited");
});
test("detachThread clears the sidebar even when the backend cannot close the old thread",()=>{
  const src=source("bootstrap.js");
  const ctx={threadId:"bad",ready:true,resetCount:0,closed:[],
    connection:{closed:false,closeThread(id){ctx.closed.push(id);return Promise.reject(new Error("thread not loaded"))}},
    resetThread(){ctx.resetCount++;ctx.threadId=null}};
  vm.runInNewContext(src.slice(src.indexOf("  function detachThread("),src.indexOf("  async function changeWorkspace(")),ctx);
  ctx.detachThread();
  return new Promise(resolve=>setImmediate(resolve)).then(()=>{
    assert.equal(ctx.resetCount,1);assert.equal(ctx.threadId,null);assert.deepEqual(ctx.closed,["bad"]);
  });
});
test("opening a conversation that fails to resume keeps the previous one attached",()=>{
  const src=source("bootstrap.js");
  const ctx={threadId:"old",selected:"dsh",destroyed:false,detached:0,attached:0,
    connection:{cwd:"C:\\temp",resumeThread:async()=>{throw new Error("not found")}},
    runNavigation:action=>action(),showStatus(){},detachThread(){ctx.detached++},attachThread(){ctx.attached++},
    Services:{prefs:{setStringPref(){}}},PREF:"x.",drawWorkspaces(){}};
  vm.runInNewContext(src.slice(src.indexOf("  function selectThread("),src.indexOf("  function showModels(")),ctx);
  return assert.rejects(ctx.selectThread({id:"wrong",cwd:"C:\\work"}),/not found/).then(()=>{
    assert.equal(ctx.threadId,"old");assert.equal(ctx.detached,0);assert.equal(ctx.attached,0);
  });
});
test("selectThread opens the new conversation before detaching the old one",()=>{
  const src=source("bootstrap.js");
  const order=[];
  const ctx={threadId:"old",selected:"dsh",destroyed:false,workspace:"",
    connection:{cwd:"C:\\temp",resumeThread:async()=>{order.push("resume");return {id:"new",cursor:1,messages:[]}}},
    runNavigation:action=>action(),showStatus(){},
    detachThread(){order.push("detach");ctx.threadId=null},
    attachThread(thread){order.push("attach");ctx.attachedThread=thread},
    Services:{prefs:{setStringPref(){}}},PREF:"x.",drawWorkspaces(){}};
  vm.runInNewContext(src.slice(src.indexOf("  function selectThread("),src.indexOf("  function showModels(")),ctx);
  return ctx.selectThread({id:"new",cwd:""}).then(()=>{
    assert.deepEqual(order,["resume","detach","attach"]);
    assert.equal(ctx.attachedThread.id,"new");
  });
});
