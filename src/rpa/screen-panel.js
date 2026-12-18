(()=>{
 const el=id=>document.getElementById(id);
 const panel=el('screenPanel');
 if(!panel)return;
 const button=add(document.querySelector('header .row'),'button','截图定位');
 button.style.color='#13584d';
 let index,selected,revision=0,token;
 const follow=el('screenFollow'),history=el('screenHistory'),draft=el('screenDraft');
 const initial=history.textContent;
 function remember(r){
   token=r?.token;
   follow.disabled=!token;
   history.textContent=token?'可继续对话 · '+[r.title,r.task].filter(Boolean).join(' / ')+(r.title?'':'等待补充目标')+' · 更换客户请点新对话':initial;
 }
 const mode=el('screenMode'),pick=el('screenPick'),out=el('screenResult'),jump=el('screenJump');
 const status=s=>({approved:'已核准',disabled:'已停用',pending:'待审核'})[s.review?.status||'pending'];
 async function openPanel(){
   panel.hidden=false;
   panel.scrollIntoView({block:'start'});
   try{index=await api('screens');populate(index.screens.find(s=>s.task==='核对商品匹配')?.id)}
   catch(e){el('screenStats').textContent=e.message}
 }
 button.onclick=openPanel;
 function populate(id){
   const all=index.screens;
   el('screenStats').textContent='手册 '+index.version.slice(0,8)+'　共 '+all.length+' 张，试点 '+all.filter(s=>s.task).length+' 张，已核准 '+all.filter(s=>s.review?.status==='approved').length+' 张。标注位置按文字行起点估算。';
   pick.replaceChildren();
   for(const s of all){
    if(mode.value==='pilot'&&!s.task||mode.value==='empty'&&s.marks.length||['approved','disabled'].includes(mode.value)&&s.review?.status!==mode.value)continue;
    pick.add(new Option(s.title.split('（')[0]+' · '+(s.step+1)+'-'+(s.image+1)+' '+(s.task||'')+' · '+status(s),s.id));
   }
   if([...pick.options].some(o=>o.value===id))pick.value=id;
   draw();
 }
 function draw(){
   const card=el('screenCard');card.replaceChildren();
   const s=selected=index.screens.find(s=>s.id===pick.value);
   el('screenSample').disabled=!s;
   if(!s){add(card,'p','当前筛选没有结果');return}
   const a=add(card,'a','');a.href='/quality/manual/'+s.section+'/'+s.step+'/'+s.image;a.target='_blank';a.rel='noopener noreferrer';
   const img=add(a,'img','','preview');img.src=a.href;img.alt=s.title;
   add(card,'small',s.module+' · '+(s.task||'试点外，仅供对照')+' · 点击图片看原图');
   add(card,'p',s.text);
   const chosen=new Set(s.review?.controls??s.marks.map(m=>m.label));
   const chips=add(card,'div','','chips');
   const append=(label,area)=>{
     const b=add(chips,'button',label+(area?' · '+area:''));
     const update=()=>b.setAttribute('aria-pressed',String(chosen.has(label)));
     b.dataset.label=label;
     b.onclick=()=>{if(chosen.has(label))chosen.delete(label);else chosen.add(label);update()};update();
   };
   s.marks.forEach(m=>append(m.label,m.area));
   for(const label of chosen)if(!s.marks.some(m=>m.label===label))append(label);
   const more=add(card,'select','');more.setAttribute('aria-label','补充界面词');more.add(new Option('补充漏识别的界面词',''));
   for(const term of index.anchors)more.add(new Option(term,term));
   more.onchange=()=>{if(!more.value)return;const b=[...chips.children].find(b=>b.dataset.label===more.value);
     if(!b){chosen.add(more.value);append(more.value)}else if(!chosen.has(more.value))b.click();more.value=''};
   add(card,'small','点选保留能区分步骤的界面词。核准前请核对原图与说明，不要把侧边栏的其他入口当作当前页面。');
   const row=add(card,'div','','row'),notice=add(card,'small','');
   for(const [label,value] of [['核准本图','approved'],['保存为待审核','pending'],['停用','disabled']]){
    const b=add(row,'button',label);
    b.onclick=async()=>{
      b.disabled=true;
      try{
       s.review=await api('screens/review',{id:s.id,status:value,controls:[...chosen],updated:s.review?.updated||0});
       remember();clearResult();populate(s.id);
      }catch(e){notice.textContent=e.message}finally{b.disabled=false}
    };
   }
 }
 mode.onchange=()=>{clearResult();populate()};pick.onchange=()=>{clearResult();draw()};
 function clearResult(){revision++;draft.hidden=true;jump.hidden=true;out.textContent='等待识别。'}
 for(const id of ['screenAsk','screenFiles'])el(id).oninput=clearResult;
 follow.onclick=()=>run(false,undefined,true);
 el('screenReset').onclick=()=>{remember();el('screenFiles').value='';el('screenAsk').value='';clearResult()};
 async function run(sample,option,textOnly=false){
  clearResult();const runId=revision;
  const text=option?.question??el('screenAsk').value.trim();out.textContent='正在核对界面词和手册步骤…';
  try{
   let payload={text,previous:token};
   if(sample)payload.sample=selected.id;
   else if(textOnly){if(!text)throw Error('请输入本轮补充内容')}
   else{
    const files=[...el('screenFiles').files];
    if(!files.length||files.length>2||files.reduce((n,f)=>n+f.size,0)>3600000)throw Error('请选择 1–2 张脱敏截图，合计不超过 3.6 MB');
    payload.images=await Promise.all(files.map(f=>new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=reject;reader.readAsDataURL(f)})));
   }
   const r=await api('screens/test',payload);if(runId!==revision)return;
   remember(r);
   if(r.draft){
     draft.hidden=false;draft.querySelector('p').textContent=r.draft;
     draft.querySelector('a')?.remove();
     if(r.kind==='坐席参考'&&r.ref?.image!==undefined){
       const a=add(draft,'a','');a.target='_blank';a.rel='noopener noreferrer';
       a.href='/quality/manual/'+r.ref.id+'/'+r.ref.step+'/'+r.ref.image;
       const img=add(a,'img','','preview');img.src=a.href;img.alt=r.task;
       add(a,'small','核准手册图 · '+r.task+' · 仅供核对，请勿直接转发');
     }
   }
   out.textContent=[r.transition,option&&'坐席选择的操作目标 · '+option.label,(sample?'原图演练 · ':'')+r.kind,r.title&&[r.title,r.task].filter(Boolean).join(' · '),r.previous&&'前图候选 '+r.previous,r.message,r.overlap&&'匹配线索 '+r.overlap.join('、'),...r.evidence.map((v,i)=>'图 '+(i+1)+' 可见词 '+(v.join('、')||'无'))].filter(Boolean).join('\n\n');
   for(const option of r.options??[]){
    const button=document.createElement('button');
    button.textContent=option.label;
    button.onclick=()=>run(false,option,true);
    out.append(button);
   }
   if(r.ref&&r.ref.image!==undefined){
    jump.hidden=false;jump.onclick=()=>{mode.value='all';populate(index.screens.find(s=>s.section===r.ref.id&&s.step===r.ref.step&&s.image===r.ref.image)?.id);pick.focus()};
   }
  }catch(e){if(runId===revision)out.textContent=e.message}
 }
 el('screenRun').onclick=()=>run(false);el('screenSample').onclick=()=>run(true);
 if(location.hash==='#screens')openPanel();
})();