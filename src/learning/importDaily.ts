import 'dotenv/config';
import {execFile} from 'node:child_process';
import {promisify,parseArgs} from 'node:util';
import {setTimeout as wait} from 'node:timers/promises';
import fs from 'node:fs/promises';
import path from 'node:path';
import {beijingDate,dailyReview,dayMs,dayStart,type DailyExport} from './dailyReview.js';
import {atomicWrite} from './queue.js';
import {readArchive} from './archiveReview.js';

async function run(){
  const {values:v}=parseArgs({options:{
    date:{type:'string'},today:{type:'boolean'},staff:{type:'string'},all:{type:'boolean'},watch:{type:'boolean'},
    input:{type:'string'},out:{type:'string'},'dry-run':{type:'boolean'},'from-session':{type:'string'},
    archive:{type:'string'},'optional-archive':{type:'boolean'},
  }});
  if(v.date&&v.today||[v.all,v.staff,v['from-session']].filter(Boolean).length>1)throw Error('日期或坐席选项重复');
  let staff=v.all?undefined:(v.staff??process.env.QIYU_AI_STAFF_ID)?.trim();
  if(!v.all&&!staff&&!v['from-session'])throw Error('请设置 QIYU_AI_STAFF_ID 或指定 --staff 坐席编号。全组复盘请明确使用 --all');
  if(v.watch){
    if(v.date||v.today||v.input||v['from-session']||v['dry-run'])throw Error('定时模式仅支持固定坐席或全组、输出目录');
    for(;;){
      const now=Date.now();
      const today=dayStart(beijingDate(now))+15*60_000;
      const next=now<today?today:today+dayMs;
      console.log('下次复盘时间（北京时间）',beijingDate(next),'00:15');
      await wait(next-now);
      try{await collect(next)}catch{console.error('上日复盘未更新，请检查七鱼接口及数据，按日期补拉。')}
    }
  }
  await collect(Date.now());

  async function collect(now:number){
    const date=v.date??beijingDate(now-(v.today?0:dayMs));
    const start=dayStart(date);
    if(start>now)throw Error('不能选择未来日期');
    let data:DailyExport;
    try{
      const json=v.input?await fs.readFile(v.input,'utf8'):(await promisify(execFile)(
        process.env.PYTHON_BIN||(process.platform==='win32'?'py':'python3'),
        ['-B','scripts/daily_sessions.py',String(start),String(Math.min(now,start+dayMs-1))],
        {encoding:'utf8',maxBuffer:128*1024*1024,timeout:800000,windowsHide:true}
      )).stdout;
      data=JSON.parse(json.replace(/^\uFEFF/,''));
      if(!data.sessions||!data.messages||!Object.values(data.messages).every(Array.isArray))throw Error();
    }catch{
      throw Error(v.input?'本地导出格式无效，请检查 sessions 和 messages':'七鱼导出失败，请检查 Python、接口凭据和网络');
    }
    if(v['from-session']){
      staff=String(data.sessions[v['from-session'].replace(/^session-/,'')]?.staffId||'');
      if(!staff)throw Error('未找到该会话对应的坐席，请核对会话编号与日期');
    }
    const archiveFile=v.archive??process.env.DAILY_RPA_ARCHIVE;
    let archive;
    if(archiveFile){
      try{archive=readArchive(archiveFile,data,start,Math.min(now+1,start+dayMs),staff)}
      catch{
        if(!v['optional-archive'])throw Error('无法只读核对 RPA 归档，请检查数据库路径、格式和 Node 版本。原清单未修改');
        console.warn('工作台归档暂不可读，本次仅使用七鱼导出');
      }
    }
    const report=dailyReview(data,date,staff,archive);
    if(!report.cases.length)throw Error('没有可复盘的记录，保留原清单');
    const counts:Record<string,number>={};
    for(const c of report.cases){
      const d=c.daily!;
      for(const key of new Set([d.outcome,...d.signals,...(d.archive??[]).flatMap(a=>a.signals)]))counts[key]=(counts[key]??0)+1;
    }
    console.log({date,exported:report.total,selected:report.selected,skipped:report.skipped,
      cases:report.cases.length,counts,eligible:report.cases.filter(c=>!c.unconfirmed).length});
    if(v['dry-run'])return;
    const folder=path.join(v.out||'drafts','daily-review');
    await fs.mkdir(folder,{recursive:true});
    const file=path.join(folder,date+'.json');
    await atomicWrite(file,JSON.stringify({...report,scope:staff?'指定坐席':'全组',at:now}));
    console.log('已更新本机每日复盘',file);
  }
}
run().catch(e=>{console.error(e instanceof Error?e.message:'每日复盘失败');process.exitCode=1});
