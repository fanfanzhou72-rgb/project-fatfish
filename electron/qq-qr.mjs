import fs from "node:fs";
import path from "node:path";

// 仅供 QQ 面板临时展示，不将二维码写入状态文件、日志或浏览器历史。
export function loginImage(launcher, status, now=Date.now(), managedDir=null) {
  if (!status?.enabled || !status.listening || status.onebotOk || status.connectStep!=="login"
    || !(Math.abs(now-status.ts)<90000) || (!managedDir && (!launcher || !path.isAbsolute(launcher)
    || !/^NapCatWinBootMain\.exe$/i.test(path.basename(launcher))))) return null;
  try {
    const root=managedDir || path.dirname(fs.realpathSync(launcher));
    const versions=path.join(root,"versions");
    const files=(fs.existsSync(versions)?fs.readdirSync(versions,{withFileTypes:true}):[])
      .filter(d=>d.isDirectory() && /^[\d.-]+$/.test(d.name))
      .map(d=>path.join(versions,d.name,"resources","app","napcat","cache","qrcode.png"));
    files.push(path.join(root,"cache","qrcode.png"));
    let newest=now-120000, image=null;
    for(const file of files){
      try {
        const real=fs.realpathSync(file);
        if(real.toLowerCase()!==file.toLowerCase()) continue;
        const st=fs.statSync(real);
        if(!st.isFile() || st.size>262144 || st.size<32 || st.mtimeMs<=newest || st.mtimeMs>now+1000)continue;
        const data=fs.readFileSync(real);
        if(data.subarray(0,8).toString("hex")!=="89504e470d0a1a0a")continue;
        newest=st.mtimeMs;
        image="data:image/png;base64,"+data.toString("base64");
      } catch {}
    }
    return image;
  } catch {return null;}
}
