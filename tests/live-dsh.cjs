// Opt-in integration test. Sends one short message in a fresh local test workspace.
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { spawn } = require("node:child_process");
const assert = require("node:assert/strict");
const os = require("node:os");
const url = process.env.SIDEBAR_TEST_URL;
delete process.env.SIDEBAR_TEST_URL;
if (!url || process.argv[2] !== "--send") throw Error("Provide SIDEBAR_TEST_URL and --send");
const scope = {
  PathUtils: { join: path.join, tempDir: os.tmpdir(), filename: path.basename, parent: path.dirname },
  IOUtils: { exists: fs.existsSync },
  Services: { env: {get: key=>process.env[key]}, uuid: {generateUUID:()=>"{"+crypto.randomUUID()+"}"} },
  ChromeUtils: { importESModule: ()=>({setTimeout,clearTimeout}) }, TextDecoder,
};
for (const name of ["health","paper-context","codex","dsh","dsh-stream","dsh-sync"]) {
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,"../addon",name+".js"),"utf8"),scope,{filename:name});
}
async function run() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(),"sidebar-check-"));
  let finish, streamed=0, replies=[], connected=false, sent=0;
  const done = new Promise(resolve=>finish=resolve);
  const client = new scope.DshSync((method,p)=>{
    if (method==="dsh/streamState" && p.state==="connected") connected=true;
    if (method==="dsh/stream") streamed++;
    if (method==="dsh/messages") replies.push(...p.messages.filter(m=>m.author==="DSH"));
    if (method==="turn/completed") finish(p.turn.status);
  },()=>finish("disconnected"),{clients:new Set(),releaseUnused(){},open(){throw Error("unexpected second service")}});
  client.openProcess = async function(command,args) {
    const child=spawn(command,args,{cwd,windowsHide:true,stdio:["pipe","pipe","ignore"]});
    const lines=require("node:readline").createInterface({input:child.stdout});
    lines.on("line",s=>this.receive(JSON.parse(s)));
    child.on("exit",()=>finish("disconnected"));
    this.process={kill:async()=>child.kill()};
    this.write=async msg=>child.stdin.write(JSON.stringify(msg)+"\n");
  };
  const timeout=setTimeout(()=>finish("timeout"),90000);
  try {
    await client.open("",url);
    const thread=await client.startThread(cwd);
    assert(thread.models?.options.length);
    console.log("session/create OK, models",thread.models.options.length);
    client.watch(thread.id,thread.cursor);
    await new Promise(r=>setTimeout(r,900));
    await client.prompt(thread.id,"这是连接测试。不要使用任何工具，只回复大写英文 SIDEBAR_OK");
    sent++;
    const status=await done;
    const history=await client.resumeThread(thread.id);
    const match=m=>m.author==="DSH" && m.text.trim()==="SIDEBAR_OK";
    console.log({sent,status,connected,streamed,reply:replies.some(match),history:history.messages.some(match)});
    assert.equal(status,"completed");
    assert(replies.some(match) && history.messages.some(match));
  } finally {clearTimeout(timeout); client.close();}
}
run().catch(e=>{console.error(e.name,scope.SidebarHealth.classify(e.message).code,e.stack?.split("\n")[1]?.replace(/http\S+/g,"***"));process.exitCode=1;});
