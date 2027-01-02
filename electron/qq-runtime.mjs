// NapCat Windows Node portable. Only ever unpack the exact pinned archive.
import path from "node:path";
import fs from "node:fs";
import net from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { createRequire } from "node:module";

export const VERSION = "v4.18.42";
const HASH = "77397ac38d66f46383e48f08f35d5f9d37ec575c22069f62d6c600e73b4521ed";
const SIZE = 124162399;
const SOURCES = ["XingYunStar", "19901115"].map(owner =>
  "https://github.com/"+owner+"/NapCatQQ/releases/download/"+VERSION+"/NapCat.Shell.Windows.Node.zip");
const local = "127.0.0.1";
const secret = () => randomBytes(32).toString("hex");
const read = file => JSON.parse(fs.readFileSync(file,"utf8"));
const save = (file, data) => fs.writeFileSync(file, JSON.stringify(data,null,2), {mode:0o600,flag:"wx"});
const digest = async file => {
  const hash=createHash("sha256");
  for await (const data of fs.createReadStream(file)) hash.update(data);
  return hash.digest("hex");
};
export function rootFor(userData) {
  const profile=createHash("sha256").update(path.resolve(userData).toLowerCase()).digest("hex").slice(0,12);
  return path.join(process.env.LOCALAPPDATA || userData,"Fatfish",profile,VERSION);
}
async function download(fetcher, destination, progress, signal) {
  for (const url of SOURCES) {
    try {
      const header=new AbortController();
      const timeout=setTimeout(()=>header.abort(),20000);
      const response=await fetcher(url,{signal:AbortSignal.any([signal, header.signal, AbortSignal.timeout(180000)])})
        .finally(()=>clearTimeout(timeout));
      if (!response.ok || !response.body) throw Error("HTTP "+response.status);
      let size=0;
      await pipeline(response.body, async function* (body) {
        for await (const part of body) {
          size+=part.length;
          if(size>SIZE)throw Error("文件过大");
          progress("正在下载 NapCat · "+Math.floor(size*100/SIZE)+"%");
          yield part;
        }
      }, fs.createWriteStream(destination,{flags:"wx"}),{signal});
      progress("正在校验安装包…");
      if(size===SIZE && await digest(destination)===HASH)return;
    } catch (e) {
      if(signal.aborted || e.code==="ENOSPC")throw e;
    }
    fs.rmSync(destination,{force:true});
  }
  throw Error("下载或完整性校验失败，请检查 GitHub 网络后重试，或选择已有启动器。");
}
async function unpack(file, dest, signal) {
  const unzipper=createRequire(import.meta.url)("unzipper");
  const zip=await unzipper.Open.file(file);
  for (const entry of zip.files) {
    signal.throwIfAborted();
    const out=path.resolve(dest,entry.path);
    if(!out.startsWith(dest+path.sep) || entry.path.includes(":"))throw Error("安装包路径异常");
    if(entry.type==="Directory")continue;
    fs.mkdirSync(path.dirname(out),{recursive:true});
    await pipeline(entry.stream(),fs.createWriteStream(out,{flags:"wx"}),{signal});
  }
}
async function ports() {
  const held=[];
  try {
    for(let i=0;i<3;i++){
      const s=net.createServer();
      await new Promise((ok,fail)=>s.once("error",fail).listen(0,local,ok));
      held.push(s);
    }
    return held.map(s=>s.address().port);
  } finally {for(const s of held)s.close();}
}
// Only validate the managed profile and probe ports that this runtime itself must bind.
// The report port belongs to the desktop-pet plugin, so an existing listener there is expected.
function readConnection(root) {
  let link;
  try {link=read(path.join(root,"connection.json"));}
  catch {throw Error("本机 QQ 连接配置缺失或损坏，已停止启动；请保留登录数据并修复配置。");}
  const ports=[link?.api,link?.report,link?.web];
  if(!ports.every(p=>Number.isInteger(p)&&p>=1&&p<=65535) || new Set(ports).size!==3 ||
    !/^[a-f0-9]{64}$/.test(link?.access||"") || !/^[a-f0-9]{64}$/.test(link?.sign||"") || link.access===link.sign)
    throw Error("本机 QQ 连接配置无效，已停止启动；请保留登录数据并修复配置。");
  return link;
}
async function assertRuntimePortsFree(link) {
  const held=[];
  try {
    // Keep both probes held until both checks finish, then release before spawning.
    for(const [name,port] of [["OneBot API",link.api],["NapCat WebUI",link.web]]) {
      const server=net.createServer();
      try { await new Promise((ok,fail)=>server.once("error",fail).listen(port,local,ok)); }
      catch(e) {
        throw Error(e?.code==="EADDRINUSE"
          ? `${name} 端口 ${port} 已占用；请确认已有 NapCat 或其它程序是否仍在运行。为保护现有登录状态，暂不启动第二个实例。`
          : `${name} 端口 ${port} 无法绑定（${e?.code||"UNKNOWN"}）；已停止启动。`);
      }
      held.push(server);
    }
  } finally {await Promise.all(held.map(server=>new Promise(ok=>server.close(ok))));}
}
export async function configure(dest) {
  const [api,report,web]=await ports();
  const link={api,report,web,access:secret(),sign:secret()};
  const dir=path.join(dest,"napcat","config");
  fs.mkdirSync(dir,{recursive:true});
  save(path.join(dir,"webui.json"),{host:local,port:web,token:secret(),disableWebUI:false,autoLoginAccount:""});
  // NapCat loads onebot11.json as the template before creating a per-account file.
  save(path.join(dir,"onebot11.json"),{network:{
    httpServers:[{name:"Fatfish",enable:true,host:local,port:api,enableCors:false,enableWebsocket:false,
      messagePostFormat:"array",token:link.access,debug:false}],
    httpClients:[{name:"Fatfish",enable:true,url:"http://"+local+":"+report+"/",
      messagePostFormat:"array",reportSelfMessage:false,token:link.sign,debug:false}],
    httpSseServers:[],websocketServers:[],websocketClients:[],plugins:[]
  },enableLocalFile2Url:false,parseMultMsg:false,musicSignUrl:""});
  save(path.join(dest,"connection.json"),link);
  return link;
}
export function makeRuntime(userData, fetcher=fetch, bundledFile=null) {
  const root=rootFor(userData);
  let pending,child,progress="",closed=false;
  const abort=new AbortController();
  async function install(){
    if(process.platform!=="win32" || process.arch!=="x64")throw Error("自动安装需要 Windows x64");
    const parent=path.dirname(root);
    fs.mkdirSync(parent,{recursive:true});
    if(!fs.existsSync(root)){
      if(fs.statfsSync){const disk=fs.statfsSync(parent);if(disk.bavail*disk.bsize<700*1024*1024)throw Error("请在用户目录所在磁盘预留 700 MB 空间");}
      const tmp=fs.mkdtempSync(path.join(parent,".install-"));
      try{
        const archive=path.join(tmp,"package.zip"),dest=path.join(tmp,"runtime");
        progress="正在校验本地 NapCat 安装包…";
        if (bundledFile && fs.existsSync(bundledFile)) {
          await fs.promises.copyFile(bundledFile,archive,fs.constants.COPYFILE_EXCL);
          if (fs.statSync(archive).size!==SIZE || await digest(archive)!==HASH)
            throw Error("本地 NapCat 压缩包校验失败，请重新安装桌宠。");
        } else {
          progress="正在连接 NapCat 下载源…";
          await download(fetcher,archive,s=>{progress=s;},abort.signal);
        }
        progress="校验完成，正在安装 NapCat…";
        await unpack(archive,dest,abort.signal);
        progress="正在配置本机 OneBot 接口…";
        await configure(dest);
        const files=["node.exe","index.js","wrapper.node","napcat/napcat.mjs"];
        const hashes={};
        for(const f of files)hashes[f]=await digest(path.join(dest,f));
        save(path.join(dest,"manifest.json"),{archive:HASH,hashes});
        fs.renameSync(dest,root);
      } finally {await fs.promises.rm(tmp,{recursive:true,force:true,maxRetries:3}).catch(()=>{});}
    }
    const link=readConnection(root);
    if(!child){
      const manifest=read(path.join(root,"manifest.json"));
      for(const f of ["node.exe","index.js","wrapper.node","napcat/napcat.mjs"]){
        if(manifest.archive!==HASH || await digest(path.join(root,f))!==manifest.hashes[f])
          throw Error("本机 NapCat 文件已变化，已停止启动。");
      }
      abort.signal.throwIfAborted();
      await assertRuntimePortsFree(link);
      abort.signal.throwIfAborted();
      progress="正在启动 NapCat…";
      const env={};
      for(const key of ["SystemRoot","WINDIR","SystemDrive","USERPROFILE","APPDATA","LOCALAPPDATA","TEMP","TMP","ProgramData","COMSPEC","ProgramFiles","USERNAME","HOMEDRIVE","HOMEPATH","PROCESSOR_ARCHITECTURE","PATH"])
        if(process.env[key])env[key]=process.env[key];
      const proc=spawn(path.join(root,"node.exe"),["index.js"],{cwd:root,windowsHide:true,stdio:"ignore",env});
      child=proc;
      proc.once("exit",()=>{if(child===proc)child=null;});
      await new Promise((ok,fail)=>{
        const timer=setTimeout(ok,1500);
        proc.once("error",e=>{clearTimeout(timer);child=null;fail(e);});
        proc.once("exit",()=>{clearTimeout(timer);fail(Error("NapCat 启动后退出，请检查本机运行环境或使用已有启动器。"));});
      });
    }
    return {managed:true,napcatBoot:"",port:link.report,onebotUrl:"http://"+local+":"+link.api,napcatWebui:"http://"+local+":"+link.web+"/webui"};
  }
  return {
    root,
    prepare(){
      if(closed)throw Error("桌宠正在退出");
      if(!pending)pending=install().finally(()=>{pending=null;progress="";});
      return pending;
    },
    progress:()=>progress,
    stop(){closed=true;abort.abort();if(child)child.kill();}
  };
}
