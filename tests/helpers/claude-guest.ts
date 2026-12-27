import { spawn } from "node:child_process";
import fs from "node:fs";
import { cageInstallation } from "../../src/modules/claude-bridge/guard";

export const mockClaude = `#!/usr/bin/node
const fs=require("node:fs"),os=require("node:os"),args=process.argv.slice(2),id=()=>require("node:crypto").randomUUID();
const home=os.homedir();
if (process.getuid()===0 || Object.keys(os.networkInterfaces()).join()!=="lo" ||
 process.env.CLAUDE_CONFIG_DIR!==home+"/.local/share/workbench/claude-accounts/"+"c".repeat(24)+"/config" ||
 process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_BASE_URL)process.exit(91);
if(args.includes("--version"))console.log("2.1.332 (Claude Code)");
else if(args.includes("auth"))console.log(JSON.stringify({loggedIn:true,authMethod:"claude.ai",apiProvider:"firstParty",email:"demo@example.invalid",orgName:"Demo",configDirectory:process.env.CLAUDE_CONFIG_DIR}));
else {
 if(!args.includes("--strict-mcp-config")||args.some(v=>v.includes("Bearer ")))process.exit(92);
 if(process.env.T3CODE_THREAD_ID && args.filter(v=>v.startsWith("--setting-sources")).join()!=="--setting-sources=user")process.exit(97);
 fs.writeFileSync(home+"/mock.pid",String(process.pid));
 const session_id=args.find(v=>v.startsWith("--session-id=")||v.startsWith("--resume="))?.split("=")[1]||id();
 const emit=m=>console.log(JSON.stringify({session_id,uuid:id(),...m}));
 const usage={input_tokens:41,output_tokens:5,cache_creation_input_tokens:0,cache_read_input_tokens:0};
 let hold,approval;
 require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
   const m=JSON.parse(line);
   if(m.type==="control_request"){
    if(m.request.subtype==="mcp_set_servers"||line.includes("Bearer "))process.exit(93);
    const response=m.request.subtype==="initialize"?{account:{tokenSource:"claude.ai",apiProvider:"firstParty",email:"demo@example.invalid",subscriptionType:"pro"},models:[{value:"sonnet",displayName:"Sonnet",description:"test"}],commands:[]}:
      m.request.subtype==="get_usage"&&m.request.skip_behaviors===true?{
        session:{},subscription_type:"pro",rate_limits_available:true,
        rate_limits:{five_hour:{utilization:32,resets_at:new Date(Date.now()+3600000).toISOString()},seven_day:{utilization:48,resets_at:null}}
      }:{};
    console.log(JSON.stringify({type:"control_response",response:{subtype:"success",request_id:m.request_id,response}}));
    if(m.request.subtype==="interrupt"){clearInterval(hold);process.exitCode=0;process.stdin.destroy()}
   }
   if(m.type==="user"||m.type==="control_response"&&approval&&m.response.request_id===approval){
    if(!process.env.T3CODE_THREAD_ID||process.cwd()!==home+"/demo project")process.exit(94);
    const model=args.find(x=>x.startsWith("--model="))?.split("=")[1]||"sonnet";
    if(m.type==="user")emit({type:"system",subtype:"init",model,cwd:process.cwd(),tools:[],mcp_servers:[],permissionMode:"default",slash_commands:[]});
    const message=JSON.stringify(m.message?.content||"");
    if(message.lastIndexOf("hold-for-stop")>message.lastIndexOf("offline-sentinel")){hold=setInterval(()=>{},1000);return}
    if(message.lastIndexOf("approval-check")>message.lastIndexOf("offline-sentinel")){
     approval=id();
     console.log(JSON.stringify({type:"control_request",request_id:approval,request:{subtype:"can_use_tool",tool_name:"Write",input:{file_path:process.cwd()+"/never-written.txt",content:"fixture"},tool_use_id:id(),permission_suggestions:[]}}));
     return
    }
    if(m.type==="control_response"&&m.response?.response?.behavior!=="deny")process.exit(96);
    const result=m.type==="control_response"?"denial-observed":line.includes("offline-sentinel")?"cage-offline-ack":"cage-ack";
    approval=undefined;
    emit({type:"assistant",parent_tool_use_id:null,message:{role:"assistant",type:"message",id:id(),model,content:[{type:"text",text:result}],stop_reason:"end_turn",stop_sequence:null,usage}});
    emit({type:"result",subtype:"success",is_error:false,result,duration_ms:10,duration_api_ms:0,num_turns:1,total_cost_usd:0,usage,permission_denials:[],modelUsage:{},stop_reason:"end_turn"});
   }
 });
}
`;

// New non-root uid in a nested namespace, disposable HOME and no external
// interface. The only CLI reachable at this HOME is the fixture above.
export function isolatedPrograms(home: string) {
  if (!/^\/tmp\/t3host-native-[a-f0-9-]{36}$/.test(home)) throw Error("invalid temporary home");
  const inner = `
 const fs=require('node:fs'),home=process.env.HOME;
 if (process.getuid()===0||Object.keys(require('node:os').networkInterfaces()).join()!=='lo')process.exit(95);
 for(const d of ['.local/bin','.local/share/workbench/claude-accounts/'+'c'.repeat(24)+'/config','demo project'])
   fs.mkdirSync(home+'/'+d,{recursive:true});
 fs.writeFileSync(home+'/.local/bin/claude',${JSON.stringify(mockClaude)},{mode:0o700});
 // Without its own, a stray /tmp/package.json decides how Node loads the CLI.
 fs.writeFileSync(home+'/package.json','{"type":"commonjs"}');
 new Function('require', process.argv[1])(require);
 `;
  const wrapper = `
 const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),cp=require('node:child_process');
 const tmp=${JSON.stringify(home)};
 fs.mkdirSync(tmp,{mode:0o700});
 try {
   const r=cp.spawnSync('/usr/bin/unshare',['-r','-n','/bin/sh','-c',
     'set -eu; ip link set lo up; exec unshare --user --map-user=1000 --map-group=1000 "$@"','--',
     '/usr/bin/node','--no-warnings','-e',process.argv[1],process.argv[2]],{
      cwd:tmp,stdio:'inherit',env:{HOME:tmp,PATH:'/usr/bin:/bin',LANG:'C.UTF-8'}});
   if(fs.existsSync(tmp+'/mock.pid')){
     try{process.kill(Number(fs.readFileSync(tmp+'/mock.pid','utf8')),0)}
     catch(e){if(e.code==='ESRCH')console.error('FIXTURE_CLAUDE_REAPED')}
   }
   process.exitCode=r.status??1;
 }finally{fs.rmSync(tmp,{recursive:true,force:true})}
 `;
  return { wrapper, inner };
}
export function isolatedGuest(home: string) {
  const { exe, env } = cageInstallation();
  const { wrapper, inner } = isolatedPrograms(home);
  const program = fs.readFileSync("dist/claude-guest.cjs", "utf8");
  return spawn(exe, ["run", "--workdir", "/tmp", "/usr/bin/node", "-e", wrapper, inner, program], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}
