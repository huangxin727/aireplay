import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {confirmedStockQuestion,workflows} from '../domain/workflows.js';

// 仅注册已实地查看过的控件。截图保存在知识库隐藏目录，不进入全文检索或模型提示。
const catalog = [{
  id:'prescription-instructions',
  images:['prescription-instructions'],
  intro:'如果已录入医嘱，电脑端请按以下步骤设置。',
  observed:'管理 → 打印设置 → 处方 → 处方打印信息展示 → 药事医嘱 → 医嘱复选框。左下角有保存按钮。',
  workflow:'处方医嘱打印',
  terminal:'电脑',
  sample:'处方医嘱怎么打印',
  condition:'电脑端已录入医嘱，希望在处方笺上显示。请先核对对应处方。',
  steps:['打开顶部【管理】。','点击左侧【打印设置】。','选择【处方】。','在“处方打印信息展示”中找到“药事医嘱”，勾选“医嘱”。','点击左下角“保存”。'],
  matches:(q:string)=>/^(?:请问|老师|您好|电脑端?|在电脑上|我想|我的|这个)*(?:处方(?:单|笺)?(?:里写了|上的|上|的)?医嘱(?:怎么|如何)打印|(?:怎么|如何)打印处方(?:单|笺)?(?:上|里)?的?医嘱|处方(?:单|笺)?(?:里写了医嘱)?打印(?:出来的处方)?(?:不显示|没有|看不到)医嘱(?:怎么办)?|处方(?:单|笺)?(?:怎么|如何)(?:打印|显示)医嘱)(?:呢|呀|啊)?$/.test(q),
},{
  id:'stock-arrival',images:['stock-arrival'],workflow:'新到货入库',terminal:'电脑',
  sample:'店里新到货，怎么增加库存？',
  condition:'仅适用于新到货登记。原单纠错、账实不符和重复入库不使用此图。',
  intro:'新到货即使已有药品档案，也要办理采购入库。',
  observed:'电脑端 库存 → 采购入库 → 新增采购入库下拉菜单 → 手动入库。',
  steps:['电脑端打开【库存】。','进入【采购入库】。','展开右上角“新增采购入库”。','选择“手动入库”，核对药品和本次到货数量等信息后完成入库。'],
  matches:(q:string)=>confirmedStockQuestion(q)&&!/拍单|药师帮|码上放心|导入|手机|移动|网页|改|错|重复|退货|盘点|报损|失败|异常/.test(q),
},{
  id:'stock-expiry',images:['stock-expiry','stock-lookup'],workflow:'采购入库纠错',terminal:'电脑',
  sample:'采购入库有效期填错怎么改',
  condition:'仅用于已完成的采购入库单有效期纠错。优先展示药品行的修改入口，另附原单查找图。保留正式修改图和视频。',
  intro:'电脑端可以这样核对原单上的有效期。',
  observed:'库存 → 采购入库。列表支持按单号、药品名称搜索。打开已完成单据，鼠标移到药品行，右侧显示有效日期和铅笔图标。',
  steps:['进入【库存】的【采购入库】，按单号或药品名称搜索，点击打开对应采购入库单。','将鼠标移到对应药品行，核对“有效日期”，点击该行最右侧的铅笔图标。','在采购入库单中核对并修改该批药品的有效期后保存。入口不可用时请先核对单据状态。'],
  matches:(q:string)=>/^(?:请问|电脑端?|我|之前|在)*(?:采购)?入库(?:单|时|上|的|这个|药品|把|里)*(?:有效期|有效日期|效期)(?:填错|录错|写错|输错|错|了|要|如何|怎么|在哪|修改|更改|改|呢)+$/.test(q)
    && /修改|更改|怎么改|如何改|在哪改|填错|录错|写错|输错/.test(q),
},{
  id:'billing-hold',images:['billing-hold'],workflow:'收费挂单操作',terminal:'电脑',
  sample:'收费页面在哪里找回挂单',
  condition:'已挂起的收费单，客户询问在哪查看。支付、扣款、退费异常不适用。',
  intro:'电脑端可以这样找到已挂起的收费单。',
  observed:'收费页左侧搜索框下方依次为待收、挂单、欠费和日期筛选。',
  steps:['打开顶部【收费】。','在左侧“待收”和“欠费”之间选择【挂单】。','核对日期范围，再查找对应单据。'],
  matches:(q:string)=>/^(?:电脑端?|请问)?收费(?:页面|页|的|里|单)?(?:在哪里|在哪|怎么|如何)(?:查看|找回|找|看)挂单$|^收费(?:单|页面)?挂单(?:后|了)?(?:在哪|在哪里|怎么|如何)(?:查看|找回|找|看)?$/.test(q),
}];
type Spec=typeof catalog[number];
const folder=(dir:string)=>path.resolve(dir,'.field-guides');
const marker=(dir:string,id:string)=>path.join(folder(dir),id+'.approved.json');
const prefix='field-guide:';
const route=(id:string,version:string)=>'/quality/field-guides/'+id+'/'+version;

async function read(dir:string,spec:Spec){
  const root=await fs.lstat(folder(dir));
  if(!root.isDirectory())throw Error('实操图目录异常');
  const images=await Promise.all(spec.images.map(async key=>{
    const file=path.join(folder(dir),key+'.png');
    const stat=await fs.lstat(file);
    if(!stat.isFile()||stat.size>3*1024*1024)throw Error('实操图文件异常');
    const bytes=await fs.readFile(file);
    if(bytes.length<32||bytes.subarray(0,8).toString('hex')!=='89504e470d0a1a0a')throw Error('需要 PNG 截图');
    const width=bytes.readUInt32BE(16),height=bytes.readUInt32BE(20);
    if(!width||!height||width>3840||height>2160)throw Error('实操图尺寸异常，最大支持 3840 × 2160');
    return bytes;
  }));
  const rule=workflows.find(w=>w.id===spec.workflow)!;
  const matchSource=String(spec.matches)
    .replace(/\\u([0-9a-fA-F]{4})/g,(_,hex)=>String.fromCharCode(parseInt(hex,16)))
    .replace(/\(0,\s*[\w$]+\.([\w$]+)\)/g,'$1')
    .replace(/\s+/g,'')
    .replace(/^\(([a-zA-Z_$][\w$]*)\)=>/,'$1=>');
  const hash=createHash('sha256').update(JSON.stringify([spec,matchSource,rule.title,rule.boundary]));
  for(const bytes of images)hash.update(createHash('sha256').update(bytes).digest());
  const version=hash.digest('hex');
  const approval=await fs.readFile(marker(dir,spec.id),'utf8').then(s=>JSON.parse(s)).catch(()=>undefined);
  const enabled=approval?.version===version && approval.enabled===true;
  const {matches,...display}=spec;
  return {images,display:{...display,version,enabled,urls:spec.images.map(key=>route(key,version))},
    refs:spec.images.map(key=>prefix+key+':'+version)};
}

export async function listFieldGuides(dir:string){
  const entries=await Promise.all(catalog.map(spec=>read(dir,spec).catch(()=>undefined)));
  return entries.flatMap(entry=>entry?[entry.display]:[]);
}

export async function fieldImage(dir:string,id:string,version:string,requireApproval:boolean){
  const spec=catalog.find(s=>s.images.includes(id));
  if(!spec)return;
  const entry=await read(dir,spec).catch(()=>undefined);
  if(!entry||entry.display.version!==version||(requireApproval&&!entry.display.enabled))return;
  return entry.images[spec.images.indexOf(id)];
}

export async function reviewFieldGuide(dir:string,input:{id:string;version:string;enabled:boolean;confirmed?:boolean}){
  const spec=catalog.find(s=>s.id===input?.id);
  if(!spec||typeof input.enabled!=='boolean')throw Error('实操图参数错误');
  if(input.enabled&&input.confirmed!==true)throw Error('请先确认步骤正确、图片无隐私且允许对客发送');
  const entry=await read(dir,spec).catch(()=>undefined);
  if(!entry||entry.display.version!==input.version)throw Error('实操图或步骤已变化，请刷新后重新核对');
  const file=marker(dir,spec.id),tmp=file+'.'+randomUUID()+'.tmp';
  try{
    await fs.writeFile(tmp,JSON.stringify({version:entry.display.version,enabled:input.enabled,at:Date.now()}),{flag:'wx'});
    await fs.rename(tmp,file);
  }finally{await fs.unlink(tmp).catch(()=>{})}
}

export async function matchFieldGuide(dir:string,workflow:string,text:string,terminal?:string){
  const q=text.replace(/[\s，,。！!？?]/g,'');
  if(!q||q.length>70)return;
  const spec=catalog.find(s=>s.workflow===workflow&&(!terminal||s.terminal===terminal)&&s.matches(q));
  if(!spec)return;
  const entry=await read(dir,spec).catch(()=>undefined);
  if(!entry?.display.enabled)return;
  return {refs:entry.refs,scope:spec.workflow+' · '+spec.terminal+'实操图',observed:spec.observed,
    draft:'老师您好，'+spec.intro+'\n'+spec.steps.map((step,i)=>(i+1)+'．'+step).join('\n')};
}

// 正式修改图必须全部保留，实操图只使用余下的配额。
export function withFieldImages(official:string[],refs:string[],limit:number){
  return [...official,...refs.slice(0,Math.max(0,limit-official.length))];
}
export async function expectedExpiryImages(dir:string,text:string,official:string[],limit:number){
  const extra=await matchFieldGuide(dir,'采购入库纠错',text);
  return withFieldImages(official,extra?.refs??[],limit);
}

// 预览和发送使用同一版本。禁止将待审源文件路径直接交给七鱼，也不复用旧的压缩缓存。
export function fieldPreview(ref:string){
  if(!ref.startsWith(prefix))return;
  const [,id,version]=ref.split(':');
  if(catalog.some(s=>s.images.includes(id))&&/^[a-f0-9]{64}$/.test(version))return route(id,version);
}
export async function fieldUpload(dir:string,ref:string){
  if(!ref.startsWith(prefix))return;
  const [,id,version]=ref.split(':');
  const buffer=fieldPreview(ref)&&await fieldImage(dir,id,version,true);
  if(!buffer)throw Error('实操图已停用或内容变化，取消上传');
  return {name:id+'.png',mimeType:'image/png',buffer};
}
