const test=require("node:test"),assert=require("node:assert/strict");
const h=require("../addon/health.js").SidebarHealth;
test("legacy workflow and session errors have distinct Chinese guidance",()=>{
  assert.equal(h.classify("agent-preset/invalid: workflow-ptc never started").code,"DSH_WORKFLOW");
  assert.equal(h.classify("agent-preset/invalid: x").code,"DSH_PRESET");
  assert.equal(h.classify("HTTP 401").code,"AUTH");
  assert.equal(h.classify("fetch failed").code,"OFFLINE");
  assert.equal(h.classify("TimeoutError").code,"TIMEOUT");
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
